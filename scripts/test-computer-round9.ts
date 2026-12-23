/**
 * Round-9 regression suite — one authoritative termination decision per record.
 * Usage: npx tsx scripts/test-computer-round9.ts
 *
 * Deterministic fake processes/hooks and gates; no real desktop actions,
 * no real PowerShell child, no real taskkill.exe.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellUncertainError,
  PowerShellUnavailableError,
  PowerShellWorker,
  type DescendantVerificationResult,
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
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
};
const waitFor = async (pred: () => boolean, limit = 80) => {
  for (let i = 0; i < limit; i++) {
    if (pred()) return;
    // Yield through the timer phase so real short deadlines (20ms) can fire.
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('deterministic condition was not reached');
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
      proc, writes: [], pid: 11000 + n, token: `FILETIME_${11000 + n}`, killed: false,
      emitExit: () => proc.emit('exit', 1),
      emitStdinError: (s: string) => stdin.emit('error', new Error(s)),
      emitStdout: (s: string) => stdout.emit('data', Buffer.from(s)),
      emitError: (s: string) => proc.emit('error', new Error(s)),
    };
    stdin.write = (chunk: string) => { rec.writes.push(chunk); return true; };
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

console.log('HIGH — one authoritative termination decision per record');

await check('1. Valid-PID error -> real exit during pending shutdown (identity authorization gate)', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let identityCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 2) return g.promise.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls.push(ctx); return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('post-spawn pipe error'); // onProcessError -> live_child authorization
  await waitFor(() => identityCalls >= 2);
  procs[0].emitExit(); // real exit while live_child authorization is pending
  const shutdownPromise = worker.shutdown(); // reconciliation awaits authoritative decision
  g.release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls.length, 1, 'exactly ONE tree termination for this generation');
  assert.equal(treeCalls[0].childExitVerified, true, 'only identity-verified reconciliation ran after real exit');
  assert.equal(treeCalls[0].identity?.creationToken, procs[0].token, 'exact original FILETIME held');
  assert.equal(report.generations.length, 1);
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(report.generations[0].treeKillToolSucceeded, true);
  assert.equal(report.toolLevelOk, true);
  assert.equal(report.ok, false, 'descendant termination remains unproven');
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
  assert.equal(procs.length, 1, 'no replacement generation');
});

await check('2. Valid-PID error -> real exit during pending shutdown (tree hook in flight)', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let hookStarted = false;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async (ctx) => {
      treeCalls++;
      if (ctx.childExitVerified) assert.fail('reconciliation must not independently initiate a second tree kill');
      hookStarted = true;
      await g.promise;
      return { ok: true, exitCode: 0 };
    },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('post-spawn pipe error');
  await waitFor(() => hookStarted);
  procs[0].emitExit();
  const shutdownPromise = worker.shutdown();
  await tick();
  g.release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls, 1, 'live_child decision was shared by shutdown/reconciliation');
  assert.equal(report.toolLevelOk, true);
  assert.equal(report.generations[0].childExitVerified, true);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('3. Both termination modes attempting authorization simultaneously', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let identityCalls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      if (identityCalls === 2) return g.promise.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
    maxReconciliationAttempts: 2,
  });
  const p1 = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('post-spawn pipe error'); // live_child authorization pending
  await waitFor(() => identityCalls >= 2);
  procs[0].emitExit();
  // Concurrent lifecycle paths share the same authority on this record.
  const s1 = worker.shutdown();
  const s2 = worker.shutdown();
  g.release();
  const replacement = worker.run('NEXT', 1000).then(() => null, (e) => e);
  const [r1, r2, replacementErr] = await Promise.all([s1, s2, replacement]);
  await assert.rejects(() => p1, PowerShellUncertainError);
  assert.equal(treeCalls, 1, 'only ONE tree termination across all modes and callers');
  assert.equal(r1, r2, 'concurrent shutdown shares one report');
  assert.ok(replacementErr instanceof PowerShellUnavailableError, 'no work after shutdown admission');
  assert.equal(procs.length, 1, 'no generation started during shutdown');
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
});

await check('4. Duplicate termination requests are deduped', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let hookStarted = false;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async () => {
      treeCalls++;
      hookStarted = true;
      await g.promise;
      return { ok: true, exitCode: 0 };
    },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('error 1');
  procs[0].emitError('error 2');
  procs[0].emitStdinError('EPIPE');
  await waitFor(() => hookStarted);
  const s1 = worker.shutdown();
  const s2 = worker.shutdown();
  await tick();
  g.release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const [r1, r2] = await Promise.all([s1, s2]);
  assert.equal(r1, r2);
  assert.equal(treeCalls, 1, 'one authoritative termination decision');
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('5. Concurrent reconciliation and shutdown on the same record', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let identityCalls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      // call 1 = capture; call 2 = initial live_child check; call 3 = reconciliation
      if (identityCalls === 3) return g.promise.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => {
      treeCalls++;
      return ctx.childExitVerified ? { ok: true, exitCode: 0 } : { ok: false, error: 'transient' };
    },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  assert.equal(treeCalls, 1);
  const replacement = worker.run('NEXT', 1000).then(() => null, (e) => e);
  await waitFor(() => identityCalls >= 3);
  const shutdownPromise = worker.shutdown();
  g.release();
  const [replacementErr, report] = await Promise.all([replacement, shutdownPromise]);
  assert.ok(replacementErr instanceof PowerShellUnavailableError, 'shutdown admission blocked replacement');
  assert.match(replacementErr.message, /shutting down|unconfirmed/i);
  assert.equal(treeCalls, 2, 'one initial live-child decision + one bounded reconciliation');
  assert.equal(report.toolLevelOk, true);
  assert.equal(report.ok, false);
  assert.equal(procs.length, 1, 'no generation created after shutdown');
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
});

console.log('MEDIUM — exact OS identity, bounded capture recovery, persistent failure');

await check('6. Identity capture failure recovers within bounded attempts (no PID-only kill)', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let captureCalls = 0;
  const treeCalls: TreeKillContext[] = [];
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      captureCalls++;
      return captureCalls <= 2 ? null : exactIdentity(procs)(pid);
    },
    maxIdentityCaptureAttempts: 3,
    killTree: (ctx) => { treeCalls.push(ctx); return { ok: true, exitCode: 0 }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.treeVerified, true);
    return true;
  });
  assert.equal(captureCalls, 4, '2 transient capture failures + 1 recovery + 1 exact recheck');
  assert.equal(treeCalls.length, 1);
  assert.equal(treeCalls[0].identity?.creationToken, procs[0].token);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('7. Persistent identity capture failure -> explicitly unconfirmed, zero tree kills', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: () => null,
    maxIdentityCaptureAttempts: 2,
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.treeVerified, false);
    return true;
  });
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(treeCalls, 0, 'no PID-only tree kill ever authorized');
  assert.equal(report.ok, false);
  assert.equal(report.generations[0].verificationLevel, 'unconfirmed');
  assert.match(report.generations[0].detail ?? '', /original process identity was never proven/);
  assert.equal(procs.length, 1);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('8. Reused PID during exact identity recheck refuses tree kill', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let calls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      calls++;
      return { pid, creationToken: calls <= 1 ? procs[0].token : 'REUSED_FILETIME' };
    },
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.treeVerified, false);
    return true;
  });
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
  const report = await worker.shutdown();
  assert.equal(treeCalls, 0, 'reused PID never accepted');
  assert.match(report.generations[0].detail ?? '', /original OS process identity could not be confirmed/);
  assert.equal(report.ok, false);
});

await check('9. server.ts identity helper wiring (createIdentityHelper, capture/verify providers)', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(src, /import \{ createIdentityHelper \} from "\.\/src\/server\/identityHelper";/, 'helper import');
  assert.match(src, /const identityHelper = createIdentityHelper\(\{ serverPid: process\.pid \}\);/, 'one persistent helper instance');
  assert.match(src, /void identityHelper\.ensureReady\(\)\.catch\(/, 'eager bounded helper readiness with handled rejection');
  assert.match(src, /identityCapture: \(pid\) => identityHelper\.capture\(pid\),/, 'spawn-time capture via helper');
  assert.match(src, /identityProvider: \(pid\) => identityHelper\.verify\(pid\),/, 'termination-time verify via helper');
  assert.match(src, /await identityHelper\.shutdown\(\);/, 'clean helper shutdown');
  assert.ok(src.indexOf('const IDENTITY_READ_MAX_ATTEMPTS') === -1, 'old per-query CIM identity read constants removed');
  assert.ok(src.indexOf('function readProcessIdentity(') === -1, 'old readProcessIdentity implementation removed');
  const helperSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/identityHelper.ts'), 'utf8');
  assert.match(helperSrc, /Get-CimInstance Win32_Process -Filter/, 'spawn-time documented CIM parent+FILETIME query');
  assert.match(helperSrc, /ParentProcessId -eq \$serverPid/, 'parent PID must equal server PID');
  assert.match(helperSrc, /\[System\.Diagnostics\.Process\]::GetProcessById/, 'kernel creation-time source');
  assert.match(helperSrc, /StartTime\.ToFileTimeUtc\(\)/, 'exact kernel FILETIME');
  assert.match(helperSrc, /Number\(m\[2\]\) !== serverPid/, 'capture payload parent PID exact check');
  assert.match(helperSrc, /creationToken: m\[1\]/, 'capture token is exact FILETIME');
});

console.log('Shutdown during every relevant asynchronous boundary');

await check('10. Shutdown during identity capture await blocks submission and tree kill', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let calls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      calls++;
      return g.promise.then(() => exactIdentity(procs)(pid));
    },
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await waitFor(() => calls >= 1);
  const shutdownPromise = worker.shutdown();
  g.release();
  await assert.rejects(() => p, (e: any) => e instanceof PowerShellUnavailableError);
  const report = await shutdownPromise;
  await assert.rejects(() => worker.run('LATE', 100), (e: any) => /shutting down/i.test(e.message));
  assert.equal(procs.length, 1, 'no generation after shutdown admission');
  assert.equal(procs[0].writes.length, 0, 'no script submitted');
  assert.equal(worker.getSubmittedCount(), 0);
  assert.equal(treeCalls, 0, 'identity never proven -> no tree kill');
  assert.equal(report.generations.length, 1);
  assert.equal(report.ok, false);
});

await check('11. Shutdown during live-child identity-confirmation await', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let calls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      calls++;
      if (calls === 2) return g.promise.then(() => exactIdentity(procs)(pid));
      return exactIdentity(procs)(pid);
    },
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  const shutdownPromise = worker.shutdown();
  await waitFor(() => calls >= 2);
  g.release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls, 1, 'one authoritative tree kill');
  assert.equal(report.toolLevelOk, true);
  assert.equal(procs.length, 1);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('12. Shutdown during tree-kill hook await', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let hookStarted = false;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async () => { treeCalls++; hookStarted = true; await g.promise; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 1000);
  await submitted();
  const shutdownPromise = worker.shutdown();
  await waitFor(() => hookStarted);
  g.release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls, 1);
  assert.equal(report.toolLevelOk, true);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('13. Shutdown during child-exit verification await stays bounded and honest', async () => {
  const { spawn, procs } = makeSpawn(); // kill emits NO exit event
  const g = gate();
  let hookStarted = false;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: async () => { treeCalls++; hookStarted = true; await g.promise; return { ok: true, exitCode: 0 }; },
  });
  const p = worker.run('CLICK', 20, undefined, 20);
  const t0 = Date.now();
  await submitted();
  await waitFor(() => hookStarted);
  g.release();
  await waitFor(() => procs[0].killed);
  const shutdownPromise = worker.shutdown();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.ok(Date.now() - t0 < 2_000, 'bounded wait for real exit verification');
  assert.equal(treeCalls, 1, 'no duplicate tree kill');
  assert.equal(report.generations[0].childExitVerified, false, 'never claims exit without an exit event');
  assert.equal(report.toolLevelOk, false);
  assert.equal(report.ok, false);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('14. Shutdown during descendant-verification await accepts only matching evidence', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let verifierCalls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: exactIdentity(procs),
    killTree: () => { treeCalls++; return { ok: true, exitCode: 0 }; },
    verifyDescendants: ({ pid, generation, identity }) => {
      verifierCalls++;
      return g.promise.then(() => ({
        verified: true, evidence: 'no descendants in WMI snapshot', pid, generation, identity,
      }) as DescendantVerificationResult);
    },
  });
  const p = worker.run('CLICK', 300, undefined, 20);
  await submitted();
  await waitFor(() => verifierCalls >= 1);
  const shutdownPromise = worker.shutdown();
  g.release();
  await assert.rejects(() => p, PowerShellUncertainError);
  const report = await shutdownPromise;
  assert.equal(treeCalls, 1);
  assert.equal(report.ok, true, 'matching structured evidence bound to exact identity accepted');
  assert.equal(report.generations[0].descendantTerminationVerified, true);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('15. Shutdown during reconciliation identity gate denies reused PID (fail closed)', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const g = gate();
  let identityCalls = 0;
  let treeCalls = 0;
  const worker = new PowerShellWorker({
    spawn,
    identityProvider: (pid: number) => {
      identityCalls++;
      // call 1 = capture; call 2 = initial live_child check; call 3+ = reconciliation
      if (identityCalls === 3) return g.promise.then(() => ({ pid, creationToken: 'REUSED_AFTER_EXIT' }));
      if (identityCalls > 3) return { pid, creationToken: 'REUSED_AFTER_EXIT' };
      return exactIdentity(procs)(pid);
    },
    killTree: (ctx) => { treeCalls++; return ctx.childExitVerified ? { ok: true } : { ok: false, error: 'transient' }; },
    maxReconciliationAttempts: 2,
  });
  await assert.rejects(() => worker.run('CLICK', 300, undefined, 20), PowerShellUncertainError);
  const replacement = worker.run('NEXT', 1000).then(() => null, (e) => e);
  await waitFor(() => identityCalls >= 3);
  const shutdownPromise = worker.shutdown();
  g.release();
  const [replacementErr, report] = await Promise.all([replacement, shutdownPromise]);
  assert.ok(replacementErr instanceof PowerShellUnavailableError);
  assert.equal(treeCalls, 1, 'reused PID never authorized a second tree kill');
  assert.equal(report.ok, false);
  assert.equal(report.generations[0].verificationLevel, 'unconfirmed');
  assert.match(report.generations[0].detail ?? '', /refusing tree kill/);
  assert.equal(procs.length, 1);
  assert.equal(worker.getSubmittedCount(), 1);
});

console.log(`\nRound-9 results: ${passed} passed`);
