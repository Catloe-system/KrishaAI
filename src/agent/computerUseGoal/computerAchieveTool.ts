/**
 * computerAchieveTool.ts
 * ---------------------------------------------------------------------------
 * Registers `computer.achieve` — "get this done on the screen" — as an agent
 * tool, written in the same shape as codeReviewTools.ts / codeMakerTools.ts.
 *
 * Make THIS the tool the planner uses for multi-step screen work. Keep your
 * single-action tools (click, type...) for primitives, but do not let a
 * successful single action end a screen task.
 *
 * Success is returned ONLY when the goal was verified (or, with no way to
 * check text, confirmed on a second look). Anything else is a failure whose
 * message already explains, honestly, what was and was not achieved.
 * ---------------------------------------------------------------------------
 */
import type { AgentTool, ToolPermission, ToolResult } from '../types';
import { ok, fail } from '../types';
import { achieveGoal, type AchieveDeps } from './achieve';
import { parseCalculatorGoal } from './calculatorRecipe';
import { ACHIEVE_RUN_BUDGET_MS, achieveToolTimeoutMs } from './timeBudget';
import type { EpisodeStep } from '../learning/episodeLog';

/**
 * The permission domains this tool really needs: it reads the screen
 * (verification), and it moves the mouse and the keyboard (the actions).
 * They are the same three domains the Phase 7 `computer.use` tool declares —
 * all default-deny, so nothing happens until the operator grants them.
 */
const COMPUTER_PERMISSIONS: ToolPermission[] = ['screen.observation', 'mouse.control', 'keyboard.control'];

/**
 * Real steps for the episode log: action kind + result only. No typed text
 * except the expression of a math goal, and never screen text.
 */
function episodeSteps(result: Awaited<ReturnType<typeof achieveGoal>>): EpisodeStep[] {
  const expression = parseCalculatorGoal(result.goal)?.expression;
  const out: EpisodeStep[] = result.steps.map((s) => {
    const base: EpisodeStep =
      s.kind === 'action'
        ? {
            type: s.action.type,
            result: s.changed === false ? 'no-effect' : s.expectMet === false ? 'unexpected' : 'ok',
          }
        : { type: s.kind, result: s.kind === 'action-error' ? 'error' : s.kind === 'rejected-done' ? 'rejected' : 'failed' };
    if (expression && s.kind === 'action' && s.action.type === 'type') base.expression = expression;
    return base;
  });
  out.push({ type: 'verify', result: result.verified ? 'pass' : 'fail' });
  return out;
}

export type ComputerAchieveToolDeps = Omit<AchieveDeps, 'signal'> & {
  /** Read at call time, so it can return a fresh AbortSignal / flag each run (e.g. Krisha's emergency stop). */
  getSignal?: () => AbortSignal | undefined;
};

