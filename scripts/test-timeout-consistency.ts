/**
 * Timeout and cancellation consistency (STAGE 2) — SYNTHETIC.
 * ---------------------------------------------------------------------------
 * One ladder for a `computer.achieve` call (timeBudget.ts):
 *
 *     ceiling 110 s   the Agent Core's step timeout — also ABORTS the tool's
 *                     signal, so the run stops instead of going on unseen
 *     budget   90 s   the runner stops ITSELF inside this and reports it
 *     decision        never longer than the time LEFT in the budget
 *
 * Before: one vision call was allowed 150 s and the vision loop 15 minutes,
 * inside a step killed after 110 s; a step timeout orphaned the run; a failed
 * or timed-out screen session was re-run by recovery / replanning; a script
 * whose worker had been killed was replayed.
 *
 * Sections 1-6 use real timers only where a deadline IS the subject (each is
 * well under a second). Section 7 runs the REAL PowerShellWorker and
 * runMouseScript extracted from server.ts against fake processes — no
 * PowerShell is started. Nothing here touches a desktop or UI Automation.
 *
 * Run: npx --no-install tsx scripts/test-timeout-consistency.ts
 * (also part of `npm run test:repairs`)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import ts from 'typescript';
import { achieveGoal } from '../src/agent/computerUseGoal/achieve';
import { DEFAULT_LIMITS, runGoal } from '../src/agent/computerUseGoal/goalRunner';
import { ACHIEVE_FINISH_MARGIN_MS, ACHIEVE_RUN_BUDGET_MS, ACHIEVE_TOOL_TIMEOUT_MS, achieveToolTimeoutMs } from '../src/agent/computerUseGoal/timeBudget';
import { createComputerAchieveTool, createWhatsAppSendFileTool } from '../src/agent/computerUseGoal/computerAchieveTool';
import { createKrishaVisionCall, setVisionServerBaseUrl } from '../src/agent/computerUseGoal/krishaVision';
import { createVisionDecider } from '../src/agent/computerUseGoal/visionDecider';
import { AbortedError, BudgetExhaustedError, DecisionTimeoutError } from '../src/agent/computerUseGoal/computerUseTypes';
import type { ComputerDriver, Decision, Decider, DriverCapabilities } from '../src/agent/computerUseGoal/computerUseTypes';
import { RecoveryPolicy, isNeverRerunCapability } from '../src/agent/recovery/recoveryPolicy';
import { PlanEngine } from '../src/agent/planning/planEngine';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { PermissionManager } from '../src/agent/permissions';
import { TaskStore, MemoryStorage } from '../src/agent/taskState';
import type { AgentTool, PlanStep, ToolResult } from '../src/agent/types';
import type { Planner } from '../src/agent/planner';
import { NOTEPAD_TITLE, textWorld } from './fakeTextApp';

let passed = 0;
let failed = 0;
const t = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn();
    passed++;
    console.log('  ok  ', name);
  } catch (e: any) {
    failed++;
    console.log('  FAIL', name, '\n      ', e.message);
    process.exitCode = 1;
  }
};
const unhandled: unknown[] = [];
process.on('unhandledRejection', (err) => unhandled.push(err));

const CAPS: DriverCapabilities = { activeWindow: true, visibleText: true, readElement: false, launch: false, focus: false, clickText: false };
/** A screen that never changes and an action that does nothing: only time moves here. */
const staticWorld = (): ComputerDriver => ({
  capabilities: CAPS,
  observe: async () => ({ activeWindow: { title: NOTEPAD_TITLE }, visibleText: 'File Edit View', screen: { width: 1920, height: 1080 } }),
  perform: async () => {},
});
/** A decider that never answers unless its signal is aborted (a model call that hangs). */
const hangingDecider = (seen: AbortSignal[]): Decider => ({
  usesModel: true,
  decide: (_ctx, signal) =>
    new Promise<Decision>((_, reject) => {
      seen.push(signal as AbortSignal);
      signal?.addEventListener('abort', () => reject(new AbortedError('cut off')), { once: true });
    }),
});
const NOT_SUCCESS = (r: { status: string; verified: boolean; verification?: unknown }) => {
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(r.verification, undefined);
};

/* ================= 1. the ladder (pure) ================================== */
console.log('--- one ladder ---');
await t('ceiling, budget and margin agree, and every deadline is derived from them', async () => {
  assert.equal(ACHIEVE_TOOL_TIMEOUT_MS, 110_000);
  assert.equal(ACHIEVE_RUN_BUDGET_MS, 90_000);
  assert.equal(ACHIEVE_FINISH_MARGIN_MS, ACHIEVE_TOOL_TIMEOUT_MS - ACHIEVE_RUN_BUDGET_MS);
  assert.equal(ACHIEVE_FINISH_MARGIN_MS, 20_000);
  assert.ok(ACHIEVE_RUN_BUDGET_MS < ACHIEVE_TOOL_TIMEOUT_MS, 'the runner gives up before the ceiling kills it');
  assert.equal(achieveToolTimeoutMs(ACHIEVE_RUN_BUDGET_MS), ACHIEVE_TOOL_TIMEOUT_MS);
  assert.equal(achieveToolTimeoutMs(30_000), 50_000, 'a shorter budget keeps the same margin');
  assert.equal(DEFAULT_LIMITS.maxMs, ACHIEVE_RUN_BUDGET_MS, 'the runner\u2019s own default budget is the ladder\u2019s');
});

