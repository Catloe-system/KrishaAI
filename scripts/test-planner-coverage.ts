import assert from 'node:assert/strict';
import { HeuristicPlanner, extractGoal } from '../src/agent/planner';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { TaskStore } from '../src/agent/taskState';
import { ToolRegistry } from '../src/agent/toolRegistry';

const planner = new HeuristicPlanner();
const requests = [
  'Look at my screen and tell me what you see.',
  'In Notepad, type the exact requested sentence. Do not perform any other action.',
  'Open YouTube, search for the requested item, and play it.',
];
for (const request of requests) {
  const plan = planner.makePlan(extractGoal(request));
  console.log(request, plan.steps.map(s => s.toolName), plan.planningError ?? '');
  assert.ok(!plan.planningError, plan.planningError);
  assert.ok(plan.steps.some(s => s.toolName !== 'system.note' && s.toolName !== 'chat.report'));
  if (plan.steps[0].toolName === 'computer.achieve') assert.equal(plan.steps[0].input.goal, request);
}

let actions = 0;
const events = new AgentEventBus();
const registry = new ToolRegistry(events);
registry.register({
  name: 'test.first', description: 'Fixture', category: 'test', riskLevel: 'low',
  execute: async () => { actions++; return { success: true }; },
});
const core = new AgentCore({
  registry, events, store: new TaskStore(),
  planner: {
    makePlan: goal => ({
      goal, createdAt: Date.now(), revision: 1,
      steps: ['test.first', 'test.unavailable'].map((toolName, index) => ({
        id: String(index), toolName, description: toolName, input: {}, status: 'pending', attempts: 0,
      })),
    }),
    proposeAlternative: () => null,
  },
});
const blocked = await core.submit('Do both steps. Do not perform any other action.');
assert.equal(blocked.status, 'failed');
assert.equal(actions, 0);
console.log('Unavailable required tool blocked the entire plan before execution.');

let attempts = 0;
const failureBus = new AgentEventBus();
const failureRegistry = new ToolRegistry(failureBus);
failureRegistry.register({
  name: 'fixture.fail', description: 'Fixture failure', category: 'test', riskLevel: 'low',
  execute: async () => { attempts++; return { success: false, error: 'fixture unavailable' }; },
});
const failureCore = new AgentCore({
  registry: failureRegistry, events: failureBus, store: new TaskStore(), maxAttemptsPerStep: 1,
  planner: {
    makePlan: goal => ({ goal, createdAt: Date.now(), revision: 1, steps: [{
      id: 'f', toolName: 'fixture.fail', description: 'Fixture', input: {}, status: 'pending', attempts: 0,
    }] }),
    proposeAlternative: () => null,
  },
});
for (let i = 0; i < 3; i++) await failureCore.submit('Repeat fixture operation');
const stopped = await failureCore.submit('Repeat fixture operation');
assert.equal(attempts, 3);
assert.match(stopped.error ?? '', /same tool failure/i);
console.log('Repeated identical failures stopped the next attempt.');
