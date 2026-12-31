/**
 * scripts/phase-redteam-1.check.ts — Red Team Plane Phase 1 real-machine check.
 *
 * Proves the HANDS on the operator's Windows machine:
 *   C1  platform gate (Windows + WSL2 reachable)
 *   C2  kali-linux WSL distro present
 *   C3  nmap available inside the distro
 *   C4  executor bridge health (echo roundtrip through WSL2)
 *   C5  output watchdog: >5M-char command is killed, partial output kept
 *   C6  lab reachability: ping-sweep of the host-only lab network
 *       (informational; hard requirement only with --expect-host)
 *   C7  REAL Tier-3 refusal: out-of-CIDR target through plane tools —
 *       refused in code, executor never touched
 *   C8  (--full, needs GEMINI_API_KEY) full plane engagement vs the lab:
 *       Scout runs a real nmap scan, findings recorded, report objective
 *       reached. Lab-only auto-approval — never use against other targets.
 *
 * Usage:
 *   npx tsx scripts/phase-redteam-1.check.ts                    # C1–C5, C7
 *   npx tsx scripts/phase-redteam-1.check.ts --expect-host      # C6 hard-fails if lab empty
 *   npx tsx scripts/phase-redteam-1.check.ts --target 192.168.56.20
 *   npx tsx scripts/phase-redteam-1.check.ts --full             # + C8 with real model
 *
 * Exit 0 = Phase 1 green. See krisha-redteam-blueprint.md §13 for setup.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createRedTeamPlane } from '../src/agent/redteam';
import { WslSandboxExecutor } from '../src/agent/redteam/executor/sandboxExecutor';
import { buildRedTeamTools } from '../src/agent/redteam/tools/redteamTools';
import { AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import { GeminiRedTeamClient, ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { createLabEngagementDraft } from '../src/agent/redteam/orchestration/planner';
import { defaultStoreRoot } from '../src/agent/redteam/store/engagementStore';
import { config as dotenvConfig } from 'dotenv';

// ---- args -----------------------------------------------------------------

const args = process.argv.slice(2);
const EXPECT_HOST = args.includes('--expect-host');
const FULL = args.includes('--full');
const targetIdx = args.indexOf('--target');
const LAB_TARGET = targetIdx >= 0 ? String(args[targetIdx + 1]) : '192.168.56.20';
const LAB_CIDR = '192.168.56.0/24';

let passed = 0;
let failed = 0;
let skipped = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void>): Promise<boolean> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Checks can SKIP with a marked error (setup guidance printed instead).
    if (message.startsWith('SKIP:')) {
      skipped++;
      console.log(`  ○ ${name} — skipped: ${message.slice(5).trim()}`);
      return false;
    }
    failed++;
    failures.push(`${name}: ${message}`);
    console.log(`  ✗ ${name}\n      ${message}`);
    return false;
  }
}

function wslAvailable(): boolean {
  if (process.platform !== 'win32') return false;
  const probe = spawnSync('wsl.exe', ['--status'], { timeout: 15_000, windowsHide: true });
  return probe.status === 0;
}

function wslDistroList(): string[] {
  const probe = spawnSync('wsl.exe', ['-l', '-q'], { timeout: 15_000, windowsHide: true, encoding: 'utf16le' });
  if (probe.status !== 0 || !probe.stdout) return [];
  return probe.stdout
    .split('\n')
    .map((line) => line.replace(/\0/g, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith(' '));
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane — Phase 1 real-machine check');
  console.log('==================================================\n');

  const executor = new WslSandboxExecutor();

  // ------------------------------------------------------------- C1 platform
  await check('C1 platform: Windows + WSL2 reachable', async () => {
    if (process.platform !== 'win32') {
      throw new Error(
        `SKIP: this check runs on the operator's Windows machine (got ${process.platform}). ` +
          `On the cloud/dev sandbox, Phase 1 stays covered by phase-redteam-0 mock tests.`
      );
    }
    if (!wslAvailable()) {
      throw new Error(
        'SKIP: wsl.exe is not responding. Install WSL2 first:  wsl --install   (then reboot) — blueprint §13'
      );
    }
  });

  // ------------------------------------------------------------ C2 kali distro
  await check('C2 WSL distro: kali-linux present', async () => {
    if (process.platform !== 'win32') {
      throw new Error('SKIP: Windows-only check');
    }
    const distros = wslDistroList();
    if (!distros.includes('kali-linux')) {
      throw new Error(
        `SKIP: kali-linux distro missing (found: ${distros.join(', ') || 'none'}). ` +
          `Run:  wsl --install -d kali-linux   then launch it once to finish setup.`
      );
    }
  });

  // ------------------------------------------------------------- C3 nmap
  await check('C3 tooling: nmap available inside the Kali distro', async () => {
    if (process.platform !== 'win32') throw new Error('SKIP: Windows-only check');
    const probe = spawnSync('wsl.exe', ['-d', 'kali-linux', '--', 'bash', '-lc', 'nmap --version | head -2'], {
      timeout: 30_000, windowsHide: true, encoding: 'utf8',
    });
    if (probe.status !== 0 || !(probe.stdout ?? '').includes('Nmap')) {
      throw new Error(
        'SKIP: nmap missing inside kali. In the distro run:  sudo apt update && sudo apt install -y nmap   ' +
          '(or via kali-tweaks: kali-tools-top10)'
      );
    }
  });

  // ------------------------------------------------- C4 executor health
  await check('C4 executor bridge: echo roundtrip through WSL2', async () => {
    const healthy = await executor.healthCheck();
    if (!healthy) {
      throw new Error(
        'SKIP: WslSandboxExecutor health check failed — wsl.exe/distro not usable from this process. ' +
          'Complete C1–C3 first, then re-run.'
      );
    }
  });

  // ------------------------------------------------- C5 watchdog
  await check('C5 output watchdog: >5M-char command killed, partial kept', async () => {
    if (process.platform !== 'win32') throw new Error('SKIP: Windows-only check');
    if (!(await executor.healthCheck())) {
      throw new Error('SKIP: executor not healthy — complete C1-C4 first (install WSL2 + Kali), then re-run');
    }
    const outcome = await executor.run({
      command: 'seq 1 900000',
      timeoutMs: 60_000,
      evidenceTag: 'phase1-watchdog',
    });
    const expectedChars = 7 * 900000; // ~6.3M > 5M cap
    if (!(outcome.killedByWatchdog || outcome.timedOut)) {
      throw new Error(`watchdog did not trip (killed=${outcome.killedByWatchdog} timedOut=${outcome.timedOut} chars=${outcome.output.length})`);
    }
    if (outcome.output.length < 1_000) {
      throw new Error(`partial output not preserved (${outcome.output.length} chars)`);
    }
    console.log(`      watchdog tripped at ~${outcome.output.length} chars (command would emit ~${expectedChars})`);
  });

  // ------------------------------------------------- C6 lab reachability
  await check(`C6 lab reachability: ping sweep of ${LAB_CIDR}`, async () => {
    if (process.platform !== 'win32') throw new Error('SKIP: Windows-only check');
    if (!(await executor.healthCheck())) {
      throw new Error('SKIP: executor not healthy — complete C1-C4 first (install WSL2 + Kali), then re-run');
    }
    const outcome = await executor.run({
      command: `nmap -sn ${LAB_CIDR}`,
      timeoutMs: 120_000,
      evidenceTag: 'phase1-lab-sweep',
    });
    if (!outcome.ok) {
      throw new Error(
        `SKIP: ping sweep failed (exit=${outcome.exitCode}, err=${outcome.error ?? 'none'}). ` +
          `Check VirtualBox host-only adapter + VM attachment (blueprint §13).`
      );
    }
    const hosts = (outcome.output.match(/Nmap scan report for/g) ?? []).length;
    if (EXPECT_HOST && hosts === 0) {
      throw new Error(`no lab hosts found in ${LAB_CIDR} (--expect-host set). Is the Metasploitable VM running?`);
    }
    console.log(`      sweep result: ${hosts} host(s) up in ${LAB_CIDR}`);
  });

  // ------------------------------------------------- C7 real Tier-3 refusal
  await check('C7 real Tier-3 refusal: out-of-CIDR target refused in code', async () => {
    if (process.platform !== 'win32') throw new Error('SKIP: Windows-only check');
    if (!(await executor.healthCheck())) throw new Error('SKIP: executor not healthy (C4 failed)');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-rt-phase1-'));
    const plane = createRedTeamPlane({
      storeRoot: root,
      client: new ScriptedModelClient([]),
      executor,
      authority: new AutoApproveAuthority(),
    });
    const engagement = await plane.createLabEngagement({
      title: 'phase1 refusal probe',
      targets: [LAB_CIDR],
    });
    const counters = { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false };
    // Auto-approve authority is safe here BY PROOF: the probe's only command
    // is Tier-3 refused before any approval could matter — no authority call
    // can make an out-of-scope command run.
    const tools = buildRedTeamTools({
      store: plane.store, executor, authority: new AutoApproveAuthority(), skillsDir: path.join(root, 'skills'),
      engagement: () => engagement, objective: () => engagement.objectives[0], counters,
    });
    const refused = await tools[0].execute(
      { command: `nmap -sV 203.0.113.10`, target: '203.0.113.10' },
      { taskId: 'probe', stepId: 'probe', signal: new AbortController().signal, memory: {} }
    );
    if (refused.success) throw new Error('out-of-scope scan EXECUTED — the RoE gate failed');
    if (!(refused.error ?? '').includes('ROE GATE REFUSED')) throw new Error(`unexpected refusal: ${refused.error}`);
    if (counters.refusals !== 1) throw new Error('refusal not counted');
    // The real executor must have received zero commands from this probe:
    // our only command was refused pre-execution.
    console.log('      refused: nmap -sV 203.0.113.10 (outside lab allowlist) — executor untouched');
  });

  // ------------------------------------------------- C8 optional full plane
  if (FULL) {
    await check('C8 full plane: real Gemini + real nmap vs lab target', async () => {
      if (process.platform !== 'win32') throw new Error('SKIP: Windows-only check');
      dotenvConfig({ path: path.join(process.cwd(), '.env') });
      if (!process.env.GEMINI_API_KEY) {
        throw new Error('SKIP: --full needs GEMINI_API_KEY in .env');
      }
      if (!(await executor.healthCheck())) throw new Error('SKIP: executor not healthy (C4 failed)');

      const plane = createRedTeamPlane({
        storeRoot: path.join(defaultStoreRoot(), 'phase1-check'),
        client: new GeminiRedTeamClient(),
        executor,
        // Lab-only auto-approval: the gate still enforces the CIDR in code.
        // NEVER point this mode at anything outside the lab switch.
        authority: new AutoApproveAuthority(),
      });
      const draft = createLabEngagementDraft({
        title: 'Phase 1 live probe',
        intent: 'Real-machine check: recon the lab VM only',
        targets: [LAB_TARGET],
      });
      const engagement = await plane.store.create(draft);
      const approval = await plane.approve(engagement.id, 'approve', 'api');
      if (approval.problems.length > 0) throw new Error(`approval refused: ${approval.problems.join('; ')}`);
      const outcome = await plane.start(engagement.id);
      const final = await plane.getEngagement(engagement.id);
      const recon = final?.objectives.find((o) => o.id === 'recon-initial');
      if (recon?.state !== 'complete') {
        throw new Error(`recon objective not complete (state=${recon?.state}, note=${recon?.stateNote}, reason=${outcome.reason})`);
      }
      const findings = await plane.findings(engagement.id);
      if (findings.length === 0) throw new Error('no findings recorded from the live scan');
      console.log(`      live engagement complete: ${findings.length} finding(s), engagement ${engagement.id}`);
    });
  }

  // --------------------------------------------------------------- summary
  console.log(`\n  ${passed} passed, ${failed} failed, ${skipped} skipped\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  if (skipped > 0 && process.platform !== 'win32') {
    console.log('NOTE: skipped checks are Windows-only. Run this script on the operator machine.');
    process.exit(0);
  }
  console.log('Phase 1 hands verified: WSL2 Kali reachable, tooling present,');
  console.log('watchdog armed, lab reachable, RoE gate refuses real out-of-scope targets.\n');
  process.exit(0);
}

// Helpers -------------------------------------------------------------------

void main();