export function createComputerAchieveTool(deps: ComputerAchieveToolDeps): AgentTool[] {
  // ONE run budget for every path, recipe or vision (timeBudget.ts). The
  // runner stops itself inside it and reports honestly; the step timeout is
  // the budget plus a fixed margin for the last action to finish in. A recipe
  // that asks for a longer budget gets this one: a longer run could never
  // have used it — the step used to be killed first, and the run went on unseen.
  const maxMs = deps.limits?.maxMs ?? ACHIEVE_RUN_BUDGET_MS;
  const limits = { maxMs, ...deps.limits };
  return [
    {
      name: 'computer.achieve',
      description:
        'Carry out a task on the screen with the mouse and keyboard and keep going until the goal is actually achieved and verified, for example "open Calculator and do 1+1" or "open Notepad". Reports honestly what was verified. Use this instead of single click/type tools for any multi-step screen task.',
      category: 'computer',
      riskLevel: 'medium', // it drives the mouse and the keyboard on the real desktop
      cost: 'moderate',
      reliability: 0.8,
      capabilities: ['computer.achieve', 'computer.autonomous'],
      permissions: [...COMPUTER_PERMISSIONS],
      inputSchema: {
        optional: ['goal'],
        types: { goal: 'string' } as Record<string, 'string' | 'number' | 'boolean' | 'object' | 'array'>,
      },
      verification: {
        strategy: 'self_reported',
        description:
          'The runner re-observes the screen after each action. Goal completion requires a deterministic verifier.',
      },
      verifyGoal(goal, step) {
        const requested = String(step.input.goal ?? '').trim();
        const output = step.result?.output as { verified?: boolean; verification?: { method?: string }; route?: string; actions?: number } | undefined;
        const method = output?.verification?.method;
        if (!requested || requested !== goal.rawInput.trim() || output?.verified !== true ||
            method !== 'verifier') return undefined;
        return {
          kind: 'independent', source: 'computer.goal_runner',
          detail: `Goal runner confirmed the requested goal using ${method}.`,
          ...(output.route === 'recipe' && (output.actions ?? 0) > 0 ? { effect: 'state_changing' as const } : {}),
        };
      },
      timeoutMs: achieveToolTimeoutMs(maxMs),
      retryPolicy: { maxAttempts: 1 }, // never auto-retry: a retry would repeat real clicks and keystrokes
      async execute(input, ctx): Promise<ToolResult> {
        const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
        if (!goal) {
          return fail('computer.achieve requires a goal, for example "open Calculator and do 1+1"', {
            errorKind: 'invalid_input',
            retryable: false,
          });
        }
        // The task's own signal (the Agent Core aborts it when the emergency
        // stop fires or the step times out) wins; getSignal() is the fallback
        // for callers that drive the tool directly.
        const signal = ctx?.signal ?? deps.getSignal?.();
        let result;
        try {
          result = await achieveGoal(goal, { ...deps, limits, signal });
        } catch (err: any) {
          return fail(`Screen control failed: ${String(err?.message || err)}`, { errorKind: 'execution_error', retryable: false });
        }
        // Success is reported ONLY when the runner VERIFIED the result on the
        // screen. The runner can legitimately end with status 'success' and
        // verified=false - a model "done" claim that no independent check could
        // confirm, because the screen text was unreadable and it fell back to a
        // second look. That is NOT a success: Krisha must say plainly that she
        // could not confirm it, and the Agent Core must not mark the step
        // completed - it would report 'pass' and even learn a reusable skill
        // from an unverified run.
        if (result.status === 'success' && result.verified && result.verification?.method === 'verifier') {
          return ok({
            output: {
              // The spoken/shown answer is result.message — the runner's own
              // evidence-based summary. `summary` mirrors it so the Agent Core
              // task report carries the same honest sentence.
              summary: result.message,
              message: result.message,
              verified: result.verified,
              verification: result.verification,
              route: result.route,
              actions: result.stats.actions,
              modelCalls: result.stats.modelCalls,
              durationMs: result.stats.ms,
              /** Duration per phase/step only — no screen text or timestamps of content. */
              stepTimings: result.stepTimings ?? [],
              episodeSteps: episodeSteps(result),
              outcomeLabel: 'verified-pass',
              finalWindow: result.finalWindow,
            },
          });
        }
        if (result.status === 'success') {
          // Unverified. The runner's own message can start with the MODEL's
          // "Done ..." summary, so it is NOT reused as the report: Krisha says
          // plainly that she could not confirm the result.
          const unverified =
            `I could not confirm that "${goal}" was completed. ` +
            `I performed ${result.stats.actions} action${result.stats.actions === 1 ? '' : 's'} on the screen, ` +
            'but no independent check confirmed the result, so I am not going to claim it worked.';
          return fail(unverified, {
            errorKind: 'verification_failed',
            retryable: false,
            output: { summary: unverified, message: unverified, verified: false, route: result.route, modelCalls: result.stats.modelCalls, durationMs: result.stats.ms, stepTimings: result.stepTimings ?? [], episodeSteps: episodeSteps(result), outcomeLabel: 'unverified-pass' },
          });
        }
        // A non-success is a FAILURE, never a silent success: the honest
        // message says what was and was not confirmed.
        return fail(result.message, { errorKind: 'execution_error', retryable: false, output: { summary: result.message, message: result.message, verified: false, route: result.route, modelCalls: result.stats.modelCalls, durationMs: result.stats.ms, stepTimings: result.stepTimings ?? [], episodeSteps: episodeSteps(result), outcomeLabel: 'honest-fail' } });
      },
    },
  ];
}

