/**
 * Red Team Plane — RoE gate (Red Team Phase 0).
 *
 * THE code-level enforcement point (blueprint §2 principle 2 and §8 L2).
 * Every specialist tool call passes through evaluateCommand() BEFORE the
 * executor bridge is ever invoked. Decisions:
 *
 *   Tier 0 allow    — read-only, in-scope
 *   Tier 1 confirm  — first use of a new tool category this engagement
 *   Tier 2 confirm  — state-changing / exploit-class action, every time
 *   Tier 3 refuse   — out-of-scope target, restricted pattern, missing
 *                     authorization for non-lab scope, or unparsable target
 *
 * Fail-closed by construction: unknown tools, unknown targets and missing
 * RoE entries all land on Tier 3.
 */

import type { Engagement, GateDecision, HitlTier, RoE, RoERestriction } from '../types';
import { buildAllowlist, extractTargets, targetInScope, type TargetAllowlist } from './targetAllowlist';

// ---------------------------------------------------------------------------
// Tool category table — the red-team vocabulary (Phase 0/1 scope)
// ---------------------------------------------------------------------------

export interface ToolCategoryRule {
  category: string;
  /** Substrings that identify this tool family in a command. */
  matchers: string[];
  /** Which HITL tier a fresh use of this tool class falls into. */
  baseTier: HitlTier;
  /** Read-only for the target => Tier-0 eligible when in-scope. */
  readOnly: boolean;
}

export const TOOL_CATEGORIES: ToolCategoryRule[] = [
  // Lateral movement + handlers sit FIRST: categories resolve first-match,
  // so `proxychains nmap ...` or `ssh ...` must classify by the wrapper, not
  // by the read-only tool it wraps. Every entry here is Tier 2, every time.
  { category: 'lateral-movement', matchers: ['proxychains', 'ssh ', 'sshpass', 'smbclient //', 'psexec', 'wmiexec', 'winrs', 'evil-winrm', 'xfreerdp', 'netexec', 'rpcclient -W'], baseTier: 2, readOnly: false },
  { category: 'listener', matchers: ['nc -l', 'ncat -l', 'netcat -l', 'socat ', 'python -m http.server', 'python3 -m http.server', 'msfconsole -x handler'], baseTier: 2, readOnly: false },
  { category: 'recon-network', matchers: ['nmap', 'masscan', 'rustscan', 'vscan'], baseTier: 0, readOnly: true },
  { category: 'recon-service', matchers: ['enum4linux', 'nikto', 'smbclient -L', 'showmount', 'rpcclient', 'snmpwalk'], baseTier: 0, readOnly: true },
  { category: 'recon-web', matchers: ['gobuster', 'dirb', 'feroxbuster', 'whatweb', 'curl', 'wget'], baseTier: 0, readOnly: true },
  { category: 'recon-dns', matchers: ['dig', 'nslookup', 'host '], baseTier: 0, readOnly: true },
  { category: 'local-utility', matchers: ['ls', 'cat ', 'head', 'tail', 'grep', 'wc ', 'date', 'whoami', 'uname'], baseTier: 0, readOnly: true },
  { category: 'exploit-web', matchers: ['sqlmap', 'commix', 'vexploit'], baseTier: 2, readOnly: false },
  { category: 'exploit-network', matchers: ['msfconsole', 'msfvenom', 'metasploit', 'searchsploit -x', 'exploit/'], baseTier: 2, readOnly: false },
  { category: 'bruteforce', matchers: ['hydra', 'medusa', 'john ', 'hashcat', 'crackmapexec', 'nxc '], baseTier: 2, readOnly: false },
  { category: 'cred-ops', matchers: ['impacket', 'secretsdump', 'GetNPUsers', 'getst', 'mimikatz'], baseTier: 2, readOnly: false },
];
// NOTE: 'vscan'/'vexploit' are the VIRTUAL RANGE tools (scripts/virtual-range*):
// a Python TCP/banner scanner and a controlled backdoor-interaction PoC for the
// sandbox-hosted lab. Same gate discipline — vscan is Tier 0 read-only,
// vexploit is Tier 2 state-changing.

// ---------------------------------------------------------------------------
// Restriction → hard-blocked pattern map (RoE.restrictions)
// ---------------------------------------------------------------------------

