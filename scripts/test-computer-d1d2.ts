/**
 * D1/D2 regression suite — PowerShell worker duplicate execution and deadline coordination.
 * Usage: npx tsx scripts/test-computer-d1d2.ts
 *
 * Deterministic: fake spawn/fetch/clock, no real PowerShell, no desktop actions.
 */
import assert from 'node:assert/strict';
import { fakeIdentityProvider, registerFakeIdentity } from './lib/fakeWorkerIdentity';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  PowerShellGenerationUnconfirmedError,
  PowerShellQueueFullError,
  PowerShellUncertainError,
  PowerShellUnavailableError,
  PowerShellWorker,
} from '../src/server/powershellWorker';
import { ControlError } from '../src/agent/computer/mouseTypes';
import { PowerShellMouseBackend, setMouseBackendBaseUrl } from '../src/agent/computer/powerShellMouse';
import { PowerShellKeyboardBackend, setKeyboardBackendBaseUrl } from '../src/agent/computer/powerShellKeyboard';
import { KeyboardControlService } from '../src/agent/computer/keyboardControl';
import { classifyFailure, RecoveryPolicy } from '../src/agent/recovery';
import { runGoal } from '../src/agent/computerUseGoal/goalRunner';
import type { Clock, ComputerDriver, Decider, Decision } from '../src/agent/computerUseGoal/computerUseTypes';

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
  emitStdout: (s: string) => void;
  emitExit: () => void;
  emitError: (msg: string) => void;
  emitStdinError: (msg: string) => void;
}

const tick = () => new Promise((r) => setImmediate(r));
const submitted = async () => { await tick(); await tick(); };

const fakeSpawn = (opts: { respond?: boolean; echoInput?: boolean } = {}) => {
  const procs: FakeProc[] = [];
  const spawn: any = () => {
    const stdin = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const rec: FakeProc = {
      proc: null,
      writes: [],
      killed: false,
      emitStdout: (s) => stdout.emit('data', Buffer.from(s)),
      emitExit: () => rec.proc.emit('exit', 1),
      emitError: (msg) => rec.proc.emit('error', new Error(msg)),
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
    const proc = new EventEmitter() as any;
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.pid = rec.pid;
    if (typeof proc.pid === 'number' && proc.pid > 0) registerFakeIdentity(proc.pid);
    proc.killed = false;
    proc.kill = () => {
      rec.killed = true;
      proc.killed = true;
      return true;
    };
    rec.proc = proc;
    procs.push(rec);
    return proc;
  };
  return { spawn, procs };
};

console.log('D1/D2 — worker submission, queue, timeout, cancellation');

await check('D1: short timeout after submission → uncertain_execution, exactly one write, worker killed', async () => {
  const { spawn, procs } = fakeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  let err: any = null;
  try { await worker.run('CLICK 10 20', 40); } catch (e) { err = e; }
  assert.ok(err instanceof PowerShellUncertainError, 'uncertain error type');
  assert.equal(err.code, 'uncertain_execution');
  assert.match(err.message, /outcome is uncertain/i);
  assert.equal(procs.length, 1, 'no execFile/respawn replay');
  assert.equal(procs[0].writes.length, 1, 'script submitted exactly once');
  assert.equal(procs[0].killed, true, 'worker killed on timeout');
});

await check('D2: worker refuses a fresh spawn while old generation is unconfirmed; recovers after real exit', async () => {
  // Round 5: no new generation while the old one is unconfirmed. The first
  // process hangs; its kill produces no exit event, so the replacement is
  // refused with a distinct error. After the real exit event arrives (no tree
  // hook configured = direct-child mode), a fresh spawn is allowed.
  const firstHangs = fakeSpawn();
  const base = fakeSpawn({ respond: true });
  let calls = 0;
  const mixed: any = () => {
    calls++;
    return calls === 1 ? firstHangs.spawn() : base.spawn();
  };
  const w2 = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn: mixed });
  await assert.rejects(() => w2.run('CLICK', 30), PowerShellUncertainError);
  await assert.rejects(() => w2.run('POSITION', 200), (e: any) => {
    assert.ok(e instanceof PowerShellGenerationUnconfirmedError, 'distinct unconfirmed-generation error');
    assert.equal(e.blockedGeneration, 1);
    assert.match(e.message, /refusing to start a new generation/i);
    return true;
  });
  assert.equal(calls, 1, 'no replacement spawned while old generation unconfirmed');
  firstHangs.procs[0].emitExit(); // late real exit event proves the direct child is gone
  const out = await w2.run('POSITION', 500);
  assert.match(out, /OK/, 'fresh worker responds cleanly after confirmation');
  assert.equal(calls, 2, 'second spawn happens only after confirmation');
});