await t('the tool\u2019s step timeout is exactly the budget plus the margin — for any budget it is given', async () => {
  const w = textWorld();
  const achieve = createComputerAchieveTool({ driver: w.app.driver, clock: w.clock })[0];
  assert.equal(achieve.timeoutMs, 110_000);
  assert.deepEqual(achieve.retryPolicy, { maxAttempts: 1 });
  const short = createComputerAchieveTool({ driver: w.app.driver, clock: w.clock, limits: { maxMs: 30_000 } })[0];
  assert.equal(short.timeoutMs, 50_000);
  const wa = createWhatsAppSendFileTool({ driver: w.app.driver, clock: w.clock })[0];
  assert.equal(wa.timeoutMs, 110_000, 'the file handoff uses the same ladder');
});

/* ================= 2. a decision may never outlive the budget ============= */
console.log('--- a decision never outlives the time left (real timers, a few hundred ms) ---');
await t('a model call that hangs is cut off when the time left is used up: a TIME BUDGET, asked once, never re-asked', async () => {
  const seen: AbortSignal[] = [];
  const t0 = Date.now();
  const r = await runGoal({ driver: staticWorld(), goal: 'do the thing', decider: hangingDecider(seen), limits: { maxMs: 400 } });
  const elapsed = Date.now() - t0;
  NOT_SUCCESS(r);
  assert.equal(r.status, 'budget_exhausted');
  assert.match(String(r.reason), /time for a decision/);
  assert.equal(r.stats.modelCalls, 1, 'the call is not asked for again as if the reply were unusable');
  assert.equal(r.steps.some((s) => s.kind === 'invalid-decision'), false, 'a cut-off call is not an "unusable reply"');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].aborted, true, 'the call\u2019s own signal was aborted');
  assert.ok(elapsed < 3_000, `the runner did not wait for the ceiling (${elapsed} ms)`);
  assert.match(r.message, /I ran out of .* before reaching the goal/);
  assert.match(r.message, /did not confirm that the goal was reached/);
});

await t('a call that reports its own timeout (the vision adapter\u2019s error) ends the same way', async () => {
  const decider: Decider = {
    usesModel: true,
    decide: async () => {
      await new Promise((r) => setTimeout(r, 50));
      throw new DecisionTimeoutError('the vision call did not answer within 1 s');
    },
  };
  const r = await runGoal({ driver: staticWorld(), goal: 'g', decider, limits: { maxMs: 5_000 } });
  assert.equal(r.status, 'budget_exhausted');
  assert.match(String(r.reason), /time \(the vision call did not answer/);
  assert.equal(r.stats.modelCalls, 1);
});

await t('the model-call budget running out is a budget too — not a broken planner', async () => {
  let calls = 0;
  const decider: Decider = {
    usesModel: true,
    decide: async () => {
      calls++;
      throw new BudgetExhaustedError('the cloud-vision call budget for this minute is used up');
    },
  };
  const r = await runGoal({ driver: staticWorld(), goal: 'g', decider, limits: { maxMs: 5_000 } });
  assert.equal(r.status, 'budget_exhausted');
  assert.match(String(r.reason), /model-call budget/);
  assert.equal(calls, 1);
});

await t('an ordinary unusable reply is still asked for again, a bounded number of times', async () => {
  let calls = 0;
  const decider: Decider = { usesModel: true, decide: async () => { calls++; throw new Error('the reply was not a JSON object'); } };
  const r = await runGoal({ driver: staticWorld(), goal: 'g', decider, limits: { maxMs: 5_000 } });
  assert.equal(r.status, 'failed');
  assert.match(String(r.reason), /unusable decisions/);
  assert.equal(calls, DEFAULT_LIMITS.maxInvalidDecisions + 1);
});

await t('the runner stops ITSELF when the budget is spent, with its own account of the run', async () => {
  const w = textWorld({ startOpen: true });
  const decider: Decider = {
    usesModel: false,
    // Every step is a one-second wait on the run's own (fake) clock.
    decide: () => Promise.resolve({ kind: 'act', action: { type: 'wait', ms: 1_000 }, reason: 'give it time' } as Decision),
  };
  const r = await runGoal({ driver: w.app.driver, clock: w.clock, goal: 'g', decider, limits: { maxMs: 3_000 } });
  assert.equal(r.status, 'budget_exhausted');
  assert.equal(r.reason, 'time (3 s)');
  assert.equal(r.verified, false);
  assert.equal(r.verification, undefined);
  assert.equal(r.stats.actions, 4, 'four one-second waits were started inside a 3 s budget (the check is "over", so the last one starts at the limit); a fifth was not');
  assert.match(r.message, /I ran out of time \(3 s\) before reaching the goal\. I performed 4 actions so far\./);
  assert.match(r.message, /did not confirm that the goal was reached/);
});

/* ================= 3. the vision adapter reports what ended a call ======= */
console.log('--- the vision call: cancelled, timed out, or out of budget — by type ---');
type Reply = { status?: number; body?: unknown };
const realFetch = globalThis.fetch;
let fetchCalls: RequestInit[] = [];
let reply: ((init?: RequestInit) => Promise<Reply>) | null = null;
const hang = (init?: RequestInit) =>
  new Promise<Reply>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  });
