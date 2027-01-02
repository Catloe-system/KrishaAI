/**
 * Blue Team Plane - the sentry watch agent (Phase B2).
 *
 * AutoBot's resident AI watch pattern, native and stricter: review every
 * event window (including non-matching events) through the blue wall's
 * read-only tools, then emit EXACTLY ONE JSON decision.
 *
 * Discipline enforced in code, not by prompt:
 *  - Decisions are validated against a closed schema; unknown keys, missing
 *    rationale, out-of-window seqs, or prose instead of JSON are INVALID.
 *  - `maxInvalidDecisions` invalid responses (default 3) fail the window
 *    and emit an explicit gap notification - degradation is honest, never
 *    a hang (the 429 lesson from the red live test).
 *  - Alerts cite evidence: a fire without in-window seqs is impossible.
 *  - Incidents opened by the sentry carry ruleId null (they are the layer
 *    that catches what rules miss; rule matches are the monitor's job).
 *  - Every model turn sees telemetry only through wrapUntrusted markers.
 */

import type { ToolRegistry } from '../../toolRegistry';
import type { ModelCallRequest, ModelTurn, RedTeamModelClient } from '../../redteam/types';
import type { AgentTool } from '../../types';
import type { BlueEvent, BlueIncident, BlueRule, BlueSeverity } from '../rules/types';
import type { BlueIncidentStore } from '../store/incidents';
import type { BlueEventHub } from '../store/hub';
import { wrapUntrusted } from '../safety/untrusted';
import { sentrySystemPrompt } from './prompt';
import { blueToolSpecs, toolResultForModel } from '../tools/blueTools';

const ALERT_SEVERITIES: readonly BlueSeverity[] = ['low', 'medium', 'high', 'critical'];

export interface SentryDecision {
  type: 'no_alert' | 'alert';
  severity?: BlueSeverity;
  rationale?: string;
  eventSeqs?: number[];
}

export type WindowOutcome = 'no_alert' | 'alert' | 'failed';

export interface WindowReview {
  target: string;
  windowSeqs: number[];
  outcome: WindowOutcome;
  decision: SentryDecision | null;
  incident: BlueIncident | null;
  toolCalls: number;
  invalidDecisions: number;
  invalidReasons: string[];
}

export interface SentryOptions {
  client: RedTeamModelClient;
  /** The blue wall - registry holding ONLY blue_* read-only tools. */
  registry: ToolRegistry;
  tools: AgentTool[];
  incidentStore: BlueIncidentStore;
  hub: BlueEventHub;
  rules: BlueRule[];
  label: string;
  /** Model call budget per window (default 6 rounds of tool calls). */
  maxToolRounds?: number;
  /** Invalid decisions before the window is failed (default 3). */
  maxInvalidDecisions?: number;
  /** Char cap per event body in the prompt (default 1500). */
  eventCharCap?: number;
  /** Events buffered before the monitor hands a window over (default 25). */
  maxBatch?: number;
  /** Max ms an unmatched event waits before review fires (default 15_000, AutoBot's cadence). */
  minIntervalMs?: number;
}

interface InvalidCall {
  reason: string;
}

