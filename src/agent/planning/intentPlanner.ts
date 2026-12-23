/**
 * Phase 3 upgrade — intention, reasoning and dependency annotation decorator.
 *
 * This is NOT a second planner. It delegates to the existing planner stack and
 * enriches the resulting plan with deterministic, bounded metadata:
 *   - explicit per-step action intentions and decision reasoning;
 *   - dependencies derived from the plan's OWN $context references;
 *   - planner tool preferences for the existing context-aware tool selector.
 *
 * All values are additive and optional. Execution still goes through the
 * single Agent Core → ToolRegistry → SafetyGate path.
 */
import type { Planner } from '../planner';
import type { AgentGoal, AgentPlan, PlanStep } from '../types';

const MAX_TEXT = 180;

function clip(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1)}…` : clean;
}

/** Collect `$context: key.path` references from a step input (bounded). */
function contextKeys(value: unknown, out: string[] = []): string[] {
  if (out.length >= 8) return out;
  if (typeof value === 'string') {
    const match = value.match(/^\$context:\s*([A-Za-z0-9_.-]+)/);
    if (match) out.push(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) contextKeys(item, out);
  } else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record['$context'] === 'string') out.push(record['$context']);
    for (const [key, item] of Object.entries(record)) {
      if (key !== '$context') contextKeys(item, out);
    }
  }
  return out;
}

function intentFor(step: PlanStep, index: number, total: number): string {
  const tool = step.toolName || step.capability || 'action';
  if (index === total - 1 && /report|note|chat/i.test(tool)) {
    return 'Report the verified outcome to the user';
  }
  return `Use ${tool} to ${clip(step.description)}`;
}

function reasoningFor(step: PlanStep, index: number, dependencies: string[]): string {
  if (index === 0 && dependencies.length === 0) {
    return 'First executable capability chosen for this goal';
  }
  if (dependencies.length > 0) {
    return `Runs after ${dependencies.map((id) => clip(id)).join(', ')} because its input consumes context produced there`;
  }
  return 'Independent step included to satisfy the goal; no prior context reference was declared';
}

export class IntentAwarePlanner implements Planner {
  constructor(private readonly inner: Planner) {}

  makePlan(goal: AgentGoal): AgentPlan {
    const plan = this.inner.makePlan(goal);
    const total = plan.steps.length;
    const producerByOutputKey = new Map<string, string>();
    plan.steps.forEach((step) => {
      if (step.outputKey) producerByOutputKey.set(step.outputKey, step.id);
    });

    plan.steps.forEach((step, index) => {
      const dependencies = [...(step.dependsOn ?? [])];
      for (const key of contextKeys(step.input)) {
        const root = key.split('.')[0];
        const producer = producerByOutputKey.get(root);
        if (producer && producer !== step.id && !dependencies.includes(producer)) dependencies.push(producer);
      }
      if (dependencies.length > 0) step.dependsOn = dependencies;

      // A planner-chosen concrete tool is a tie-break hint, never an override
      // of cost/risk ordering or the SafetyGate.
      if (step.toolName) step.toolPreference = [step.toolName];
      step.intent = clip(intentFor(step, index, total));
      step.reasoning = clip(reasoningFor(step, index, step.dependsOn ?? []));
    });

    plan.objectiveReasoning = clip(
      `Decomposed "${goal.description}" into ${total} bounded step(s); ` +
      'each step records why it was selected and which earlier context it depends on'
    );
    return plan;
  }

  proposeAlternative(step: PlanStep, error: string): PlanStep | null {
    return this.inner.proposeAlternative(step, error) ?? null;
  }
}
