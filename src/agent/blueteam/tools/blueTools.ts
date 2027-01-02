/**
 * Blue Team Plane - the blue wall's read-only tools (Phase B2).
 *
 * The ONLY tools the blue registry ever holds (THE WALL mirrored from the
 * red plane): four read-only investigation primitives over the event store.
 * No exec, no fs, no companion tools, no write path - structural read-only,
 * the same guarantee AutoBot builds its agent on. A rule match is a lead;
 * these tools are how the sentry tests the lead against the evidence.
 */

import type { AgentTool, ToolResult } from '../../types';
import { functionSpecsFor } from '../../redteam/tools/redteamTools';
import type { FunctionSpec } from '../../redteam/types';
import type { BlueEventStore, ListResult } from '../store/blueStore';
import type { BlueIncidentStore } from '../store/incidents';
import { wrapUntrusted } from '../safety/untrusted';

export interface BlueToolDeps {
  store: BlueEventStore;
  incidentStore: BlueIncidentStore;
  /** Optional live monitor/status snapshot for blue_scan. */
  status?: () => Record<string, unknown> | null;
  /** Char cap per event raw field in tool output (default 1200). */
  rawCap?: number;
}

function ok(output: unknown, metadata?: Record<string, unknown>): ToolResult {
  return { success: true, output, metadata };
}

function fail(error: string, errorKind: 'invalid_input' = 'invalid_input'): ToolResult {
  return { success: false, error, errorKind, retryable: false };
}

function parseLimit(raw: unknown, def: number, max: number): number | string {
  if (raw === undefined || raw === null) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) return `limit must be an integer in [1, ${max}]`;
  return n;
}

/** Truncate one event for model consumption (bounded output discipline). */
function eventForModel(e: ReturnType<BlueEventStore['get']> extends infer T ? NonNullable<T> : never, rawCap: number) {
  return {
    seq: e.seq,
    receivedAt: e.receivedAt,
    source: e.source,
    target: e.target,
    kind: e.kind,
    severity: e.severity,
    attrs: e.attrs,
    raw: e.raw.length > rawCap ? `${e.raw.slice(0, rawCap)}…[+${e.raw.length - rawCap} chars]` : e.raw,
  };
}