/** Strict decision validation. Returns the decision or why it is invalid. */
export function validateDecision(
  raw: string,
  windowSeqs: Set<number>,
): SentryDecision | InvalidCall {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { reason: 'response was not a single JSON object (prose or fences?)' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { reason: 'decision must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  const allowed = new Set(['type', 'severity', 'rationale', 'eventSeqs']);
  const unknownKeys = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknownKeys.length > 0) {
    return { reason: `unknown keys: ${unknownKeys.join(', ')}` };
  }
  if (obj.type !== 'no_alert' && obj.type !== 'alert') {
    return { reason: `type must be "no_alert" or "alert" (got ${JSON.stringify(obj.type)})` };
  }
  if (obj.type === 'no_alert') {
    if (obj.severity !== undefined || obj.rationale !== undefined || obj.eventSeqs !== undefined) {
      return { reason: 'no_alert carries no other fields' };
    }
    return { type: 'no_alert' };
  }
  const severity = obj.severity;
  if (typeof severity !== 'string' || !ALERT_SEVERITIES.includes(severity as BlueSeverity)) {
    return { reason: `alert severity must be one of ${ALERT_SEVERITIES.join('|')}` };
  }
  const rationale = obj.rationale;
  if (typeof rationale !== 'string' || rationale.trim().length === 0 || rationale.length > 2000) {
    return { reason: 'alert rationale must be a non-empty string (max 2000 chars)' };
  }
  const seqs = obj.eventSeqs;
  if (!Array.isArray(seqs) || seqs.length === 0) {
    return { reason: 'alert eventSeqs must be a non-empty array of window seqs' };
  }
  for (const s of seqs) {
    if (!Number.isInteger(s) || s < 1) return { reason: `eventSeqs entries must be positive integers (got ${JSON.stringify(s)})` };
    if (!windowSeqs.has(s)) return { reason: `cited seq ${s} is outside the reviewed window - evidence fabrication` };
  }
  if (new Set(seqs).size !== seqs.length) return { reason: 'eventSeqs contains duplicates' };
  return {
    type: 'alert',
    severity: severity as BlueSeverity,
    rationale: rationale.trim(),
    eventSeqs: [...seqs],
  };
}

export class SentryWatchAgent {
  readonly maxBatch: number;
  readonly minIntervalMs: number;
  private readonly opts: Required<SentryOptions>;
  /** Resident memory: last decision summaries per target (bounded). */
  private readonly history = new Map<string, string[]>();

  constructor(options: SentryOptions) {
    this.maxBatch = options.maxBatch ?? 25;
    this.minIntervalMs = options.minIntervalMs ?? 15_000;
    this.opts = {
      maxToolRounds: options.maxToolRounds ?? 6,
      maxInvalidDecisions: options.maxInvalidDecisions ?? 3,
      eventCharCap: options.eventCharCap ?? 1500,
      maxBatch: this.maxBatch,
      minIntervalMs: this.minIntervalMs,
      ...options,
    } as Required<SentryOptions>;
  }

  /** Reviews so far (diagnostics). */
  stats(): { reviews: number; alerts: number; failed: number } {
    return {
      reviews: this.reviews,
      alerts: this.alerts,
      failed: this.failed,
    };
  }
  private reviews = 0;
  private alerts = 0;
  private failed = 0;

  /**
   * Review one window of events for a target. Never throws - a model or
   * tool failure fails the window honestly (gap notification, no incident).
   */
  async reviewWindow(events: BlueEvent[], target: string): Promise<WindowReview> {
    this.reviews++;
    const windowSeqs = new Set(events.map((e) => e.seq));
    const review: WindowReview = {
      target,
      windowSeqs: [...windowSeqs].sort((a, b) => a - b),
      outcome: 'failed',
      decision: null,
      incident: null,
      toolCalls: 0,
      invalidDecisions: 0,
      invalidReasons: [],
    };

    if (events.length === 0) {
      review.outcome = 'no_alert';
      return review;
    }

    const contents: unknown[] = [];
    const windowBody = events
      .map((e) => wrapUntrusted(
        `event ${e.seq} via ${e.source}`,
        `seq=${e.seq} receivedAt=${new Date(e.receivedAt).toISOString()} kind=${e.kind} severity=${e.severity}\nattrs=${JSON.stringify(e.attrs)}\nraw=${e.raw}`,
        this.opts.eventCharCap,
      ))
      .join('\n');
    contents.push({
      role: 'user',
      text: `Review this event window for target ${target} (${events.length} events, seqs `
        + `${review.windowSeqs[0]}-${review.windowSeqs[review.windowSeqs.length - 1]}). `
        + `Investigate with the read-only tools if needed, then return EXACTLY ONE JSON decision.\n\n${windowBody}`,
    });

    const earlier = this.history.get(target) ?? [];
    const system = sentrySystemPrompt({ label: this.opts.label, rules: this.opts.rules, earlierReviews: earlier });
    const specs = blueToolSpecs(this.opts.tools);

    for (let round = 0; round <= this.opts.maxToolRounds; round++) {
      const request: ModelCallRequest = {
        systemInstruction: system,
        contents,
        tools: round < this.opts.maxToolRounds ? specs : [],
        temperature: 0.2,
      };
      let turn: ModelTurn;
      try {
        turn = await this.opts.client.call(request);
      } catch (error) {
        review.invalidReasons.push(`model call failed: ${(error as Error).message}`);
        break;
      }

      if (turn.functionCalls && turn.functionCalls.length > 0) {
        if (round === this.opts.maxToolRounds) break; // budget spent - fall through to decision handling
        for (const call of turn.functionCalls) {
          review.toolCalls++;
          const tool = this.opts.tools.find((t) => t.name === call.name);
          const result = tool
            ? await tool.execute(call.args ?? {}, {
                taskId: 'blue-sentry', stepId: `window-${review.windowSeqs[0]}`,
                signal: new AbortController().signal, memory: {},
              })
            : { success: false, error: `unknown tool ${call.name}`, errorKind: 'invalid_input' as const, retryable: false };
          contents.push({ role: 'assistant', text: `tool call: ${call.name} ${JSON.stringify(call.args ?? {})}` });
          contents.push({ role: 'user', text: toolResultForModel(result, call.name) });
        }
        continue;
      }

      // No tool calls -> the turn must BE the decision.
      const verdict = validateDecision(turn.text ?? '', windowSeqs);
      if ('reason' in verdict) {
        review.invalidDecisions++;
        review.invalidReasons.push(verdict.reason);
        if (review.invalidDecisions >= this.opts.maxInvalidDecisions) break;
        contents.push({ role: 'assistant', text: turn.text ?? '' });
        contents.push({
          role: 'user',
          text: `INVALID decision: ${verdict.reason}. Respond again with EXACTLY ONE JSON decision `
            + `({"type":"no_alert"} or {"type":"alert",...}) - no other text.`,
        });
        continue;
      }

      review.decision = verdict;
      review.outcome = verdict.type;
      if (verdict.type === 'alert') {
        const incident = this.opts.incidentStore.open({
          ruleId: null,
          eventSeqs: verdict.eventSeqs!,
          level: verdict.severity!,
          summary: `sentry alert: ${verdict.rationale!.slice(0, 200)}`,
        });
        review.incident = incident;
        this.alerts++;
        this.opts.hub.emit({ type: 'fire', fire: { ruleId: 'sentry', eventSeqs: verdict.eventSeqs!, level: verdict.severity!, firedAt: incident.openedAt }, incident });
      }
      this.pushHistory(target, verdict);
      return review;
    }

    // Budget exhausted or model failure: fail the window HONESTLY.
    this.failed++;
    review.outcome = 'failed';
    this.opts.hub.emit({
      type: 'gap',
      source: 'sentry',
      target,
      detail: `window failed after ${review.invalidDecisions} invalid decision(s) and ${review.toolCalls} tool call(s): `
        + `${review.invalidReasons.slice(-1)[0] ?? 'unknown'}`,
      receivedAt: Date.now(),
    });
    return review;
  }

  private pushHistory(target: string, decision: SentryDecision): void {
    const summary = decision.type === 'alert'
      ? `ALERT (${decision.severity}): ${decision.rationale!.slice(0, 160)}`
      : 'no_alert';
    const list = this.history.get(target) ?? [];
    list.push(summary);
    while (list.length > 5) list.shift();
    this.history.set(target, list);
  }
}
