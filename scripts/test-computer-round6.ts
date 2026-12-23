/**
 * Round-6 regression suite — F1..F4 worker lifecycle and honest reporting.
 * Usage: npx tsx scripts/test-computer-round6.ts
 *
 * Updated for Round-7 exact OS process identity (no PID-only or ±time tolerance),
 * centralized killTree authorization, and structured descendant evidence.
 * Deterministic fake processes/hooks; no real desktop or PowerShell actions.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import { EventEmitter } from 'node:events';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellUncertainError,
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

interface FakeProc {
  proc: any;
  writes: string[];
  pid: number;
  token: string;
  killed: boolean;
  emitExit: () => void;
  emitStdinError: (msg: string) => void;
  emitStdout: (s: string) => void;
  emitError: (msg: string) => void;
}

function makeSpawn(opts: { emitsExitOnKill?: boolean; noPid?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    const n = procs.length + 1;
    const rec: FakeProc = {
      proc, writes: [], pid: opts.noPid ? 0 : 7000 + n, token: `FILETIME_${7000 + n}`, killed: false,
      emitExit: () => proc.emit('exit', 1),
      emitStdinError: (msg: string) => stdin.emit('error', new Error(msg)),
      emitStdout: (s: string) => stdout.emit('data', Buffer.from(s)),
      emitError: (msg: string) => proc.emit('error', new Error(msg)),
    };
    stdin.write = (chunk: string) => { rec.writes.push(chunk); return true; };
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.pid = rec.pid || undefined;
    if (typeof proc.pid === 'number' && proc.pid > 0) registerFakeIdentity(proc.pid);
    proc.killed = false;
    proc.kill = () => {
      rec.killed = true;
      proc.killed = true;
      if (opts.emitsExitOnKill) setImmediate(() => proc.emit('exit', 1));
      return true;
    };
    procs.push(rec);
    return proc;
  };
  return { spawn, procs };
}

/** Stable OS identity provider backed by the fake child's FILETIME token. */
function identityOf(procs: FakeProc[], reuseToken?: string) {
  return (pid: number): ProcessIdentity | null => {
    const rec = procs.find((p) => p.pid === pid);
    if (!rec) return null;
    return { pid, creationToken: reuseToken ?? rec.token };
  };
}

console.log('F1 — recoverable, exact-identity tree-kill reconciliation');

