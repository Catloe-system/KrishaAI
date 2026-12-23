/**
 * Critical repair regression suite (C1, C2, C3, H1-H3 + additional findings).
 * Usage: npx tsx scripts/test-computer-critical-repairs.ts
 *
 * Exercises real worker lifecycle, AgentCore/PlanEngine/RecoveryManager,
 * goalRunner+krishaDriver, and backend fetch cancellation with async fake
 * processes and local HTTP stubs. No real desktop actions.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  PowerShellQueueFullError,
  PowerShellUncertainError,
  PowerShellUnavailableError,
  PowerShellWorker,
} from '../src/server/powershellWorker';
import { ControlError } from '../src/agent/computer/mouseTypes';
import { PowerShellMouseBackend, setMouseBackendBaseUrl } from '../src/agent/computer/powerShellMouse';
import { createMouseTools } from '../src/agent/computer/mouseTools';
import { createKeyboardTools } from '../src/agent/computer/keyboardTools';
import { KeyboardControlService } from '../src/agent/computer/keyboardControl';
import { ComputerControlService } from '../src/agent/computer/computerControl';
import { FakeKeyboardBackend } from '../src/agent/computer/fakeKeyboard';
import { FakeMouseBackend } from '../src/agent/computer/fakeMouse';
import { createKrishaDriver } from '../src/agent/computerUseGoal/krishaDriver';
import { runGoal } from '../src/agent/computerUseGoal/goalRunner';
import { UncertainExecutionError, type Clock, type ComputerDriver, type Decider } from '../src/agent/computerUseGoal/computerUseTypes';
import { AgentCore } from '../src/agent/agentCore';
import { PlanEngine } from '../src/agent/planning/planEngine';
import { classifyFailure, RecoveryManager, RecoveryPolicy } from '../src/agent/recovery';
import { isSideEffectingCapability } from '../src/agent/recovery/recoveryPolicy';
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

interface FakeProc {
  proc: any;
  writes: string[];
  killed: boolean;
  pid: number;
  emitStdout: (s: string) => void;
  emitExit: () => void;
  emitError: (msg: string) => void;
  emitStdinError: (msg: string) => void;
  emitsExitOnKill: boolean;
}

function makeSpawn(opts: { respond?: boolean; emitsExitOnKill?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const proc = new EventEmitter() as any;
    const rec: FakeProc = {
      proc, writes: [], killed: false, pid: 1000 + procs.length,
      emitsExitOnKill: opts.emitsExitOnKill ?? false,
      emitStdout: (s) => stdout.emit('data', Buffer.from(s)),
      emitExit: () => proc.emit('exit', 1),
      emitError: (msg) => proc.emit('error', new Error(msg)),
      emitStdinError: (msg) => stdin.emit('error', new Error(msg)),
    };
    stdin.write = (chunk: string) => {
      rec.writes.push(chunk);
      if (opts.respond) {
        const id = chunk.match(/REQDONE (\d+)/)?.[1] ?? '1';
        setImmediate(() => stdout.emit('data', Buffer.from(`OK\nREQDONE ${id}\n`)));
      }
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

const tick = () => new Promise((r) => setImmediate(r));
const submitted = async () => { await tick(); await tick(); };

console.log('C1 — PowerShell process identity and lifecycle');

await check('C1: stale Process A exit/error/stdout cannot affect Process B', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const pA = worker.run('CLICK_A', 120, undefined, 30); // A submits then times out; no exit event yet
  await assert.rejects(() => pA, PowerShellUncertainError);
  assert.equal(procs.length, 1, 'A spawned');
  assert.equal(procs[0].killed, true, 'A killed');

  // B starts BEFORE A's async exit/error events arrive.
  const pB = worker.run('POSITION_B', 500);
  await submitted();
  assert.equal(procs.length, 2, 'B spawned as new generation');
  const idB = procs[1].writes[0].match(/REQDONE (\d+)/)?.[1];
  assert.ok(idB, 'B submitted its own request id');

  // Stale events from A arrive now.
  procs[0].emitStdout(`STALE\nREQDONE ${idB}\n`); // tries to spoof B's marker
  procs[0].emitExit();
  procs[0].emitError('stale error');
  procs[0].emitStdinError('stale stdin error');
  await tick();

  // B still resolves from its OWN stdout, with its own generation.
  procs[1].emitStdout(`B_OK\nREQDONE ${idB}\n`);
  assert.equal(await pB, 'B_OK', 'B resolved cleanly from its own process output');
  assert.equal(worker.getGeneration(), 2, 'generation unchanged by stale events');
  assert.equal(worker.getPendingCount(), 0);
});

await check('C1: kill after submission preserves uncertainty and verifies exit event', async () => {
  const { spawn, procs } = makeSpawn({ emitsExitOnKill: true });
  const killed: Array<number | undefined> = [];
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, killTree: ({ pid }) => killed.push(pid) });
  const p = worker.run('TYPE_SECRET', 40);
  await assert.rejects(() => p, (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.exitVerified, true, 'real exit event observed');
    assert.match(e.message, /confirmed by exit event/i);
    return true;
  });
  assert.ok(killed.length >= 1 && killed[0] === procs[0].pid, 'Windows process-tree kill invoked with exact PID');
  assert.equal(worker.getExitVerifiedCount(), 1);
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('C1: unconfirmed kill is reported honestly (not as confirmed termination)', async () => {
  const { spawn } = makeSpawn({ emitsExitOnKill: false });
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  await assert.rejects(() => worker.run('CLICK', 30), (e: any) => {
    assert.ok(e instanceof PowerShellUncertainError);
    assert.equal(e.exitVerified, false);
    assert.match(e.message, /not confirmed/i);
    return true;
  });
});

await check('C1: spawn failure is backend_unavailable, never uncertain', async () => {
  const spawnFail: any = () => { throw new Error('ENOENT powershell.exe'); };
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn: spawnFail });
  await assert.rejects(() => worker.run('CLICK', 100), PowerShellUnavailableError);
  assert.equal(worker.getSubmittedCount(), 0, 'nothing submitted on spawn failure');

  // Async spawn 'error' event before submission also maps to unavailable.
  const { spawn, procs } = makeSpawn();
  const worker2 = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p = worker2.run('CLICK', 500);
  await tick();
  procs[0].proc.pid = undefined; // no OS PID => genuine failed spawn (P1-3)
  procs[0].emitError('spawn ENOENT');
  await assert.rejects(() => p, PowerShellUnavailableError);
  assert.equal(worker2.getSubmittedCount(), 0);
});

await check('C1: rapid consecutive requests with fragmented stdout keep buffers isolated', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const results: string[] = [];
  for (let i = 0; i < 4; i++) {
    const p = worker.run(`SCRIPT_${i}`, 1000);
    await submitted();
    const last = procs[procs.length - 1];
    const id = last.writes[last.writes.length - 1].match(/REQDONE (\d+)/)?.[1];
    last.emitStdout('PART');
    last.emitStdout(`OUT_${i}\nRE`);
    last.emitStdout(`QDONE ${id}\n`);
    results.push(await p);
  }
  assert.deepEqual(results, ['PARTOUT_0', 'PARTOUT_1', 'PARTOUT_2', 'PARTOUT_3']);
  assert.equal(procs.length, 1, 'single healthy process reused across rapid requests');
  assert.equal(worker.getPendingCount(), 0);
});

console.log('C2 — SAFE_STOP enforcement and recovery retry prevention');

await check('C2: all side-effecting capabilities are classified as such', () => {
  const caps = [
    'computer.achieve', 'computer.use', 'computer.scroll', 'computer.move_cursor',
    'whatsapp.send_file', 'keyboard.key_down', 'keyboard.key_up', 'keyboard.copy',
    'keyboard.select_all', 'computer.click', 'keyboard.type', 'browser.click',
    'filesystem.delete', 'application.launch',
  ];
  for (const cap of caps) assert.equal(isSideEffectingCapability(cap), true, cap);
  assert.equal(isSideEffectingCapability('screen.observe'), false, 'read-only screen.observe');
});

await check('C2: RecoveryPolicy SAFE_STOPs uncertain/timeout/transient side-effecting failures; PlanEngine refuses replan', () => {
  const step: any = { id: 's1', description: 'achieve on screen', toolName: 'computer.achieve', capability: 'computer.achieve', input: {}, status: 'failed', attempts: 1 };
  const policy = new RecoveryPolicy();
  const ctx = {
    taskId: 't', step, error: 'uncertain', result: { success: false, uncertain: true } as any,
    taskContext: {}, stepAttemptCount: 1, taskRecoveryCount: 1, history: [], signal: undefined,
  };
  for (const type of ['VERIFICATION_FAILURE', 'TIMEOUT', 'TRANSIENT'] as const) {
    const d = policy.evaluate(type, ctx);
    assert.equal(d.strategy, 'SAFE_STOP', `${type} on side-effecting capability → SAFE_STOP`);
    assert.equal(d.safeStop, true);
  }
  const registry = new ToolRegistry(new AgentEventBus());
  const perms = new PermissionManager();
  perms.grant('screen.observation');
  registry.register({
    name: 'computer.achieve', description: '', category: 'computer', riskLevel: 'medium' as const,
    capabilities: ['computer.achieve'], permissions: ['screen.observation'], timeoutMs: 1000,
    execute: async () => fail('uncertain', { uncertain: true, retryable: false }),
  });
  const engine = new PlanEngine({ registry, events: new AgentEventBus(), permissions: perms });
  const plan: any = {
    goal: { description: 'open calculator and do 1+1', rawInput: 'open calculator and do 1+1', kind: 'command' as const },
    steps: [step], createdAt: Date.now(), revision: 1,
  };
  engine.attachPlan('t', plan.goal.description, plan.steps);
  const replan = engine.proposeReplan('t', 's1', 'delivery uncertain after submission', 'execution_error');
  assert.equal(replan.replanned, false, 'PlanEngine refuses uncertain side-effecting replan');
});

await check('C2: AgentCore enforces SAFE_STOP (no replanning, adaptive fallback or alternative execution)', async () => {
  const bus = new AgentEventBus();
  const perms = new PermissionManager();
  const events: string[] = [];
  bus.on('RECOVERY_SAFE_STOP_ENFORCED', () => events.push('safe_stop'));
  bus.on('PLAN_REPLAN_REQUESTED', () => events.push('replan'));
  const tool: AgentTool = {
    name: 'computer.achieve',
    description: 'uncertain side effect',
    category: 'computer',
    riskLevel: 'medium' as const,
    capabilities: ['computer.achieve'],
    permissions: [],
    timeoutMs: 1000,
    retryPolicy: { maxAttempts: 1 },
    execute: async () => fail('mouse action cancelled; backend execution may continue (outcome uncertain)', {
      errorKind: 'execution_error', retryable: false, uncertain: true,
    }),
  };
  const registry = new ToolRegistry(bus);
  registry.register(tool);
  let adaptiveCalled = 0;
  const core = new AgentCore({
    registry, events: bus, store: new TaskStore(new MemoryStorage()), permissions: perms,
    planning: new PlanEngine({ registry, events: bus, permissions: perms }),
    adaptiveFallback: () => { adaptiveCalled++; return null; },
  });
  const task = await core.submit('open calculator and do 1+1');
  assert.equal(task.status, 'failed');
  assert.equal(task.plan!.steps[0].attempts, 1, 'single attempt only');
  assert.deepEqual(events, ['safe_stop'], 'SAFE_STOP enforced, no replan');
  assert.equal(adaptiveCalled, 0, 'adaptive fallback never invoked');
});

await check('C2: RE_OBSERVE on side-effecting step re-observes but never re-executes the same action', async () => {
  const bus = new AgentEventBus();
  let attempts = 0;
  const observed: string[] = [];
  const registry = new ToolRegistry(bus);
  registry.register({
    name: 'computer.achieve',
    description: 'flaky screen goal',
    category: 'computer',
    riskLevel: 'medium' as const,
    capabilities: ['computer.achieve'],
    permissions: [],
    timeoutMs: 1000,
    retryPolicy: { maxAttempts: 1 },
    execute: async () => {
      attempts++;
      return fail('Verification failed after computer.achieve', { errorKind: 'execution_error', retryable: false });
    },
  });
  registry.register({
    name: 'screen.observe',
    description: 'fresh observation',
    category: 'vision',
    riskLevel: 'medium' as const,
    capabilities: ['screen.observe'],
    permissions: [],
    timeoutMs: 1000,
    execute: async () => {
      observed.push('fresh');
      return ok({ output: { fresh: true } });
    },
  });
  const perms = new PermissionManager();
  perms.grant('screen.observation');
  const core = new AgentCore({ registry, events: bus, store: new TaskStore(new MemoryStorage()), permissions: perms });
  const task = await core.submit('click the Save button');
  assert.equal(task.status, 'failed');
  assert.equal(attempts, 1, 'side-effecting goal NEVER re-executed');
  assert.ok(observed.length >= 1 && observed.every((x) => x === 'fresh'), 'fresh screen evidence obtained instead');
});

console.log('C3 — uncertain keyboard typing propagation');

await check('C3: krishaDriver converts deliveryUncertain into UncertainExecutionError; goalRunner re-observes and never verifies', async () => {
  const backend = new FakeKeyboardBackend();
  backend.uncertainDelivery = true;
  const keyboard = new KeyboardControlService({ backend, keyboardTimeoutMs: 100 });
  const driver = createKrishaDriver({
    mouse: new ComputerControlService({ backend: new FakeMouseBackend() }),
    keyboard,
    capture: async () => null,
    screenBounds: async () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    uia: async () => ({ title: 'Notepad', app: 'notepad', elements: [] }),
  });
  await assert.rejects(() => driver.perform({ type: 'type', text: 'hello' }), UncertainExecutionError);

  let observations = 0;
  let notes: string[] = [];
  const clock: Clock = { now: () => Date.now(), sleep: async () => {} };
  const uncertainDriver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() { observations++; return { activeWindow: { title: 'Notepad' }, visibleText: 'READY' }; },
    async perform() { throw new UncertainExecutionError('delivery uncertain'); },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(ctx) {
      notes = ctx.notes;
      if (ctx.stats.actions === 0 && !ctx.notes.some((n) => n.includes('uncertain'))) {
        return { kind: 'act', action: { type: 'type', text: 'hello' }, reason: 'first' };
      }
      return { kind: 'blocked', reason: 'stopped after uncertain delivery' };
    },
  };
  const result = await runGoal({ goal: 'type hello', driver: uncertainDriver, decider, clock });
  assert.equal(result.status, 'needs_user');
  assert.equal(result.stats.actions, 0, 'uncertain action never counted as completed');
  assert.ok(observations >= 2, 'fresh re-observation performed after uncertain error');
  assert.ok(notes.some((n) => /uncertain/i.test(n)), 'uncertainty note reached decider');
  assert.equal(result.verified, false);
});

await check('C3: computer.type uncertain tool result is non-retryable and propagates uncertain flag', async () => {
  const backend = new FakeKeyboardBackend();
  backend.uncertainDelivery = true;
  const perms = new PermissionManager();
  perms.grant('keyboard.control');
  const service = new KeyboardControlService({ backend, permissions: perms });
  const registry = new ToolRegistry(new AgentEventBus());
  registry.registerAll(createKeyboardTools(service));
  const res = await registry.execute('computer.type', { text: 'hello' }, {
    taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {}, permissions: perms,
  });
  assert.equal(res.success, false);
  assert.equal(res.retryable, false);
  assert.equal(res.uncertain, true);
  assert.equal(backend.typedText, 'hello', 'typed exactly once');
  assert.equal(registry.describe('computer.type')?.timeoutMs, 65_000, 'tool deadline exceeds server typed deadline');
});

console.log('H1/H2 — cancellation, emergency stop, deadlines and queue waiting');

await check('H1: queued script never starts after emergency stop flips canStart to false', async () => {
  const { spawn, procs } = makeSpawn();
  let stopActive = false;
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, canStart: () => !stopActive });
  const p1 = worker.run('RUNNING', 60);
  await submitted();
  const pQueued = worker.run('QUEUED', 1000);
  stopActive = true; // emergency stop activated while pQueued waits in queue
  await assert.rejects(() => p1, PowerShellUncertainError);
  await assert.rejects(() => pQueued, PowerShellUnavailableError);
  await tick();
  assert.equal(procs.length, 1, 'no new process for queued stop-blocked work');
  assert.equal(procs[0].writes.length, 1, 'queued script was NEVER submitted');
  assert.equal(worker.getSubmittedCount(), 1);
});

await check('H1: AbortSignal reaches backend fetch and preserves uncertainty', async () => {
  let aborted = false;
  const server = http.createServer((_req, res) => {
    res.on('close', () => { aborted = true; });
    // Never respond; client abort must propagate here.
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  setMouseBackendBaseUrl(`http://127.0.0.1:${port}`);
  try {
    const controller = new AbortController();
    const p = new PowerShellMouseBackend().click(10, 20, 'left', controller.signal);
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(() => p, (e: any) => {
      assert.ok(e instanceof ControlError);
      assert.equal(e.kind, 'cancelled');
      assert.equal(e.uncertain, true);
      assert.equal(e.retryable, false);
      return true;
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(aborted, true, 'server observed fetch abort');
  } finally {
    setMouseBackendBaseUrl('');
    server.close();
  }
});

await check('H2: queue waiting is included in the overall deadline (no submission after expiry)', async () => {
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, now: Date.now });
  const p1 = worker.run('SLOW', 120);
  const p2 = worker.run('QUEUED', 30); // 30ms total incl. queue wait
  await assert.rejects(() => p1, PowerShellUncertainError);
  await assert.rejects(() => p2, (e: any) => {
    assert.ok(e instanceof PowerShellUnavailableError);
    assert.match(e.message, /deadline expired before submission/i);
    return true;
  });
  await tick();
  assert.equal(procs.reduce((n, p) => n + p.writes.length, 0), 1, 'only first script was submitted');
});

await check('H2: side-effecting tool configs have bounded attempts and coherent deadline hierarchy', () => {
  const keyboard = createKeyboardTools(new KeyboardControlService({ backend: new FakeKeyboardBackend() }));
  for (const t of keyboard) {
    assert.equal(t.retryPolicy?.maxAttempts, 1, `${t.name} cannot auto-retry`);
  }
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const ps = Number(serverSrc.match(/const MOUSE_PS_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  const total = Number(serverSrc.match(/const MOUSE_CLIENT_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  const kbTotal = Number(serverSrc.match(/const KEYBOARD_CLIENT_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  const mouseClient = Number(fs.readFileSync(path.join(process.cwd(), 'src/agent/computer/powerShellMouse.ts'), 'utf8').match(/const REQUEST_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  const kbClient = Number(fs.readFileSync(path.join(process.cwd(), 'src/agent/computer/powerShellKeyboard.ts'), 'utf8').match(/const REQUEST_TIMEOUT_MS = ([\d_]+)/)![1].replace(/_/g, ''));
  assert.ok(ps < total && total < mouseClient, `mouse hierarchy ${ps} < ${total} < ${mouseClient}`);
  assert.ok(ps + 2000 * 15 + 5000 <= kbTotal && kbTotal < kbClient, `typing hierarchy <= ${kbTotal} < ${kbClient}`);
  assert.equal(serverSrc.includes('text.length > 2000'), true, 'server input limit aligned with client');
});

await check('H3/additional: queue_full distinct; structured uncertain classification; uia-snapshot never calls exit', async () => {
  assert.equal(classifyFailure({ error: 'anything', result: { success: false, uncertain: true } as any }), 'VERIFICATION_FAILURE');

  const script = fs.readFileSync(path.join(process.cwd(), 'src/agent/computerUseGoal/uia-snapshot.ps1'), 'utf8');
  assert.equal(/\bexit\b/i.test(script), false, 'uia-snapshot.ps1 never terminates the shared worker');
  // Behavioral: run the real script text through a fake worker then reuse same process.
  const { spawn, procs } = makeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p1 = worker.run(script, 1000);
  await submitted();
  const id1 = procs[0].writes[0].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`{"title":"Calculator"}\nREQDONE ${id1}\n`);
  assert.match(await p1, /Calculator/);
  const p2 = worker.run('NEXT', 1000);
  await submitted();
  assert.equal(procs.length, 1, 'shared PowerShell session survived snapshot script');
  const id2 = procs[0].writes[1].match(/REQDONE (\d+)/)?.[1];
  procs[0].emitStdout(`NEXT_OK\nREQDONE ${id2}\n`);
  assert.equal(await p2, 'NEXT_OK');
});

console.log(`\nCritical repairs results: ${passed} passed`);
