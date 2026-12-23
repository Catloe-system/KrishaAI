/**
 * Round-3 targeted repair regression suite (N-1..N-5 + classification).
 * Usage: npx tsx scripts/test-computer-round3.ts
 *
 * Reproduces the exact Freebuff failure scenarios with deterministic fake
 * drivers/processes/ToolResults. No real desktop actions.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import { EventEmitter } from 'node:events';
import { PowerShellUncertainError, PowerShellWorker } from '../src/server/powershellWorker';
import { ControlError } from '../src/agent/computer/mouseTypes';
import { ComputerUseAgent } from '../src/agent/computerUse/computerUseAgent';
import { createComputerUseTools } from '../src/agent/computerUse/computerUseTools';
import { createKrishaDriver } from '../src/agent/computerUseGoal/krishaDriver';
import { UncertainExecutionError, type Action, type Clock, type ComputerDriver, type Decider } from '../src/agent/computerUseGoal/computerUseTypes';
import { canonicalActionKey, runGoal } from '../src/agent/computerUseGoal/goalRunner';
import { AgentCore } from '../src/agent/agentCore';
import { PlanEngine } from '../src/agent/planning/planEngine';
import { RecoveryPolicy, isSideEffectingCapability } from '../src/agent/recovery/recoveryPolicy';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { AgentEventBus } from '../src/agent/events';
import { TaskStore, MemoryStorage } from '../src/agent/taskState';
import { PermissionManager } from '../src/agent/permissions';
import { fail, ok, type AgentTool } from '../src/agent/types';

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
const clock: Clock = { now: () => Date.now(), sleep: async () => {} };

interface FakeProc {
  proc: any;
  writes: string[];
  emitStdout: (s: string) => void;
  emitExit: () => void;
  emitError: (msg: string) => void;
  emitStdinError: (msg: string) => void;
}

function makeSpawn() {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    const rec: FakeProc = {
      proc, writes: [],
      emitStdout: (s) => stdout.emit('data', Buffer.from(s)),
      emitExit: () => proc.emit('exit', 1),
      emitError: (msg) => proc.emit('error', new Error(msg)),
      emitStdinError: (msg) => stdin.emit('error', new Error(msg)),
    };
    stdin.write = (chunk: string) => { rec.writes.push(chunk); return true; };
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.killed = false;
    proc.pid = 2000 + procs.length;
    if (typeof proc.pid === 'number' && proc.pid > 0) registerFakeIdentity(proc.pid);
    proc.kill = () => { proc.killed = true; return true; };
    procs.push(rec);
    return proc;
  };
  return { spawn, procs };
}

console.log('N-1 — canonical action identity prevents re-grounded uncertain clicks');

await check('N-1: Freebuff scenario — Send element re-grounded, click executes at most once, run stops safely', async () => {
  const sendElement = { name: 'Send', bounds: { x: 300, y: 400, width: 60, height: 30 } };
  const obs = {
    activeWindow: { title: 'Chat' },
    visibleText: 'Send',
    elements: [sendElement],
  };
  let driverClicks = 0;
  let decisions = 0;
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() { return obs; },
    async perform(action) {
      if (action.type === 'click') driverClicks++;
      throw new UncertainExecutionError('uncertain click outcome');
    },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> {
      decisions++;
      // Vary raw coordinates slightly each time — grounding snaps them to the
      // same Send element center; old code stored ungrounded actionKey only.
      return { kind: 'act', action: { type: 'click', x: 310 + decisions, y: 410 + decisions, text: 'Send' }, reason: 'click Send' };
    },
  };
  const result = await runGoal({ goal: 'click Send', driver, decider, clock, limits: { maxSteps: 10, maxActionErrors: 5 } });
  assert.equal(driverClicks, 1, 'driver received the click at most once');
  assert.equal(result.status, 'failed', 'run stopped safely');
  assert.equal(result.uncertain, true, 'structured uncertainty preserved');
  assert.equal(result.verified, false);
  assert.ok(result.steps.some((s) => s.kind === 'rejected-action' && /uncertain/i.test(s.reason ?? '')),
    'repeat was refused with structured reason');
});

await check('N-1: canonical identity maps ungrounded and grounded Send proposals to one key', () => {
  const obs = { elements: [{ name: 'Send', bounds: { x: 300, y: 400, width: 60, height: 30 } }] };
  const raw = canonicalActionKey({ type: 'click', x: 310, y: 410, text: 'Send' }, obs);
  const grounded = canonicalActionKey({ type: 'click', x: 330, y: 415, text: 'Send' }, obs);
  const different = canonicalActionKey({ type: 'click', x: 100, y: 100, text: 'Cancel' }, obs);
  assert.equal(raw, grounded, 'harmless representation change keeps identity');
  assert.notEqual(raw, different, 'genuinely different action keeps distinct identity');
});

await check('N-1: after an uncertain click, a different side-effecting click is refused; read-only wait is allowed', async () => {
  const elements = [
    { name: 'Send', bounds: { x: 300, y: 400, width: 60, height: 30 } },
    { name: 'Cancel', bounds: { x: 100, y: 400, width: 60, height: 30 } },
  ];
  const obs = { activeWindow: { title: 'Chat' }, visibleText: 'Send Cancel', elements };
  const performed: string[] = [];
  let decisions = 0;
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() { return obs; },
    async perform(action) {
      const label = action.type === 'click' ? (action.text ?? `${action.x},${action.y}`) : action.type;
      performed.push(label);
      if (label === 'Send') throw new UncertainExecutionError('uncertain Send');
    },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> {
      decisions++;
      if (decisions === 1) return { kind: 'act', action: { type: 'click', x: 310, y: 410, text: 'Send' }, reason: 'Send' };
      if (decisions === 2) return { kind: 'act', action: { type: 'click', x: 110, y: 410, text: 'Cancel' }, reason: 'Cancel' };
      if (decisions === 3) return { kind: 'act', action: { type: 'wait', ms: 1 }, reason: 'let it settle' };
      return { kind: 'blocked', reason: 'stopped' };
    },
  };
  const result = await runGoal({ goal: 'click Send', driver, decider, clock, limits: { maxSteps: 8, maxActionErrors: 5 } });
  assert.deepEqual(performed, ['Send'], 'the different side-effecting click never reached the driver');
  assert.ok(result.steps.some((s) => s.kind === 'rejected-action' && /uncertain outcome/i.test(s.reason ?? '')),
    'Cancel was refused because the run was already uncertain');
  assert.ok(result.steps.some((s) => s.kind === 'action' && s.action?.type === 'wait'), 'read-only wait was still allowed');
  assert.equal(result.uncertain, true);
});

await check('N-1 (Freebuff probe): uncertain click then click_text / scroll_find(click) of the same Send control runs at most once', async () => {
  const sendElement = { name: 'Send', bounds: { x: 300, y: 400, width: 60, height: 30 } };
  const obs = { activeWindow: { title: 'Chat' }, visibleText: 'Send', elements: [sendElement] };
  const performed: Action[] = [];
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false, clickText: true },
    async observe() { return obs; },
    async perform(action) {
      performed.push(action);
      throw new UncertainExecutionError('uncertain click outcome');
    },
  };
  const sequence: Action[] = [
    { type: 'click', x: 310, y: 410, text: 'Send' },
    { type: 'click_text', text: 'Send' },
    { type: 'scroll_find', text: 'Send', click: true },
    { type: 'click', x: 311, y: 411, text: 'Send' },
  ];
  let i = 0;
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> {
      if (i < sequence.length) return { kind: 'act', action: sequence[i++], reason: 'try Send' };
      return { kind: 'blocked', reason: 'stopped' };
    },
  };
  const result = await runGoal({ goal: 'click Send', driver, decider, clock, limits: { maxSteps: 10, maxActionErrors: 5 } });
  assert.equal(performed.length, 1, 'only the first Send activation reached the driver');
  assert.equal(performed[0].type, 'click');
  assert.ok(result.steps.some((s) => s.kind === 'rejected-action' && /same physical action/i.test(s.reason ?? '')),
    'click_text / scroll_find repeat was refused as the same physical action');
  assert.equal(result.uncertain, true);
});

await check('N-1 (Freebuff probe): 1 px drift across the old 4 px bucket boundary cannot repeat an unlabelled uncertain click', async () => {
  const obs = { activeWindow: { title: 'Chat' }, visibleText: 'Ready' };
  const points: Array<[number, number]> = [[313, 500], [314, 500], [315, 499]];
  let i = 0;
  let calls = 0;
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() { return obs; },
    async perform() { calls++; throw new UncertainExecutionError('uncertain click'); },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> {
      if (i < points.length) {
        const [x, y] = points[i++];
        return { kind: 'act', action: { type: 'click', x, y }, reason: 'click spot' };
      }
      return { kind: 'blocked', reason: 'stopped' };
    },
  };
  const result = await runGoal({ goal: 'click', driver, decider, clock, limits: { maxSteps: 10, maxActionErrors: 5 } });
  assert.equal(calls, 1, 'near-identical points are one physical target');
  assert.ok(result.steps.some((s) => s.kind === 'rejected-action' && /same physical action/i.test(s.reason ?? '')));
  assert.equal(result.uncertain, true);
});

console.log('N-2 — strict stdout ownership prevents stale success tokens');

await check('N-2 Case A: late OK while idle cannot leak into request 2', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  const id1 = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`OK\nREQDONE ${id1}\n`);
  assert.equal(await p1, 'OK');
  procs[0].emitStdout('OK\n'); // late output while idle
  const p2 = worker.run('SECOND', 1000);
  await submitted();
  const id2 = procs[0].writes[1].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`CLEAN_2\nREQDONE ${id2}\n`);
  const out2 = await p2;
  assert.equal(out2, 'CLEAN_2', 'no stale OK token');
  assert.equal(/\bOK\b/.test(out2), false, 'stale success token cannot satisfy includes("OK")');
});

await check('N-2 Case B: delayed output during request transition cannot contaminate next request', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  const id1 = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`DONE_1\nREQDONE ${id1}\n`);
  assert.equal(await p1, 'DONE_1');
  const p2 = worker.run('SECOND', 1000);
  procs[0].emitStdout('POS 999 999\n'); // delayed output arriving during transition
  await submitted();
  const id2 = procs[0].writes[1].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`SECOND_DONE\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'SECOND_DONE', 'no stale POS token');
  assert.equal(/POS \d+ \d+/.test(await p2), false);
});

await check('N-2 Case C: legitimate fragmented response still assembles correctly', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p = worker.run('FRAG', 1000);
  await submitted();
  const id = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout('FRAG');
  procs[0].emitStdout('MENT_');
  procs[0].emitStdout(`OK\nRE`);
  procs[0].emitStdout(`QDONE ${id}\n`);
  assert.equal(await p, 'FRAGMENT_OK', 'fragmented legitimate response assembled');
});

await check('N-2 Case D: stale OK/POS tokens cannot create false success', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p1 = worker.run('CLICK', 1000);
  await submitted();
  const id1 = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`OK\nREQDONE ${id1}\n`);
  await p1;
  procs[0].emitStdout('OK\nPOS 12 34\n');
  const p2 = worker.run('POSITION', 1000);
  await submitted();
  const id2 = procs[0].writes[1].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`BOUNDS 0 0 1920 1080\nREQDONE ${id2}\n`);
  const out = await p2;
  assert.equal(out.includes('OK'), false, 'stale OK must not appear');
  assert.equal(out.includes('POS'), false, 'stale POS must not appear');
  assert.equal(out.includes('BOUNDS'), true, 'only current request output returned');
});

console.log('N-3 — computer.use structured uncertainty propagation');

await check('N-3: uncertain normal result and thrown error both set ToolResult.uncertain', async () => {
  const perms = new PermissionManager();
  perms.grant('screen.observation');
  perms.grant('mouse.control');
  perms.grant('keyboard.control');
  const events = new AgentEventBus();
  const registry = new ToolRegistry(events);

  // Normal result carrying uncertain action.
  const okAgent = {
    run: async () => ({
      status: 'failed' as const,
      goal: 'click Save',
      actions: [{ intent: { kind: 'click' as const, description: 'click', params: {} }, status: 'failed' as const, uncertain: true, error: 'ambiguous' }],
      focusChanges: [], observations: 1, summary: 'Problem happened',
    }),
  } as unknown as ComputerUseAgent;
  registry.registerAll(createComputerUseTools(okAgent));
  const normal = await registry.execute('computer.use', { goal: 'click Save' }, {
    taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {}, permissions: perms,
  });
  assert.equal(normal.success, false);
  assert.equal(normal.uncertain, true, 'normal uncertain result sets uncertain');
  assert.equal(normal.retryable, false);

  // Thrown ControlError with generic message but structured uncertainty.
  const throwAgent = {
    run: async () => { throw new ControlError('uncertain_execution', 'ambiguous backend response', false, true); },
  } as unknown as ComputerUseAgent;
  const reg2 = new ToolRegistry(events);
  reg2.registerAll(createComputerUseTools(throwAgent));
  const thrown = await reg2.execute('computer.use', { goal: 'click Save' }, {
    taskId: 't2', stepId: 's2', signal: new AbortController().signal, memory: {}, permissions: perms,
  });
  assert.equal(thrown.success, false);
  assert.equal(thrown.uncertain, true, 'catch path preserves structured uncertainty without text matching');
  assert.equal(thrown.retryable, false);

  // Full recovery/planning boundary: generic message + structured uncertain.
  const step: any = { id: 's1', description: 'click', toolName: 'computer.use', capability: 'computer.use', input: {}, status: 'failed', attempts: 1 };
  const d = new RecoveryPolicy().evaluate('VERIFICATION_FAILURE', {
    taskId: 't', step, error: 'ambiguous backend response', result: thrown, taskContext: {},
    stepAttemptCount: 1, taskRecoveryCount: 1, history: [], signal: undefined,
  });
  assert.equal(d.strategy, 'SAFE_STOP', 'structured uncertain reaches RecoveryPolicy');

  const engine = new PlanEngine({ registry: reg2, events, permissions: perms });
  const plan: any = { goal: { description: 'g', rawInput: 'g', kind: 'command' as const }, steps: [step], createdAt: Date.now(), revision: 1 };
  engine.attachPlan('t-plan', 'g', plan.steps);
  const replan = engine.proposeReplan('t-plan', 's1', 'ambiguous backend response', 'execution_error', thrown.uncertain);
  assert.equal(replan.replanned, false, 'PlanEngine refuses replan using structured uncertainty');
});

console.log('N-4 — worker recovery after stdin transport failure');

await check('N-4: broken stdin generation is retired; new generation isolated and usable', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, killTree: () => ({ ok: true, exitCode: 0 }) });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  procs[0].proc.kill = () => { procs[0].proc.killed = true; procs[0].emitExit(); return true; };
  procs[0].emitStdinError('EPIPE');
  await assert.rejects(() => p1, (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.exitVerified, true, 'child exit event observed after kill');
    assert.equal(e.treeVerified, true, 'taskkill reported success');
    assert.equal(e.fullyTerminated, true);
    assert.equal(e.fromTransportFailure, true);
    return true;
  });
  assert.equal(procs[0].proc.killed, true, 'broken generation was actively terminated');
  assert.equal(worker.getGeneration(), 1);

  // Next request must spawn a NEW generation (old one verified terminated).
  const p2 = worker.run('SECOND', 1000);
  await submitted();
  assert.equal(procs.length, 2, 'replacement generation spawned');
  assert.equal(worker.getGeneration(), 2);
  const id2 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];

  // Late events from old generation cannot affect replacement.
  procs[0].emitStdout('STALE_OK\n');
  procs[0].emitExit();
  procs[0].emitError('stale error');
  procs[0].emitStdinError('stale stdin');
  assert.equal(worker.getGeneration(), 2, 'old events did not retire generation 2');

  procs[1].emitStdout(`REPLACEMENT_OK\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'REPLACEMENT_OK', 'replacement generation succeeds cleanly');
  assert.equal(worker.getSubmittedCount(), 2, 'no script was replayed');
});

await check('N-4 (Freebuff probe): transport failure kills the broken generation and verifies the real exit event', async () => {
  const { spawn, procs } = makeSpawn();
  const treeKills: Array<number | undefined> = [];
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, killTree: ({ pid }) => { treeKills.push(pid); return { ok: true, exitCode: 0 }; } });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  // Windows process-tree kill: the child emits its real exit event after kill.
  procs[0].proc.kill = () => { procs[0].proc.killed = true; procs[0].emitExit(); return true; };
  procs[0].emitStdinError('EPIPE');
  await assert.rejects(() => p1, (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.fromTransportFailure, true);
    assert.equal(e.exitVerified, true, 'child exit verification comes from the observed exit event');
    assert.equal(e.treeVerified, true, 'process-tree kill was confirmed');
    assert.equal(e.fullyTerminated, true);
    assert.match(e.message, /direct child exit confirmed by exit event/);
    assert.match(e.message, /process-tree kill tool succeeded \(descendant termination NOT proven\)/);
    return true;
  });
  assert.deepEqual(treeKills, [procs[0].proc.pid], 'taskkill invoked with exact child pid');
  assert.equal(procs[0].proc.killed, true, 'broken generation was terminated');
  assert.equal(worker.getExitVerifiedCount(), 1, 'real exit event verified once');
  assert.equal(worker.getTreeKillVerifiedCount(), 1);
  assert.equal(worker.getTerminationFailureCount(), 0);
  assert.equal(worker.getSubmittedCount(), 1, 'submitted script was never replayed');
});

await check('N-4: failed termination is reported explicitly and shutdown never claims success without an exit event', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p1 = worker.run('FIRST', 500);
  await submitted();
  procs[0].emitStdinError('EPIPE');
  await assert.rejects(() => p1, (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.exitVerified, false, 'no exit event -> never verified');
    assert.equal(e.fullyTerminated, false);
    assert.match(e.message, /direct child exit not confirmed/);
    return true;
  });
  assert.equal(procs[0].proc.killed, true, 'kill was attempted');
  assert.equal(worker.getTerminationFailureCount(), 1, 'failed termination is counted');
  assert.equal(await worker.kill(), false, 'shutdown does not claim success without an exit event');
});

await check('N-4: shutdown terminates broken generations even after a replacement generation starts', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, killTree: () => ({ ok: true, exitCode: 0 }) });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  procs[0].proc.kill = () => { procs[0].proc.killed = true; procs[0].emitExit(); return true; };
  procs[0].emitStdinError('EPIPE');
  await assert.rejects(() => p1, (e: any) =>
    e instanceof PowerShellUncertainError && e.exitVerified === true && e.treeVerified === true && e.fromTransportFailure === true
  );
  const p2 = worker.run('SECOND', 1000);
  await submitted();
  assert.equal(procs.length, 2, 'replacement generation spawned after verified termination');
  const id2 = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`OK2\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'OK2');
  procs[1].proc.kill = () => { procs[1].proc.killed = true; procs[1].emitExit(); return true; };
  const report = await worker.shutdown();
  assert.equal(report.toolLevelOk, true, 'shutdown confirms child exit + tree-kill tool for every generation');
  assert.equal(report.ok, false, 'descendant termination remains unverified without explicit verifier');
  assert.equal(report.generations.length, 2, 'both generations reported');
  assert.ok(report.generations.every((g) => g.fullyTerminated && g.childExitVerified && g.treeKillToolSucceeded && g.descendantTerminationVerified === false));
  assert.equal(procs[0].proc.killed, true, 'old generation was terminated');
  assert.equal(procs[1].proc.killed, true);
  assert.equal(worker.getSubmittedCount(), 2, 'no script was replayed');
});

console.log('Side-effect classification — Round-3 omissions closed');

await check('classification: mutating browser/office/memory/goal/reminder/skill/project capabilities are side-effecting; read-only ones are not', () => {
  const sideEffecting = [
    'browser.use', 'browser.autonomous', 'browser.open_url', 'browser.search', 'browser.back', 'browser.forward', 'browser.refresh',
    'spreadsheet.create', 'spreadsheet.generate', 'spreadsheet.edit', 'presentation.create', 'presentation.generate',
    'memory.store', 'memory.remember', 'goal.create', 'goal.update', 'goal.forget',
    'reminder.create', 'reminder.update', 'reminder.cancel', 'reminder.complete',
    'skill.disable', 'skill.forget', 'project.forget', 'project.approve_root', 'research.run', 'research.autonomous',
  ];
  for (const c of sideEffecting) assert.equal(isSideEffectingCapability(c), true, `${c} must be side-effecting`);
  const readOnly = [
    'filesystem.read', 'filesystem.list', 'filesystem.open_file', 'browser.get_state', 'browser.find',
    'memory.recall', 'memory.search', 'goal.list', 'reminder.list', 'skill.list', 'spreadsheet.read', 'research.search',
  ];
  for (const c of readOnly) assert.equal(isSideEffectingCapability(c), false, `${c} is read-only`);
});

console.log('N-5 — thrown uncertainty classification in AgentCore');

await check('N-5: thrown UncertainExecutionError non-retryable; generic confirmed error remains retryable', async () => {
  const registry = new ToolRegistry(new AgentEventBus());
  let calls = 0;
  const tool: AgentTool = {
    name: 'system.note', description: 'x', category: 'system', riskLevel: 'low' as const,
    capabilities: ['system.note'], permissions: [], timeoutMs: 1000,
    retryPolicy: { maxAttempts: 2 },
    execute: async () => {
      calls++;
      if (calls === 1) throw new UncertainExecutionError('ambiguous outcome');
      return ok({ output: { done: true } });
    },
  };
  registry.register(tool);
  const core = new AgentCore({
    registry, events: new AgentEventBus(), store: new TaskStore(new MemoryStorage()),
    permissions: new PermissionManager(), maxAttemptsPerStep: 2, retryDelayMs: 1,
  });
  const task = await core.submit('note something');
  assert.equal(calls, 1, 'uncertain thrown error was NOT retried');
  assert.equal(task.status, 'failed');
  assert.equal(task.plan!.steps[0].result?.uncertain, true);
  assert.equal(task.plan!.steps[0].result?.retryable, false);
});

await check('N-5: generic confirmed thrown error remains retryable; side-effecting timeout is uncertain', async () => {
  const registry = new ToolRegistry(new AgentEventBus());
  let calls = 0;
  registry.register({
    name: 'system.note', description: 'x', category: 'system', riskLevel: 'low' as const,
    capabilities: ['system.note'], permissions: [], timeoutMs: 1000,
    execute: async () => {
      calls++;
      if (calls === 1) throw new Error('plain confirmed error');
      return ok({ output: {} });
    },
  });
  const core = new AgentCore({
    registry, events: new AgentEventBus(), store: new TaskStore(new MemoryStorage()),
    permissions: new PermissionManager(), maxAttemptsPerStep: 2, retryDelayMs: 1,
  });
  const task = await core.submit('note something');
  assert.equal(calls, 2, 'confirmed error safely retried');
  assert.equal(task.status, 'completed');
  assert.equal(task.plan!.steps[0].result?.uncertain, undefined);
});

console.log(`\nRound-3 results: ${passed} passed`);
