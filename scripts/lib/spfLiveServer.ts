/**
 * Live-server harness for the SPF test suites.
 *
 * Spawns a REAL `server.ts` process against an ISOLATED protected store and
 * filesystem roots in os.tmpdir(), on its own loopback port, with its own
 * recovery pipe name. The real user store is never touched.
 *
 * Windows note: child.kill() only kills the tsx/node launcher, not the whole
 * process tree (PowerShell workers etc. can survive). Stop therefore uses
 * `taskkill /F /T /PID` on Windows.
 *
 * Returns:
 *   { status: 'ok', server: { baseUrl, stop, storeDir, port } }
 *   { status: 'skipped', reason }
 *   { status: 'failed', reason, logTail? }
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

export interface StartLiveServerOptions {
  /** Prefix for the isolated temp directory. */
  prefix?: string;
  /** Port to use (default: SPF_TEST_PORT env or 3100). */
  port?: number;
  /** Extra environment overrides for the spawned server. */
  env?: Record<string, string | undefined>;
  /** How long to wait for /api/health to answer (default 60 s). */
  startupTimeoutMs?: number;
}

export type StartedLiveServer =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; logTail?: string }
  | {
      status: 'ok';
      server: {
        baseUrl: string;
        storeDir: string;
        port: number;
        /** Operator session token for the spawned server (sensitive routes). */
        operatorToken: string;
        /** Plain fetch without the automatic operator header (auth tests). */
        rawFetch: typeof fetch;
        stop: () => Promise<void>;
      };
    };

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (free: boolean) => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(free);
    };
    socket.setTimeout(400, () => done(true));
    socket.once('connect', () => done(false));
    socket.once('error', () => done(true));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startLiveServer(options: StartLiveServerOptions = {}): Promise<StartedLiveServer> {
  if (process.env.SPF_SKIP_LIVE === '1') {
    return { status: 'skipped', reason: 'SPF_SKIP_LIVE=1' };
  }
  const envPort = process.env.SPF_TEST_PORT ? Number(process.env.SPF_TEST_PORT) : 3100;
  const port = options.port ?? envPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { status: 'failed', reason: `invalid test port: ${String(port)}` };
  }
  if (!(await portFree(port))) {
    return { status: 'skipped', reason: `test port ${port} is already in use (set SPF_TEST_PORT)` };
  }

  const root = path.resolve(process.cwd());
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) return { status: 'failed', reason: 'tsx CLI not found in node_modules' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? 'spf-live-'));
  const operatorToken = crypto.randomBytes(24).toString('hex');
  const fsRoots = path.join(tmpDir, 'fsroots');
  const storeDir = path.join(tmpDir, 'e5store');
  fs.mkdirSync(fsRoots, { recursive: true });

  const log: string[] = [];
  const child = spawn(process.execPath, [tsxCli, path.join(root, 'server.ts')], {
    cwd: root,
    env: {
      ...process.env,
      ...(options.env ?? {}),
      // Isolation and key blanking are applied last so test overrides cannot
      // escape the temp roots or inject a real model key.
      KRISHA_PORT: String(port),
      KRISHA_BIND: '127.0.0.1',
      KRISHA_SANDBOX_DIR: storeDir,
      KRISHA_FS_ROOTS: fsRoots,
      KRISHA_RECOVERY_PIPE_PATH: `\\\\.\\pipe\\krisha-spf-live-${process.pid}-${Date.now()}`,
      KRISHA_INITIATION_DIR: path.join(tmpDir, 'initiation'),
      KRISHA_OPERATOR_TOKEN: operatorToken,
      GEMINI_API_KEY: '',
      GOOGLE_MAPS_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.on('data', (d: Buffer) => {
    log.push(String(d));
    if (log.length > 200) log.shift();
  });
  child.stderr?.on('data', (d: Buffer) => {
    log.push(String(d));
    if (log.length > 200) log.shift();
  });
  let exited = false;
  let exitCode: number | null = null;
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const timeoutMs = options.startupTimeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  let healthy = false;
  while (Date.now() < deadline && !exited) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { cache: 'no-store' });
      if (res.ok) {
        const body = (await res.json()) as { status?: string };
        if (body?.status === 'ok') {
          healthy = true;
          break;
        }
      }
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }

  // Attach the operator token automatically to same-origin test requests so
  // existing suites exercise the authorized path. Tests that verify rejection
  // use rawFetch (the un-wrapped fetch) or node:http.
  const rawFetch = globalThis.fetch.bind(globalThis);
  const wrappedFetch: typeof globalThis.fetch = (input, init) => {
    try {
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl.startsWith(baseUrl)) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (!headers.has('x-krisha-operator')) headers.set('x-krisha-operator', operatorToken);
        return rawFetch(input, { ...(init ?? {}), headers });
      }
    } catch {
      /* fall through to the raw fetch */
    }
    return rawFetch(input, init);
  };
  globalThis.fetch = wrappedFetch;

  const stop = async (): Promise<void> => {
    if (globalThis.fetch === wrappedFetch) globalThis.fetch = rawFetch;
    try {
      if (process.platform === 'win32' && child.pid) {
        try {
          await promisify(execFile)('taskkill', ['/F', '/T', '/PID', String(child.pid)]);
        } catch {
          try { child.kill(); } catch { /* ignore */ }
        }
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      /* best effort */
    }
    const stopDeadline = Date.now() + 8_000;
    while (!exited && Date.now() < stopDeadline) await sleep(150);
    // Wait until the port is free so the next test can bind it deterministically.
    for (let i = 0; i < 20; i++) {
      if (await portFree(port)) break;
      await sleep(250);
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* temp cleanup best effort */
    }
  };

  if (!healthy) {
    const logTail = log.join('').slice(-4000);
    await stop();
    const reason = exited
      ? `server exited before becoming healthy (code ${exitCode})`
      : `server did not become healthy within ${timeoutMs} ms`;
    return { status: 'failed', reason, logTail };
  }
  return { status: 'ok', server: { baseUrl, storeDir, port, operatorToken, rawFetch, stop } };
}
