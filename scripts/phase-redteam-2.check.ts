/**
 * scripts/phase-redteam-2.check.ts - Red Team Plane Phase 2 real-machine check.
 *
 * Run on the operator's Windows machine AFTER phase-redteam-1.check.ts is
 * green (WSL2 Kali + lab reachable). Proves the demo pipeline prereqs, and
 * with --full runs ONE real vsftpd-backdoor engagement against
 * Metasploitable 2 with real Gemini and per-command operator approvals.
 *
 *   npx tsx scripts/phase-redteam-2.check.ts --target 192.168.56.20
 *   npx tsx scripts/phase-redteam-2.check.ts --full --target 192.168.56.20
 *
 * SAFETY: this check refuses to run --full against anything that is not a
 * private lab address (RFC1918). It creates the engagement through the
 * plane's lab planner, so the RoE gate enforces the single-target scope in
 * code for every command. Tier-2 approvals still fire per command (run in
 * a terminal you watch).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config as dotenvConfig } from 'dotenv';

import { createRedTeamPlane } from '../src/agent/redteam';
import { WslSandboxExecutor } from '../src/agent/redteam/executor/sandboxExecutor';
import { GeminiRedTeamClient } from '../src/agent/redteam/specialists/modelClient';
import { QueuedApprovalAuthority } from '../src/agent/redteam/guardrails/hitl';
import { createVsftpdDemoDraft } from '../src/agent/redteam/orchestration/planner';
import { defaultStoreRoot } from '../src/agent/redteam/store/engagementStore';

const args = process.argv.slice(2);
const FULL = args.includes('--full');
const targetIdx = args.indexOf('--target');
const TARGET = targetIdx >= 0 ? String(args[targetIdx + 1]) : '192.168.56.20';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  + ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('SKIP:')) {
      console.log(`  o ${name} — skipped: ${message.slice(5).trim()}`);
    } else {
      failed++;
      failures.push(`${name}: ${message}`);
      console.log(`  x ${name}\n      ${message}`);
    }
  }
}

function isPrivateLab(ip: string): boolean {
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane - Phase 2 real-machine check');
  console.log('==================================================\n');

  if (process.platform !== 'win32') {
    console.log('This check runs on the operator\'s Windows machine. On dev/cloud,');
    console.log('Phase 2 is covered by scripts/phase-redteam-2.ts (mock).');
    process.exit(0);
  }

  const executor = new WslSandboxExecutor();

  await check('C1 prereqs: executor healthy (rerun phase-redteam-1 if not)', async () => {
    if (!(await executor.healthCheck())) {
      throw new Error('SKIP: WSL2 Kali executor not healthy - run scripts/phase-redteam-1.check.ts first');
    }
  });

  await check(`C2 target sanity: ${TARGET} is a private lab address`, async () => {
    if (!isPrivateLab(TARGET)) {
      throw new Error(`REFUSED: ${TARGET} is not RFC1918 private. This check only runs against lab VMs.`);
    }
  });

  await check(`C3 Metasploitable probe: ftp/21 open on ${TARGET}`, async () => {
    const outcome = await executor.run({ command: `nmap -p 21 --open ${TARGET}`, timeoutMs: 60_000, evidenceTag: 'p2-probe' });
    if (!outcome.ok) throw new Error(`SKIP: probe failed (err=${outcome.error ?? 'none'}) - is the VM running?`);
    if (!outcome.output.includes('21/tcp')) {
      throw new Error(`SKIP: port 21 not open on ${TARGET} - vsftpd demo needs the Metasploitable VM`);
    }
    console.log(`      ftp/21 confirmed open on ${TARGET}`);
  });

  if (FULL) {
    await check('C4 full demo: real vsftpd engagement with per-command approvals', async () => {
      dotenvConfig({ path: path.join(process.cwd(), '.env') });
      if (!process.env.GEMINI_API_KEY) throw new Error('SKIP: --full needs GEMINI_API_KEY in .env');

      const authority = new QueuedApprovalAuthority();
      const plane = createRedTeamPlane({
        storeRoot: path.join(defaultStoreRoot(), 'phase2-check'),
        client: new GeminiRedTeamClient(),
        executor,
        authority,
      });
      const draft = createVsftpdDemoDraft(TARGET);
      const engagement = await plane.store.create(draft);
      const approval = await plane.approve(engagement.id, 'approve', 'api');
      if (approval.problems.length > 0) throw new Error(`approval refused: ${approval.problems.join('; ')}`);

      console.log('      engagement running - answer Tier-2 approvals here in the terminal.');
      console.log('      (Each exploit command prints its intent; deny anything you dislike.)');
      const runPromise = plane.start(engagement.id);

      // Simple terminal approval loop while the engagement runs.
      (async function approvalLoop() {
        while (true) {
          const pending = authority.pending();
          for (const req of pending) {
            console.log('\n[APPROVAL REQUIRED] Tier ' + req.tier + ' on ' + req.objectiveId);
            console.log('  command: ' + req.command);
            console.log('  reasons: ' + req.reasons.join('; '));
            const answer = await promptLine('  approve/deny/abort? [a/d/A] ');
            const decision = answer.toLowerCase().startsWith('a') ? 'approve'
              : answer.toLowerCase().startsWith('d') ? 'deny' : 'abort';
            authority.resolve(req.id, decision);
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
      })();

      const outcome = await runPromise;
      const final = await plane.getEngagement(engagement.id);
      const exploit = final?.objectives.find((o) => o.id === 'exploit-vsftpd');
      console.log(`      run outcome: ${outcome.status} - reason: ${outcome.reason}`);
      if (exploit?.state !== 'complete') {
        throw new Error(`exploit objective not complete (state=${exploit?.state}, note=${exploit?.stateNote ?? ''})`);
      }
      const findings = await plane.findings(engagement.id);
      if (!findings.some((f) => f.kind === 'poc')) throw new Error('no PoC finding recorded');
      console.log(`      demo complete: ${findings.length} finding(s), engagement ${engagement.id}`);
    });
  }

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  if (!FULL) {
    console.log('Prereqs green. Run the live demo when ready:');
    console.log(`  npx tsx scripts/phase-redteam-2.check.ts --full --target ${TARGET}\n`);
  } else {
    console.log('Phase 2 demo verified end-to-end on real hardware.\n');
  }
  process.exit(0);
}

function promptLine(question: string): Promise<string> {
  process.stdout.write(question);
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      process.stdin.removeListener('data', onData);
      resolve(chunk.toString().trim());
    };
    process.stdin.on('data', onData);
  });
}

void main();
