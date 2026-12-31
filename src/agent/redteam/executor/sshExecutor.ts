/**
 * Red Team Plane — SSH sandbox executor (Phase 3 groundwork, blueprint §9.2 Plan B).
 *
 * The insurance policy for the WSL2 routing gotcha: identical contract to
 * WslSandboxExecutor, but commands run on a remote Kali VM over SSH.
 * Swapping transports is a plane-config change, not a rewrite:
 *
 *   executor: new SshSandboxExecutor({ host: '192.168.56.30', user: 'kali', keyPath: '~/.ssh/kali_lab' })
 *
 * Design notes:
 *  - Uses the OS ssh CLIENT from the Windows host (OpenSSH ships with
 *    Win10 1809+; `windowsHide: true` keeps it invisible).
 *  - BatchMode + accept-new host keys: the lab VM's key is trusted on
 *    first connection, and a missing key never hangs the plane.
 *  - Remote wall-clock: the command is wrapped in `timeout <s>` on the
 *    remote side so a hung command dies even if the local ssh survives.
 *  - killAll kills the LOCAL ssh processes (the remote `timeout` wrapper
 *    is the remote-side cleanup). Same active-set tracking as WSL.
 *  - NO credentials flow through the channel: the Gemini key stays on the
 *    Windows side, same two-plane rule as WSL2 (blueprint §9.1).
 */

import { spawn } from 'node:child_process';
import type { ExecOutcome, ExecRequest, ExecutorBridge } from '../types';

export interface SshSandboxOptions {
  host: string;
  port?: number;
  user?: string;
  /** Path to a private key authorized on the sandbox VM. */
  keyPath?: string;
  /** Wall-clock kill per command, ms (default 120_000). */
  defaultTimeoutMs?: number;
  /** Output cap before watchdog kill (default 5_000_000 chars). */
  watchdogChars?: number;
  /** Override the ssh binary (tests). */
  bin?: string;
}

const DEFAULT_TIMEOUT = 120_000;
const WATCHDOG = 5_000_000;

/** POSIX single-quote shell quoting for the remote side. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class SshSandboxExecutor implements ExecutorBridge {
  readonly name = 'ssh-kali';
  private opts: Required<Omit<SshSandboxOptions, 'keyPath'>> & { keyPath?: string };
  private active = new Set<ReturnType<typeof spawn>>();

  constructor(options: SshSandboxOptions) {
    if (!options.host) throw new Error('SshSandboxExecutor requires a host');
    this.opts = {
      host: options.host,
      port: options.port ?? 22,
      user: options.user ?? 'root',
      keyPath: options.keyPath,
      defaultTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_TIMEOUT,
      watchdogChars: options.watchdogChars ?? WATCHDOG,
      bin: options.bin ?? (process.platform === 'win32' ? 'ssh.exe' : 'ssh'),
    };
  }

  private baseArgs(): string[] {
    const args = [
      '-p', String(this.opts.port),
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=8',
      '-o', 'LogLevel=ERROR',
    ];
    if (this.opts.keyPath) args.push('-i', this.opts.keyPath);
    args.push(`${this.opts.user}@${this.opts.host}`);
    return args;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const outcome = await this.run({ command: 'echo krisha-rt-health', timeoutMs: 15_000, maxOutputChars: 1024 });
      return outcome.ok && outcome.output.includes('krisha-rt-health');
    } catch {
      return false;
    }
  }

  async killAll(): Promise<number> {
    const children = Array.from(this.active);
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // best effort — remote `timeout` wrapper is the real cleanup
      }
    }
    this.active.clear();
    return children.length;
  }

  run(req: ExecRequest): Promise<ExecOutcome> {
    const timeoutMs = req.timeoutMs ?? this.opts.defaultTimeoutMs;
    const maxChars = req.maxOutputChars ?? this.opts.watchdogChars;
    const started = Date.now();

    // Remote-side wall-clock: `timeout` kills the command even if the
    // ssh connection itself outlives the budget.
    const remoteLine = `timeout ${Math.ceil(timeoutMs / 1000)}s bash -lc ${shellQuote(req.command)}`;
    const args = [...this.baseArgs(), remoteLine];

    return new Promise<ExecOutcome>((resolve) => {
      const child = spawn(this.opts.bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Nothing of Krisha's environment flows into the sandbox.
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
          error: timedOut
            ? `wall-clock timeout after ${timeoutMs}ms (remote \`timeout\` wrapper enforced)`
            : killed
              ? 'output watchdog tripped'
              : undefined,
        });
      };

      child.on('error', (err) => {
        clearTimeout(timer);
        settled = true;
        resolve({
          ok: false, exitCode: null, output,
          truncated: false, killedByWatchdog: false, timedOut: false,
          durationMs: Date.now() - started,
          error: `ssh spawn failed: ${err.message}`,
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
