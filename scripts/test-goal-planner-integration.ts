/**
 * Exercises screen-goal routing through AgentCore with a simulated driver.
 * No desktop input or model calls are made.
 */
import assert from 'node:assert/strict';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { PermissionManager } from '../src/agent/permissions';
import { PlanEngine } from '../src/agent/planning/planEngine';
import { TaskStore } from '../src/agent/taskState';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { runGoal } from '../src/agent/computerUseGoal/goalRunner';
import type { Clock, ComputerDriver, Decider } from '../src/agent/computerUseGoal/computerUseTypes';

async function runCase(changeScreen: boolean) {
  const events = new AgentEventBus();
  const registry = new ToolRegistry(events);
  const permissions = new PermissionManager();
  const planning = new PlanEngine({ registry, events });
  let visibleText = '';
  let actions = 0;
  let time = 0;
  const clock: Clock = {
    now: () => time,
    sleep: async (ms) => { time += Math.max(1, ms); },
  };
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: false, launch: false, focus: false },
    observe: async () => ({ activeWindow: { title: 'Notepad' }, visibleText }),
    perform: async (action) => {
      assert.equal(action.type, 'type');
      actions++;
      if (changeScreen && action.type === 'type') visibleText += action.text;
    },
  };
  const decider: Decider = {
    usesModel: false,
    decide: async () => actions === 0
      ? { kind: 'act', action: { type: 'type', text: 'hello' } }
      : { kind: 'blocked', reason: 'The expected text did not appear.' },
  };
  registry.register({
    name: 'computer.achieve',
    description: 'Simulated screen goal',
    category: 'test',
    riskLevel: 'low',
    capabilities: ['computer.achieve'],
    permissions: [],
    timeoutMs: 5_000,
    verifyGoal: (goal, step) => {
      const output = step.result?.output as { verified?: boolean } | undefined;
      return step.input.goal === goal.rawInput && output?.verified
        ? { kind: 'independent', source: 'simulated.goal_runner', detail: 'Simulated screen text matched.' }
        : undefined;
    },
    execute: async (input) => {
      const result = await runGoal({
        goal: String(input.goal),
        driver, decider, clock,
        limits: { settlePollMs: 1, settleStableMs: 1, settleTimeoutMs: 10 },
        verifiers: [{
          name: 'text',
          check: async (obs) => ({ ok: obs.visibleText === 'hello', detail: 'Check simulated text' }),
        }],
      });
      return { success: result.verified, output: { status: result.status, verified: result.verified } };
    },
  });
  const core = new AgentCore({ registry, events, permissions, planning, store: new TaskStore() });
  const task = await core.submit('open notepad and type hello');
  assert.equal(task.plan?.steps[0].toolName, 'computer.achieve');
  assert.equal(actions, 1);
  assert.equal(task.status, changeScreen ? 'completed' : 'failed');
}

await runCase(true);
await runCase(false);
console.log('Goal planner integration: 2 passed, 0 failed');
