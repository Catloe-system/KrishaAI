/**
 * achieve.ts
 * ---------------------------------------------------------------------------
 * THE entry point. Replace whatever currently handles "do this on the screen"
 * with a call to achieveGoal().
 *
 *   1. A deterministic recipe fully covers the goal   -> 0 model calls
 *   2. Otherwise, a vision call is connected          -> 1 model call per step
 *   3. A recipe that fails falls back to (2), told what it already did
 *   4. Nothing available                              -> honest "can't do this"
 *
 * The returned RunResult.message is evidence-based and safe to show or speak
 * as-is: it never claims success that was not verified.
 * ---------------------------------------------------------------------------
 */

import type {
  ActionPolicy,
  Action,
  Clock,
  ComputerDriver,
  Limits,
  Recipe,
  RunEvent,
  RunResult,
  RunStats,
} from './computerUseTypes';
import { runGoal } from './goalRunner';
import { createVisionDecider, type VisionCall } from './visionDecider';
import { calculatorRecipe } from './calculatorRecipe';
import { chromeRecipe } from './chromeRecipe';
import { openAppRecipe } from './openAppRecipe';
import { whatsappWebRecipe } from './whatsappWebRecipe';
import { youtubePlayRecipe } from './youtubeRecipe';
import { textEntryRecipe } from './textEntryRecipe';
import type { DriverCapabilities, RecipePlan } from './computerUseTypes';

/** Order matters: the more specific recipe first. */
export const DEFAULT_RECIPES: Recipe[] = [
  calculatorRecipe,
  youtubePlayRecipe,
  whatsappWebRecipe,
  chromeRecipe,
  // Typing into an application ("Open Notepad and type ..."): before the bare
  // open-app recipe, which must not claim a request that also asks for text.
  textEntryRecipe,
  openAppRecipe,
];

export function matchRecipe(goal: string, caps: DriverCapabilities, recipes: Recipe[] = DEFAULT_RECIPES): RecipePlan | null {
  for (const r of recipes) {
    const plan = r.match(goal, caps);
    if (plan) return plan;
  }
  return null;
}

export interface AchieveDeps {
  driver: ComputerDriver;
  /** Your EXISTING vision/planner call. Optional; without it only recipes can run. */
  visionCall?: VisionCall;
  recipes?: Recipe[];
  policy?: ActionPolicy;
  requestApproval?: (action: Action, reason: string) => Promise<boolean>;
  limits?: Partial<Limits>;
  /** Wire this to Krisha's emergency stop / cancel button. */
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  clock?: Clock;
  onEvent?: (e: RunEvent) => void;
  /** Let the vision loop take over when a recipe cannot finish. Default true. */
  fallbackToVision?: boolean;
  /** Up to 3 learned lessons for the goal (verified episodes / corrections only).
   * Only the vision path receives them; the deterministic recipe path is unchanged. */
  lessons?: (goal: string) => string[];
}

export type AchieveRoute = 'recipe' | 'vision' | 'recipe+vision' | 'none';
export interface AchieveResult extends RunResult {
  route: AchieveRoute;
  recipeId?: string;
}

const addStats = (a: RunStats, b: RunStats): RunStats => ({
  steps: a.steps + b.steps,
  actions: a.actions + b.actions,
  modelCalls: a.modelCalls + b.modelCalls,
  observations: a.observations + b.observations,
  doneClaims: a.doneClaims + b.doneClaims,
  ms: a.ms + b.ms,
});

const emptyStats = (): RunStats => ({ steps: 0, actions: 0, modelCalls: 0, observations: 0, doneClaims: 0, ms: 0 });

/**
 * The general loop spends ONE MODEL CALL per step, and a model call is orders
 * of magnitude slower than a local screen read. Two rules keep that inside the
 * time a caller can wait (see timeBudget.ts):
 *  - the run's own time budget (`maxMs`, from the caller or the runner default)
 *    is checked between steps and ends the run honestly;
 *  - one decision may never take longer than the time LEFT in that budget, so
 *    a slow call ends as a time budget instead of outliving the run.
 * The project's own cloud-vision budget caps the calls per minute on top of
 * that.
 */