const answer = (r: Reply) => async () => r;
setVisionServerBaseUrl('http://127.0.0.1:65535');
globalThis.fetch = (async (_url: any, init?: RequestInit) => {
  fetchCalls.push(init as RequestInit);
  const r = await reply!(init);
  const status = r.status ?? 200;
  return { ok: status < 400, status, json: async () => r.body } as any;
}) as typeof fetch;

await t('a call that does not answer in time is a DecisionTimeoutError', async () => {
  reply = hang;
  await assert.rejects(createKrishaVisionCall({ timeoutMs: 150 })({ prompt: 'p', signal: undefined }), (e: unknown) => e instanceof DecisionTimeoutError && /did not answer within/.test(e.message));
});
await t('a call stopped by the run is an AbortedError — before it is made and during it', async () => {
  const pre = new AbortController();
  pre.abort();
  const before = fetchCalls.length;
  await assert.rejects(createKrishaVisionCall({ timeoutMs: 5_000 })({ prompt: 'p', signal: pre.signal }), (e: unknown) => e instanceof AbortedError && !/timed out/.test(e.message));
  assert.equal(fetchCalls.length, before, 'an already-cancelled call is never sent');
  reply = hang;
  const ctl = new AbortController();
  const pending = createKrishaVisionCall({ timeoutMs: 5_000 })({ prompt: 'p', signal: ctl.signal });
  setTimeout(() => ctl.abort(), 30);
  const err = (await pending.catch((e) => e)) as Error;
  assert.ok(err instanceof AbortedError, `got ${err?.name}: ${err?.message}`);
  assert.equal(err instanceof DecisionTimeoutError, false, 'a cancellation is not reported as the adapter\u2019s own timeout');
});
await t('the emergency stop (423) is an abort; the call budget (429 / rate_limited) is a budget', async () => {
  reply = answer({ status: 423 });
  await assert.rejects(createKrishaVisionCall({ timeoutMs: 5_000 })({ prompt: 'p' }), (e: unknown) => e instanceof AbortedError && /emergency stop/.test(e.message));
  reply = answer({ status: 429 });
  await assert.rejects(createKrishaVisionCall({ timeoutMs: 5_000 })({ prompt: 'p' }), (e: unknown) => e instanceof BudgetExhaustedError);
  reply = answer({ body: { success: false, reason: 'rate_limited' } });
  await assert.rejects(createKrishaVisionCall({ timeoutMs: 5_000 })({ prompt: 'p' }), (e: unknown) => e instanceof BudgetExhaustedError);
  reply = answer({ body: { success: true, text: '{"kind":"blocked","reason":"cannot see"}' } });
  assert.equal(await createKrishaVisionCall({ timeoutMs: 5_000 })({ prompt: 'p' }), '{"kind":"blocked","reason":"cannot see"}');
});
await t('through the real runner: the vision decider\u2019s hung call ends the run as a time budget', async () => {
  reply = hang;
  const r = await runGoal({
    driver: staticWorld(),
    goal: 'g',
    decider: createVisionDecider(createKrishaVisionCall({ timeoutMs: 200 })),
    limits: { maxMs: 10_000 },
  });
  assert.equal(r.status, 'budget_exhausted');
  assert.match(String(r.reason), /time \(the vision call did not answer within/);
  assert.equal(r.stats.modelCalls, 1);
  assert.equal(r.verified, false);
});
await t('a cancelled vision call ends the run as ABORTED, not as a budget or a failure', async () => {
  reply = hang;
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 30);
  const r = await runGoal({ driver: staticWorld(), goal: 'g', decider: createVisionDecider(createKrishaVisionCall({ timeoutMs: 5_000 })), signal: ctl.signal, limits: { maxMs: 10_000 } });
  assert.equal(r.status, 'aborted');
  assert.equal(r.verified, false);
});
globalThis.fetch = realFetch;

