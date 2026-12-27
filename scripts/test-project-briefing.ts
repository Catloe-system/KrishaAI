import assert from 'node:assert/strict';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { PermissionManager } from '../src/agent/permissions';
import { HeuristicPlanner, extractGoal, isMultiStepRequest } from '../src/agent/planner';
import { ProjectEngine, createProjectTools, buildProjectBriefing, type ProjectFs } from '../src/agent/projects';
import { MemoryStorage, TaskStore } from '../src/agent/taskState';
import { ToolRegistry } from '../src/agent/toolRegistry';

const root = 'C:/fixture/Example';
const fs: ProjectFs = {
  list: async () => ({
    ok: true,
    entries: [{ name: 'package.json', kind: 'file', size: 30, modifiedAt: 1 }],
  }),
  readHead: async () => ({ ok: true, content: '{"name":"example"}' }),
};
const storage = new MemoryStorage();
const projects = new ProjectEngine({ fs, storage });
assert.equal((await projects.approveRoot(root)).ok, true);
assert.equal((await projects.index(root)).ok, true);
await projects.status(root, {
  goal: 'Ship the editor',
  progress: 'Preview implemented',
  completed: ['Preview'],
  blockers: ['Export test failing'],
});

const restored = new ProjectEngine({ fs, storage });
const profile = restored.profile(root)!;
const stale = buildProjectBriefing(profile, profile.lastIndexedAt + 31 * 60 * 1000);
assert.equal(stale.indexStale, true);
assert.ok(stale.nextSteps.some((s) => s.includes('Refresh')));
assert.equal(stale.source, 'recorded_project_status');

const request = `show project briefing for ${root}`;
assert.equal(isMultiStepRequest(request), true);
const plan = new HeuristicPlanner().makePlan(extractGoal(request));
assert.equal(plan.steps[0].toolName, 'project.status');
assert.equal(plan.steps[0].input.root, root);
const events = new AgentEventBus();
const registry = new ToolRegistry(events);
registry.registerAll(createProjectTools({ projects: restored }));
const permissions = new PermissionManager();
permissions.grant('memory.access');
const core = new AgentCore({ registry, events, permissions, store: new TaskStore() });
const task = await core.submit(request);
assert.equal(task.status, 'completed');
const output = task.plan?.steps[0].result?.output as {
  briefing: { goal: string; blockers: string[]; nextSteps: string[] };
};
assert.equal(output.briefing.goal, 'Ship the editor');
assert.deepEqual(output.briefing.blockers, ['Export test failing']);
assert.ok(output.briefing.nextSteps[0].includes('Export test failing'));
assert.ok(task.summary?.includes('Export test failing'));
console.log('Project briefing integration passed');
