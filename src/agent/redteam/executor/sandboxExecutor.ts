/**
 * Red Team Plane — WSL2 sandbox executor (Red Team Phase 1 activation).
 *
 * The real hands. Commands run inside the Kali WSL2 distro via
 * `wsl.exe -d <distro> -- bash -lc '<cmd>'` with:
 *   - wall-clock timeout (default 120s) → kill tree
 *   - output watchdog (5M chars, blueprint §9.3) → kill, keep partial
 *   - NO credentials ever passed into the environment (blueprint §9.1)
 *
 * STATUS: compiles and is structurally complete, but is exercised only on
 * the operator's Windows machine (Phase 1 real-machine check
 * `scripts/phase-redteam-1.check.ts`). All Phase 0 tests use MockExecutor.
 *
 * THE WALL is enforced one layer up (roeGate absolute blocks: /mnt/c,
 * wsl.exe, .env, API keys are refused in code before reaching here) —
 * this file treats itself as running inside hostile territory.
 */

import { spawn } from 'node:child_process';
import type { ExecOutcome, ExecRequest, ExecutorBridge } from '../types';

export interface WslSandboxOptions {
  /** WSL distro name (default 'kali-linux'). */
  distro?: string;
  /** Wall-clock kill per command, ms (default 120_000). */
  defaultTimeoutMs?: number;
  /** Output cap before watchdog kill (default 5_000_000 chars). */
  watchdogChars?: number;
  /** Override the launcher binary for tests on non-Windows hosts. */
  launcher?: { bin: string; baseArgs: string[] };
}

const DEFAULTS: Required<Omit<WslSandboxOptions, 'launcher'>> = {
  distro: 'kali-linux',
  defaultTimeoutMs: 120_000,
  watchdogChars: 5_000_000,
};

export class WslSandboxExecutor implements ExecutorBridge {
  readonly name = 'wsl2-kali';
  private opts: Required<Omit<WslSandboxOptions, 'launcher'>> & { launcher: { bin: string; baseArgs: string[] } };
  /** In-flight children, tracked for emergency stop (killAll). */
  private active = new Set<ReturnType<typeof spawn>>();

  constructor(options: WslSandboxOptions = {}) {
    const isWindows = process.platform === 'win32';
    this.opts = {
      ...DEFAULTS,
      ...options,
      launcher:
        options.launcher ??
        (isWindows
          ? { bin: 'wsl.exe', baseArgs: ['-d', options.distro ?? DEFAULTS.distro, '--'] }
          : { bin: 'wsl', baseArgs: ['-d', options.distro ?? DEFAULTS.distro, '--'] }),
    };
  }

  /** Emergency stop: SIGKILL every in-flight command, return how many died. */
  async killAll(): Promise<number> {
    const children = Array.from(this.active);
    for (const child of children) killTree(child);
    this.active.clear();
    return children.length;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const outcome = await this.run({ command: 'echo krisha-rt-health', timeoutMs: 10_000, maxOutputChars: 1024 });
      return outcome.ok && outcome.output.includes('krisha-rt-health');
    } catch {
      return false;
    }
  }

  run(req: ExecRequest): Promise<ExecOutcome> {
    const timeoutMs = req.timeoutMs ?? this.opts.defaultTimeoutMs;
    const maxChars = req.maxOutputChars ?? this.opts.watchdogChars;
    const started = Date.now();

    // Command is passed as a single argv element to bash -lc — no shell
    // interpolation on the Windows side (the target shell interprets it).
    const args = [...this.opts.launcher.baseArgs, 'bash', '-lc', req.command];

    return new Promise<ExecOutcome>((resolve) => {
      const child = spawn(this.opts.launcher.bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Deliberately minimal env — nothing flows into the sandbox.
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      this.active.add(child);
      const forget = (): void => {
        this.active.delete(child);
      };
      child.on('close', forget);
      child.on('error', forget);

      let output = '';
      let killed = false;
      let timedOut = false;

      const append = (chunk: Buffer): void => {
        if (killed) return;
        output += chunk.toString('utf8');
        if (output.length > maxChars) {
          killed = true; // watchdog (blueprint §9.3)
          killTree(child);
          finalize(null);
        }
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        killed = true;
        killTree(child);
        finalize(null);
      }, timeoutMs);

      let settled = false;
      const finalize = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: !killed && code === 0,
          exitCode: code,
          output,
          truncated: output.length > maxChars,
          killedByWatchdog: killed && !timedOut,
          timedOut,
          durationMs: Date.now() - started,
          error: timedOut ? `wall-clock timeout after ${timeoutMs}ms` : killed ? 'output watchdog tripped' : undefined,
        });
      };

      child.on('error', (err) => {
        clearTimeout(timer);
        settled = true;
        resolve({
          ok: false, exitCode: null, output,
          truncated: false, killedByWatchdog: false, timedOut: false,
          durationMs: Date.now() - started, error: `sandbox spawn failed: ${err.message}`,
        });
      });
      child.on('close', (code) => finalize(code));
    });
  }
}

function killTree(child: ReturnType<typeof spawn>): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      // taskkill /T takes the whole tree; the spawned wsl.exe relays to the
      // distro's init, and bash -lc children die with the session.
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // best effort — the timeout/watchdog path already treats this as a kill
  }
}