/* ================= 4. cancellation reaches the driver ==================== */
console.log('--- cancellation reaches the driver and stops the run ---');
await t('the driver is told the run\u2019s signal, and told again when the run is over', async () => {
  const w = textWorld({ startOpen: true });
  await achieveGoal('Open Notepad and type hello', { driver: w.app.driver, clock: w.clock });
  assert.equal(w.app.signals.length, 2);
  assert.equal(w.app.signals[0], undefined, 'no signal was given for this run');
  assert.equal(w.app.signals[1], undefined, 'cleared in finally');
  const ctl = new AbortController();
  await achieveGoal('Open Notepad and type hello', { driver: w.app.driver, clock: w.clock, signal: ctl.signal });
  assert.equal(w.app.signals[2], ctl.signal, 'the run\u2019s signal');
  assert.equal(w.app.signals[3], undefined);
});

await t('a run that is cancelled before it starts does nothing and says so', async () => {
  const w = textWorld({ startOpen: true });
  const ctl = new AbortController();
  ctl.abort();
  const r = await achieveGoal('Open Notepad and type hello', { driver: w.app.driver, clock: w.clock, signal: ctl.signal });
  assert.equal(r.status, 'aborted');
  assert.equal(r.verified, false);
  assert.equal(w.app.log.length, 0);
  assert.equal(r.stats.actions, 0);
});

await t('a run cancelled on the way stops at once: nothing more is typed, nothing is claimed', async () => {
  const w = textWorld({ startOpen: true });
  const ctl = new AbortController();
  let advances = 0;
  w.clock.onAdvance = () => {
    w.app.pump();
    if (++advances === 1) ctl.abort(); // the stop arrives during the first pause after the first action
  };
  const r = await achieveGoal('Open Notepad and type hello', { driver: w.app.driver, clock: w.clock, signal: ctl.signal });
  assert.equal(r.status, 'aborted');
  assert.equal(r.verified, false);
  assert.equal(w.app.typedTexts().length, 0, 'the text was never typed after the stop');
  assert.match(r.message, /I stopped before finishing/);
  assert.match(r.message, /did not confirm that the goal was reached/);
  assert.equal(w.app.signals.at(-1), undefined, 'the driver holds no stale signal');
});

await t('the real tool, on the real clock: an app that never opens is given up inside the budget, far below the ceiling', async () => {
  const w = textWorld({ neverOpen: true });
  const tool = createComputerAchieveTool({ driver: w.app.driver, limits: { maxMs: 1_200 } })[0];
  assert.equal(tool.timeoutMs, 21_200, 'the ceiling follows the budget');
  const t0 = Date.now();
  const r = await tool.execute({ goal: 'Open Notepad and type hello' }, { signal: new AbortController().signal } as any);
  const elapsed = Date.now() - t0;
  assert.equal(r.success, false);
  assert.equal((r.output as any).outcomeLabel, 'honest-fail');
  assert.match(String(r.error), /ran out of time \(1 s\) before reaching the goal/);
  assert.equal(w.app.typedTexts().length, 0);
  assert.ok(elapsed < 15_000, `the run ended itself after ${elapsed} ms, not at the ${tool.timeoutMs} ms ceiling`);
});

await t('the real tool honours an abort within moments (real clock)', async () => {
  const w = textWorld({ neverOpen: true });
  const tool = createComputerAchieveTool({ driver: w.app.driver })[0];
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const t0 = Date.now();
  const r = await tool.execute({ goal: 'Open Notepad and type hello' }, { signal: ctl.signal } as any);
  const elapsed = Date.now() - t0;
  assert.equal(r.success, false);
  assert.equal((r.output as any).outcomeLabel, 'honest-fail');
  assert.match(String(r.error), /I stopped before finishing/);
  assert.equal(w.app.typedTexts().length, 0);
  assert.ok(elapsed < 2_500, `a stopped run carried on for ${elapsed} ms`);
});

/* ================= 5. the Agent Core ===================================== */
console.log('--- the Agent Core: the step deadline stops the tool, and nothing re-runs it ---');
function fixedPlanner(steps: PlanStep[]): Planner {
  return { makePlan: (goal) => ({ goal, steps, createdAt: Date.now(), revision: 1 }), proposeAlternative: () => null };
}
const makeStep = (id: string, toolName: string, capability: string, input: Record<string, unknown> = {}): PlanStep =>
  ({ id, description: `step ${id}`, toolName, capability, input, status: 'pending', attempts: 0 } as PlanStep);
