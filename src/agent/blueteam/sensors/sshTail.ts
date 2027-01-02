/**
 * Blue Team Plane - SSH tail sensor (Phase B1, production transport).
 *
 * Tails log files on a LAB VM over the OS ssh client, mirroring the
 * red plane's SshSandboxExecutor mechanics: BatchMode + accept-new host
 * keys, remote `timeout` wrapper, killAll of local ssh processes, no
 * credentials through the channel.
 *
 * Lab-only enforcement: the target host must pass the SAME allowlist check
 * the red executor uses (targetInScope over the lab CIDR). Blue observes
 * the lab, nothing else - reading a non-lab host is refused at construction.
 *
 * Per poll, two short ssh commands: `stat` (identity + size) then a bounded
 * `tail -c +N | head -c MAX` byte read. Cursor semantics are identical to
 * the local transport because both drive the same TailCore.
 */

import { spawn } from 'node:child_process';

import { buildAllowlist, targetInScope, type TargetAllowlist } from '../../redteam/guardrails/targetAllowlist';
import { TailCore, type FileIdentity, type RemoteFile, type TailCoreOptions, type TailPollResult } from './tail';

export const DEFAULT_LAB_CIDR = '192.168.56.0/24';

export interface SshTailOptions extends TailCoreOptions {
  /** Sensor id used as the event `source` (e.g. 'ssh:vsftpd.log'). */
  id: string;
  host: string;
  port?: number;
  user?: string;
  keyPath?: string;
  /** Absolute path of the remote log file. */
  path: string;
  /** Lab host label carried on events (defaults to the host). */
  target?: string;
  /** Scope override for tests. Default: the lab CIDR only. */
  allowlistTargets?: string[];
  /** Override the ssh binary (tests). */
  bin?: string;
  /** Inject a command runner (tests) - signature mirrors the ssh exec. */
  runner?: SshCommandRunner;
}

/** Runs one remote command, returns raw stdout bytes + exit code. */
export interface SshCommandRunner {
  (command: string, timeoutMs: number): Promise<{ code: number | null; stdout: Buffer; error?: string }>;
}

const POLL_TIMEOUT_MS = 15_000;
const MAX_READ_BYTES = 256 * 1024;

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class SshTailFile implements RemoteFile {
  readonly path: string;
  private readonly runner: SshCommandRunner;

  constructor(path: string, runner: SshCommandRunner) {
    this.path = path;
    this.runner = runner;
  }

  async stat(): Promise<FileIdentity | null> {
    const quoted = shellQuote(this.path);
    const out = await this.runner(`stat -c '%d:%i:%s' -- ${quoted}`, POLL_TIMEOUT_MS);
    if (out.code !== 0) return null;
    const line = out.stdout.toString('utf8').trim();
    const parts = line.split(':');
    if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
    return { dev: parts[0], inode: parts[1], size: Number(parts[2]) };
  }

  async readFrom(offset: number, maxBytes: number): Promise<Buffer> {
    const quoted = shellQuote(this.path);
    const capped = Math.min(maxBytes, MAX_READ_BYTES);
    const out = await this.runner(
      `tail -c +${offset + 1} -- ${quoted} | head -c ${capped}`,
      POLL_TIMEOUT_MS,
    );
    if (out.code !== 0 && out.stdout.length === 0) {
      throw new Error(out.error ?? `remote read failed (exit ${out.code})`);
    }
    return out.stdout;
  }
}

/** Default runner: OS ssh client, same discipline as SshSandboxExecutor. */
export function spawnSshRunner(opts: {
  host: string;
  port: number;
  user: string;
  keyPath?: string;
  bin: string;
  /** Register spawned children here so the sensor's killAll can reach them. */
  registry?: Set<ReturnType<typeof spawn>>;
}): SshCommandRunner {
  return (command, timeoutMs) =>
    new Promise((resolve) => {
      const args = [
        '-p', String(opts.port),
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ConnectTimeout=8',
        '-o', 'LogLevel=ERROR',
      ];
      if (opts.keyPath) args.push('-i', opts.keyPath);
      args.push(`${opts.user}@${opts.host}`, `timeout ${Math.ceil(timeoutMs / 1000)}s sh -c ${shellQuote(command)}`);
      const child = spawn(opts.bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // Nothing of Krisha's environment flows into the target.
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      const active = opts.registry;
      if (active) active.add(child);
      const forget = (): void => { if (active) active.delete(child); };
      child.on('close', forget);
      child.on('error', forget);

      const chunks: Buffer[] = [];
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });

      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* best effort */ }
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout: Buffer.concat(chunks), error: `ssh spawn failed: ${err.message}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(chunks), error: stderr || undefined });
      });
    });
}

export class SshTailSensor {
  readonly id: string;
  readonly host: string;
  readonly target: string;
  readonly core: TailCore;
  private readonly killables: Set<ReturnType<typeof spawn>>;

  constructor(options: SshTailOptions) {
    if (!options.id || !options.host || !options.path) {
      throw new Error('SshTailSensor requires id, host and path');
    }
    // Lab-only, in code, before anything else (same rule as red).
    const allow = buildAllowlist(options.allowlistTargets ?? [DEFAULT_LAB_CIDR]);
    if (!targetInScope(options.host, allow)) {
      throw new Error(
        `SshTailSensor refuses non-lab host '${options.host}' - blue observes `
        + `only ${(options.allowlistTargets ?? [DEFAULT_LAB_CIDR]).join(', ')}`,
      );
    }
    this.id = options.id;
    this.host = options.host;
    this.target = options.target ?? options.host;
    this.killables = new Set();

    const runner = options.runner ?? spawnSshRunner({
      host: options.host,
      port: options.port ?? 22,
      user: options.user ?? 'root',
      keyPath: options.keyPath,
      bin: options.bin ?? (process.platform === 'win32' ? 'ssh.exe' : 'ssh'),
      registry: this.killables,
    });
    this.core = new TailCore(new SshTailFile(options.path, runner), options);
  }

  poll(): Promise<TailPollResult> {
    return this.core.poll();
  }

  /** Kill any in-flight local ssh processes (remote `timeout` cleans up). */
  killAll(): number {
    const n = this.killables.size;
    for (const child of this.killables) {
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
    }
    this.killables.clear();
    return n;
  }
}