await check('D1: queue saturation rejects extra requests without bypassing bound', async () => {
  const { spawn, procs } = fakeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn, queueLimit: 2 });
  const p1 = worker.run('A', 30);
  const p2 = worker.run('B', 30);
  const p3 = worker.run('C', 30);
  await assert.rejects(() => p3, PowerShellQueueFullError);
  await assert.rejects(() => p1, PowerShellUncertainError);
  // H2: queued p2 waits past its overall deadline and is rejected BEFORE submission.
  await assert.rejects(() => p2, (e: any) => {
    assert.ok(e instanceof PowerShellUnavailableError, 'queued deadline expiry is non-uncertain');
    assert.match(e.message, /before submission/i);
    return true;
  });
  assert.ok(procs.length <= 2, `queue bound respected (${procs.length} processes)`);
  assert.equal(procs.reduce((n, p) => n + p.writes.length, 0), 1, 'only the submitted request wrote to stdin');
});

await check('D1: worker exit/disconnect after submission → uncertain; spawn failure → unavailable', async () => {
  const { spawn, procs } = fakeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const p = worker.run('TYPE hello', 2000);
  await submitted();
  assert.equal(procs.length, 1, 'worker spawned before exit');
  procs[0].emitExit();
  await assert.rejects(() => p, PowerShellUncertainError);
  assert.equal(procs[0].writes.length, 1, 'no replay after worker exit');

  const failingSpawn: any = () => { throw new Error('spawn ENOENT'); };
  const w2 = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn: failingSpawn });
  await assert.rejects(() => w2.run('CLICK'), PowerShellUnavailableError);
});

await check('D1/D2: cancellation after submission → uncertain (not "stopped"); before submission → unavailable', async () => {
  const { spawn, procs } = fakeSpawn();
  const worker = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn });
  const controller = new AbortController();
  const p = worker.run('CLICK', 2000, controller.signal);
  await submitted();
  assert.equal(procs.length, 1, 'script submitted before cancellation');
  controller.abort();
  await assert.rejects(() => p, PowerShellUncertainError);
  assert.equal(procs[0].killed, true, 'worker killed');
  assert.equal(procs[0].writes.length, 1, 'no replay');

  const { spawn: s2, procs: p2 } = fakeSpawn();
  const w2 = new PowerShellWorker({ identityProvider: fakeIdentityProvider,  spawn: s2 });
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(() => w2.run('CLICK', 2000, pre.signal), PowerShellUnavailableError);
  assert.equal(p2.length, 0, 'nothing spawned when cancelled before submission');
});

