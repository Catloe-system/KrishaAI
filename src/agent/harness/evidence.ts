/**
 * Shared execution lifecycle & evidence contract for Krisha's harness.
 *
 * Pure, isomorphic TypeScript (no React, no Node APIs, no external deps).
 * Connects AgentCore, LongRunManager, SpecialistRunner, and computerUseGoal
 * under one truthful vocabulary without merging them into one giant class:
 *
 *   A tool call returning success is NOT proof that the user's objective
 *   succeeded. `outcome_verified` requires an independent verifier or a
 *   fresh post-action observation matched against explicit criteria.
 */

export type ExecutionStage =
  | 'planned'
  | 'started'
  | 'running'
  | 'action_attempted'
  | 'action_completed'
  | 'outcome_observed'
  | 'outcome_verified'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';

export type VerificationSource =
  | 'independent_verifier'
  | 'post_action_observation'
  | 'model_assessment'
  | 'none';

export interface ExecutionEvidence {
  taskId: string;
  stage: ExecutionStage;
  /** True ONLY when an independent verifier or post-action observation confirmed the objective. */
  verified: boolean;
  verificationSource: VerificationSource;
  /** Short reference to stored evidence (finding id, stateId, artifact path) — never secrets. */
  evidenceRef?: string;
  /** Short factual explanation of what was proven or why verification failed. */
  reason: string;
  timestamp: number;
}

export interface CompletionInput {
  cancelled?: boolean;
  failed?: boolean;
  error?: string;
  /** True if the runner/tool actually finished executing an action. */
  actionCompleted: boolean;
  /** True if the outcome was re-observed AFTER the last action settled. */
  outcomeObserved: boolean;
  /** True if an independent verifier explicitly confirmed the objective criteria. */
  independentlyVerified: boolean;
  /** True if only a model self-report claimed completion (never treated as verified). */
  modelClaimedDone?: boolean;
  /** True if the action's side-effect state is unknown (must block auto-retry/resume). */
  outcomeUnknown?: boolean;
  evidenceRef?: string;
  reason?: string;
  now?: number;
}

/**
 * Derive an honest terminal or resting ExecutionEvidence record.
 * Never upgrades tool activity or an unverified model self-report into
 * `outcome_verified`.
 */
export function deriveCompletionEvidence(taskId: string, input: CompletionInput): ExecutionEvidence {
  const timestamp = input.now ?? Date.now();
  const base = { taskId, timestamp, ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}) };

  if (input.cancelled) {
    return {
      ...base,
      stage: 'cancelled',
      verified: false,
      verificationSource: 'none',
      reason: input.reason ?? 'execution cancelled by operator or safety stop',
    };
  }
  if (input.outcomeUnknown) {
    return {
      ...base,
      stage: 'outcome_unknown',
      verified: false,
      verificationSource: 'none',
      reason: input.reason ?? 'action outcome could not be determined — verify external state before retrying',
    };
  }
  if (input.failed) {
    return {
      ...base,
      stage: 'failed',
      verified: false,
      verificationSource: 'none',
      reason: input.error ?? input.reason ?? 'execution failed',
    };
  }
  if (input.independentlyVerified && input.outcomeObserved) {
    return {
      ...base,
      stage: 'outcome_verified',
      verified: true,
      verificationSource: 'independent_verifier',
      reason: input.reason ?? 'objective independently verified from post-action evidence',
    };
  }
  if (input.outcomeObserved) {
    return {
      ...base,
      stage: 'outcome_observed',
      verified: false,
      verificationSource: input.modelClaimedDone ? 'model_assessment' : 'post_action_observation',
      reason: input.reason ?? 'post-action outcome observed but not independently verified',
    };
  }
  if (input.actionCompleted) {
    return {
      ...base,
      stage: 'action_completed',
      verified: false,
      verificationSource: input.modelClaimedDone ? 'model_assessment' : 'none',
      reason: input.reason ?? 'action completed without fresh post-action verification',
    };
  }
  return {
    ...base,
    stage: 'failed',
    verified: false,
    verificationSource: 'none',
    reason: input.reason ?? 'no verified action or evidence produced',
  };
}