/** A tool that works until its signal is aborted — like a screen run that reads and types. */
function slowTool(name: string, capability: string, timeoutMs: number, permissions: string[] = [], extra: Partial<AgentTool> = {}) {
  const signals: AbortSignal[] = [];
  const tool: AgentTool = {
    name,
    description: `slow ${name}`,
    category: 'computer',
    riskLevel: 'medium',
    cost: 'moderate',
    reliability: 0.8,
    capabilities: [capability],
    permissions: permissions as never,
    timeoutMs,
    retryPolicy: { maxAttempts: 1 },
    execute: async (_input, ctx): Promise<ToolResult> => {
      signals.push(ctx!.signal);
      return await new Promise<ToolResult>((_, reject) => {
        ctx!.signal.addEventListener('abort', () => reject(new AbortedError('stopped')), { once: true });
      });
    },
    ...extra,
  } as AgentTool;
  return { tool, signals };
}
function coreFor(tools: AgentTool[], planner: Planner, opts: { planning?: boolean; grants?: string[] } = {}) {
  const bus = new AgentEventBus();
  const registry = new ToolRegistry(bus);
  for (const tool of tools) registry.register(tool);
  const permissions = new PermissionManager();
  for (const g of opts.grants ?? []) permissions.grant(g as never);
  const events: string[] = [];
  for (const name of ['PLAN_REPLAN_REQUESTED', 'PLAN_REPLANNED', 'SAFE_STOP_TRIGGERED', 'RECOVERY_ATTEMPTED', 'TASK_STEP_RETRY', 'TOOL_RETRIED', 'RECOVERY_SAFE_STOP_ENFORCED']) bus.on(name, () => events.push(name));
  const core = new AgentCore({
    registry,
    events: bus,
    store: new TaskStore(new MemoryStorage()),
    permissions,
    planner,
    planning: opts.planning ? new PlanEngine({ registry, events: bus, permissions }) : undefined,
    maxAttemptsPerStep: 1,
    episodeLogger: { record: () => {}, readLines: () => [] } as any,
  });
  return { core, events, bus, permissions, registry };
}

await t('the step deadline aborts the TOOL\u2019S SIGNAL and is reported as a timeout', async () => {
  const { tool, signals } = slowTool('demo.slow', 'demo.slow', 150);
  const { core, events } = coreFor([tool], fixedPlanner([makeStep('s1', 'demo.slow', 'demo.slow')]));
  const t0 = Date.now();
  const task = await core.submit('take your time');
  assert.equal(Date.now() - t0 < 3_000, true);
  assert.equal(task.status, 'failed');
  const step = task.plan!.steps[0];
  assert.equal(step.status, 'failed');
  assert.equal(step.attempts, 1, 'the tool itself is not re-attempted (maxAttempts 1)');
  assert.match(String(step.error), /Step timed out after 150ms/);
  assert.equal(step.result?.errorKind, 'timeout');
  assert.equal(step.result?.retryable, false);
  assert.ok(signals.length >= 1);
  assert.equal(signals[0].aborted, true, 'the tool was told to stop');
  assert.equal((signals[0].reason as Error)?.message, 'step_timeout');
  assert.ok(signals.every((s) => s.aborted), 'every execution was stopped');
  // An ORDINARY tool may be re-run once by Phase 11 recovery (its own bounded
  // policy, unchanged here). The contrast with a screen-control run — never
  // re-run — is pinned in the next tests.
  assert.equal(signals.length, 2, `executed ${signals.length} times; events ${events.join()}`);
  assert.deepEqual(events, ['RECOVERY_ATTEMPTED']);
});

await t('a task cancellation reaches the tool\u2019s signal and the step is "cancelled", not "failed"', async () => {
  const { tool, signals } = slowTool('demo.slow', 'demo.slow', 10_000);
  const { core } = coreFor([tool], fixedPlanner([makeStep('s1', 'demo.slow', 'demo.slow')]));
  const { taskId, promise } = core.startTask('take your time');
  setTimeout(() => core.cancel(taskId), 60);
  const task = await promise;
  assert.equal(task.status, 'cancelled');
  assert.equal(task.plan!.steps[0].status, 'cancelled');
  assert.equal(signals[0].aborted, true);
});

await t('a timed-out screen-control step is never run again — not by retry, not by recovery, not by replanning', async () => {
  const { tool, signals } = slowTool('computer.achieve', 'computer.achieve', 150, ['screen.observation'], { capabilities: ['computer.achieve', 'computer.autonomous'] });
  const { core, events } = coreFor([tool], fixedPlanner([makeStep('s1', 'computer.achieve', 'computer.achieve', { goal: 'Open Notepad and type hello' })]), {
    planning: true,
    grants: ['screen.observation'],
  });
  const task = await core.submit('Open Notepad and type hello');
  assert.equal(task.status, 'failed');
  const step = task.plan!.steps[0];
  assert.equal(step.attempts, 1);
  assert.match(String(step.error), /Step timed out after 150ms/);
  assert.equal(step.result?.errorKind, 'timeout');
  assert.equal(signals.length, 1, `the screen-control run happened exactly ${signals.length} times`);
  assert.equal(signals[0].aborted, true);
  assert.ok(events.includes('SAFE_STOP_TRIGGERED'), `recovery stopped it: ${events.join()}`);
  assert.ok(!events.includes('PLAN_REPLAN_REQUESTED'), `no replanned retry: ${events.join()}`);
  assert.ok(!events.includes('RECOVERY_ATTEMPTED') && !events.includes('TASK_STEP_RETRY') && !events.includes('TOOL_RETRIED'), events.join());
});

