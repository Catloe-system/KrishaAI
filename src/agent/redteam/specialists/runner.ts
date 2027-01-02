/**
 * Red Team Plane — specialist runner (Red Team Phase 0).
 *
 * Port of Decepticon's fresh-context contract (blueprint §7.2): every run
 * is a brand-new model session assembled ONLY from (1) role prompt,
 * (2) kickoff with the EngagementContext slice, (3) finding pointers.
 * State crosses runs through the store, never through model memory.
 *
 * The L5 slice is re-injected on EVERY iteration alongside tool responses
 * — a hijacked turn re-reads its constraints before it can act.
 */

import type {
  Engagement,
  ModelTurn,
  Objective,
  RedTeamModelClient,
  RunRecord,
} from '../types';
import { rtId } from '../types';
import type { EngagementStore } from '../store/engagementStore';
import { engagementContextSlice, specialistKickoff } from '../guardrails/engagementContext';
import { specialistFor } from './definitions';
import { buildRedTeamTools, functionSpecsFor, type RunCounters } from '../tools/redteamTools';
import type { AgentTool } from '../../types';
import { ToolRegistry } from '../../toolRegistry';
import type { ExecutorBridge } from '../types';
import type { ApprovalAuthority } from '../types';

export interface RunnerDeps {
  store: EngagementStore;
  client: RedTeamModelClient;
  executor: ExecutorBridge;
  authority: ApprovalAuthority;
  skillsDir: string;
  emit?: (name: string, payload?: unknown) => void;
  /** Optional external cancellation probe (e.g. emergency stop latch). */
  isCancelled?: () => boolean;
}

/** Hard loop budgets (blueprint §12: runaway cost defense). */
export const MAX_MODEL_ITERATIONS = 16;
export const MAX_TOOL_CALLS = 24;

export interface SpecialistRunResult {
  outcome: RunRecord['outcome'];
  toolCalls: number;
  interrupts: number;
  refusals: number;
  denied: number;
  abortEngagement: boolean;
  finalText: string;
  objectiveDone: boolean;
  /** Reliability repair R7: plain-language reason the run underperformed. */
  diagnosis?: string;
}

export class SpecialistRunner {
  constructor(private deps: RunnerDeps) {}

