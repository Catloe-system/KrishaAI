/** Simulated goal verification through the actual AgentCore loop. */
import assert from 'node:assert/strict';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { TaskStore } from '../src/agent/taskState';
import { ToolRegistry } from '../src/agent/toolRegistry';
import type { Planner } from '../src/agent/planner';
import type { AgentTool, PlanStep } from '../src/agent/types';

async function run(tool: AgentTool, goal: string, steps?: PlanStep[]) {
  const events = new AgentEventBus();
  const registry = new ToolRegistry(events);
  registry.register(tool);
  const planner: Planner = {
    makePlan: (g) => ({
      goal: g, createdAt: Date.now(), revision: 1,
      steps: steps ?? [{ id: 's1', toolName: tool.name, description: goal, input: {}, status: 'pending', attempts: 0 }],
    }),
    proposeAlternative: () => null,
  };
  const core = new AgentCore({ registry, events, planner, store: new TaskStore(), maxAttemptsPerStep: 1 });
  const task = await core.submit(goal);
  return { task, events: events.recentEvents().map((event) => event.name) };
}

const base = {
  description: 'Synthetic test tool', category: 'test', riskLevel: 'low' as const,
};
const note = await run({ ...base, name: 'system.note', execute: async () => ({ success: true }) }, 'Do the work');
assert.equal(note.task.verification?.outcome, 'uncertain');
assert.equal(note.task.verification?.evidence?.kind, 'none');
assert.ok(!note.events.includes('TASK_COMPLETED'));

const unverified = await run({ ...base, name: 'test.action', execute: async () => ({ success: true }) }, 'Change the value');
assert.equal(unverified.task.status, 'uncertain');
assert.equal(unverified.task.verification?.evidence?.kind, 'tool_success');
assert.ok(unverified.events.includes('TASK_UNCERTAIN'));
assert.ok(!unverified.events.includes('TASK_COMPLETED'));

let value = 'before';
const verified = await run({
  ...base, name: 'test.change',
  execute: async () => { value = 'after'; return { success: true }; },
  verifyGoal: () => value === 'after'
    ? { kind: 'independent', source: 'fixture.state', detail: 'Observed expected value.' }
    : undefined,
}, 'Change the value');
assert.equal(verified.task.verification?.outcome, 'pass');
assert.ok(verified.events.includes('TASK_COMPLETED'));

const read = await run({
  ...base, name: 'test.read',
  execute: async () => ({ success: true, output: { value } }),
  verifyGoal: (_goal, step) => (step.result?.output as { value?: string })?.value === value
    ? { kind: 'independent', source: 'fixture.state', detail: 'Read matches current state.' }
    : undefined,
}, 'Read the value');
assert.equal(read.task.verification?.outcome, 'pass');

const uncertain = await run({
  ...base, name: 'test.uncertain',
  execute: async () => ({ success: true, output: { uncertain: true } }),
  verifyGoal: () => ({ kind: 'independent', source: 'fixture.state', detail: 'Not accepted for uncertain steps.' }),
}, 'Change the value');
assert.notEqual(uncertain.task.verification?.outcome, 'pass');
assert.ok(!uncertain.events.includes('TASK_COMPLETED'));
console.log('Outcome truth: 5 passed, 0 failed (simulated)');