await t('the real tool under the core: a verified text entry completes the step; a mismatched one fails it', async () => {
  const good = textWorld({ startOpen: true });
  const g = coreFor(createComputerAchieveTool({ driver: good.app.driver, clock: good.app.clock }), fixedPlanner([makeStep('s1', 'computer.achieve', 'computer.achieve', { goal: 'Open Notepad and type hello' })]), { grants: ['screen.observation', 'mouse.control', 'keyboard.control'] });
  assert.equal((await g.core.submit('Open Notepad and type hello')).status, 'completed');
  const bad = textWorld({ startOpen: true, dropChars: 1 });
  const b = coreFor(createComputerAchieveTool({ driver: bad.app.driver, clock: bad.app.clock }), fixedPlanner([makeStep('s1', 'computer.achieve', 'computer.achieve', { goal: 'Open Notepad and type hello' })]), { grants: ['screen.observation', 'mouse.control', 'keyboard.control'] });
  const task = await b.core.submit('Open Notepad and type hello');
  assert.equal(task.status, 'failed');
  assert.equal(bad.app.typedTexts().length, 1, 'typed once');
  assert.ok(!b.events.includes('TASK_STEP_RETRY'));
});

/* ================= 6. recovery and replanning ============================ */
console.log('--- recovery and the planner never repeat a screen-control run ---');
await t('recovery stops for a screen-control run, whatever went wrong — and only for it', async () => {
  const policy = new RecoveryPolicy();
  const ctxFor = (step: Record<string, unknown>, failureType: string) =>
    ({ taskId: 't', step, error: 'boom', result: { success: false }, taskContext: {}, stepAttemptCount: 1, taskRecoveryCount: 1, history: [], signal: undefined, failureType }) as any;
  const screen = { id: 's1', description: 'type', toolName: 'computer.achieve', capability: 'computer.achieve', input: {}, status: 'failed', attempts: 1 };
  const file = { id: 's2', description: 'send', toolName: 'whatsapp.send_file', capability: 'whatsapp.send_file', input: {}, status: 'failed', attempts: 1 };
  for (const type of ['VERIFICATION_FAILURE', 'TIMEOUT', 'TRANSIENT', 'STALE_STATE', 'FOCUS_LOST', 'TOOL_FAILURE', 'TARGET_NOT_FOUND', 'UNKNOWN']) {
    for (const step of [screen, file]) {
      const d = policy.evaluate(type as never, ctxFor(step, type));
      assert.equal(d.strategy, 'SAFE_STOP', `${type} on ${String(step.toolName)}`);
      assert.equal(d.safeStop, true);
      assert.match(d.reason, /never repeats a screen-control run/);
    }
  }
  // The same failures on steps that are NOT screen-control runs keep their strategies.
  const read = { id: 's3', description: 'read', toolName: 'filesystem.read', capability: 'filesystem.read', input: {}, status: 'failed', attempts: 1 };
  assert.notEqual(policy.evaluate('TRANSIENT' as never, ctxFor(read, 'TRANSIENT')).strategy, 'SAFE_STOP');
  assert.notEqual(policy.evaluate('STALE_STATE' as never, ctxFor(read, 'STALE_STATE')).strategy, 'SAFE_STOP');
  // A step named only by its capability is recognised too.
  const byName = { id: 's4', description: 'achieve', toolName: 'computer.achieve', input: {}, status: 'failed', attempts: 1 };
  assert.equal(policy.evaluate('TIMEOUT' as never, ctxFor(byName, 'TIMEOUT')).strategy, 'SAFE_STOP');
  assert.equal(isNeverRerunCapability('computer.achieve'), true);
  assert.equal(isNeverRerunCapability('whatsapp.send_file'), true);
  assert.equal(isNeverRerunCapability('computer.click'), false);
  assert.equal(isNeverRerunCapability(undefined), false);
});

