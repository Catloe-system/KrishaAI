/**
 * Completion integrity (STAGE 2) — SYNTHETIC.
 * ---------------------------------------------------------------------------
 * Krisha must tell apart: requested / attempted / executed / independently
 * verified / failed-or-unverified. This suite pins the boundary where a
 * screen task becomes a "success":
 *
 *   - the tool (`computer.achieve`) reports success ONLY when the runner's
 *     deterministic verifier confirmed the result on its own fresh read;
 *   - a typed-but-mismatched, typed-but-unreadable or missing text is a
 *     FAILURE with the evidence in its message — never a success;
 *   - a MODEL's "done" cannot override the verifier, and a "done" the runner
 *     can only back with a quote or with criteria the model declared itself
 *     is reported as NOT CONFIRMED, not as success;
 *   - a tool that merely returned ok is "uncertain" for the Agent Core — only
 *     independent evidence makes a task 'pass', and only then is a verified
 *     episode recorded.
 *
 * Everything runs the REAL tool, runner, Agent Core and episode builder
 * against a synthetic Notepad (scripts/fakeTextApp.ts). No desktop, no
 * PowerShell, no UI Automation, no model.
 *
 * Run: npx --no-install tsx scripts/test-completion-integrity.ts
 * (also part of `npm run test:repairs`)
 */
import assert from 'node:assert/strict';
import { createComputerAchieveTool } from '../src/agent/computerUseGoal/computerAchieveTool';
import { NOTEPAD_TITLE, textWorld } from './fakeTextApp';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { PermissionManager } from '../src/agent/permissions';
import { TaskStore, MemoryStorage } from '../src/agent/taskState';
import type { AgentTool, PlanStep, ToolResult } from '../src/agent/types';
import type { Planner } from '../src/agent/planner';
import type { ComputerDriver, DriverCapabilities } from '../src/agent/computerUseGoal/computerUseTypes';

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

type World = ReturnType<typeof textWorld> | { driver: ComputerDriver; clicked: () => boolean };
const GOAL = 'Open Notepad and type hello world';

const toolFor = (w: World, extra: Record<string, unknown> = {}): AgentTool =>
  createComputerAchieveTool({
    driver: ('app' in w ? w.app.driver : w.driver),
    ...('clock' in w && w.clock ? { clock: (w as any).clock } : {}),
    ...extra,
  } as any)[0];

async function runTool(w: World, goal = GOAL, extra: Record<string, unknown> = {}) {
  const tool = toolFor(w, extra);
  const result = await tool.execute({ goal }, { signal: new AbortController().signal } as any);
  const step = {
    id: 's1',
    description: goal,
    toolName: 'computer.achieve',
    capability: 'computer.achieve',
    input: { goal },
    status: 'running',
    attempts: 1,
    result,
  } as PlanStep;
  const evidence = tool.verifyGoal?.({ rawInput: goal } as any, step);
  return { result, output: (result.output ?? {}) as Record<string, any>, evidence, tool };
}

console.log('--- the tool: what counts as success ---');
await t('VERIFIED: success only with the verifier\u2019s own evidence, and the goal evidence is "independent" only then', async () => {
  const w = textWorld({ startOpen: true });
  const { result, output, evidence, tool } = await runTool(w);
  assert.equal(result.success, true);
  assert.equal(output.verified, true);
  assert.equal(output.verification?.method, 'verifier');
  assert.equal(output.outcomeLabel, 'verified-pass');
  assert.equal(output.route, 'recipe');
  assert.equal(output.modelCalls, 0);
  assert.equal(output.summary, output.message, 'the task report carries the same sentence as the answer');
  assert.match(output.message, /read the document back/);
  assert.equal(tool.timeoutMs, 110_000, 'one ceiling for the whole step');
  assert.deepEqual(tool.retryPolicy, { maxAttempts: 1 }, 'a retry would repeat real keystrokes');
  assert.deepEqual(
    { kind: evidence?.kind, source: evidence?.source, effect: evidence?.effect },
    { kind: 'independent', source: 'computer.goal_runner', effect: 'state_changing' }
  );
  // The episode gets action KINDS and results — never the typed text or the document.
  const stepsJson = JSON.stringify(output.episodeSteps);
  assert.ok(!stepsJson.includes('hello world'), `episode steps leak text: ${stepsJson}`);
  assert.ok(output.episodeSteps.every((s: any) => s.text === undefined && s.goal === undefined));
  assert.ok(output.episodeSteps.some((s: any) => s.type === 'type' && s.result === 'ok'));
  assert.equal(output.episodeSteps.at(-1).result, 'pass');
});

