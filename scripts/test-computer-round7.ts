/**
 * Round-7 regression suite — P1-1..P1-3, P2-1..P2-4, P3-1..P3-4.
 * Usage: npx tsx scripts/test-computer-round7.ts
 *
 * Deterministic fake processes/hooks; no real desktop or PowerShell actions.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import { EventEmitter } from 'node:events';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellUnavailableError,
  PowerShellUncertainError,
  PowerShellWorker,
  type DescendantVerificationResult,
  type ProcessIdentity,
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

function makeSpawn(opts: { emitsExitOnKill?: boolean; noPid?: boolean; throwSync?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    if (opts.throwSync) throw new Error('ENOENT synchronous spawn failure');
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    const n = procs.length + 1;
    const rec: FakeProc = {
      proc, writes: [], pid: opts.noPid ? 0 : 9000 + n, token: `TOKEN_${9000 + n}`, killed: false,
      emitExit: () => proc.emit('exit', 1),
      emitStdinError: (s: string) => stdin.emit('error', new Error(s)),
      emitStdout: (s: string) => stdout.emit('data', Buffer.from(s)),
      emitError: (s: string) => proc.emit('error', new Error(s)),
    };
    stdin.write = (c: string) => { rec.writes.push(c); return true; };
    proc.stdin = stdin; proc.stdout = stdout; proc.stderr = stderr;
    proc.pid = rec.pid || undefined;
    if (typeof proc.pid === 'number' && proc.pid > 0) registerFakeIdentity(proc.pid);
    proc.killed = false;
    proc.kill = () => {
      rec.killed = true; proc.killed = true;
      if (opts.emitsExitOnKill) setImmediate(() => proc.emit('exit', 1));
      return true;
    };
    procs.push(rec);
    return proc;
  };
  (spawn as any).__procs = procs;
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

console.log('P1-1 — exact OS identity verification (no PID-only or time tolerance)');

await check('1. Original PID disappears before reconciliation -> fail closed, no tree kill', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs, (pid, call) => call <= 2 ? { pid, creationToken: 'ORIG' } : null),
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  assert.equal(treeCalls, 1, 'reconciliation refused before killTree because PID no longer exists');
  assert.equal(procs.length, 1);
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
});

await check('2. PID reused by a different creation token -> fail closed', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs, (pid, call) => ({
      pid,
      creationToken: call <= 2 ? 'ORIG_FILETIME' : 'REUSED_FILETIME',
    })),
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  assert.equal(treeCalls, 1, 'reused PID never authorized a tree kill');
});

await check('3. Identity verification unavailable -> reconciliation and shutdown fail closed', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    identityProvider: undefined, // P2-1: no identity provider => no tree kill ever authorized
    spawn,
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(treeCalls, 0, 'no identity-unchecked killTree ever authorized');
  assert.equal(report.ok, false);
  assert.equal(report.generations[0].treeKillToolSucceeded, false);
});

console.log('P1-2 — centralized authorization on shutdown');

await check('4. Shutdown cannot bypass identity verification', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
    maxReconciliationAttempts: 0,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  const report = await worker.shutdown();
  assert.equal(treeCalls, 1, 'shutdown reuses the single authoritative decision; no duplicate tree kill');
  assert.equal(report.generations[0].verificationLevel, 'unconfirmed');
  assert.equal(report.generations[0].treeKillToolSucceeded, false);
  assert.equal(report.ok, false);
});

console.log('P1-3 — atomic shutdown admission barrier');

await check('5/7/8. Shutdown during delayed reconciliation blocks replacement generation and script submission', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let releaseIdentity!: () => void;
  let calls = 0;
  const gate = new Promise<void>((r) => { releaseIdentity = r; });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: async (pid) => {
      calls++;
      if (calls > 2) await gate; // delay ONLY reconciliation identity verification
      const rec = procs.find((p) => p.pid === pid);
      return rec ? { pid, creationToken: rec.token } : null;
    },
    killTree: (ctx) => (ctx.childExitVerified ? { ok: false, error: 'persistent' } : { ok: false, error: 'transient' }),
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  // Queued replacement waits on delayed reconciliation.
  const pNext = worker.run('NEXT', 2000);
  const nextSettled = pNext.then(() => null, (e) => e);
  await tick();
  const shutdownPromise = worker.shutdown();
  releaseIdentity();
  const err = await nextSettled;
  const report = await shutdownPromise;
  assert.ok(err instanceof PowerShellUnavailableError, 'no replacement submitted after shutdown began');
  assert.match(err.message, /shutting down|unconfirmed/i);
  assert.equal(procs.length, 1, 'no generation created after shutdown admission closed');
  assert.equal(procs[0].writes.length, 1, 'no script replay');
  assert.equal(report.generations.length, 1);
});

await check('6. Concurrent run and shutdown share consistent result without duplicate termination', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 300, undefined, 20);
  await submitted();
  const settled = p.then(() => null, (e) => e);
  const [r1, r2, err] = await Promise.all([worker.shutdown(), worker.shutdown(), settled]);
  assert.ok(err instanceof PowerShellUncertainError);
  assert.equal(r1, r2, 'concurrent shutdown calls share one result object');
  assert.equal(treeCalls, 1, 'one termination attempt');
  await assert.rejects(() => worker.run('LATE', 100), (e: any) => /shutting down/i.test(e.message));
});

console.log('P2-1/P2-2/P2-4 — honest verification levels and evidence contract');

await check('9. No-hook reporting is consistent (child_exit_only_no_tree_hook, toolLevelOk true)', async () => {
  const { spawn } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p = worker.run('CLEAN', 1000);
  await submitted();
  const id = procsOf(spawn).at(-1)!.writes[0].match(/REQDONE (\d+)/)?.[1];
  procsOf(spawn).at(-1)!.emitExit();
  void id;
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await worker.shutdown();
  const g = report.generations[0];
  assert.equal(g.verificationLevel, 'child_exit_only_no_tree_hook');
  assert.equal(g.treeKillToolSucceeded, false);
  assert.equal(report.toolLevelOk, true, 'no-hook generation met child-exit tool level');
  assert.equal(report.ok, false, 'descendant status remains unknown');
});

await check('12. Descendant evidence requires structured match; timeout and late resolution ignored', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let resolveLate!: (r: DescendantVerificationResult) => void;
  const late = new Promise<DescendantVerificationResult>((r) => { resolveLate = r; });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
    verifyDescendants: ({ pid, generation }) =>
      pid === procs[0].pid && generation === 1 ? late : { verified: true, evidence: 'wrong', pid, generation },
    treeKillTimeoutMs: 30,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  const report = await worker.shutdown();
  assert.equal(report.generations[0].descendantTerminationVerified, false, 'timed-out evidence not accepted');
  assert.equal(report.ok, false);
  resolveLate({ verified: true, evidence: 'late', pid: procs[0].pid, generation: 1 });
  await sleep(10);
  assert.equal(report.generations[0].descendantTerminationVerified, false, 'late resolution ignored');
});

console.log('P2-3/P3-2/P3-3/P3-4 — spawn errors, duplicate exits, sync spawn exception');

await check('10. Spawn error with valid PID is NOT classified spawn_failed and stays accounted', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('post-spawn process error');
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await worker.shutdown();
  assert.equal(report.generations.length, 1);
  assert.notEqual(report.generations[0].verificationLevel, 'spawn_failed');
  assert.equal(report.generations[0].processNonexistenceVerified, false);
});

await check('11. Synchronous spawn exception is accounted as spawn_failed without poisoning shutdown', async () => {
  const { spawn } = makeSpawn({ throwSync: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  await assert.rejects(() => worker.run('CLICK', 1000), (e: any) => e.code === 'backend_unavailable');
  const report = await worker.shutdown();
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].verificationLevel, 'spawn_failed');
  assert.equal(report.ok, true, 'failed spawn does not block shutdown');
});

await check('13/14/15. Duplicate exit events, persistent failure, zero script replay', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: () => ({ ok: false, exitCode: 5, error: 'persistent denial' }),
  });
  await assert.rejects(() => worker.run('ONCE', 20, undefined, 20), PowerShellUncertainError);
  procs[0].emitExit();
  procs[0].emitExit();
  await assert.rejects(() => worker.run('SECOND', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(worker.getExitVerifiedCount(), 1, 'duplicate exit events counted once');
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].verificationLevel, 'unconfirmed');
  assert.equal(worker.getSubmittedCount(), 1, 'no replay under persistent uncertainty');
  assert.equal(procs[0].writes.length, 1);
});

function procsOf(_spawn: any) {
  // Helper used by no-hook test to inspect fake processes captured by closure.
  return (_spawn as any).__procs ?? [];
}

console.log(`\nRound-7 results: ${passed} passed`);
