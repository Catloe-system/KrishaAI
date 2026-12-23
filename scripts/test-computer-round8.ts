/**
 * Round-8 regression suite — process identity provenance & error lifecycle.
 * Usage: npx tsx scripts/test-computer-round8.ts
 *
 * Deterministic fake processes/hooks; no real desktop actions or taskkill.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellUncertainError,
  PowerShellWorker,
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
      proc, writes: [], pid: 8000 + n, token: `ORIG_FILETIME_${8000 + n}`, killed: false,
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
function ident(procs: FakeProc[], override?: (pid: number, call: number) => ProcessIdentity | null) {
  let calls = 0;
  return (pid: number): ProcessIdentity | null => {
    calls++;
    if (override) return override(pid, calls);
    const rec = procs.find((p) => p.pid === pid);
    return rec ? { pid, creationToken: rec.token } : null;
  };
}

console.log('P1-1 — identity provenance and capture race');

await check('1. Child exits while identity capture is pending -> late identity discarded', async () => {
  const { spawn, procs } = makeSpawn();
  let release!: (id: ProcessIdentity | null) => void;
  const pending = new Promise<ProcessIdentity | null>((r) => { release = r; });
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: () => pending,
    killTree: () => ({ ok: true }),
  });
  const p = worker.run('CLICK', 200);
  await submitted();
  procs[0].emitExit(); // child exits BEFORE identity query resolves and before submission
  await assert.rejects(() => p, (e: any) => e.code === 'backend_unavailable', 'no script submitted => confirmed unavailable, not uncertain');
  release({ pid: procs[0].pid, creationToken: 'LATE_REPLACEMENT_TOKEN' });
  await tick();
  const report = await worker.shutdown();
  assert.equal(report.generations[0].verificationLevel, 'natural_exit_tree_unknown');
  assert.equal(report.generations[0].treeKillToolSucceeded, false, 'late identity never authorized tree kill');
});

await check('2. PID reused before identity query completes -> replacement identity rejected', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let calls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid) => {
      calls++;
      // Capture sees original; subsequent lookup sees reused PID.
      return { pid, creationToken: calls <= 2 ? 'ORIGINAL' : 'REUSED' };
    },
    killTree: (ctx) => (ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }),
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  assert.equal(procs.length, 1, 'reused PID never authorized tree kill or replacement');
});

await check('3. Late identity result cannot mutate retired record', async () => {
  const { spawn, procs } = makeSpawn();
  let release!: (id: ProcessIdentity) => void;
  const pending = new Promise<ProcessIdentity>((r) => { release = r; });
  const worker = new PowerShellWorker({ spawn, identityProvider: () => pending, killTree: () => ({ ok: true }) });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitExit();
  await assert.rejects(() => p, (e: any) => e.code === 'backend_unavailable');
  release({ pid: procs[0].pid, creationToken: 'LATE' });
  await tick();
  const report = await worker.shutdown();
  assert.equal(report.generations[0].verificationLevel, 'natural_exit_tree_unknown');
  assert.equal(report.generations[0].treeKillToolSucceeded, false);
});

await check('4/6. Temporary identity capture failure recovers via bounded retry', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: ident(procs, (_pid, call) => call <= 2 ? null : { pid: _pid, creationToken: 'RECOVERED_TOKEN' }),
    maxIdentityCaptureAttempts: 3,
    killTree: (ctx) => (ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }),
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  const p2 = worker.run('NEXT', 1000);
  await submitted();
  assert.equal(procs.length, 2, 'safe recovery after identity capture succeeded on retry');
  const id2 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`OK_AFTER_RECOVERY\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'OK_AFTER_RECOVERY');
  assert.equal(worker.getSubmittedCount(), 2, 'no replay');
});

await check('5. Persistent identity capture failure -> explicit unconfirmed, no replacement', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: () => null,
    maxIdentityCaptureAttempts: 2,
    killTree: (ctx) => (ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }),
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(report.ok, false);
  assert.equal(report.generations[0].verificationLevel, 'unconfirmed');
  assert.equal(procs.length, 1);
});

console.log('P1-3/P2-1/P2-2 — ChildProcess error lifecycle and identity-bound authorization');

await check('7/8/9. Valid-PID error event is NOT spawn_failed and remains subject to exit verification', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: ident(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('post-spawn pipe error');
  procs[0].emitExit(); // real exit follows error
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await worker.shutdown();
  assert.equal(report.generations.length, 1);
  assert.notEqual(report.generations[0].verificationLevel, 'spawn_failed', 'valid PID is never spawn_failed');
  assert.equal(report.generations[0].childExitVerified, true, 'real exit event verified');
});

await check('9b. Error event while child remains alive stays explicitly unconfirmed', async () => {
  const { spawn, procs } = makeSpawn(); // kill emits NO exit
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: ident(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('pipe error without child exit');
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await worker.shutdown();
  assert.equal(report.generations[0].childExitVerified, false);
  assert.equal(report.ok, false, 'no confirmed exit -> no success claim');
});

await check('10. No identity provider -> zero tree kills', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let kills = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: undefined,
    killTree: () => { kills++; return { ok: true }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  assert.equal(kills, 0, 'PID alone never authorized a tree kill');
});

await check('11. Descendant evidence with mismatched identity is rejected', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: ident(procs),
    killTree: () => ({ ok: true, exitCode: 0 }),
    verifyDescendants: ({ pid, generation }) => ({
      verified: true, evidence: 'mismatched identity', pid, generation,
      identity: { pid, creationToken: 'SOME_OTHER_PROCESS' },
    }),
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  const report = await worker.shutdown();
  assert.equal(report.generations[0].descendantTerminationVerified, false);
  assert.equal(report.ok, false);
});

await check('12. Concurrent identity capture and termination stay deduped', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: ident(procs),
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 300, undefined, 20);
  await submitted();
  const [s1, s2] = await Promise.all([worker.shutdown(), worker.shutdown()]);
  await assert.rejects(() => p, PowerShellUncertainError);
  assert.equal(s1, s2);
  assert.equal(treeCalls, 1, 'single termination attempt');
});

await check('13/14. Shutdown during identity capture blocks new generation and never replays', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let release!: (id: ProcessIdentity | null) => void;
  let calls = 0;
  const pending = new Promise<ProcessIdentity | null>((r) => { release = r; });
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid) => { calls++; return calls <= 1 ? pending : ident(procs)(pid); },
    killTree: () => ({ ok: true, exitCode: 0 }),
  });
  const p1 = worker.run('CLICK', 1000);
  await tick();
  const shutdownPromise = worker.shutdown();
  release({ pid: procs[0].pid, creationToken: procs[0].token });
  await assert.rejects(() => p1, (e: any) => /shutting down/i.test(e.message) || e instanceof PowerShellUncertainError);
  const report = await shutdownPromise;
  await assert.rejects(() => worker.run('LATE', 100), (e: any) => /shutting down/i.test(e.message));
  assert.equal(procs.length, 1, 'no generation after shutdown admission');
  assert.equal(procs[0].writes.length, 0, 'no script submitted after shutdown began');
  assert.equal(report.generations.length, 1);
});

console.log(`\nRound-8 results: ${passed} passed`);