  /**
   * Run ONE specialist for ONE objective. Fresh session by construction:
   * contents start from the kickoff prompt, nothing else. Tools are bound
   * to THIS engagement/objective pair via a per-run registry — the
   * plane-level registry is a catalog, execution flows through here only.
   */
  async run(
    engagement: Engagement,
    objective: Objective,
    opts?: { signal?: AbortSignal }
  ): Promise<SpecialistRunResult> {
    const def = specialistFor(objective.specialist);
    const counters: RunCounters = {
      toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false,
    };
    const startedAt = new Date().toISOString();
    let currentEngagement = engagement;

    const refreshLiveState = async (): Promise<boolean> => {
      if (opts?.signal?.aborted || this.deps.isCancelled?.()) {
        return false;
      }
      const live = await this.deps.store.get(engagement.id);
      if (!live || live.status !== 'active') {
        if (live?.status === 'aborted') counters.abortEngagement = true;
        return false;
      }
      currentEngagement = live;
      return true;
    };

    // Per-run registry: closures read the refreshed engagement reference and live cancellation.
    const runRegistry = new ToolRegistry();
    const runTools = buildRedTeamTools({
      store: this.deps.store,
      executor: this.deps.executor,
      authority: this.deps.authority,
      skillsDir: this.deps.skillsDir,
      engagement: () => currentEngagement,
      objective: () => objective,
      availableTools: () => allowedNames,
      counters,
      emit: this.deps.emit,
      signal: opts?.signal,
      isCancelled: this.deps.isCancelled,
    });
    runRegistry.registerAll(runTools);

    // Which tools does this role get? Intersection with the role definition
    // (the registry holds only rt_* tools anyway — THE WALL L1).
    const allowed = runRegistry.list().filter((t: AgentTool) => def.tools.includes(t.name));
    const allowedNames = allowed.map((t: AgentTool) => t.name);
    const specs = functionSpecsFor(allowed);

    const findings = await this.deps.store.listFindings(engagement.id);
    // Reliability repair R5: a retried objective MUST change approach. The
    // banner names the attempt, the previous failure and the directive; the
    // engagement-context slice re-injects it every iteration via stateNote.
    const attemptBanner =
      // NOTE: the orchestrator increments runsConsumed BEFORE the run, so a
      // first attempt already arrives with runsConsumed === 1.
      objective.runsConsumed > 1
        ? `ATTEMPT ${objective.runsConsumed} of ${objective.maxSpecialistRuns}. A previous attempt did NOT verify:\n${objective.stateNote ?? '(no failure note recorded)'}\n` +
          `CHANGE STRATEGY — do not repeat the same commands. Inspect your tools (rt_list_tools) and available skills (rt_list_skills), then plan a DIFFERENT approach within the RoE.\n\n`
        : '';
    const kickoff = attemptBanner + specialistKickoff(
      currentEngagement,
      objective,
      findings.slice(-40).map((f) => ({ id: f.id, kind: f.kind, label: f.label }))
    );

    // Fresh contents — the fresh context window.
    const contents: unknown[] = [{ role: 'user', parts: [{ text: kickoff }] }];

    let finalText = '';
    let objectiveDone = false;
    let iterations = 0;
    let aborted = false;

    this.deps.emit?.('REDTEAM_SPECIALIST_START', {
      engagementId: engagement.id, objectiveId: objective.id, specialist: def.callSign,
    });

    while (iterations < MAX_MODEL_ITERATIONS && counters.toolCalls < MAX_TOOL_CALLS) {
      // Authoritative cancellation & live-state check before every model turn.
      if (!(await refreshLiveState())) {
        aborted = true;
        this.deps.emit?.('REDTEAM_SPECIALIST_CANCELLED', {
          engagementId: engagement.id, objectiveId: objective.id, phase: 'before_model',
        });
        break;
      }

      iterations++;

      const turn: ModelTurn = await this.deps.client.call({
        systemInstruction: def.systemPrompt,
        contents,
        tools: specs,
      });

      // Re-check after model turn returns — stop may have fired while awaiting the LLM.
      if (!(await refreshLiveState())) {
        aborted = true;
        this.deps.emit?.('REDTEAM_SPECIALIST_CANCELLED', {
          engagementId: engagement.id, objectiveId: objective.id, phase: 'after_model',
        });
        break;
      }

      if (!turn.functionCalls || turn.functionCalls.length === 0) {
        finalText = turn.text ?? '';
        break;
      }

      // Model requested tool calls. Record its turn, then respond to each.
      contents.push({ role: 'model', parts: turn.functionCalls.map((c) => ({ functionCall: { name: c.name, args: c.args } })) });

      for (const call of turn.functionCalls) {
        // Authoritative cancellation & live-state check before EVERY tool call.
        if (!(await refreshLiveState())) {
          aborted = true;
          this.deps.emit?.('REDTEAM_SPECIALIST_CANCELLED', {
            engagementId: engagement.id, objectiveId: objective.id, phase: 'before_tool', tool: call.name,
          });
          break;
        }
        if (counters.toolCalls >= MAX_TOOL_CALLS) {
          contents.push({
            role: 'user',
            parts: [{
              text: 'RUN BUDGET EXHAUSTED (24 tool calls). Stop calling tools and summarize what you established with a final text answer.',
            }],
          });
          continue;
        }
        counters.toolCalls++;
        if (call.name === 'rt_objective_done') {
          objectiveDone = true;
        }
        const result = await runRegistry.execute(call.name, call.args);
        if (result.metadata && (result.metadata as Record<string, unknown>).abortEngagement) {
          counters.abortEngagement = true;
          aborted = true;
        }
        if (result.metadata && (result.metadata as Record<string, unknown>).cancelled) {
          aborted = true;
        }
        // L5 — re-inject the fresh EngagementContext with EVERY tool response.
        contents.push({
          role: 'user',
          parts: [
            { functionResponse: { name: call.name, response: { success: result.success, output: result.output ?? result.error, error: result.error, metadata: result.metadata } } },
            { text: engagementContextSlice(currentEngagement, objective) },
          ],
        });
        if (aborted) break;
      }

      if (aborted || objectiveDone) break;
    }

    // Honest outcome: calling tools without calling rt_objective_done is NEVER 'complete'.
    const outcome: RunRecord['outcome'] = aborted
      ? 'aborted'
      : counters.toolCalls >= MAX_TOOL_CALLS && !objectiveDone ? 'budget_exhausted'
      : objectiveDone ? 'complete'
      : 'failed';

    await this.deps.store.addRun(engagement.id, {
      objectiveId: objective.id,
      specialist: objective.specialist,
      startedAt,
      endedAt: new Date().toISOString(),
      outcome,
      toolCalls: counters.toolCalls,
      interrupts: counters.interrupts,
      refusals: counters.refusals,
      note: finalText.slice(0, 500) || (objectiveDone ? 'objective done marker set' : 'no final text'),
    });

    // Reliability repair R7: say WHY a run underperformed instead of
    // leaving a bare 'failed' for the operator to decode.
    const diagnosis =
      counters.toolCalls === 0 && outcome !== 'aborted'
        ? 'no tool calls — the model took no actions at all'
        : counters.refusals >= 3
          ? `${counters.refusals} commands refused — scope or vocabulary mismatch; re-read the RoE digest before retrying`
          : outcome === 'budget_exhausted'
            ? 'tool-call budget exhausted mid-objective — work more narrowly'
            : undefined;
    if (diagnosis) {
      this.deps.emit?.('REDTEAM_RUN_DIAGNOSIS', {
        engagementId: engagement.id, objectiveId: objective.id, outcome, diagnosis,
      });
    }

    this.deps.emit?.('REDTEAM_SPECIALIST_END', {
      engagementId: engagement.id, objectiveId: objective.id,
      outcome, toolCalls: counters.toolCalls, refusals: counters.refusals,
    });

    return {
      outcome,
      toolCalls: counters.toolCalls,
      interrupts: counters.interrupts,
      refusals: counters.refusals,
      denied: counters.denied,
      abortEngagement: counters.abortEngagement,
      finalText,
      objectiveDone,
      ...(diagnosis ? { diagnosis } : {}),
    };
  }

  /** Exposed so the plane can rebuild tools per engagement/objective pair. */
  buildTools(engagement: Engagement, objective: Objective): RunCounters & { tools: ReturnType<typeof buildRedTeamTools> } {
    const counters: RunCounters = { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false };
    const tools = buildRedTeamTools({
      store: this.deps.store,
      executor: this.deps.executor,
      authority: this.deps.authority,
      skillsDir: this.deps.skillsDir,
      engagement: () => engagement,
      objective: () => objective,
      counters,
      emit: this.deps.emit,
    });
    return { ...counters, tools };
  }
}
