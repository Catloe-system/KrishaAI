/**
 * Round-2 targeted repair regression suite (C-1, C-2, C-3, H-1, H-2, H-3, side effects).
 * Usage: npx tsx scripts/test-computer-round2.ts
 *
 * Deterministic: fake backends/drivers, fake async processes, local HTTP stubs.
 * No real desktop actions.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PowerShellUncertainError, PowerShellWorker } from '../src/server/powershellWorker';
import { ControlError } from '../src/agent/computer/mouseTypes';
import { FakeKeyboardBackend } from '../src/agent/computer/fakeKeyboard';
import { FakeMouseBackend } from '../src/agent/computer/fakeMouse';
import { ComputerControlService } from '../src/agent/computer/computerControl';
import { KeyboardControlService } from '../src/agent/computer/keyboardControl';
import { createComputerUseTools } from '../src/agent/computerUse/computerUseTools';
import { ComputerUseAgent } from '../src/agent/computerUse/computerUseAgent';
import { PowerShellMouseBackend, setMouseBackendBaseUrl } from '../src/agent/computer/powerShellMouse';
import { createComputerAchieveTool, createWhatsAppSendFileTool } from '../src/agent/computerUseGoal/computerAchieveTool';
import { UncertainExecutionError, type Clock, type ComputerDriver, type Decider, type Decision } from '../src/agent/computerUseGoal/computerUseTypes';
import { runGoal } from '../src/agent/computerUseGoal/goalRunner';
import { AgentCore } from '../src/agent/agentCore';
import { PlanEngine } from '../src/agent/planning/planEngine';
import { isSideEffectingCapability, RecoveryPolicy } from '../src/agent/recovery/recoveryPolicy';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { AgentEventBus } from '../src/agent/events';
import { TaskStore, MemoryStorage } from '../src/agent/taskState';
import { PermissionManager } from '../src/agent/permissions';
import { ok, fail, type AgentTool } from '../src/agent/types';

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
  killed: boolean;
  emitStdout: (s: string) => void;
  emitExit: () => void;
  emitError: (msg: string) => void;
  emitStdinError: (msg: string) => void;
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
      proc, writes: [], killed: false, emitsExitOnKill: opts.emitsExitOnKill ?? false,
      emitStdout: (s) => stdout.emit('data', Buffer.from(s)),
      emitExit: () => proc.emit('exit', 1),
      emitError: (msg) => proc.emit('error', new Error(msg)),
      emitStdinError: (msg) => stdin.emit('error', new Error(msg)),
    };
    stdin.write = (chunk: string) => { rec.writes.push(chunk); return true; };
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.pid = 4000 + procs.length + 1;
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

const clock: Clock = { now: () => Date.now(), sleep: async () => {} };

console.log('C-1 — computer.use must never retry uncertain side effects');

await check('C-1: uncertain typing executes exactly once, no recovery replay, structured uncertain', async () => {
  const kb = new FakeKeyboardBackend();
  kb.uncertainDelivery = true;
  const permissions = new PermissionManager();
  permissions.grant('screen.observation');
  permissions.grant('mouse.control');
  permissions.grant('keyboard.control');
  const keyboard = new KeyboardControlService({ backend: kb, permissions });
  const mouse = new ComputerControlService({ backend: new FakeMouseBackend(), permissions });
  const events = new AgentEventBus();
  let recoveries = 0;
  events.on('COMPUTER_RECOVERY_STARTED', () => recoveries++);
  const agent = new ComputerUseAgent({ mouse, keyboard, events, maxRecoveriesPerAction: 2 });
  const result = await agent.run('type "hello"');
  assert.equal(kb.typedText, 'hello', 'typed exactly once');
  assert.equal(result.status, 'failed');
  assert.equal(result.actions[0].uncertain, true, 'structured uncertainty preserved');
  assert.equal(recoveries, 0, 'no recovery after uncertain typing');
  assert.equal(result.verified === undefined || result.verified === false, true);

  // Tool wrapper must not report partial/uncertain as success.
  const registry = new ToolRegistry(events);
  registry.registerAll(createComputerUseTools(agent));
  const toolResult = await registry.execute('computer.use', { goal: 'type "hello"' }, {
    taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {}, permissions,
  });
  assert.equal(toolResult.success, false, 'uncertain computer.use never succeeds');
});

await check('C-1: uncertain click ControlError is terminal (no scroll/retry)', async () => {
  const mouseBackend = new FakeMouseBackend();
  let clicks = 0;
  const origClick = mouseBackend.click.bind(mouseBackend);
  mouseBackend.click = async (...args) => {
    clicks++;
    throw new ControlError('uncertain_execution', 'Mouse action produced no recognizable output', false, true);
  };
  void origClick;
  const permissions = new PermissionManager();
  permissions.grant('screen.observation');
  permissions.grant('mouse.control');
  permissions.grant('keyboard.control');
  const mouse = new ComputerControlService({ backend: mouseBackend, permissions });
  const keyboard = new KeyboardControlService({ backend: new FakeKeyboardBackend(), permissions });
  const events = new AgentEventBus();
  let recoveries = 0;
  events.on('COMPUTER_RECOVERY_STARTED', () => recoveries++);
  const agent = new ComputerUseAgent({
    mouse, keyboard, events, maxRecoveriesPerAction: 2,
    intentBuilder: () => [{ kind: 'click', description: 'click Save', params: { coordinates: { x: 10, y: 10 } } }],
  });
  const result = await agent.run('click the Save button');
  assert.equal(clicks, 1, 'click submitted exactly once');
  assert.equal(result.status, 'failed');
  assert.equal(result.actions[0].uncertain, true);
  assert.equal(recoveries, 0, 'uncertain click never enters recovery loop');
});

console.log('C-2 — structured uncertainty through computer.achieve / whatsapp.send_file');

await check('C-2: goal runner marks RunResult.uncertain; computer.achieve preserves structured uncertain', async () => {
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() { return { visibleText: 'OK' }; },
    async perform() { throw new UncertainExecutionError('delivery uncertain'); },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(): Promise<Decision> { return { kind: 'act', action: { type: 'type', text: 'hello' }, reason: 'first' }; },
  };
  const run = await runGoal({ goal: 'type hello', driver, decider, clock });
  assert.equal(run.uncertain, true, 'RunResult carries structured uncertainty');
  assert.equal(run.steps.some((s) => s.uncertain === true), true, 'step carries structured uncertainty');

  const visionCall = async () => JSON.stringify({ kind: 'act', action: { type: 'type', text: 'hello' }, reason: 'first' });
  const tool = createComputerAchieveTool({
    driver,
    visionCall,
    limits: { maxSteps: 3, maxActionErrors: 1 },
  })[0];
  const res = await tool.execute({ goal: 'type hello' }, {
    taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {},
    userRequest: 'type hello', relevantMemories: [], learnedContext: '', permissions: new PermissionManager(),
  });
  assert.equal(res.success, false);
  assert.equal(res.uncertain, true, 'ToolResult carries structured uncertainty');
  assert.equal(res.retryable, false);
  assert.equal((res.output as any).uncertain, true);

  const wa = createWhatsAppSendFileTool({ driver, visionCall, limits: { maxSteps: 3, maxActionErrors: 1 } })[0];
  const waRes = await wa.execute({ path: 'C:\\tmp\\a.pdf', recipient: 'Alice' }, {
    taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {},
    userRequest: 'send file', relevantMemories: [], learnedContext: '', permissions: new PermissionManager(),
  });
  assert.equal(waRes.success, false);
  assert.equal(waRes.uncertain, true, 'whatsapp.send_file preserves structured uncertainty');
});

console.log('C-3 — goal runner blocks repeating the same uncertain action');

await check('C-3: decider re-proposing identical uncertain action is refused, not executed twice', async () => {
  let executions = 0;
  let decisions = 0;
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() { return { visibleText: 'READY' }; },
    async perform() { executions++; throw new UncertainExecutionError('uncertain typing'); },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(ctx): Promise<Decision> {
      decisions++;
      if (decisions === 1) return { kind: 'act', action: { type: 'type', text: 'hello' }, reason: 'first' };
      // Deliberately propose the SAME action again after uncertainty.
      return { kind: 'act', action: { type: 'type', text: 'hello' }, reason: 'again' };
    },
  };
  const result = await runGoal({ goal: 'type hello', driver, decider, clock, limits: { maxActionErrors: 5 } });
  assert.equal(executions, 1, 'same uncertain action executed at most once');
  assert.equal(result.status, 'failed', 'runner stops safely when the uncertain action is repeated');
  assert.equal(result.verified, false);
  assert.equal(result.uncertain, true);
});

console.log('H-1 — step timeout cancels underlying execution');

await check('H-1: AgentCore step timeout aborts underlying ctx.signal and prevents further actions', async () => {
  let aborted = false;
  let calls = 0;
  const tool: AgentTool = {
    name: 'computer.achieve',
    description: 'blocked tool',
    category: 'computer',
    riskLevel: 'medium' as const,
    capabilities: ['computer.achieve'],
    permissions: [],
    timeoutMs: 10_000,
    execute: async (_input, ctx) => {
      calls++;
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
      });
      return ok({ output: {} });
    },
  };
  const registry = new ToolRegistry(new AgentEventBus());
  registry.register(tool);
  const core = new AgentCore({
    registry, events: new AgentEventBus(), store: new TaskStore(new MemoryStorage()),
    permissions: new PermissionManager(), stepTimeoutMs: 40, maxAttemptsPerStep: 1,
  });
  const task = await core.submit('open calculator and do 1+1');
  assert.equal(task.status, 'failed');
  assert.equal(aborted, true, 'underlying tool received real cancellation signal');
  assert.equal(calls, 1, 'no subsequent action started after timeout');
  assert.equal(task.plan!.steps[0].result?.uncertain, true, 'side-effecting timeout marked uncertain');
  assert.equal(task.plan!.steps[0].result?.retryable, false);
});

console.log('H-2 — ambiguous post-submission responses');

await check('H-2: ambiguous uncertain_execution response maps to non-retryable ControlError with no duplicates', async () => {
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ success: false, errorKind: 'uncertain_execution', uncertain: true, error: 'Mouse action produced no recognizable output; execution outcome is uncertain' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  setMouseBackendBaseUrl(`http://127.0.0.1:${port}`);
  try {
    await assert.rejects(() => new PowerShellMouseBackend().click(10, 20, 'left'), (e: any) => {
      assert.ok(e instanceof ControlError);
      assert.equal(e.kind, 'uncertain_execution');
      assert.equal(e.retryable, false);
      assert.equal(e.uncertain, true);
      return true;
    });
    assert.equal(calls, 1, 'no automatic duplicate submission');
  } finally {
    setMouseBackendBaseUrl('');
    server.close();
  }
  // Structural verification that server handlers classify ambiguous output as uncertain.
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.equal((src.match(/errorKind: "uncertain_execution"/g) ?? []).length >= 3, true,
    'mouse + type + keyboard ambiguous responses all emit uncertain_execution');
});

console.log('H-3 — worker lifecycle residual defects');

await check('H-3/N-4: stdin error terminates the broken child; exitVerified true only from the real exit event', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitStdinError('EPIPE');
  await assert.rejects(() => p, (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.exitVerified, true, 'real exit event observed after kill');
    assert.equal(e.fromTransportFailure, true);
    return true;
  });
  assert.equal(procs[0].proc.killed, true, 'broken generation was terminated');
  assert.equal(worker.getGeneration(), 1, 'replacement happens lazily on the next request');
  assert.equal(worker.getExitVerifiedCount(), 1, 'real exit counted once');
  const report = await worker.shutdown();
  assert.equal(report.toolLevelOk, true, 'nothing left to terminate at tool level');
  assert.equal(report.ok, false, 'descendant termination is not proven without an explicit verifier');
  assert.equal(worker.getExitVerifiedCount(), 1, 'exit was not counted twice');
});

await check('H-3: spawn error never counts as verified termination', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p = worker.run('CLICK', 1000);
  await submitted();
  procs[0].emitError('ENOENT');
  await assert.rejects(() => p, PowerShellUncertainError);
  assert.equal(await worker.kill(), false, 'no exit event observed');
  assert.equal(worker.getExitVerifiedCount(), 0);
});

await check('H-3: trailing stdout after request marker cannot contaminate the next request', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p1 = worker.run('FIRST', 1000);
  await submitted();
  const id1 = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`OUT_1\nREQDONE ${id1}\nTRAILING_GARBAGE\nREQDONE 999\n`);
  assert.equal(await p1, 'OUT_1');
  const p2 = worker.run('SECOND', 1000);
  await submitted();
  const id2 = procs[0].writes[1].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`CLEAN_2\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'CLEAN_2', 'trailing output discarded, no contamination');
});

await check('H-3: concurrent termination and respawn keeps generations isolated', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const pA = worker.run('A', 30);
  await assert.rejects(() => pA, PowerShellUncertainError);
  const pB = worker.run('B', 1000);
  await submitted();
  procs[0].emitExit(); // A's late exit after B started
  assert.equal(worker.getGeneration(), 2);
  const idB = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[1].emitStdout(`B_OK\nREQDONE ${idB}\n`);
  assert.equal(await pB, 'B_OK');
});

console.log('Side-effect classification aliases and additional checks');

await check('Aliases: capability and tool-name-only steps are classified side-effecting', () => {
  for (const id of ['computer.left_click', 'computer.type', 'computer.press_key', 'computer.paste']) {
    assert.equal(isSideEffectingCapability(id), true, id);
  }
  const policy = new RecoveryPolicy();
  const base: any = { taskId: 't', error: 'uncertain', result: { success: false, uncertain: true }, taskContext: {}, stepAttemptCount: 1, taskRecoveryCount: 1, history: [], signal: undefined };
  for (const step of [
    { id: 's1', description: 'x', toolName: 'computer.type', input: {}, status: 'failed', attempts: 1 },
    { id: 's2', description: 'x', toolName: 'other', capability: 'computer.left_click', input: {}, status: 'failed', attempts: 1 },
    { id: 's3', description: 'x', toolName: 'computer.press_key', input: {}, status: 'failed', attempts: 1 },
    { id: 's4', description: 'x', toolName: 'computer.paste', input: {}, status: 'failed', attempts: 1 },
  ]) {
    const d = policy.evaluate('VERIFICATION_FAILURE', { ...base, step });
    assert.equal(d.strategy, 'SAFE_STOP', `${step.toolName}/${step.capability ?? ''} → SAFE_STOP`);
    assert.equal(d.allowPlannerReplan, undefined);
  }
});

await check('Additional: MOUSE_CLIENT_TIMEOUT_MS is enforced as overall deadline (> worker cap)', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const ps = Number(src.match(/const MOUSE_PS_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  const total = Number(src.match(/const MOUSE_CLIENT_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  assert.ok(total > ps, `${total} > ${ps}`);
  assert.equal(src.includes('runMouseScript(script, MOUSE_CLIENT_TIMEOUT_MS, clientCancelSignal(res), MOUSE_PS_TIMEOUT_MS)'), true,
    'both overall and execution deadlines passed to worker');
});

console.log(`\nRound-2 results: ${passed} passed`);
