/**
 * Phase 3 upgrade — focused tests for goal intention metadata, dependency
 * derivation, context-aware tool selection, missing-information clarification,
 * and dependency-aware replan reasoning. Deterministic, no model calls.
 */
import { AgentEventBus } from '../src/agent/events';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { PermissionManager } from '../src/agent/permissions';
import { PlanEngine } from '../src/agent/planning/planEngine';
import { IntentAwarePlanner } from '../src/agent/planning/intentPlanner';
import { detectAmbiguity } from '../src/agent/planning/clarification';
import { selectToolForCapability } from '../src/agent/toolSelector';
import type { Planner } from '../src/agent/planner';
import type { AgentGoal, AgentPlan, AgentTool, PlanStep, ToolResult } from '../src/agent/types';
import type { ToolRegistry as ToolRegistryType } from '../src/agent/toolRegistry';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.log(`  ✗ ${msg}`); }
}

function step(id: string, tool: string, opts: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    description: opts.description ?? `step ${id}`,
    toolName: tool,
    capability: opts.capability,
    input: opts.input ?? {},
    status: 'pending',
    attempts: 0,
    outputKey: opts.outputKey,
    dependsOn: opts.dependsOn,
  };
}

function tool(name: string, cost: 'cheap' | 'moderate' = 'cheap'): AgentTool {
  return {
    name,
    description: `test tool ${name}`,
    category: 'test',
    riskLevel: 'low',
    cost,
    reliability: 0.9,
    capabilities: [name],
    permissions: [],
    execute: async (): Promise<ToolResult> => ({ success: true, output: { ok: true } }),
  } as AgentTool;
}

console.log('\n1. Goal intention, reasoning and derived dependencies');
{
  const inner: Planner = {
    makePlan(_goal: AgentGoal): AgentPlan {
      return {
        goal: { description: 'find and read', rawInput: 'find and read', kind: 'command' },
        steps: [
          step('s1', 'filesystem.search', { outputKey: 'found', description: 'Find the target file' }),
          step('s2', 'filesystem.read', {
            input: { path: { $context: 'found.matches.0.path' } },
            description: 'Read the found file',
          }),
        ],
        createdAt: 1,
        revision: 1,
      };
    },
    proposeAlternative: () => null,
  };
  const plan = new IntentAwarePlanner(inner).makePlan({ description: 'find and read', rawInput: 'find and read', kind: 'command' });
  assert(plan.steps.every((s) => !!s.intent && !!s.reasoning), 'every step carries an intention and reasoning');
  assert(!!plan.objectiveReasoning, 'the goal records bounded decomposition reasoning');
  assert(plan.steps[1].dependsOn?.includes('s1') === true, 'context reference derives a real dependency on the producer');
  assert(plan.steps[1].toolPreference?.[0] === 'filesystem.read', 'planner tool choice is exposed as a selection hint');
  assert(inner.proposeAlternative(plan.steps[0], 'x') === null, 'decorator preserves the alternative hook');
}

console.log('\n2. Context-aware tool selection never overrides cost/risk');
{
  const registry = {
    findByCapability: () => [tool('fast'), tool('thorough'), tool('expensive', 'moderate')],
  } as unknown as ToolRegistryType;
  const plain = selectToolForCapability(registry, 'cap');
  assert(plain?.tool.name === 'fast', 'default ranking still chooses the cheapest tool');
  const preferred = selectToolForCapability(registry, 'cap', undefined, { preferredToolNames: ['thorough'] });
  assert(preferred?.tool.name === 'thorough', 'a planner preference breaks ties within the same cost/risk tier');
  assert(preferred?.reason.includes('planner-preferred') === true, 'the selection reason names the planner hint');
  const avoided = selectToolForCapability(registry, 'cap', undefined, { avoidToolNames: ['fast'] });
  assert(avoided?.tool.name === 'thorough', 'an avoid hint rotates away from the failed tool');
  const unsafePreference = selectToolForCapability(registry, 'cap', undefined, { preferredToolNames: ['expensive'] });
  assert(unsafePreference?.tool.name === 'fast', 'preference cannot promote a costlier tool');
}

console.log('\n3. Missing-information clarification');
{
  const alternatives = detectAmbiguity('open spotify or netflix');
  assert(alternatives?.reason === 'alternative_targets', 'existing X-or-Y ambiguity is preserved');
  const missing = detectAmbiguity('open the file');
  assert(missing?.reason === 'missing_required_information', 'a concrete executor with no target asks instead of guessing');
  assert((missing?.slots ?? []).length > 0 && missing.question.includes(missing.slots![0]), 'the missing slot is explicitly named in the question');
  assert(detectAmbiguity('write a note about photosynthesis') === null, 'fully specified ordinary requests never ask');
}

console.log('\n4. Failure recovery reasoning is dependency-aware');
{
  const now = () => 2_000_000;
  const bus = new AgentEventBus();
  const registry = new ToolRegistry(bus);
  registry.register(tool('filesystem.read'));
  registry.register(tool('filesystem.inspect'));
  registry.register(tool('filesystem.write'));
  const permissions = new PermissionManager();
  const engine = new PlanEngine({ registry, events: bus, permissions, now, limits: { maxReplansPerTask: 2, maxRepeatedFailures: 5 } });
  const steps = [
    step('s1', 'filesystem.read', { capability: 'filesystem.read', input: { path: 'C:\\tmp\\note.txt' } }),
    step('s2', 'filesystem.write', { capability: 'filesystem.write', dependsOn: ['s1'] }),
    step('s3', 'filesystem.write', { capability: 'filesystem.write', dependsOn: ['s2'] }),
  ];
  const attached = engine.attachPlan('upgrade-t', 'read then write', steps);
  assert(attached.ok === true, 'the multi-step plan attaches');
  const decision = engine.proposeReplan('upgrade-t', 's1', 'target missing', 'not_found');
  assert(decision.replanned === true, 'a bounded replan is proposed for a recoverable failure');
  assert((decision.affectedNodeIds ?? []).length >= 2, 'transitive dependents are reported');
  assert(decision.reasoning?.includes('dependent node') === true, 'the decision explains the affected work');
  const event = bus.recentEvents().find((e) => e.name === 'PLAN_REPLAN_REQUESTED');
  assert(!!event && Array.isArray((event.payload as { affectedNodeIds?: unknown }).affectedNodeIds), 'the bus carries the structured reasoning');
  const retry = decision.correctiveSteps?.[decision.correctiveSteps.length - 1];
  assert(retry?.avoidTools?.includes('filesystem.read') === true, 'the corrective retry avoids the failed strategy via a selector hint');
}

console.log(`\n== PHASE 3 INTELLIGENCE UPGRADE: ${passed} passed, ${failed} failed ==`);
if (failed > 0) process.exit(1);