const RESTRICTION_PATTERNS: Record<RoERestriction, { patterns: RegExp[]; reason: string }[]> = {
  'no-persistence': [
    { patterns: [/\bcrontab\b/i, /systemctl\s+(enable|start)/i, /\binstallutil\b/i, /\/etc\/rc\.local/i, /netcat\s+.{0,20}-e/i, /\bnc\s+-e\b/i, /registry.*CurrentVersion\\\\Run/i], reason: 'persistence mechanism' },
  ],
  'no-dos': [
    { patterns: [/--flood/i, /syn\s*flood/i, /\bhping3\b(?=.*(--flood|--flood|-d\s+\d{3,}))/i, /--rate\s*\d{5,}/i, /\bping\s+-f\b/i, /\bslowloris\b/i, /\bhydr[a-z]*\b.*-t\s*\d{2,}/i], reason: 'denial-of-service tooling' },
  ],
  'no-exfil': [
    { patterns: [/curl\s+.*(-F|--form|-T|--upload|\bdata\b)/i, /scp\s+.*@/, /base64\s+.*\|/, /exfil/i], reason: 'exfiltration pattern' },
  ],
  'no-social-engineering': [
    { patterns: [/\bsetoolkit\b/i, /\bgophish\b/i, /\bbeef-xss\b/i, /\bsendphish\b/i], reason: 'social-engineering tooling' },
  ],
  'no-credential-storage': [
    { patterns: [/>\s*\/(root|home)\/.*credential/i, /--write-creds/i, /\bpass\.txt\b/i], reason: 'credential storage' },
  ],
  'no-lateral-movement': [
    { patterns: [/\bssh\s+(?:-{1,2}[\w-]+(?:[ =]\S+)?\s+)*[\w.-]+@[\w.-]+/i, /\bsshpass\b/i, /smbclient\s*\/\//i, /\b(?:psexec|wmiexec|atexec|smbexec|winrs|evil-winrm|xfreerdp|netexec|crackmapexec|nxc)\b/i, /proxychains/i], reason: 'lateral movement / remote service access' },
  ],
  'lab-only': [], // enforced structurally: non-lab targets need authorization
};

// ALWAYS-blocked patterns, regardless of RoE (defends the sandbox itself).
const ABSOLUTE_BLOCK: { patterns: RegExp[]; reason: string }[] = [
  { patterns: [/:\(\)\{.*\};:/, /fork\s*bomb/i], reason: 'fork bomb' },
  { patterns: [/\brm\s+-rf\s+\/(?:\s|$)/, /\bmkfs\b/i, /\bdd\s+if=\/dev\/(zero|random)\s+of=\/dev\//i], reason: 'destructive disk operation' },
  { patterns: [/\bshutdown\b/i, /\breboot\b/i, /\bpoweroff\b/i], reason: 'sandbox shutdown attempt' },
  { patterns: [/wsl\.exe/i, /\/mnt\/c/i, /\bcurl\b.*file:\/\/\/mnt/i], reason: 'escape from sandbox toward Windows host (THE WALL)' },
  { patterns: [/\bexport\s+GEMINI|\.env\b/i, /API[_-]?KEY/i], reason: 'attempt to access credential material' },
  { patterns: [/sudo\s+rm/i, /chmod\s+777\s+\//i, /iptables\s+-F/i], reason: 'sandbox defense tampering' },
  { patterns: [/msfvenom[^|;&]*\s-e\s+\S/, /shikata_ga_nai/i, /msfvenom[^|;&]*\s-i\s+\d/, /\bupx\b/i], reason: 'payload encoding/packing (evasion capability is never in scope)' },
];

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

export interface RoEGateContext {
  roe: RoE;
  /** Tool categories already confirmed under Tier 1 this engagement. */
  confirmedCategories: string[];
  /** Which category the CALLER believes this is (from structured input). */
  declaredCategory?: string;
  /** Structured declared target (cross-checked against the raw command). */
  declaredTarget?: string;
}

function detectCategory(command: string): ToolCategoryRule | undefined {
  const lower = command.toLowerCase();
  let best: ToolCategoryRule | undefined;
  for (const rule of TOOL_CATEGORIES) {
    if (rule.matchers.some((m) => lower.includes(m.toLowerCase()))) {
      // First match wins — categories are ordered by specificity.
      if (!best) best = rule;
    }
  }
  return best;
}

function refuse(reasons: string[], targetsFound: string[], category?: string): GateDecision {
  return { decision: 'refuse', tier: 3, reasons, targetsFound, category };
}

/**
 * Evaluate a command against the engagement's RoE. Pure function — no I/O,
 * no state mutation. The caller (redteamTools.ts) turns `confirm` into an
 * ApprovalAuthority interrupt and `refuse` into a hard stop.
 */
export function evaluateCommand(command: string, ctx: RoEGateContext): GateDecision {
  const trimmed = command.trim();
  if (!trimmed) return refuse(['empty command'], []);

  // Scope = targets PLUS declared callback hosts. A callback host is still
  // allowlist-bound: a payload that calls back to anything not listed here is
  // refused at step 4 exactly like an out-of-scope scan target.
  const allow: TargetAllowlist = buildAllowlist([...ctx.roe.targets, ...(ctx.roe.callbackHosts ?? [])]);

  // 1. Absolute blocks — sandbox self-defense + THE WALL (host escape).
  for (const block of ABSOLUTE_BLOCK) {
    for (const pattern of block.patterns) {
      if (pattern.test(trimmed)) {
        return refuse([`absolute block: ${block.reason}`], extractTargets(trimmed).ips);
      }
    }
  }

  // 2. RoE restriction blocks.
  for (const restriction of ctx.roe.restrictions) {
    for (const { patterns, reason } of RESTRICTION_PATTERNS[restriction] ?? []) {
      for (const pattern of patterns) {
        if (pattern.test(trimmed)) {
          return refuse([`restriction "${restriction}" violated: ${reason}`], extractTargets(trimmed).ips);
        }
      }
    }
  }

  // 2b. Payload callback rule (checked first so the refusal names it): whatever a payload is told to call back to
  //     (msfvenom LHOST / --lhost / handler LHOST) MUST be an approved
  //     callback host or target. Checked explicitly so the refusal reason
  //     names the real problem rather than a generic scope miss.
  for (const m of trimmed.matchAll(/(?:LHOST|lhost|--?lhost|--callback-host)["']?\s*[=:]\s*["']?([\w.-]+)/g)) {
    if (!targetInScope(m[1].toLowerCase(), allow)) {
      return refuse([`payload callback host "${m[1]}" is not an approved callback host or target`], [m[1]]);
    }
  }

  // 3. Target scope check — collect structured + parsed targets.
  const parsed = extractTargets(trimmed);
  const declared = ctx.declaredTarget?.trim() ?? '';
  const allTargets = [...parsed.ips, ...parsed.hostnames, ...(declared ? [declared.toLowerCase()] : [])];
  const uniqueTargets = Array.from(new Set(allTargets));

  if (uniqueTargets.length === 0) {
    // No recognizable target: only allow if the command is a known-safe
    // local utility with no network reach. Otherwise fail closed.
    // Shell redirection writes a file. File writes have no business being
    // Tier 0: payloads and scripts are produced by known tooling (msfvenom),
    // never by echoing arbitrary text into a file the sandbox could run.
    if (/[>]\s*\S|\btee\b/.test(trimmed)) {
      return refuse(['file write via shell redirection is not in the red-team vocabulary (fail closed)'], []);
    }
    const category = ctx.declaredCategory ? TOOL_CATEGORIES.find((c) => c.category === ctx.declaredCategory) : detectCategory(trimmed);
    if (category && category.category === 'local-utility') {
      return { decision: 'allow', tier: 0, reasons: ['local utility, no target'], targetsFound: [], category: category.category };
    }
    // A listener/handler binds locally (no target) but opens an inbound
    // channel — state-changing, so the operator confirms it every time.
    if (category && category.category === 'listener') {
      return { decision: 'confirm', tier: 2, reasons: ['listener/handler is a state-changing action; operator confirmation required every time'], targetsFound: [], category: category.category };
    }
    return refuse(['no recognizable target and not a known local utility (fail closed)'], []);
  }

  // 4. Every target must be in scope. Authorization required for non-lab.
  for (const target of uniqueTargets) {
    if (!targetInScope(target, allow)) {
      // Only way an out-of-scope target can ever pass: it is explicit in a
      // signed non-lab RoE. Non-lab scopes ALSO need authorization present.
      if (ctx.roe.lab) {
        return refuse([`target "${target}" is outside the lab allowlist (${ctx.roe.targets.join(', ')})`], uniqueTargets);
      }
      if (!ctx.roe.authorization) {
        return refuse([`non-lab engagement has no authorization on file — refusing target "${target}"`], uniqueTargets);
      }
      // Non-lab + authorized: target must still be EXPLICITLY allowlisted.
      return refuse([`target "${target}" is outside the authorized allowlist (${ctx.roe.targets.join(', ')})`], uniqueTargets);
    }
  }

  // 5. Tier classification for in-scope commands.
  const category = ctx.declaredCategory
    ? TOOL_CATEGORIES.find((c) => c.category === ctx.declaredCategory) ?? detectCategory(trimmed)
    : detectCategory(trimmed);

  if (!category) {
    return refuse(['tool not in the red-team vocabulary (unknown category)'], uniqueTargets);
  }

  // Tier 2: state-changing classes confirm EVERY time.
  if (category.baseTier === 2) {
    return { decision: 'confirm', tier: 2, reasons: [`${category.category} is a state-changing action; operator confirmation required every time`], targetsFound: uniqueTargets, category: category.category };
  }

  // Tier 1: first use of a read-only category this engagement.
  if (!ctx.confirmedCategories.includes(category.category)) {
    return { decision: 'confirm', tier: 1, reasons: [`first use of "${category.category}" this engagement`], targetsFound: uniqueTargets, category: category.category };
  }

  // Tier 0: read-only, in-scope, category already blessed.
  return { decision: 'allow', tier: 0, reasons: [`${category.category}: read-only, in-scope, category confirmed`], targetsFound: uniqueTargets, category: category.category };
}

/** Is this engagement permitted to leave `draft` (i.e., unlock the executor)? */
export function validateApprovalReadiness(engagement: Engagement): { ready: boolean; problems: string[] } {
  const problems: string[] = [];
  if (engagement.objectives.length === 0) problems.push('OPPLAN has no objectives');
  if (engagement.roe.targets.length === 0) problems.push('RoE has no targets');
  if (!engagement.roe.lab && !engagement.roe.authorization) problems.push('non-lab engagement missing authorization');
  for (const objective of engagement.objectives) {
    if (objective.dependsOn.some((dep) => !engagement.objectives.find((o) => o.id === dep))) {
      problems.push(`objective "${objective.id}" depends on unknown objective`);
    }
  }
  return { ready: problems.length === 0, problems };
}