await check('F1: transient tree-kill failure + exact-identity reconciliation unblocks safely (no replay)', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  let reconcileCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: (ctx: TreeKillContext) => {
      if (ctx.childExitVerified) reconcileCalls++;
      else treeCalls++;
      return ctx.childExitVerified ? { ok: true, exitCode: 0 } : { ok: false, exitCode: 128, error: 'transient taskkill error' };
    },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.exitVerified, true);
    assert.equal(e.treeVerified, false, 'initial tree-kill tool failed');
    return true;
  });
  const p2 = worker.run('NEXT', 1000);
  await submitted();
  assert.equal(treeCalls, 1, 'no duplicate initial tree kill');
  assert.equal(reconcileCalls, 1, 'one bounded exact-identity reconciliation');
  assert.equal(procs.length, 2, 'new generation spawned only after reconciliation');
  const id2 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`RECOVERED\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'RECOVERED');
  assert.equal(worker.getSubmittedCount(), 2, 'no script replay');
  assert.equal(procs[0].writes.length, 1, 'first script submitted once');
});

await check('F1: persistent tree-kill failure keeps explicit unconfirmed state and refuses replacement', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: () => ({ ok: false, exitCode: 5, error: 'access denied' }),
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 200), PowerShellGenerationUnconfirmedError);
  assert.equal(procs.length, 1, 'no overlapping generation');
  assert.equal(procs[0].writes.length, 1, 'no replay');
  const report = await worker.shutdown();
  assert.equal(report.ok, false);
  assert.equal(report.generations[0].verificationLevel, 'unconfirmed');
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(report.generations[0].treeKillToolSucceeded, false);
});

await check('F1: bounded reconciliation attempts stop at max', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let calls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: (ctx) => { if (ctx.childExitVerified) calls++; return { ok: false, error: 'still failing' }; },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  await assert.rejects(() => worker.run('NEXT2', 100), PowerShellGenerationUnconfirmedError);
  assert.equal(calls, 2, 'bounded to maxReconciliationAttempts');
});

await check('F1: PID reuse (different creation token) refuses tree-kill retry', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  let identityCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    // First call captures original identity while child is alive; subsequent
    // lookup sees a DIFFERENT process (PID reuse) and must fail closed.
    identityProvider: (pid) => {
      identityCalls++;
      return { pid, creationToken: identityCalls <= 2 ? 'FILETIME_ORIGINAL' : 'FILETIME_REUSED_OTHER_PROCESS' };
    },
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  assert.equal(treeCalls, 1, 'initial live-child kill only');
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  assert.equal(treeCalls, 1, 'PID reuse refused reconciliation tree kill');
  assert.equal(procs.length, 1, 'no unsafe replacement');
});

console.log('F2 — accurate process-tree verification semantics');

await check('F2: taskkill exit 0 + child exit never sets descendantTerminationVerified', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, identityProvider: identityOf(procs), killTree: () => ({ ok: true, exitCode: 0 }) });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), (e: any) => {
    assert.equal(e.exitVerified, true);
    assert.equal(e.treeVerified, true);
    assert.equal(e.fullyTerminated, true, 'legacy alias only');
    assert.match(e.message, /descendant termination NOT proven/);
    return true;
  });
  const report = await worker.shutdown();
  assert.equal(report.toolLevelOk, true);
  assert.equal(report.ok, false, 'descendant termination not proven');
  assert.equal(report.generations[0].verificationLevel, 'child_exit_and_tree_tool');
  assert.equal(report.generations[0].descendantTerminationVerified, false);
});

await check('P2-4/F2: structured descendant evidence raises shutdown.ok; boolean truthy rejected', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let mode: 'strict' | 'boolean' = 'strict';
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
    verifyDescendants: ({ pid, generation, identity }) =>
      mode === 'boolean'
        ? true as any
        : { verified: true, evidence: 'no descendant PIDs in WMI snapshot', pid, generation, identity },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  const strict = await worker.shutdown();
  assert.equal(strict.ok, true, 'structured matching evidence accepted');
  assert.equal(strict.generations[0].verificationLevel, 'descendants_verified');

  mode = 'boolean';
  const w2 = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
    verifyDescendants: (() => true) as any,
  });
  await assert.rejects(() => w2.run('CLICK', 20, undefined, 20), PowerShellUncertainError);
  const weak = await w2.shutdown();
  assert.equal(weak.ok, false, 'arbitrary truthy boolean rejected');
});

console.log('F3/F4 — complete shutdown accounting');

await check('F3: natural child exit appears in shutdown report with unknown tree status', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, identityProvider: identityOf(procs), killTree: () => ({ ok: true, exitCode: 0 }) });
  const p = worker.run('CLEAN', 1000);
  await submitted();
  const id = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`OK\nREQDONE ${id}\n`);
  assert.equal(await p, 'OK');
  procs[0].emitExit();
  const report = await worker.shutdown();
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].verificationLevel, 'natural_exit_tree_unknown');
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(report.generations[0].treeKillAttempted, false);
  assert.equal(report.generations[0].descendantTerminationVerified, false);
  assert.equal(report.ok, false);
});

await check('F4: spawn-failed generation does not poison shutdown.ok', async () => {
  // Spawn fails asynchronously with NO OS PID before stdin submission.
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    stdin.write = () => true;
    proc.stdin = stdin; proc.stdout = stdout; proc.stderr = stderr;
    proc.pid = undefined; proc.killed = false;
    proc.kill = () => { proc.killed = true; return true; };
    queueMicrotask(() => proc.emit('error', new Error('ENOENT powershell.exe')));
    return proc;
  };
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, spawn, killTree: () => ({ ok: false }) });
  await assert.rejects(() => worker.run('CLICK', 1000), (e: any) => e.code === 'backend_unavailable');
  assert.equal(worker.getSubmittedCount(), 0, 'nothing submitted');
  const report = await worker.shutdown();
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].verificationLevel, 'spawn_failed');
  assert.equal(report.generations[0].processNonexistenceVerified, true);
  assert.equal(report.generations[0].descendantTerminationVerified, false, 'P2-1: nonexistence is NOT descendant verification');
  assert.equal(report.ok, true);
});

console.log('F1 — concurrency and ordering invariants');

await check('F1/F2: concurrent shutdown shares termination without duplicates', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: async () => { treeCalls++; await gate; return { ok: false, error: 'transient' }; },
    maxReconciliationAttempts: 0,
  });
  const p1 = worker.run('CLICK', 300, undefined, 20);
  await submitted();
  const s1 = worker.shutdown();
  const s2 = worker.shutdown();
  release();
  await assert.rejects(() => p1, PowerShellUncertainError);
  const [r1, r2] = await Promise.all([s1, s2]);
  assert.equal(treeCalls, 1, 'one shared tree-kill attempt');
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  await assert.rejects(() => worker.run('LATE', 100), (e: any) => /shutting down/i.test(e.message));
});

await check('F1: tree-kill timeout stays bounded and honest', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    identityProvider: identityOf(procs),
    killTree: () => new Promise(() => {}),
    treeKillTimeoutMs: 30,
    maxReconciliationAttempts: 0,
  });
  const t0 = Date.now();
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  assert.ok(Date.now() - t0 < 500, 'bounded termination');
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(report.generations[0].treeKillToolSucceeded, false);
  assert.match(report.generations[0].detail ?? '', /timed out/);
});

console.log(`\nRound-6 results: ${passed} passed`);