await t('the goal evidence is only for the goal that was actually asked for', async () => {
  const w = textWorld({ startOpen: true });
  const tool = toolFor(w);
  const result = await tool.execute({ goal: GOAL }, { signal: new AbortController().signal } as any);
  const step = { input: { goal: GOAL }, result, status: 'completed' } as PlanStep;
  assert.ok(tool.verifyGoal?.({ rawInput: 'something else' } as any, step) === undefined);
  assert.ok(tool.verifyGoal?.({ rawInput: `${GOAL} ` } as any, step)?.kind === 'independent', 'surrounding space is not a different goal');
});

await t('MISMATCH: typed once, read back, different — a FAILURE that shows both texts', async () => {
  const w = textWorld({ startOpen: true, dropChars: 1 });
  const { result, output, evidence } = await runTool(w);
  assert.equal(result.success, false);
  assert.equal(result.errorKind, 'execution_error');
  assert.equal(result.retryable, false);
  assert.equal(output.verified, false);
  assert.equal(output.verification, undefined);
  assert.equal(output.outcomeLabel, 'honest-fail');
  assert.equal(evidence, undefined, 'no independent evidence for a failed goal');
  assert.match(String(result.error), /does not match what you asked for/);
  assert.match(String(result.error), /"hello world"/);
  assert.match(String(result.error), /"ello world"/);
  assert.deepEqual(w.app.typedTexts(), ['hello world'], 'not typed again');
});

await t('MISSING: keystrokes that never landed — an empty document is not a success', async () => {
  const w = textWorld({ startOpen: true, swallowKeys: true });
  const { result, output, evidence } = await runTool(w);
  assert.equal(result.success, false);
  assert.equal(output.outcomeLabel, 'honest-fail');
  assert.equal(evidence, undefined);
  assert.match(String(result.error), /is empty/);
});

await t('UNSUPPORTED retrieval: typed, but nothing could confirm it — NOT a success', async () => {
  const w = textWorld({ startOpen: true, exposes: 'unavailable' });
  const { result, output, evidence } = await runTool(w);
  assert.equal(w.app.doc, 'hello world', 'the text was typed (that is what was asked for)');
  assert.equal(result.success, false, 'typed is not verified');
  assert.equal(output.verified, false);
  assert.equal(output.outcomeLabel, 'honest-fail');
  assert.equal(evidence, undefined);
  assert.match(String(result.error), /could not read it back/);
  assert.match(String(result.error), /not going to claim it worked/);
});

await t('INACCESSIBLE: the verifier\u2019s own read fails — the run cannot end as success', async () => {
  const w = textWorld({ startOpen: true });
  const blind: ComputerDriver = {
    ...w.app.driver,
    readTextControls: async () => {
      throw new Error('UI Automation is busy');
    },
  };
  const tool = createComputerAchieveTool({ driver: blind, clock: w.clock } as any)[0];
  const result = await tool.execute({ goal: GOAL }, { signal: new AbortController().signal } as any);
  assert.equal(result.success, false);
  assert.equal((result.output as any).outcomeLabel, 'honest-fail');
  assert.equal((result.output as any).verified, false);
  assert.match(String(result.error), /could not be read \(UI Automation is busy\)|could not confirm/);
  assert.deepEqual(w.app.typedTexts(), ['hello world']);
});