export function buildBlueTools(deps: BlueToolDeps): AgentTool[] {
  const rawCap = deps.rawCap ?? 1200;

  const scan: AgentTool = {
    name: 'blue_scan',
    description: 'Blue Cell health + summary: store stats, sensor/incident overview. Call this first.',
    category: 'blue-substrate',
    riskLevel: 'safe',
    inputSchema: { required: [], optional: [], types: {}, description: 'No arguments.' },
    async execute() {
      const live = deps.status?.() ?? null;
      const recentIncidents = deps.incidentStore.list(10).slice().reverse();
      return ok({
        store: deps.store.stats(),
        incidents_recent: recentIncidents.map((i) => ({
          id: i.id, ruleId: i.ruleId, level: i.level, openedAt: i.openedAt, eventSeqs: i.eventSeqs,
        })),
        monitor: live,
        note: 'matches are observations, not confirmed incidents',
      });
    },
  };

  const events: AgentTool = {
    name: 'blue_events',
    description: 'Read a page of blue events (ascending by seq) with optional source/target/kind filters.',
    category: 'blue-substrate',
    riskLevel: 'safe',
    inputSchema: {
      required: [],
      optional: ['after', 'limit', 'source', 'target', 'kind'],
      types: { after: 'number', limit: 'number', source: 'string', target: 'string', kind: 'string' },
      description: 'after: seq cursor (start of store when omitted); limit: 1-100 (default 25).',
    },
    async execute(input) {
      const limit = parseLimit(input.limit, 25, 100);
      if (typeof limit === 'string') return fail(limit);
      const after = input.after !== undefined ? Number(input.after) : undefined;
      if (after !== undefined && (!Number.isInteger(after) || after < 0)) {
        return fail('after must be a non-negative integer');
      }
      const page: ListResult = deps.store.list({
        afterSeq: after,
        limit,
        source: input.source === undefined ? undefined : String(input.source),
        target: input.target === undefined ? undefined : String(input.target),
        kind: input.kind === undefined ? undefined : String(input.kind),
      });
      return ok({
        events: page.events.map((e) => eventForModel(e, rawCap)),
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      });
    },
  };

  const search: AgentTool = {
    name: 'blue_search',
    description: 'Exact-match search over event fields. field=raw does substring matching; attrs fields and source/target/kind/severity match exactly.',
    category: 'blue-substrate',
    riskLevel: 'safe',
    inputSchema: {
      required: ['field', 'value'],
      optional: ['limit'],
      types: { field: 'string', value: 'string', limit: 'number' },
      description: 'Searches the most recent 2000 stored events. Exact match (substring only for raw).',
    },
    async execute(input) {
      const limit = parseLimit(input.limit, 20, 50);
      if (typeof limit === 'string') return fail(limit);
      const field = String(input.field ?? '');
      const value = String(input.value ?? '');
      if (!field) return fail('field is required');
      if (!value) return fail('value is required');

      const topFields = new Set(['source', 'target', 'kind', 'severity', 'raw']);
      const hits: ReturnType<typeof eventForModel>[] = [];
      let scanned = 0;
      let afterSeq: number | undefined;
      const oldest = deps.store.stats().oldestSeq;
      if (oldest !== null) afterSeq = oldest - 1; // include the oldest event
      while (scanned < 2000 && hits.length < limit) {
        const page = deps.store.list({ afterSeq, limit: 500 });
        if (page.events.length === 0) break;
        for (const e of page.events) {
          scanned++;
          if (field === 'raw') {
            if (e.raw.includes(value)) hits.push(eventForModel(e, rawCap));
          } else if (topFields.has(field)) {
            if (String(e[field as 'source' | 'target' | 'kind' | 'severity']) === value) hits.push(eventForModel(e, rawCap));
          } else if (e.attrs[field] === value) {
            hits.push(eventForModel(e, rawCap));
          }
          if (hits.length >= limit) break;
        }
        if (!page.hasMore) break;
        afterSeq = page.nextCursor ?? undefined;
        if (afterSeq === undefined) break;
      }
      return ok({ field, value, hits, scanned, note: 'newest-first not guaranteed; exact match unless field=raw' });
    },
  };

  const timeline: AgentTool = {
    name: 'blue_timeline',
    description: 'Receiver-time window around an event (±minutes, max 60), newest first - for correlating neighboring evidence.',
    category: 'blue-substrate',
    riskLevel: 'safe',
    inputSchema: {
      required: ['centerSeq'],
      optional: ['minutes', 'limit'],
      types: { centerSeq: 'number', minutes: 'number', limit: 'number' },
      description: 'centerSeq: event whose receivedAt centers the window; minutes: 1-60 (default 10).',
    },
    async execute(input) {
      const centerSeq = Number(input.centerSeq);
      if (!Number.isInteger(centerSeq) || centerSeq < 1) return fail('centerSeq must be a positive integer');
      const center = deps.store.get(centerSeq);
      if (!center) return fail(`event ${centerSeq} not found (store may have evicted it)`, 'invalid_input');
      const minutesRaw = parseLimit(input.minutes ?? 10, 10, 60);
      if (typeof minutesRaw === 'string') return fail(minutesRaw);
      const limit = parseLimit(input.limit, 50, 100);
      if (typeof limit === 'string') return fail(limit);

      const spanMs = minutesRaw * 60_000;
      const lo = center.receivedAt - spanMs;
      const hi = center.receivedAt + spanMs;
      const hits: ReturnType<typeof eventForModel>[] = [];
      let afterSeq: number | undefined;
      const oldest = deps.store.stats().oldestSeq;
      if (oldest !== null) afterSeq = oldest - 1;
      while (hits.length < limit) {
        const page = deps.store.list({ afterSeq, limit: 500 });
        if (page.events.length === 0) break;
        for (const e of page.events) {
          if (e.receivedAt >= lo && e.receivedAt <= hi) hits.push(eventForModel(e, rawCap));
        }
        if (!page.hasMore) break;
        afterSeq = page.nextCursor ?? undefined;
        if (afterSeq === undefined) break;
      }
      hits.sort((a, b) => b.receivedAt - a.receivedAt);
      return ok({
        center: eventForModel(center, rawCap),
        windowMs: spanMs,
        events: hits.slice(0, limit),
        note: 'receiver-time window; time proximity is a lead, not causation',
      });
    },
  };

  return [scan, events, search, timeline];
}

/** Model-facing specs for the blue wall (same derivation the red wall uses). */
export function blueToolSpecs(tools: AgentTool[]): FunctionSpec[] {
  return functionSpecsFor(tools);
}

/** Tool result -> model content (untrusted-wrapped: tool output is telemetry). */
export function toolResultForModel(result: ToolResult, toolName: string): string {
  const body = result.success
    ? JSON.stringify(result.output)
    : JSON.stringify({ error: result.error ?? 'tool failed', errorKind: result.errorKind });
  return wrapUntrusted(`tool:${toolName}`, body, 8000);
}
