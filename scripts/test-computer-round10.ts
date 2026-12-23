/**
 * Round-10 adversarial concurrency suite — one authoritative lifecycle decision per generation.
 * Usage: npx tsx scripts/test-computer-round10.ts
 *
 * Deterministic fake processes with controllable deferred promises; no real desktop actions.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellUncertainError,
  PowerShellUnavailableError,
  PowerShellWorker,
  type ProcessIdentity,
  type TreeKillContext,
} from '../src/server/powershellWorker';

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  try {
    await fn();
    passed++;
    console.log('  ok  ', name);
  } catch (e: any) {
    console.log('  FAIL', name, '\n      ', e?.stack || e?.message || e);
    process.exitCode = 1;
  }
};
const tick = () => new Promise((r) => setImmediate(r));
const submitted = async () => { await tick(); await tick(); };
const settle = () => new Promise<void>((r) => setImmediate(r));
const waitFor = async (pred: () => boolean, limit = 120) => {
  for (let i = 0; i < limit; i++) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 1));
  }
  return false;
};

interface FakeProc {
  proc: any;
  writes: string[];
  pid: number;
  token: string;
  killed: boolean;
  emitExit: () => void;
  emitStdinError: (s: string) => void;
  emitStdout: (s: string) => void;
  emitError: (s: string) => void;
}

function makeSpawn(opts: { emitsExitOnKill?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    const n = procs.length + 1;
    const rec: FakeProc = {
      proc, writes: [], pid: 21000 + n, token: `FILETIME_${21000 + n}`, killed: false,
      emitExit: () => proc.emit('exit', 1),
      emitStdinError: (s: string) => stdin.emit('error', new Error(s)),
      emitStdout: (s: string) => stdout.emit('data', Buffer.from(s)),
      emitError: (s: string) => proc.emit('error', new Error(s)),
    };
    stdin.write = (c: string) => { rec.writes.push(c); return true; };
    proc.stdin = stdin; proc.stdout = stdout; proc.stderr = stderr;
    proc.pid = rec.pid; proc.killed = false;
    proc.kill = () => {
      rec.killed = true; proc.killed = true;
      if (opts.emitsExitOnKill) setImmediate(() => proc.emit('exit', 1));
      return true;
    };
    procs.push(rec);
    return proc;
  };
  return { spawn, procs };
}

function exactIdentity(procs: FakeProc[], override?: (pid: number, call: number) => ProcessIdentity | null) {
  let calls = 0;
  return (pid: number): ProcessIdentity | null => {
    calls++;
    if (override) return override(pid, calls);
    const rec = procs.find((p) => p.pid === pid);
    return rec ? { pid, creationToken: rec.token } : null;
  };
}

const def = <T>(g: { promise: Promise<T> }) => g;

console.log('R10 — adversarial lifecycle interleavings');

await check('1. Concurrent onProcessError and shutdown join one decision', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 2) return g.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls.push(ctx); return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('pipe error'); // onProcessError -> live_child authorization pending
  const shutdownPromise = worker.shutdown();
  await settle();
  release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls.length, 1, 'exactly one tree-kill attempt');
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].treeKillAttempted, true);
  assert.equal(worker.getTreeKillVerifiedCount(), 1);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('2. onProcessError followed by real exit while termination pending', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let hookStarted = false;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async (ctx) => {
      treeCalls.push(ctx);
      hookStarted = true;
      await g;
      return { ok: true, exitCode: 0 };
    },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('pipe error'); // live_child hook pending
  await waitFor(() => hookStarted);
  procs[0].emitExit(); // real exit while termination pending
  const shutdownPromise = worker.shutdown();
  release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls.length, 1, 'exactly one tree-kill attempt');
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(report.toolLevelOk, true);
});

await check('3. Exit arriving during shutdown reconciliation', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 3) return g.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => {
      treeCalls.push(ctx);
      return ctx.childExitVerified ? { ok: true, exitCode: 0 } : { ok: false, error: 'transient' };
    },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  assert.equal(treeCalls.length, 1, 'initial live-child attempt only');
  const replacement = worker.run('NEXT', 1000).then(() => null, (e) => e);
  await waitFor(() => identityCalls >= 3);
  const shutdownPromise = worker.shutdown();
  procs[0].emitExit(); // exit arrives during shutdown reconciliation
  release();
  const [replacementErr, report] = await Promise.all([replacement, shutdownPromise]);
  assert.ok(replacementErr instanceof PowerShellUnavailableError);
  assert.equal(treeCalls.length, 2, 'initial + one bounded reconciliation');
  const execs = treeCalls.filter((c) => c.childExitVerified);
  assert.equal(execs.length, 1, 'reconciliation executed exactly once');
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(report.toolLevelOk, true);
});

await check('4. Error, exit and shutdown in the same asynchronous window', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 2) return g.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls.push(ctx); return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('error in window');
  procs[0].emitExit();
  const shutdownPromise = worker.shutdown();
  release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls.length, 1, 'exactly one tree-kill attempt');
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('5. Failed authorization followed by reconciliation executes hook once', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      // capture ok (call 1); live_child recheck unavailable (call 2); reconciliation recovers (call 3+)
      if (identityCalls === 2) return null;
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls.push(ctx); return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.treeVerified, false);
    return true;
  });
  // reconciliation unblocks the generation exactly once; no duplicate hook execution
  const pNext = worker.run('NEXT', 1000);
  await submitted();
  const idNext = procs[1]?.writes[0]?.match(/REQDONE (\d+)/)?.[1];
  if (idNext) procs[1].emitStdout(`OK\nREQDONE ${idNext}\n`);
  const out = await pNext.then(() => 'resolved', () => 'rejected');
  const report = await worker.shutdown();
  const executed = treeCalls.filter((c) => c.childExitVerified);
  assert.equal(executed.length, 1, 'reconciliation executed exactly once after failed authorization');
  assert.equal(report.generations[0].treeKillToolSucceeded, true);
  assert.equal(worker.getTreeKillFailureCount(), 1, 'failed live-child authorization counted once');
  assert.equal(worker.getTreeKillVerifiedCount(), 1);
  assert.equal(out, 'resolved');
});

await check('6. Multiple concurrent shutdown calls share one report and one tree kill', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let hookStarted = false;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async () => { treeCalls.push({} as TreeKillContext); hookStarted = true; await g; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  const s1 = worker.shutdown();
  const s2 = worker.shutdown();
  const s3 = worker.shutdown();
  await waitFor(() => hookStarted);
  release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const [r1, r2, r3] = await Promise.all([s1, s2, s3]);
  assert.equal(r1, r2, 'shared shutdown result');
  assert.equal(r1, r3, 'shared shutdown result');
  assert.equal(treeCalls.length, 1, 'exactly one tree-kill attempt');
});

await check('7. Late lifecycle events after finalization never re-open the decision', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: (ctx) => { treeCalls.push(ctx); return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitStdout('X\nREQDONE ' + p_id(procs[0]) + '\n');
  void p;
  await settle();
  const report0 = await worker.shutdown();
  const before = report0.generations.length;
  // late events after finalization
  procs[0].emitExit();
  procs[0].emitExit();
  procs[0].emitError('late error');
  await settle();
  const report1 = await worker.shutdown();
  assert.equal(report1, report0, 'finalized shutdown result unchanged');
  assert.equal(before, report1.generations.length);
  assert.equal(treeCalls.length, 1, 'no re-kill from late events');
  assert.equal(worker.getExitVerifiedCount(), 1, 'exit counted once');
});

function p_id(rec: FakeProc): string {
  return '0';
}

await check('8. Promise rejection and timeout boundaries never leave unresolved lifecycle', async () => {
  const { spawn, procs } = makeSpawn();
  const never = new Promise<void>(() => {});
  let hookCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: () => { hookCalls++; return never; },
    treeKillTimeoutMs: 30,
  });
  const p = worker.run('CLICK', 20, undefined, 20);
  const t0 = Date.now();
  await assert.rejects(() => p, PowerShellUncertainError);
  assert.ok(Date.now() - t0 < 3000, 'bounded');
  const report = await worker.shutdown();
  assert.equal(hookCalls, 1, 'one hook invocation despite timeout');
  assert.equal(report.generations[0].treeKillToolSucceeded, false);
  await settle();
  assert.equal(worker.getTreeKillFailureCount(), 1);
});

await check('9/10. Exactly one authoritative report and one tree-kill attempt per generation', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 2) return g.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls.push(ctx); return { ok: true, exitCode: 0 }; },
    maxReconciliationAttempts: 3,
  });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  procs[0].emitError('err');
  procs[0].emitStdinError('EPIPE');
  const shutdownPromise = worker.shutdown();
  await settle();
  release();
  await assert.rejects(() => p1, PowerShellUncertainError);
  const report = await shutdownPromise;
  const gens = report.generations.filter((g2) => g2.generation === 1);
  assert.equal(gens.length, 1, 'exactly one report entry per generation');
  assert.equal(treeCalls.length, 1, 'exactly one tree-kill attempt per generation');
  assert.equal(worker.getTreeKillVerifiedCount() + worker.getTreeKillFailureCount(), 1);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('11. Late exit queued during reconciliation cannot initiate a second decision', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 3) return g.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls.push(ctx); return ctx.childExitVerified ? { ok: true, exitCode: 0 } : { ok: false, error: 'transient' }; },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  assert.equal(treeCalls.length, 1);
  const replacement = worker.run('NEXT', 1000).then(() => null, (e) => e);
  await waitFor(() => identityCalls >= 3);
  const shutdownPromise = worker.shutdown();
  // Multiple late exit/error observations while reconciliation is gated.
  procs[0].emitExit();
  procs[0].emitError('late error');
  procs[0].emitExit();
  release();
  const [replacementErr, report] = await Promise.all([replacement, shutdownPromise]);
  assert.ok(replacementErr instanceof PowerShellUnavailableError);
  assert.equal(treeCalls.length, 2, 'initial attempt + exactly one reconciliation');
  assert.equal(report.generations.filter((x) => x.generation === 1).length, 1);
  assert.equal(worker.getExitVerifiedCount(), 1, 'exit counted once despite duplicate events');
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
});

await check('12. Shutdown joins queued lifecycle work without deadlock', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: () => void;
  const g = new Promise<void>((r) => { release = r; });
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async (ctx) => { treeCalls.push(ctx); await g; return { ok: true, exitCode: 0 }; },
    treeKillTimeoutMs: 1500,
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  const shutdownPromise = worker.shutdown();
  // Queue several exit/error observations and shutdowns while hook is pending.
  procs[0].emitError('error during shutdown');
  procs[0].emitExit();
  const otherShutdowns = [worker.shutdown(), worker.shutdown()];
  setTimeout(() => release(), 25);
  const [report, r2, r3] = await Promise.all([shutdownPromise, ...otherShutdowns]);
  await assert.rejects(() => p, PowerShellUncertainError);
  assert.equal(r2, report);
  assert.equal(r3, report);
  assert.equal(treeCalls.length, 1, 'exactly one tree-kill attempt');
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].childExitVerified, true);
});

console.log('R10 — Windows identity verification contract (code-level + deterministic simulation)');

await check('13. identity helper wiring: verify 300ms bound, capture CIM parent+FILETIME, no per-query CIM read', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(src, /const identityHelper = createIdentityHelper\(\{ serverPid: process\.pid \}\);/, 'one persistent helper instance');
  assert.match(src, /identityCapture: \(pid\) => identityHelper\.capture\(pid\),/, 'spawn-time capture via helper');
  assert.match(src, /identityProvider: \(pid\) => identityHelper\.verify\(pid\),/, 'termination-time verify via helper');
  assert.match(src, /await identityHelper\.shutdown\(\);/, 'clean helper shutdown');
  assert.ok(src.indexOf('const IDENTITY_READ_MAX_ATTEMPTS') === -1, 'old per-query identity read constants removed');
  const helperSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/identityHelper.ts'), 'utf8');
  assert.match(helperSrc, /DEFAULT_VERIFY_TIMEOUT_MS = 300/, 'termination-time verify has hard 300ms bound');
  assert.match(helperSrc, /DEFAULT_CAPTURE_TIMEOUT_MS = 1_100/, 'spawn-time capture bounded');
  assert.match(helperSrc, /DEFAULT_STARTUP_TIMEOUT_MS = 1_200/, 'helper startup bounded');
  assert.match(helperSrc, /Get-CimInstance Win32_Process -Filter/, 'spawn-time documented CIM parent+FILETIME query');
  assert.match(helperSrc, /ParentProcessId -eq \$serverPid/, 'parent PID must equal server PID');
  assert.match(helperSrc, /\[System\.Diagnostics\.Process\]::GetProcessById/, 'kernel creation-time source');
  assert.match(helperSrc, /StartTime\.ToFileTimeUtc\(\)/, 'exact kernel FILETIME');
  assert.match(helperSrc, /Number\(m\[2\]\) !== serverPid/, 'capture payload parent PID exact check');
  assert.match(helperSrc, /creationToken: m\[1\]/, 'capture token is exact FILETIME');
  const workerSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/powershellWorker.ts'), 'utf8');
  assert.match(workerSrc, /sameProcessIdentity/, 'exact identity equality required for termination');
});

await check('14. Reused PID with different creation token cannot authorize another generation', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  // Simulate OS PID reuse: gen2 inherits gen1's PID but has a different creation token.
  let calls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid) => {
      calls++;
      // calls 1-2: original generation capture + live-child check; call 3+: PID reused
      return { pid, creationToken: calls <= 2 ? procs[0].token : 'REUSED_PID_NEW_FILETIME' };
    },
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true, exitCode: 0 } : { ok: false, error: 'transient' }; },
  });
  await assert.rejects(() => worker.run('FIRST', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('SECOND', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(treeCalls, 1, 'only the exact original identity authorized the initial kill; reused PID refused reconciliation');
  assert.equal(report.ok, false);
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
});

console.log(`\nRound-10 results: ${passed} passed`);