await t('the planner refuses to plan a retry of a screen-control run; other screen tools can still be replanned', async () => {
  const bus = new AgentEventBus();
  const registry = new ToolRegistry(bus);
  const permissions = new PermissionManager();
  permissions.grant('screen.observation');
  const stub = (name: string, capability: string, perms: string[] = []): AgentTool =>
    ({ name, description: '', category: 'computer', riskLevel: 'medium', capabilities: [capability], permissions: perms as never, timeoutMs: 1_000, execute: async () => ({ success: false, error: 'x' }) }) as AgentTool;
  registry.register(stub('computer.achieve', 'computer.achieve', ['screen.observation']));
  registry.register(stub('computer.click', 'computer.click'));
  const engine = new PlanEngine({ registry, events: bus, permissions });
  const achieveStep = { id: 's1', description: 'type into Notepad', toolName: 'computer.achieve', capability: 'computer.achieve', input: { goal: 'Open Notepad and type hello' }, status: 'failed', attempts: 1 };
  engine.attachPlan('t', 'type into Notepad', [achieveStep as PlanStep]);
  for (const [error, kind] of [['the text in "Untitled - Notepad" does not match what you asked for', 'execution_error'], ['Step timed out after 110000ms', 'timeout'], ['Verification failed after computer.achieve', 'verification_failed']]) {
    const r = engine.proposeReplan('t', 's1', error, kind);
    assert.equal(r.replanned, false, kind);
    assert.equal(r.refusedBecause, 'not_replannable');
    assert.match(r.reason, /replanned retry would repeat a screen-control run/);
    assert.equal(r.correctiveSteps, undefined);
  }
  const wa = { id: 'w1', description: 'send the file', toolName: 'whatsapp.send_file', capability: 'whatsapp.send_file', input: {}, status: 'failed', attempts: 1 };
  engine.attachPlan('t2', 'send the file', [wa as PlanStep]);
  assert.equal(engine.proposeReplan('t2', 'w1', 'could not confirm', 'verification_failed').replanned, false);
  // A single click is not a screen-control session: its bounded replanning is unchanged.
  const click = { id: 'c1', description: 'click Save', toolName: 'computer.click', capability: 'computer.click', input: {}, status: 'failed', attempts: 1 };
  engine.attachPlan('t3', 'click Save', [click as PlanStep]);
  const r = engine.proposeReplan('t3', 'c1', 'nothing happened', 'execution_error');
  assert.equal(r.replanned, true);
  assert.deepEqual(r.correctiveSteps?.map((s) => s.toolName), ['screen.observe', 'computer.click']);
});

/* ================= 7. the real PowerShell worker ========================= */
console.log('--- the PowerShell worker and script runner (real code from server.ts, fake processes) ---');
const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
const snippetStart = serverSrc.indexOf('const MOUSE_PS_TIMEOUT_MS = 20_000;');
const snippetEnd = serverSrc.indexOf('// When Krisha uses the real desktop mouse');
assert.ok(snippetStart > 0 && snippetEnd > snippetStart, 'the worker code was found in server.ts');
const snippet = serverSrc.slice(snippetStart, snippetEnd);
assert.ok(snippet.includes('class PowerShellWorker {') && snippet.includes('async function runMouseScript('));
const workerJs = ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;

class FakeProc extends EventEmitter {
  killed = false;
  written: string[] = [];
  echo = true;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin: EventEmitter & { write: (s: string) => void };
  constructor() {
    super();
    this.stdin = Object.assign(new EventEmitter(), {
      write: (s: string) => {
        this.written.push(s);
        this.onWrite(s);
      },
    });
  }
  onWrite(s: string): void {
    const m = s.match(/Write-Output "REQDONE (\d+)"/);
    if (m && this.echo) setImmediate(() => this.stdout.emit('data', Buffer.from(`out-${m[1]}\r\nREQDONE ${m[1]}\r\n`)));
  }
  override kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit('exit', null, 'SIGTERM'));
    return true;
  }
}
function workerWorld(opts: { echo?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const execCalls: unknown[][] = [];
  let echo = opts.echo ?? true;
  const api = new Function(
    '_spawn',
    'execFile',
    'process',
    `${workerJs}\nreturn { PowerShellWorker, runMouseScript, mouseWorker, MOUSE_PS_TIMEOUT_MS };`
  )(
    () => {
      const p = new FakeProc();
      p.echo = echo;
      procs.push(p);
      return p as never;
    },
    async (...args: unknown[]) => {
      execCalls.push(args);
      return { stdout: 'fallback-out' };
    },
    process
  ) as { PowerShellWorker: any; runMouseScript: (s: string, ms?: number) => Promise<string>; mouseWorker: { kill(): void }; MOUSE_PS_TIMEOUT_MS: number };
  return { ...api, procs, execCalls, setEcho: (v: boolean) => { echo = v; } };
}
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

await t('a script goes to the persistent worker line by line, with its completion marker', async () => {
  const w = workerWorld();
  assert.equal(await w.runMouseScript('Write-Output 7'), 'out-1');
  assert.equal(w.procs.length, 1);
  assert.equal(w.procs[0].written[0], 'Write-Output 7\nWrite-Output "REQDONE 1"\n');
  assert.equal(await w.runMouseScript('Write-Output 8'), 'out-2', 'the same worker answers the next call');
  assert.equal(w.procs.length, 1);
  assert.equal(w.MOUSE_PS_TIMEOUT_MS, 20_000);
});

await t('a TIMED-OUT script is not replayed: the worker is killed, the failure is reported, the next call gets a fresh worker', async () => {
  const w = workerWorld({ echo: false });
  await assert.rejects(w.runMouseScript('Click-Mouse left', 40), /timed out/);
  assert.equal(w.execCalls.length, 0, 'the one-shot fallback would have clicked a second time');
  assert.equal(w.procs[0].killed, true, 'the hung worker was killed');
  assert.equal(w.procs.length, 1);
  await tick(); // let the killed worker report its exit
  // A late reply from the killed worker must not pollute the next request.
  w.procs[0].stdout.emit('data', Buffer.from('late REQDONE 1\r\n'));
  w.setEcho(true);
  assert.equal(await w.runMouseScript('Write-Output 9', 2_000), 'out-2');
  assert.equal(w.procs.length, 2, 'a fresh worker was started for the next call');
});

await t('the killed worker\u2019s LATE exit neither retires the new worker nor fails the request that runs on it', async () => {
  const w = workerWorld({ echo: false });
  const first = w.runMouseScript('Click-Mouse left', 30).catch((e: Error) => e.message);
  // The next request starts the moment the first one is given up on — before
  // the killed worker has reported its exit.
  const second = w.runMouseScript('Write-Output next').catch((e: Error) => `rejected: ${e.message}`);
  await tick(5); // the first request is now running on a worker that never answers
  w.setEcho(true); // the fresh worker, started later, will answer
  assert.match(String(await first), /timed out/);
  assert.equal(await second, 'out-2', 'the request on the new worker completes normally');
  assert.equal(w.procs[0].killed, true);
  assert.equal(w.procs[0].written.length, 1);
  assert.equal(w.procs[1].killed, false, 'the new worker is still in service');
  assert.equal(await w.runMouseScript('Write-Output more'), 'out-3');
  assert.equal(w.procs.length, 2, 'and it is reused — no worker is leaked');
  assert.equal(w.execCalls.length, 0);
});

await t('a script whose worker DIED mid-run is not replayed either', async () => {
  const w = workerWorld({ echo: false });
  const pending = w.runMouseScript('Type-Text hello');
  await tick();
  w.procs[0].emit('exit', 1, null);
  await assert.rejects(pending, /exited/);
  assert.equal(w.execCalls.length, 0, 'half a text may have been typed: it is not typed again');
});

await t('the fallback (one-shot PowerShell) is used only when the worker could not be used at all', async () => {
  const w = workerWorld({ echo: false });
  const pending = w.runMouseScript('Write-Output 1');
  await tick();
  w.procs[0].emit('error', new Error('spawn powershell.exe ENOENT'));
  assert.equal(await pending, 'fallback-out');
  assert.equal(w.execCalls.length, 1);
  assert.equal(w.execCalls[0][0], 'powershell.exe');
  assert.deepEqual(w.execCalls[0][1], ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'Write-Output 1']);
});