await t('APPLICATION/CONTROL UNAVAILABLE: nothing is typed and nothing is claimed', async () => {
  const noControl = textWorld({ startOpen: true, noTextControl: true });
  const a = await runTool(noControl);
  assert.equal(a.result.success, false);
  assert.equal(a.output.outcomeLabel, 'honest-fail');
  assert.equal(noControl.app.log.length, 0);
  const neverOpens = textWorld({ neverOpen: true });
  const b = await runTool(neverOpens);
  assert.equal(b.result.success, false);
  assert.equal(neverOpens.app.typedTexts().length, 0);
  assert.equal(neverOpens.app.stray.length, 0);
  assert.match(String(b.result.error), /did not come to the front/);
});

await t('no goal, or an empty one: an input error, nothing executed', async () => {
  const w = textWorld();
  const tool = toolFor(w);
  const r = await tool.execute({}, { signal: new AbortController().signal } as any);
  assert.equal(r.success, false);
  assert.equal(r.errorKind, 'invalid_input');
  assert.equal(w.app.log.length, 0);
});

console.log('--- a MODEL\u2019s claim is not proof ---');
/** A screen the model loop can work on: names only, a click changes them. */
function visionWorld(before: string, after: string) {
  let clicked = false;
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: false, launch: false, focus: false, clickText: false, readContent: false } as DriverCapabilities,
    observe: async () => ({
      activeWindow: { title: NOTEPAD_TITLE },
      visibleText: clicked ? after : before,
      screen: { width: 1920, height: 1080 },
    }),
    perform: async (a) => {
      if (a.type === 'click') clicked = true;
    },
  };
  return { driver, clicked: () => clicked };
}
const scripted = (...replies: string[]) => {
  let i = 0;
  const calls: string[] = [];
  const visionCall = async ({ prompt }: { prompt: string }) => {
    calls.push(prompt);
    const reply = replies[Math.min(i, replies.length - 1)];
    i++;
    return reply;
  };
  return { visionCall, calls };
};
const CLICK = '{"kind":"act","action":{"type":"click","x":10,"y":10},"reason":"press Save"}';

await t('"done" with a quote that is NOT on screen is rejected; the run fails with the model\u2019s claim nowhere in the result', async () => {
  const w = visionWorld('File Edit View', 'File Edit View');
  const v = scripted(CLICK, '{"kind":"done","summary":"Done! The file was saved successfully.","evidence":{"quote":"Saved"}}');
  const { result, output, evidence } = await runTool(w as any, 'click the Save button in Notepad', { visionCall: v.visionCall });
  assert.equal(result.success, false);
  assert.equal(output.outcomeLabel, 'honest-fail');
  assert.equal(evidence, undefined);
  assert.ok(!String(result.error).includes('saved successfully'), 'the model\u2019s summary is not repeated as fact');
  assert.match(String(result.error), /could not confirm|not on the screen/);
});

await t('"done" before any action is rejected, however often it is repeated', async () => {
  const w = visionWorld('Saved', 'Saved');
  const v = scripted('{"kind":"done","summary":"Done","evidence":{"quote":"Saved"}}');
  const { result, output } = await runTool(w as any, 'click the Save button in Notepad', { visionCall: v.visionCall });
  assert.equal(result.success, false);
  assert.equal(w.clicked(), false, 'nothing was clicked');
  assert.equal(output.outcomeLabel, 'honest-fail');
  assert.ok(output.modelCalls >= 2 && output.modelCalls <= 3, `asked ${output.modelCalls} times`);
});

