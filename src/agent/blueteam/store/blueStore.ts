/**
 * Blue Team Plane - event store (Phase B0).
 *
 * Append-only JSONL event history with the same discipline as the red
 * plane's JsonEngagementStore: atomic writes, machine-assigned monotonic
 * sequence numbers, bounded retention (count + age), cursor pagination.
 * No new dependencies - the SQLite upgrade path (past ~100k events) is
 * noted in the blueprint.
 *
 * Receiver-clock rule: `receivedAt` is assigned by the store (Date.now)
 * unless the caller overrides it (tests / B3 backtest replay). It is the
 * ONLY clock used for correlation; source timestamps are attrs, i.e. data.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { BlueEvent, BlueEventInput } from '../rules/types';

function atomicWrite(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

export interface BlueStoreOptions {
  /** Directory for events.jsonl (the blue store root for one engagement). */
  root: string;
  /** Max retained events (default 100_000, trimmed to newest). */
  maxEvents?: number;
  /** Max event age in ms (default 7 days). 0 disables age trimming. */
  retentionMs?: number;
  /** Trim check frequency: trim after this many appends (default 500). */
  trimEvery?: number;
}

export interface ListOptions {
  /** Return events with seq > afterSeq (cursor pagination, ascending). */
  afterSeq?: number;
  /** Page size 1..500 (default 50). */
  limit?: number;
  /** Exact source filter. */
  source?: string;
  /** Exact target filter. */
  target?: string;
  /** Exact kind filter. */
  kind?: string;
}

export interface ListResult {
  events: BlueEvent[];
  hasMore: boolean;
  /** Pass as afterSeq to continue (last event's seq; null when page empty). */
  nextCursor: number | null;
}

export interface StoreStats {
  count: number;
  oldestSeq: number | null;
  newestSeq: number | null;
  totalEvicted: number;
}

const DEFAULT_MAX_EVENTS = 100_000;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export class BlueEventStore {
  readonly root: string;
  private readonly eventsFile: string;
  private readonly maxEvents: number;
  private readonly retentionMs: number;
  private readonly trimEvery: number;

  private events: BlueEvent[] = [];
  private nextSeq = 1;
  private evicted = 0;
  private appendsSinceTrim = 0;

  constructor(opts: BlueStoreOptions) {
    this.root = opts.root;
    this.eventsFile = path.join(opts.root, 'events.jsonl');
    this.maxEvents = opts.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
    this.trimEvery = opts.trimEvery ?? 500;
    fs.mkdirSync(opts.root, { recursive: true });
    if (fs.existsSync(this.eventsFile)) {
      this.load();
    }
  }

  /** Append one event. Assigns seq + receivedAt; persists immediately. */
  append(input: BlueEventInput): BlueEvent {
    const event: BlueEvent = {
      seq: this.nextSeq++,
      receivedAt: input.receivedAt ?? Date.now(),
      source: input.source,
      target: input.target,
      kind: input.kind,
      severity: input.severity,
      attrs: input.attrs,
      raw: input.raw,
    };
    this.events.push(event);
    this.persistAppend(event);
    this.maybeTrim();
    return event;
  }

  /** Cursor pagination, ascending by seq. Filters compose with the cursor. */
  list(opts: ListOptions = {}): ListResult {
    const limit = clampInt(opts.limit ?? 50, 1, 500);
    const out: BlueEvent[] = [];
    let exhausted = true;
    for (const e of this.events) {
      if (opts.afterSeq !== undefined && e.seq <= opts.afterSeq) continue;
      if (opts.source !== undefined && e.source !== opts.source) continue;
      if (opts.target !== undefined && e.target !== opts.target) continue;
      if (opts.kind !== undefined && e.kind !== undefined && e.kind !== opts.kind) continue;
      if (out.length >= limit) {
        exhausted = false;
        break;
      }
      out.push(e);
    }
    return {
      events: out,
      hasMore: !exhausted,
      nextCursor: out.length > 0 ? out[out.length - 1].seq : (opts.afterSeq ?? null),
    };
  }

  get(seq: number): BlueEvent | null {
    return this.events.find((e) => e.seq === seq) ?? null;
  }

  stats(): StoreStats {
    return {
      count: this.events.length,
      oldestSeq: this.events.length > 0 ? this.events[0].seq : null,
      newestSeq: this.events.length > 0 ? this.events[this.events.length - 1].seq : null,
      totalEvicted: this.evicted,
    };
  }

  /** Apply retention now (also runs lazily after appends). */
  trimNow(): { removed: number } {
    const before = this.events.length;
    if (this.retentionMs > 0) {
      const cutoff = Date.now() - this.retentionMs;
      let start = 0;
      while (start < this.events.length && this.events[start].receivedAt < cutoff) start++;
      if (start > 0) this.events.splice(0, start);
    }
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    const removed = before - this.events.length;
    this.evicted += removed;
    if (removed > 0) this.rewriteAll();
    return { removed };
  }

  private maybeTrim(): void {
    this.appendsSinceTrim++;
    if (this.appendsSinceTrim >= this.trimEvery) {
      this.appendsSinceTrim = 0;
      this.trimNow();
    }
  }

  private persistAppend(event: BlueEvent): void {
    fs.appendFileSync(this.eventsFile, JSON.stringify(event) + '\n', 'utf8');
  }

  private rewriteAll(): void {
    const lines = this.events.map((e) => JSON.stringify(e)).join('\n');
    atomicWrite(this.eventsFile, (lines ? lines + '\n' : ''));
  }

  /** Load + compact on open (an unclean shutdown can leave a partial line). */
  private load(): void {
    const text = fs.readFileSync(this.eventsFile, 'utf8');
    const loaded: BlueEvent[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      try {
        loaded.push(JSON.parse(line) as BlueEvent);
      } catch {
        // Partial trailing line from a crash mid-append: stop here. The
        // tail beyond this point was never acknowledged by a reader.
        break;
      }
    }
    this.events = loaded;
    if (this.events.length > 0) {
      this.nextSeq = Math.max(
        ...this.events.map((e) => (typeof e.seq === 'number' && e.seq >= 1 ? e.seq : 0)),
      ) + 1;
    }
    // Compact the file (drops any partial line) and apply retention.
    this.rewriteAll();
    this.trimNow();
  }
}

function clampInt(v: number, min: number, max: number): number {
  const n = Math.floor(v);
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
}

/** Resolve the blue store root for an engagement label (THE WALL mirrored). */
export function resolveBlueRoot(redteamRoot: string, label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(label) || label.includes('..')) {
    throw new Error(
      `invalid blue engagement label ${JSON.stringify(label)}; must match `
      + "[A-Za-z0-9][A-Za-z0-9._-]{0,127} (no path separators or '..')",
    );
  }
  // Outside every engagement workspace - red's sandbox never sees this.
  return path.join(redteamRoot, 'blue', label);
}
