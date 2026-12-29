/**
 * timeBudget.ts
 * ---------------------------------------------------------------------------
 * ONE place for the time a `computer.achieve` call may take, so the layers
 * inside it cannot contradict each other. Every deadline below is derived from
 * the two numbers in here; none is configured anywhere else.
 *
 *   ceiling 110 s   The Agent Core's step timeout for the tool. A hard backstop:
 *                   when it fires the core reports a timeout AND aborts the
 *                   tool's signal, so the run stops instead of carrying on
 *                   unseen. (Unchanged value.)
 *   budget   90 s   What the goal runner may spend. It checks between steps and
 *                   ends ITSELF with an honest "I ran out of time" result, so
 *                   the runner's own account of the run reaches the user
 *                   instead of a generic step timeout.
 *   one decision    Never more than the time LEFT in the budget. A slow vision
 *                   call therefore ends as a time budget, never as a call that
 *                   is abandoned by the ceiling while the model is still
 *                   answering, and it is never asked for again as if the reply
 *                   had been unusable.
 *   margin   20 s   ceiling - budget: what the last action has to finish in.
 *
 * Before this module the layers disagreed: one vision call was allowed 150 s
 * and the vision loop 15 minutes, inside a tool that was killed after 110 s.
 * Those larger budgets could never be used — the run was abandoned mid-flight
 * and went on driving the desktop with nobody listening.
 * ---------------------------------------------------------------------------
 */

/** Hard ceiling of one `computer.achieve` call: the Agent Core's step timeout. */
export const ACHIEVE_TOOL_TIMEOUT_MS = 110_000;

/** What the goal runner may spend before it stops itself (honest time budget). */
export const ACHIEVE_RUN_BUDGET_MS = 90_000;

/** ceiling - budget: the time the last action has to finish in. */
export const ACHIEVE_FINISH_MARGIN_MS = ACHIEVE_TOOL_TIMEOUT_MS - ACHIEVE_RUN_BUDGET_MS;

/** The tool's step timeout for a run budget. */
export function achieveToolTimeoutMs(runBudgetMs: number): number {
  return runBudgetMs + ACHIEVE_FINISH_MARGIN_MS;
}