await t('a "done" the runner can only back with the model\u2019s own quote or criteria is NOT CONFIRMED at the tool', async () => {
  // The quote really appeared after the click: the runner accepts it (method
  // evidence-quote) — the tool still refuses to call that a verified success.
  const quoted = visionWorld('File Edit View', 'File Edit View Saved');
  const q = scripted(CLICK, '{"kind":"done","summary":"Saved","evidence":{"quote":"Saved"}}');
  const a = await runTool(quoted as any, 'click the Save button in Notepad', { visionCall: q.visionCall });
  assert.equal(a.result.success, false, 'a quote is the model\u2019s evidence description, not an independent check');
  assert.equal(a.result.errorKind, 'verification_failed');
  assert.equal(a.output.outcomeLabel, 'unverified-pass');
  assert.equal(a.output.verified, false);
  assert.equal(a.evidence, undefined);
  assert.match(String(a.result.error), /could not confirm/);
  assert.match(String(a.result.error), /not going to claim it worked/);
  // Criteria the model declared itself: the same rule.
  const criteria = visionWorld('File Edit View', 'File Edit View Saved');
  const c = scripted(
    '{"kind":"act","action":{"type":"click","x":10,"y":10},"reason":"press Save","criteria":[{"textIncludes":"Saved"}]}',
    '{"kind":"done","summary":"Saved","evidence":{"quote":"Saved"}}'
  );
  const b = await runTool(criteria as any, 'click the Save button in Notepad', { visionCall: c.visionCall });
  assert.equal(b.result.success, false, 'model-generated criteria are not proof');
  assert.equal(b.result.errorKind, 'verification_failed');
  assert.equal(b.output.outcomeLabel, 'unverified-pass');
  assert.equal(b.evidence, undefined);
});

console.log('--- the Agent Core: what becomes of a task ---');
function fixedPlanner(steps: PlanStep[]): Planner {
  return { makePlan: (goal) => ({ goal, steps, createdAt: Date.now(), revision: 1 }), proposeAlternative: () => null };
}
function makeStep(id: string, toolName: string, capability: string, input: Record<string, unknown>): PlanStep {
  return { id, description: `step ${id}`, toolName, capability, input, status: 'pending', attempts: 0 } as PlanStep;
}
function coreFor(tools: AgentTool[], planner: Planner, grants: string[] = []) {
  const bus = new AgentEventBus();
  const registry = new ToolRegistry(bus);
  for (const tool of tools) registry.register(tool);
  const permissions = new PermissionManager();
  for (const g of grants) permissions.grant(g as never);
  const episodes: any[] = [];
  const core = new AgentCore({
    registry,
    events: bus,
    store: new TaskStore(new MemoryStorage()),
    permissions,
    planner,
    maxAttemptsPerStep: 1,
    episodeLogger: { record: (e: unknown) => { episodes.push(e); }, readLines: () => [] } as any,
  });
  return { core, episodes, bus };
}
const SCREEN_GRANTS = ['screen.observation', 'mouse.control', 'keyboard.control'];
const screenPlan = (goal: string) => fixedPlanner([makeStep('s1', 'computer.achieve', 'computer.achieve', { goal })]);

await t('a VERIFIED run: the step completes, the task passes, the episode is verified — and holds no screen text', async () => {
  const w = textWorld({ startOpen: true, initialText: 'SYNTHETIC OLD LINE' });
  const tools = createComputerAchieveTool({ driver: w.app.driver, clock: w.clock });
  const { core, episodes } = coreFor(tools, screenPlan(GOAL), SCREEN_GRANTS);
  const task = await core.submit(GOAL);
  assert.equal(task.status, 'completed', task.summary);
  assert.equal(task.verification.outcome, 'pass');
  assert.equal(task.verification.evidence?.kind, 'independent');
  const step = task.plan!.steps[0];
  assert.equal(step.status, 'completed');
  assert.equal(step.verified, true);
  assert.equal(step.result?.verified, true);
  assert.match(task.summary, /read the document back/);
  assert.equal(episodes.length, 1);
  const episode = JSON.stringify(episodes[0]);
  assert.equal(episodes[0].verified, true);
  assert.equal(episodes[0].outcome, 'pass');
  assert.equal(episodes[0].outcome_label, 'verified-pass');
  assert.equal(episodes[0].verification?.method, 'verifier');
  assert.equal(episodes[0].domain, 'screen');
  assert.ok(!episode.includes('SYNTHETIC OLD LINE'), `the episode holds the document content: ${episode}`);
  assert.ok(!episode.includes('Text editor'), 'no accessible name from the screen');
  assert.ok(episodes[0].steps.every((s: any) => s.text === undefined), 'only action kinds and results');
});