/**
 * Dedicated file handoff for WhatsApp. Keeping the recipient and the created
 * file path as separate, validated inputs lets the planner pass the exact file
 * it just created, instead of asking Krisha (or an outside operator) to find
 * and reselect a vaguely described file.
 */
export function createWhatsAppSendFileTool(deps: ComputerAchieveToolDeps): AgentTool[] {
  // The same single run budget as computer.achieve (timeBudget.ts).
  const maxMs = deps.limits?.maxMs ?? ACHIEVE_RUN_BUDGET_MS;
  const limits = { maxMs, ...deps.limits };
  return [{
    name: 'whatsapp.send_file',
    description: 'Attach and send the exact local file supplied by the planner to the named WhatsApp chat. Verify the chat and that the file was sent; never substitute another file or send twice.',
    category: 'computer',
    riskLevel: 'medium',
    cost: 'moderate',
    reliability: 0.75,
    capabilities: ['whatsapp.send_file', 'computer.achieve'],
    permissions: [...COMPUTER_PERMISSIONS],
    inputSchema: {
      optional: ['path', 'recipient'],
      types: { path: 'string', recipient: 'string' } as Record<string, 'string' | 'number' | 'boolean' | 'object' | 'array'>,
    },
    verification: {
      strategy: 'self_reported',
      description: 'The screen runner must independently confirm the named chat and the exact file in the sent conversation before reporting success.',
    },
      timeoutMs: achieveToolTimeoutMs(maxMs),
      retryPolicy: { maxAttempts: 1 },
      async execute(input, ctx): Promise<ToolResult> {
        const path = typeof input.path === 'string' ? input.path.trim() : '';
        const recipient = typeof input.recipient === 'string' ? input.recipient.trim() : '';
        if (!path || !recipient || /[\r\n]/.test(path + recipient)) {
          return fail('WhatsApp file sending needs a valid file path and chat name.', { errorKind: 'invalid_input', retryable: false });
        }
        const goal = `In WhatsApp, find and verify the chat named "${recipient}". Attach and send exactly this file, and no other file: "${path}". Do not send a text message. Before sending, verify the selected attachment is this file and the chat name is "${recipient}". Send it once, then verify the file appears as sent in that chat. If the chat or attachment is ambiguous, stop without sending and report the issue.`;
        let result;
        try {
          result = await achieveGoal(goal, { ...deps, limits, signal: ctx?.signal ?? deps.getSignal?.() });
      } catch (err: any) {
        return fail(`WhatsApp file sending failed: ${String(err?.message || err)}`, { errorKind: 'execution_error', retryable: false });
      }
      if (result.status === 'success' && result.verified) {
        return ok({ output: { summary: result.message, message: result.message, verified: true, verification: result.verification, path, recipient, route: result.route, actions: result.stats.actions, modelCalls: result.stats.modelCalls, durationMs: result.stats.ms, episodeSteps: episodeSteps(result), outcomeLabel: 'verified-pass' } });
      }
      const message = result.status === 'success'
        ? `I could not independently confirm that "${path}" was sent to the WhatsApp chat "${recipient}", so I am not claiming it was sent.`
        : result.message;
      return fail(message, { errorKind: result.status === 'success' ? 'verification_failed' : 'execution_error', retryable: false, output: { summary: message, message, verified: false, path, recipient, route: result.route, actions: result.stats.actions, modelCalls: result.stats.modelCalls, durationMs: result.stats.ms, episodeSteps: episodeSteps(result), outcomeLabel: result.status === 'success' ? 'unverified-pass' : 'honest-fail' } });
    },
  }];
}
