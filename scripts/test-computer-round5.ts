/**
 * Round-5 regression suite — process lifecycle and uncertainty lock.
 * Usage: npx tsx scripts/test-computer-round5.ts
 *
 * Deterministic: fake PowerShell processes and fake drivers only.
 * No real desktop automation, no real taskkill.exe, no real PowerShell child.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellUncertainError,
  PowerShellUnavailableError,
  PowerShellWorker,
} from '../src/server/powershellWorker';
import { runGoal } from '../src/agent/computerUseGoal/goalRunner';
import {
  UncertainExecutionError,
  type ActionPolicy,
  type Clock,
  type ComputerDriver,
  type Decider,
  type Decision,
} from '../src/agent/computerUseGoal/computerUseTypes';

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
const submitted = async () => {
  await tick();
  await tick();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const clock: Clock = { now: () => Date.now(), sleep: async () => {} };

interface FakeProc {
  proc: any;
  writes: string[];
  killed: boolean;
  pid: number;
  emitStdout: (s: string) => void;
  emitExit: () => void;
  emitStdinError: (s: string) => void;
  emitsExitOnKill: boolean;
}

function makeSpawn(opts: { emitsExitOnKill?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    const rec: FakeProc = {
      proc,
      writes: [],
      killed: false,
      pid: 5000 + procs.length + 1,
      emitsExitOnKill: opts.emitsExitOnKill ?? false,
      emitStdout: (s) => stdout.emit('data', Buffer.from(s)),
      emitExit: () => proc.emit('exit', 1),
      emitStdinError: (s) => stdin.emit('error', new Error(s)),
    };
    stdin.write = (chunk: string) => {
      rec.writes.push(chunk);
      return true;
    };
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.pid = rec.pid;
    if (typeof proc.pid === 'number' && proc.pid > 0) registerFakeIdentity(proc.pid);
    proc.killed = false;
    proc.kill = () => {
      rec.killed = true;
      proc.killed = true;
      if (rec.emitsExitOnKill) setImmediate(() => proc.emit('exit', 1));
      return true;
    };
    procs.push(rec);
    return proc;
  };
  return { spawn, procs };
}

console.log('Round-5 N-4 — awaited, verified process-tree termination');

await check('R5-N4: taskkill success is awaited BEFORE parent kill and reported honestly', async () => {
  const order: string[] = [];
  const { spawn, procs } = makeSpawn();
  let releaseTree!: () => void;
  const treeGate = new Promise<void>((r) => {
    releaseTree = r;
  });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    killTree: async ({ pid }) => {
      assert.equal(pid, procs[0].proc.pid, 'tree kill receives the exact child pid');
      order.push('tree-start');
      await treeGate;
      order.push('tree-done');
      return { ok: true, exitCode: 0 };
    },
  });

  const p = worker.run('CLICK 1 2', 40);
  const settled = p.then(
    () => null,
    (e) => e
  );
  await submitted();
  // Override the parent kill to record ordering and emit a real exit event.
  procs[0].proc.kill = () => {
    order.push('parent-kill');
    procs[0].killed = true;
    procs[0].proc.killed = true;
    procs[0].emitExit();
    return true;
  };
  await sleep(80); // timeout fired; tree kill is pending
  assert.deepEqual(order, ['tree-start'], 'parent is NOT killed while the tree kill is pending');
  assert.equal(procs[0].killed, false);
  releaseTree();
  const err = await settled;
  assert.deepEqual(order, ['tree-start', 'tree-done', 'parent-kill'], 'tree kill completes before parent kill');
  assert.ok(err instanceof PowerShellUncertainError);
  assert.equal(err.exitVerified, true);
  assert.equal(err.treeVerified, true);
  assert.equal(err.fullyTerminated, true);
  assert.match(err.message, /direct child exit confirmed by exit event/);
  assert.match(err.message, /process-tree kill tool succeeded/);
  assert.equal(worker.getTreeKillVerifiedCount(), 1);
  assert.equal(worker.getTreeKillFailureCount(), 0);
  assert.equal(worker.getSubmittedCount(), 1, 'no replay');
});

await check('R5-N4: taskkill failure (exit code + error) is surfaced honestly', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    killTree: async () => ({ ok: false, exitCode: 128, error: 'ERROR: The process not found.' }),
  });
  const p = worker.run('CLICK', 40);
  const settled = p.then(
    () => null,
    (e) => e
  );
  await submitted();
  const err = await settled;
  assert.ok(err instanceof PowerShellUncertainError);
  assert.equal(err.exitVerified, true, 'parent exit event observed');
  assert.equal(err.treeVerified, false, 'tree kill failed');
  assert.equal(err.fullyTerminated, false);
  assert.match(err.message, /direct child exit confirmed by exit event/);
  assert.match(err.message, /process-tree kill tool not attempted or not confirmed/);
  assert.match(err.message, /128/);
  assert.equal(worker.getTreeKillFailureCount(), 1);
  // Parent exited but the tree is unverified -> replacement refused, nothing replayed.
  await assert.rejects(
    () => worker.run('NEXT', 200),
    (e: any) => e instanceof PowerShellGenerationUnconfirmedError && e.blockedGeneration === 1
  );
  assert.equal(procs.length, 1, 'no overlapping generation started');
  assert.equal(procs[0].writes.length, 1, 'script submitted once, never replayed');
});

await check('R5-N4: taskkill timeout is bounded; parent still killed; tree unverified', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const never = new Promise<void>(() => {});
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, killTree: () => never, treeKillTimeoutMs: 40 });
  const t0 = Date.now();
  const p = worker.run('CLICK', 30);
  const settled = p.then(
    () => null,
    (e) => e
  );
  await submitted();
  const err = await settled;
  const elapsed = Date.now() - t0;
  assert.ok(err instanceof PowerShellUncertainError);
  assert.equal(err.exitVerified, true, 'direct child exit verified after tree timeout');
  assert.equal(err.treeVerified, false);
  assert.equal(err.fullyTerminated, false);
  assert.match(err.message, /tree kill timed out after 40ms/);
  assert.ok(elapsed < 1500, `termination stayed bounded (${elapsed}ms)`);
  assert.equal(procs[0].proc.killed, true, 'parent killed after the tree-kill bound');
  assert.equal(worker.getTreeKillFailureCount(), 1);
  await assert.rejects(() => worker.run('NEXT', 100), PowerShellGenerationUnconfirmedError);
});

await check('R5-N4: parent exit alone never verifies the process tree', async () => {
  const { spawn } = makeSpawn({ emitsExitOnKill: true });
  let treeCalls = 0;
  let identityCheckedCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    killTree: async ({ pid, identity }) => {
      treeCalls++;
      if (identity && identity.pid === pid && identity.creationToken === `FILETIME_${pid}`) identityCheckedCalls++;
      return { ok: false, error: `access denied (pid ${pid})` };
    },
  });
  const p = worker.run('CLICK', 30);
  const settled = p.then(
    () => null,
    (e) => e
  );
  await submitted();
  const err = await settled;
  assert.ok(err instanceof PowerShellUncertainError);
  assert.equal(err.exitVerified, true);
  assert.equal(err.treeVerified, false, 'no tree claim from parent exit only');
  assert.equal(err.fullyTerminated, false);
  const report = await worker.shutdown();
  assert.equal(report.ok, false, 'shutdown does not claim full termination');
  const g = report.generations.find((x) => x.generation === 1);
  assert.ok(g, 'generation 1 reported');
  assert.equal(g!.childExitVerified, true);
  assert.equal(treeCalls, 2, 'one authoritative live-child decision + one bounded exact-identity reconciliation');
  assert.equal(identityCheckedCalls, treeCalls, 'P1-2: every tree kill was authorized by exact OS identity');
  assert.equal(g!.treeKillAttempted, true, 'initial live-child tree-kill attempt recorded');
  assert.equal(g!.treeKillVerified, false);
  assert.equal(g!.fullyTerminated, false);
  assert.equal(g!.verificationLevel, 'unconfirmed');
  assert.equal(/process-tree kill tool succeeded/.test(g!.detail ?? ''), false);
});

await check('R5-N4: replacement refused while old generation unconfirmed after stdin failure', async () => {
  const { spawn, procs } = makeSpawn(); // kill emits NO exit event
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, killTree: () => ({ ok: true, exitCode: 0 }) });
  const p1 = worker.run('FIRST', 1000);
  const settled = p1.then(
    () => null,
    (e) => e
  );
  await submitted();
  procs[0].emitStdinError('EPIPE');
  const err = await settled;
  assert.ok(err instanceof PowerShellUncertainError);
  assert.equal(err.exitVerified, false, 'no child exit event');
  assert.equal(err.treeVerified, true, 'tree kill reported success');
  assert.equal(err.fullyTerminated, false, 'child exit unconfirmed -> not fully terminated');
  assert.equal(worker.getGeneration(), 1);
  await assert.rejects(
    () => worker.run('SECOND', 500),
    (e: any) => {
      assert.ok(e instanceof PowerShellGenerationUnconfirmedError);
      assert.equal(e.blockedGeneration, 1);
      return true;
    }
  );
  assert.equal(procs.length, 1, 'no overlapping generation');
  assert.equal(procs[0].writes.length, 1, 'no replay');
  // A late real exit event completes the confirmation (tree was already verified).
  procs[0].emitExit();
  const p3 = worker.run('THIRD', 1000);
  await submitted();
  assert.equal(procs.length, 2, 'late exit + verified tree kill unblocks one replacement');
  const id3 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`OK3\nREQDONE ${id3}\n`);
  assert.equal(await p3, 'OK3');
  procs[1].proc.kill = () => { procs[1].killed = true; procs[1].proc.killed = true; procs[1].emitExit(); return true; };
  const report = await worker.shutdown();
  assert.equal(report.toolLevelOk, true, 'child exit + tree-kill tool succeeded for all generations');
  assert.equal(report.ok, false, 'descendant termination remains unverified without an explicit verifier');
  assert.equal(report.generations.length, 2);
  assert.equal(report.generations[0].fullyTerminated, true, 'report updated when late exit arrived');
  assert.equal(worker.getSubmittedCount(), 2, 'no replay');
});

await check('R5-N4: concurrent requests during termination are serialized, never overlapping', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let releaseTree!: () => void;
  const gate = new Promise<void>((r) => {
    releaseTree = r;
  });
  let treeCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    killTree: async () => {
      treeCalls++;
      await gate;
      return { ok: true, exitCode: 0 };
    },
  });
  const p1 = worker.run('FIRST', 40); // times out -> tree kill pending
  const settled1 = p1.then(
    () => null,
    (e) => e
  );
  await submitted();
  const p2 = worker.run('SECOND', 1000); // queued behind request 1
  await sleep(80);
  assert.equal(treeCalls, 1);
  assert.equal(procs.length, 1, 'second request did not spawn while termination pending');
  assert.equal(procs[0].writes.length, 1, 'second script not submitted yet');
  releaseTree();
  const err1 = await settled1;
  assert.ok(err1 instanceof PowerShellUncertainError);
  await submitted();
  assert.equal(procs.length, 2, 'second request starts only after confirmed termination');
  const id2 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`SECOND_OK\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'SECOND_OK');
  assert.equal(treeCalls, 1, 'only the timed-out generation was tree-killed');
});

await check('R5-N4: concurrent shutdown shares in-flight termination, is bounded, and blocks new work', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  let releaseTree!: () => void;
  const gate = new Promise<void>((r) => {
    releaseTree = r;
  });
  let treeCalls = 0;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    killTree: async () => {
      treeCalls++;
      await gate;
      return { ok: true, exitCode: 0 };
    },
  });
  const p1 = worker.run('FIRST', 40);
  const settled1 = p1.then(
    () => null,
    (e) => e
  );
  await submitted();
  await sleep(70); // timeout fired; tree kill is in flight
  const shutdownPromise = worker.shutdown();
  await sleep(10);
  assert.equal(treeCalls, 1, 'concurrent termination shares one tree-kill attempt');
  releaseTree();
  const report = await shutdownPromise;
  const err1 = await settled1;
  assert.ok(err1 instanceof PowerShellUncertainError);
  assert.equal(report.toolLevelOk, true, 'tool-level verification confirmed');
  assert.equal(report.ok, false, 'descendant exit not proven');
  assert.equal(report.generations.length, 1);
  assert.equal(procs.length, 1, 'no replacement spawned during shutdown');
  await assert.rejects(
    () => worker.run('LATE', 100),
    (e: any) => e instanceof PowerShellUnavailableError && /shutting down/i.test(e.message)
  );
  assert.equal(procs.length, 1, 'late request never spawned a process');
});

await check('R5-N4: shutdown covers multiple generations and reports each one', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const treePids: Array<number | undefined> = [];
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider, 
    spawn,
    killTree: ({ pid }) => {
      treePids.push(pid);
      return { ok: true, exitCode: 0 };
    },
  });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  procs[0].emitStdinError('EPIPE');
  await assert.rejects(() => p1, PowerShellUncertainError); // gen 1 fully terminated
  const p2 = worker.run('SECOND', 1000);
  await submitted();
  assert.equal(procs.length, 2, 'generation 2 spawned after generation 1 verified');
  const id2 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`OK2\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'OK2');
  const report = await worker.shutdown();
  assert.equal(report.toolLevelOk, true, 'tool-level verification confirmed');
  assert.equal(report.ok, false, 'descendant exit not proven');
  assert.deepEqual(report.generations.map((g) => g.generation), [1, 2]);
  assert.ok(report.generations.every((g) => g.fullyTerminated && g.treeKillToolSucceeded && g.childExitVerified && g.descendantTerminationVerified === false));
  assert.deepEqual(treePids, [procs[0].proc.pid, procs[1].proc.pid]);
  assert.equal(worker.getSubmittedCount(), 2, 'no replay');
});

await check('R5-N4: production server awaits taskkill and inspects its exit code and error', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const start = src.indexOf('function killTreeProcess');
  const end = src.indexOf('async function runMouseScript');
  assert.ok(start > 0 && end > start, 'worker construction block found');
  const block = src.slice(start, end);
  assert.match(block, /taskkill\.exe/);
  assert.match(block, /"\/PID"/);
  assert.match(block, /"\/T"/);
  assert.match(block, /"\/F"/);
  assert.match(block, /\(err, _stdout, stderr\)/, 'taskkill result inspected');
  assert.match(block, /exitCode/);
  assert.match(block, /ok: false/);
  assert.equal(/\(\) => undefined/.test(block), false, 'taskkill result is no longer discarded');
  assert.match(src, /mouseWorker\.shutdown\(\)/, 'server shutdown uses the detailed report');
  assert.match(src, /PowerShellGenerationUnconfirmedError/, 'unconfirmed-generation refusal mapped explicitly');
  assert.match(src, /errorKind: "generation_unconfirmed"/);
  assert.match(src, /kind: "powershell_generation_unconfirmed"/, 'refusal is audited');
});

console.log('Round-5 N-1 — uncertainty lock before focus and approval');

function lockDriver(performed: string[]): ComputerDriver {
  const send = { name: 'Send', bounds: { x: 300, y: 400, width: 60, height: 30 } };
  const cancel = { name: 'Cancel', bounds: { x: 100, y: 400, width: 60, height: 30 } };
  const obs = { activeWindow: { title: 'Chat' }, visibleText: 'Send Cancel', elements: [send, cancel] };
  return {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: true, clickText: true },
    async observe() {
      return obs;
    },
    async perform(a) {
      performed.push(a.type === 'focus' ? `focus:${a.title}` : a.type);
      if (a.type === 'click') throw new UncertainExecutionError('uncertain click');
    },
  };
}

await check('R5-N1: window focus is blocked before the lock check after an uncertain outcome', async () => {
  const performed: string[] = [];
  let decisions = 0;
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> {
      decisions++;
      if (decisions === 1) return { kind: 'act', action: { type: 'click', x: 310, y: 410, text: 'Send' } };
      if (decisions === 2) return { kind: 'act', action: { type: 'type', text: 'hello' }, intoWindow: 'Notepad' };
      if (decisions === 3) return { kind: 'act', action: { type: 'wait', ms: 1 } };
      return { kind: 'blocked', reason: 'stop' };
    },
  };
  const r = await runGoal({
    goal: 'g',
    driver: lockDriver(performed),
    decider,
    clock,
    allowedWindows: ['Notepad'],
    limits: { maxSteps: 8, maxPolicyBlocks: 10 },
  });
  assert.deepEqual(performed, ['click'], 'no focus (or any other driver action) after uncertainty');
  assert.ok(
    r.steps.some((s) => s.kind === 'rejected-action' && /uncertain outcome/i.test(s.reason ?? '')),
    'type was refused by the early lock'
  );
  assert.ok(r.steps.some((s) => s.kind === 'action' && s.action?.type === 'wait'), 'wait stayed allowed');
  assert.equal(r.uncertain, true);
});

await check('R5-N1: approval is NOT requested for an action already blocked by the uncertainty lock', async () => {
  const performed: string[] = [];
  let approvals = 0;
  let decisions = 0;
  const policy: ActionPolicy = {
    check: (a) => (a.type === 'click' ? { allow: 'ask', reason: 'confirm click' } : { allow: 'yes' }),
  };
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> {
      decisions++;
      if (decisions === 1) return { kind: 'act', action: { type: 'click', x: 310, y: 410, text: 'Send' } };
      if (decisions === 2) return { kind: 'act', action: { type: 'click', x: 110, y: 410, text: 'Cancel' } };
      return { kind: 'blocked', reason: 'stop' };
    },
  };
  const r = await runGoal({
    goal: 'g',
    driver: lockDriver(performed),
    decider,
    clock,
    policy,
    requestApproval: async () => {
      approvals++;
      return true;
    },
    limits: { maxSteps: 8, maxPolicyBlocks: 10 },
  });
  assert.equal(approvals, 1, 'only the first (pre-uncertainty) action requested approval');
  assert.deepEqual(performed, ['click'], 'the blocked Cancel click never ran');
  assert.ok(
    r.steps.some((s) => s.kind === 'rejected-action' && /uncertain outcome/i.test(s.reason ?? '')),
    'blocked action rejected before any approval prompt'
  );
});

console.log(`\nRound-5 results: ${passed} passed`);