await check('D2: deadlines coordinated server < client fetch < service', () => {
  const root = process.cwd();
  const readNum = (file: string, regex: RegExp) => {
    const m = fs.readFileSync(path.join(root, file), 'utf8').match(regex);
    assert.ok(m, `${file} matches ${regex}`);
    return Number(m![1].replace(/_/g, ''));
  };
  const serverPs = readNum('server.ts', /const MOUSE_PS_TIMEOUT_MS = ([\d_]+)/);
  const serverClient = readNum('server.ts', /const MOUSE_CLIENT_TIMEOUT_MS = ([\d_]+)/);
  const mouseFetch = readNum('src/agent/computer/powerShellMouse.ts', /const REQUEST_TIMEOUT_MS = ([\d_]+)/);
  const keyboardFetch = readNum('src/agent/computer/powerShellKeyboard.ts', /const REQUEST_TIMEOUT_MS = ([\d_]+)/);
  const mouseService = readNum('src/agent/computer/computerControl.ts', /options\.controlTimeoutMs \?\? ([\d_]+)/);
  const keyboardService = readNum('src/agent/computer/keyboardControl.ts', /options\.keyboardTimeoutMs \?\? ([\d_]+)/);
  assert.ok(serverPs < mouseFetch && mouseFetch < mouseService, `mouse chain ${serverPs} < ${mouseFetch} < ${mouseService}`);
  assert.ok(serverPs < serverClient && serverClient <= mouseFetch, `server/client ${serverPs} < ${serverClient} <= ${mouseFetch}`);
  assert.ok(serverPs + 2000 * 15 + 5000 <= keyboardFetch && keyboardFetch < keyboardService, `typing chain <= ${keyboardFetch} < ${keyboardService}`);
});

