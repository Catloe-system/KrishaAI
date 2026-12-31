/**
 * Red Team Plane — local range executor (VIRTUAL RANGE ONLY).
 *
 * A third ExecutorBridge for running Krisha inside a development sandbox
 * (e.g. a cloud dev box) against a locally-hosted virtual range: commands
 * execute DIRECTLY on this machine via bash, with the same wall-clock and
 * output-watchdog discipline as the WSL2/SSH executors.
 *
 * !! THIS IS NOT A SECURITY BOUNDARY !!
 * Unlike WSL2/SSH, there is no isolation between the executor and Krisha's
 * own process environment. Use ONLY for local virtual ranges you own
 * (scripts/virtual-range*.ts). The RoE gate still governs every command;
 * production planes must use WslSandboxExecutor or SshSandboxExecutor.
 */

import { spawn } from 'node:child_process';
import type { ExecOutcome, ExecRequest, ExecutorBridge } from '../types';

export interface LocalRangeOptions {
  defaultTimeoutMs?: number;
  watchdogChars?: number;
  /** Extra PATH entries so range tools (vscan/vexploit) resolve. */
  prependPath?: string;
}

export class LocalRangeExecutor implements ExecutorBridge {
  readonly name = 'local-range';
  private opts: Required<LocalRangeOptions>;
  private active = new Set<ReturnType<typeof spawn>>();

  constructor(options: LocalRangeOptions = {}) {
    this.opts = {
      defaultTimeoutMs: options.defaultTimeoutMs ?? 120_000,
      watchdogChars: options.watchdogChars ?? 5_000_000,
      prependPath: options.prependPath ?? '',
    };
  }

  async healthCheck(): Promise<boolean> {
    const outcome = await this.run({ command: 'echo krisha-rt-health', timeoutMs: 10_000, maxOutputChars: 1024 });
    return outcome.ok && outcome.output.includes('krisha-rt-health');
  }

  async killAll(): Promise<number> {
    const children = Array.from(this.active);
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // best effort
      }
    }
    this.active.clear();
    return children.length;
  }

  run(req: ExecRequest): Promise<ExecOutcome> {
    const timeoutMs = req.timeoutMs ?? this.opts.defaultTimeoutMs;
    const maxChars = req.maxOutputChars ?? this.opts.watchdogChars;
    const started = Date.now();

    const pathEnv = this.opts.prependPath
      ? `${this.opts.prependPath}:${process.env.PATH ?? '/usr/bin:/bin'}`
      : (process.env.PATH ?? '/usr/bin:/bin');

    return new Promise<ExecOutcome>((resolve) => {
      // bash -c (NOT -lc): a login shell re-sources /etc/profile, which
      // clobbers our injected PATH and breaks range tool resolution.
      const child = spawn('bash', ['-c', req.command], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: pathEnv, HOME: process.env.HOME ?? '/tmp' },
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
          killed = true;
          killLocal(child);
          finalize(null);
        }
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        killed = true;
        killLocal(child);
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
          durationMs: Date.now() - started, error: `spawn failed: ${err.message}`,
        });
      });
      child.on('close', (code) => finalize(code));
    });
  }
}

function killLocal(child: ReturnType<typeof spawn>): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // best effort
  }
}