await t('a stop that kills the worker rejects the script in flight — it is not left pending and not replayed', async () => {
  const w = workerWorld({ echo: false });
  const pending = w.runMouseScript('Click-Mouse left');
  const settled = pending.then(() => 'resolved', (e: Error) => `rejected: ${e.message}`);
  await tick();
  w.mouseWorker.kill();
  assert.equal(await settled, 'rejected: PowerShell worker exited');
  assert.equal(w.execCalls.length, 0);
  w.setEcho(true);
  assert.equal(await w.runMouseScript('Write-Output 2'), 'out-2', 'a later call still works after a stop');
  assert.equal(w.procs.length, 2);
});

await t('requests are serialized and each gets its own answer; an overflowing queue is refused, never silently queued', async () => {
  const w = workerWorld({ echo: false });
  const a = w.runMouseScript('Write-Output a');
  const b = w.runMouseScript('Write-Output b');
  await tick();
  assert.equal(w.procs[0].written.length, 1, 'the second script waits for the first to finish');
  assert.match(w.procs[0].written[0], /REQDONE 1/);
  w.procs[0].stdout.emit('data', Buffer.from('answer-a\nREQDONE 1\n'));
  assert.equal(await a, 'answer-a');
  await tick();
  assert.match(w.procs[0].written[1], /Write-Output b\nWrite-Output "REQDONE 2"/);
  w.procs[0].stdout.emit('data', Buffer.from('answer-b\nREQDONE 2\n'));
  assert.equal(await b, 'answer-b');
  // The worker's own queue is bounded: the ninth of eight pending requests is refused.
  const worker = new w.PowerShellWorker();
  const runs = Array.from({ length: 9 }, (_, i) => worker.run(`Write-Output ${i}`, 60).catch((e: Error) => e.message));
  const results = await Promise.all(runs);
  assert.equal(results.filter((r) => r === 'PowerShell worker queue full').length, 1, 'the ninth request is refused');
  assert.equal(results.filter((r) => /timed out/.test(String(r))).length, 8, 'the other eight each end as a reported timeout');
  // Nothing is left behind: the worker that served a and b is still in service.
  w.procs[0].echo = true;
  assert.equal(await w.runMouseScript('Write-Output z'), 'out-3');
  assert.equal(w.procs[0].killed, false);
});

await t('no unhandled rejection was produced by any stopped or timed-out operation', async () => {
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

console.log(`\n${passed} passed, ${failed} failed (synthetic: no desktop, no PowerShell process, no UI Automation, no model)`);
if (failed > 0) process.exitCode = 1;