await check('D1: server.ts has no execFile fallback and classifies worker errors distinctly', () => {
  const src = fs.readFileSync(path.join(root(), 'server.ts'), 'utf8');
  const runMouse = src.slice(src.indexOf('async function runMouseScript'), src.indexOf('function classifyPowerShellError'));
  assert.ok(!/execFile/.test(runMouse), 'runMouseScript contains no execFile replay');
  assert.ok(/classifyPowerShellError/.test(src), 'typed error classifier present');
  assert.ok(/clientCancelSignal\(res\)/.test(src), 'client-disconnect cancellation wired');
  assert.ok(/appendAuditSyncSafe\(\{ kind: "uncertain_execution"/.test(src), 'uncertain executions audited');
});
function root() { return process.cwd(); }

console.log('D1/D2 — client uncertainty propagation and recovery');

await check('D2: mouse/keyboard clients map uncertain_execution and queue-full to non-retryable', async () => {
  const http = await import('node:http');
  let mode = 'uncertain';
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'uncertain') {
      res.end(JSON.stringify({ success: false, errorKind: 'uncertain_execution', uncertain: true, error: 'timed out after submission' }));
    } else {
      res.end(JSON.stringify({ success: false, errorKind: 'backend_unavailable', error: 'PowerShell worker queue full' }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  setMouseBackendBaseUrl(base);
  setKeyboardBackendBaseUrl(base);
  try {
    const mouse = new PowerShellMouseBackend();
    const kb = new PowerShellKeyboardBackend();
    await assert.rejects(() => mouse.click(1, 2, 'left'), (e: any) => {
      assert.ok(e instanceof ControlError);
      assert.equal(e.kind, 'uncertain_execution');
      assert.equal(e.retryable, false);
      assert.equal(e.uncertain, true);
      return true;
    });
    await assert.rejects(() => kb.typeText('hello'), (e: any) => {
      assert.equal(e.kind, 'uncertain_execution');
      assert.equal(e.retryable, false);
      return true;
    });
    mode = 'queue';
    await assert.rejects(() => mouse.click(1, 2, 'left'), (e: any) => {
      assert.equal(e.kind, 'backend_unavailable');
      assert.equal(e.retryable, false);
      return true;
    });
  } finally {
    setMouseBackendBaseUrl('');
    setKeyboardBackendBaseUrl('');
    server.close();
  }
});

await check('D2: KeyboardControlService reports deliveryUncertain on uncertain backend error', async () => {
  const http = await import('node:http');
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ success: false, errorKind: 'uncertain_execution', uncertain: true, error: 'uncertain' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  setKeyboardBackendBaseUrl(`http://127.0.0.1:${port}`);
  try {
    const service = new KeyboardControlService({ backend: new PowerShellKeyboardBackend() });
    const result = await service.type('hello');
    assert.equal(result.deliveryUncertain, true);
    assert.equal(result.verification.verified, false);
  } finally {
    setKeyboardBackendBaseUrl('');
    server.close();
  }
});

await check('D2: uncertain side-effecting execution SAFE_STOPs (no blind repeat); other verification failures re-observe', () => {
  const step: any = { id: 's1', description: 'click', toolName: 'computer.click', capability: 'computer.click', input: {}, status: 'failed', attempts: 1 };
  const type = classifyFailure({
    error: 'PowerShell execution timed out after submission; execution outcome is uncertain',
    step,
    result: { success: false, error: 'uncertain_execution', errorKind: 'execution_error', retryable: false } as any,
  });
  assert.equal(type, 'VERIFICATION_FAILURE');
  const policy = new RecoveryPolicy();
  const uncertain = policy.evaluate(type, {
    taskId: 't', step, error: 'PowerShell execution timed out after submission; outcome is uncertain',
    result: undefined, taskContext: {}, stepAttemptCount: 1, taskRecoveryCount: 1, history: [], signal: undefined,
  });
  assert.equal(uncertain.strategy, 'SAFE_STOP');
  assert.equal(uncertain.safeStop, true);

  const plain = policy.evaluate('VERIFICATION_FAILURE', {
    taskId: 't', step, error: 'Verification failed after click',
    result: undefined, taskContext: {}, stepAttemptCount: 1, taskRecoveryCount: 1, history: [], signal: undefined,
  });
  // Confirmed (non-uncertain) verification failure → RE_OBSERVE; AgentCore
  // obtains fresh evidence and does not silently re-execute (C2).
  assert.equal(plain.strategy, 'RE_OBSERVE');
  assert.equal(plain.safeStop, false);
});

await check('D2: goalRunner re-observes and never reports verified success after an uncertain action error', async () => {
  let observations = 0;
  let deciderCalls = 0;
  let performed = 0;
  let succeeded = 0;
  const clock: Clock = { now: () => Date.now(), sleep: async () => {} };
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: true, launch: false, focus: false },
    async observe() {
      observations++;
      return { activeWindow: { title: 'TestApp' }, visibleText: succeeded > 0 ? 'DONE' : 'READY' };
    },
    async perform() {
      performed++;
      if (performed === 1) {
        throw new ControlError('uncertain_execution', 'timed out after submission; execution outcome is uncertain', false, true);
      }
      succeeded++;
    },
  };
  const decider: Decider = {
    usesModel: false,
    async decide(ctx): Promise<Decision> {
      deciderCalls++;
      if (deciderCalls === 1) {
        assert.equal(ctx.stats.actions, 0);
        return { kind: 'act', action: { type: 'click', x: 10, y: 10 }, reason: 'first' };
      }
      if (deciderCalls === 2) {
        assert.ok(ctx.notes.some((n) => /uncertain/i.test(n)), 'uncertainty feedback reached decider');
        assert.equal(ctx.obs.visibleText, 'READY', 'fresh re-observation reflects uncertain state');
        return { kind: 'act', action: { type: 'click', x: 20, y: 20 }, reason: 'different action after re-observation' };
      }
      return { kind: 'done', summary: 'finished', evidence: { quote: 'DONE' } };
    },
  };
  const result = await runGoal({
    goal: 'click then finish', driver, decider, clock,
    limits: { settlePollMs: 1, settleStableMs: 1, settleTimeoutMs: 5 },
  });
  // N-1 (Round 4): a different side-effecting click after an uncertain outcome
  // is refused, so the fixed driver is never reached a second time.
  assert.equal(performed, 1, 'different side-effecting action after uncertainty never executed');
  assert.ok(result.steps.some((s) => s.kind === 'action-error' && s.uncertain === true), 'uncertain error recorded as action-error');
  assert.ok(result.steps.some((s) => s.kind === 'rejected-action' && /uncertain outcome/i.test(s.reason ?? '')), 'different action refused under the uncertainty lock');
  assert.ok(observations >= 2, `re-observation occurred after uncertain error (${observations})`);
  assert.equal(result.stats.actions, 0, 'no action counted as completed');
  assert.equal(result.verified, false, 'no verified success after an uncertain action');
  assert.equal(result.uncertain, true);
  assert.equal(result.status, 'failed');
});

console.log(`\nD1/D2 results: ${passed} passed`);