await t('a MISMATCHED run: the task FAILS, the summary is the runner\u2019s evidence, the episode is not verified', async () => {
  const w = textWorld({ startOpen: true, dropChars: 1 });
  const tools = createComputerAchieveTool({ driver: w.app.driver, clock: w.clock });
  const { core, episodes } = coreFor(tools, screenPlan(GOAL), SCREEN_GRANTS);
  const task = await core.submit(GOAL);
  assert.equal(task.status, 'failed');
  assert.equal(task.verification.outcome, 'fail');
  assert.equal(task.plan!.steps[0].status, 'failed');
  assert.ok(!/^Done/.test(task.summary), 'never "Done"');
  assert.match(task.summary, /does not match what you asked for/);
  assert.match(task.summary, /"ello world"/);
  // The episode of a failed task is a FAILURE: never verified, never a
  // reusable success. (The runner's "honest-fail" label lives in the tool
  // output; the core only attaches runner evidence to completed steps.)
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].verified, false);
  assert.equal(episodes[0].outcome, 'fail');
  assert.notEqual(episodes[0].outcome_label, 'verified-pass');
});

await t('a typed-but-unreadable run: FAILS — it is never "completed", never a learned success', async () => {
  const w = textWorld({ startOpen: true, exposes: 'unavailable' });
  const tools = createComputerAchieveTool({ driver: w.app.driver, clock: w.clock });
  const { core, episodes } = coreFor(tools, screenPlan(GOAL), SCREEN_GRANTS);
  const task = await core.submit(GOAL);
  assert.equal(task.status, 'failed');
  assert.equal(task.verification.outcome, 'fail');
  assert.equal(task.plan!.steps[0].status, 'failed');
  assert.match(task.summary, /not going to claim it worked/);
  assert.equal(episodes[0].verified, false);
  assert.equal(w.app.doc, 'hello world', 'the text itself was typed');
});

await t('a tool that merely returned ok is "uncertain" — not "pass"', async () => {
  const okTool: AgentTool = {
    name: 'demo.report',
    description: 'returns ok without any check',
    category: 'test',
    riskLevel: 'low',
    cost: 'cheap',
    reliability: 1,
    capabilities: ['demo.report'],
    permissions: [],
    verification: { strategy: 'self_reported', description: 'none' },
    execute: async (): Promise<ToolResult> => ({ success: true, output: { summary: 'all good' } }),
  } as AgentTool;
  const { core } = coreFor([okTool], fixedPlanner([makeStep('s1', 'demo.report', 'demo.report', {})]));
  const task = await core.submit('run the demo report');
  assert.equal(task.plan!.steps[0].status, 'completed');
  assert.equal(task.verification.outcome, 'uncertain', 'tool success alone is not a verified goal');
  assert.equal(task.verification.evidence?.kind, 'self_reported');
});

await t('a tool that returns ok with verified:false fails its step (the core\u2019s own gate)', async () => {
  const claims: AgentTool = {
    name: 'demo.claim',
    description: 'says ok but was not verified',
    category: 'test',
    riskLevel: 'low',
    cost: 'cheap',
    reliability: 1,
    capabilities: ['demo.claim'],
    permissions: [],
    execute: async (): Promise<ToolResult> => ({ success: true, output: { verified: false, summary: 'I think it worked' } }),
  } as AgentTool;
  const { core } = coreFor([claims], fixedPlanner([makeStep('s1', 'demo.claim', 'demo.claim', {})]));
  const task = await core.submit('run the demo claim');
  assert.equal(task.status, 'failed');
  assert.equal(task.plan!.steps[0].status, 'failed');
  assert.match(String(task.plan!.steps[0].error), /Verification failed/);
});

console.log(`\n${passed} passed, ${failed} failed (synthetic: no desktop, no PowerShell, no UI Automation, no model)`);
if (failed > 0) process.exitCode = 1;