const VISION_LIMITS: Partial<Limits> = {
  maxSteps: 8,
  maxActions: 24,
};

export async function achieveGoal(goalInput: string, deps: AchieveDeps): Promise<AchieveResult> {
  // The driver is told which signal can stop this run, so a screen read or an
  // input call that is in flight when the run is stopped (emergency stop, the
  // caller's deadline) is abandoned instead of finishing unseen.
  deps.driver.setAbortSignal?.(deps.signal);
  try {
    return await runAchieve(goalInput, deps);
  } finally {
    deps.driver.setAbortSignal?.(undefined);
  }
}

async function runAchieve(goalInput: string, deps: AchieveDeps): Promise<AchieveResult> {
  const goal = typeof goalInput === 'string' ? goalInput.trim() : '';
  if (!goal) {
    return { status: 'failed', goal, verified: false, message: 'I need a goal to work on, for example "open Notepad".', reason: 'empty goal', steps: [], stats: emptyStats(), route: 'none' };
  }
  if (goal.length > 1000) {
    return { status: 'failed', goal: goal.slice(0, 80), verified: false, message: 'That request is too long for me to carry out on the screen. Could you shorten it?', reason: 'goal too long', steps: [], stats: emptyStats(), route: 'none' };
  }

  const shared = {
    driver: deps.driver,
    policy: deps.policy,
    requestApproval: deps.requestApproval,
    signal: deps.signal,
    shouldStop: deps.shouldStop,
    clock: deps.clock,
    onEvent: deps.onEvent,
  };

  const plan = matchRecipe(goal, deps.driver.capabilities, deps.recipes);
  let recipeResult: RunResult | null = null;

  if (plan) {
    recipeResult = await runGoal({
      ...shared,
      goal,
      decider: plan.decider,
      verifiers: plan.verifiers,
      describeSuccess: plan.describeSuccess,
      allowedWindows: plan.allowedWindows,
      limits: { ...plan.limits, ...deps.limits },
      requireActionBeforeDone: plan.requireActionBeforeDone,
    });
    const declined = recipeResult.status === 'needs_user' && /^you declined/.test(recipeResult.reason ?? '');
    // A recipe that can judge its own goal (allowVisionFallback === false) has
    // the last word: its outcome IS the evidence, and a model loop could only
    // repeat what it already did without being able to check it.
    const mayFallBack = plan.allowVisionFallback !== false && !!deps.visionCall && deps.fallbackToVision !== false;
    const finalForRecipe = recipeResult.status === 'success' || recipeResult.status === 'aborted' || declined || !mayFallBack;
    if (finalForRecipe) {
      return { ...recipeResult, route: 'recipe', recipeId: plan.recipeId };
    }
  }

  if (!deps.visionCall) {
    return {
      status: 'failed',
      goal,
      verified: false,
      message: "I can't do that one on my own yet: no built-in routine covers it and no vision planner is connected.",
      reason: 'no recipe matched and no vision call was provided',
      steps: [],
      stats: emptyStats(),
      route: 'none',
    };
  }

  const initialNotes = recipeResult
    ? [
        `A scripted attempt (${plan!.description}) did not finish: ${recipeResult.reason ?? recipeResult.status}.`,
        `It had already performed ${recipeResult.stats.actions} action(s), so the screen may be partly changed. Look at the current screen before acting.`,
      ]
    : [];

  const visionResult = await runGoal({
    ...shared,
    goal,
    decider: createVisionDecider(deps.visionCall),
    limits: { ...VISION_LIMITS, ...deps.limits },
    initialNotes,
    lessons: deps.lessons ? deps.lessons(goal) : undefined,
  });

  if (!recipeResult) return { ...visionResult, route: 'vision' };
  return {
    ...visionResult,
    steps: [...recipeResult.steps, ...visionResult.steps],
    stats: addStats(recipeResult.stats, visionResult.stats),
    route: 'recipe+vision',
    recipeId: plan!.recipeId,
  };
}
