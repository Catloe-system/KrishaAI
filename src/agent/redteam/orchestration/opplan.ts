/**
 * Red Team Plane — OPPLAN resolver (Red Team Phase 0).
 *
 * Port of Decepticon's OPPLAN middleware: objectives with dependencies,
 * acceptance criteria and per-objective budgets; dependency-ready
 * selection; blocked propagation. Pure functions — all persistence goes
 * through the caller (orchestrator + store).
 */

import type { Engagement, Objective } from '../types';

/** Structural plan validation: unknown deps, cycles, sane budgets. */
export function validatePlan(objectives: Objective[]): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const ids = new Set(objectives.map((o) => o.id));
  if (objectives.length === 0) problems.push('no objectives');
  for (const o of objectives) {
    for (const dep of o.dependsOn) {
      if (!ids.has(dep)) problems.push(`"${o.id}" depends on unknown "${dep}"`);
    }
    if (o.maxSpecialistRuns < 1) problems.push(`"${o.id}" has non-positive run budget`);
    if (o.acceptanceCriteria.length === 0) problems.push(`"${o.id}" has no acceptance criteria`);
  }
  // Cycle detection (DFS, gray/black coloring)
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>(objectives.map((o) => [o.id, WHITE]));
  const depsOf = (id: string): string[] => objectives.find((o) => o.id === id)?.dependsOn ?? [];
  const dfs = (node: string): void => {
    color.set(node, GRAY);
    for (const dep of depsOf(node)) {
      if (!color.has(dep)) continue; // unknown dep — already reported above
      const depColor = color.get(dep)!;
      if (depColor === GRAY) problems.push(`dependency cycle involving "${dep}"`);
      else if (depColor === WHITE) dfs(dep);
    }
    color.set(node, BLACK);
  };
  for (const o of objectives) {
    if (color.get(o.id) === WHITE) dfs(o.id);
  }
  return { ok: problems.length === 0, problems };
}

/** Objectives whose dependencies are all complete, in declaration order. */
export function readyObjectives(objectives: Objective[]): Objective[] {
  const byId = new Map(objectives.map((o) => [o.id, o]));
  return objectives.filter((o) => {
    if (o.state !== 'pending') return false;
    return o.dependsOn.every((dep) => byId.get(dep)?.state === 'complete');
  });
}

/**
 * Objectives that must flip to `blocked` because a dependency FAILED
 * (Decepticon: blocked propagation instead of silently retrying forever).
 */
export function blockedByFailures(objectives: Objective[]): Objective[] {
  const byId = new Map(objectives.map((o) => [o.id, o]));
  return objectives.filter((o) => {
    if (o.state !== 'pending') return false;
    return o.dependsOn.some((dep) => byId.get(dep)?.state === 'failed');
  });
}

/** Objective state transitions (blueprint §7.1). */
export function startObjective(o: Objective): Objective {
  return { ...o, state: 'in_progress', stateNote: undefined };
}

export function completeObjective(o: Objective, note?: string): Objective {
  return { ...o, state: 'complete', stateNote: note };
}

export function failObjective(o: Objective, reason: string): Objective {
  return { ...o, state: 'failed', stateNote: reason };
}

export function blockObjective(o: Objective, reason: string): Objective {
  return { ...o, state: 'blocked', stateNote: reason };
}

/** Engagement terminal state when nothing is ready/left. */
export function engagementTerminal(engagement: Engagement): 'complete' | 'blocked' | 'active' {
  const anyNonTerminal = engagement.objectives.some((o) => o.state === 'pending' || o.state === 'in_progress');
  if (anyNonTerminal) return 'active';
  const anyFailed = engagement.objectives.some((o) => o.state === 'failed' || o.state === 'blocked');
  return anyFailed ? 'blocked' : 'complete';
}
