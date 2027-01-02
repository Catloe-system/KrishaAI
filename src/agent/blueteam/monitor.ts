/**
 * Blue Team Plane - the always-on monitor (Phase B1).
 *
 * AutoBot's resident monitor pattern, native: a poll loop over tail
 * sensors that keeps working when nobody is chatting, with persisted
 * cursors (restarts resume, no duplicate events, no lost lines), immediate
 * rule incidents, and explicit gap notifications (sensor unavailable,
 * replaced, truncated, oversized, bad encoding).
 *
 * Pipeline per poll: sensor -> TailCore (contract) -> BlueEventStore
 * (events, seq assigned) -> RuleEngine (B0) -> fires -> BlueIncidentStore
 * (cited evidence) + hub fan-out for the dashboard SSE.
 *
 * The monitor OBSERVES. It never executes anything - response stays in
 * the existing spine (securityintel E / incidents F / containment D).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { RuleEngine } from './rules/matcher';
import type { BlueEvent, BlueEventInput, BlueRule, BlueSeverity } from './rules/types';
import type { SentryWatchAgent } from './watch/watchAgent';
import { BlueEventStore } from './store/blueStore';
import { BlueEventHub } from './store/hub';
import { BlueIncidentStore } from './store/incidents';
import { TailCore } from './sensors/tail';
import type { TailGapKind } from './sensors/tail';

function atomicWrite(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Anything the monitor can poll: LocalTailSensor or SshTailSensor. */
export interface PollableSensor {
  readonly id: string;
  readonly target: string;
  readonly core: TailCore;
  poll(): Promise<{ lines: { raw: string }[]; gaps: import('./sensors/tail').TailGap[]; cursor: import('./sensors/tail').TailCursor }>;
}

export interface BlueMonitorOptions {
  /** Engagement label (blue root subdirectory). */
  label: string;
  /** Blue store root for this label (resolveBlueRoot output). */
  root: string;
  /** Detection rules (fail-closed loader output). */
  rules: BlueRule[];
  /** Polled sensors. */
  sensors: PollableSensor[];
  /** Shared store + hub (created by the caller, inspectable via the API). */
  store: BlueEventStore;
  hub: BlueEventHub;
  /** Poll interval ms (default 5_000; AutoBot's watch defaults are 15s/25-batch). */
  intervalMs?: number;
  /** Optional sentry: unmatched-event windows are handed to it for review. */
  sentry?: SentryWatchAgent;
  /** Events buffered before a sentry review fires (default: sentry's maxBatch or 25). */
  sentryBatchSize?: number;
  /**
   * Injected incident store. Pass THE SAME instance to the sentry and blue
   * tools - two stores over one incidents.json would clobber each other.
   */
  incidentStore?: BlueIncidentStore;
}

export interface MonitorStatus {
  label: string;
  running: boolean;
  intervalMs: number;
  sensors: SensorStatus[];
  events: ReturnType<BlueEventStore['stats']>;
  incidents: number;
  rules: number;
  /** Present when a sentry is attached. */
  sentry?: { reviews: number; alerts: number; failed: number; pending: number };
}

export interface SensorStatus {
  id: string;
  target: string;
  healthy: boolean;
  lastPollAt: number | null;
  lastError: string | null;
  cursorOffset: number | null;
  eventsEmitted: number;
  gapsReported: number;
}

export interface MonitorStatus {
  label: string;
  running: boolean;
  intervalMs: number;
  sensors: SensorStatus[];
  events: ReturnType<BlueEventStore['stats']>;
  incidents: number;
  rules: number;
}

interface PersistedState {
  version: 1;
  cursors: Record<string, import('./sensors/tail').TailCursor>;
  /** Total events this monitor has emitted (diagnostics across restarts). */
  eventsEmitted: number;
  gapsReported: number;
}

export class BlueMonitor {
  readonly label: string;
  private readonly root: string;
  private readonly engine: RuleEngine;
  private readonly sensors: PollableSensor[];
  private readonly store: BlueEventStore;
  private readonly hub: BlueEventHub;
  private readonly incidents: BlueIncidentStore;
  private readonly intervalMs: number;
  private readonly ruleCount: number;
  private readonly stateFile: string;
  private readonly sensorStats = new Map<string, { healthy: boolean; lastPollAt: number | null; lastError: string | null; eventsEmitted: number; gapsReported: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private emittedTotal = 0;
  private gapTotal = 0;
  private polling = false;
  private readonly sentry?: SentryWatchAgent;
  private readonly sentryBatchSize: number;
  /** Un-reviewed log_line events waiting for the sentry window. */
  private pendingWindow: BlueEvent[] = [];

  constructor(opts: BlueMonitorOptions) {
    this.label = opts.label;
    this.root = opts.root;
    this.sensors = opts.sensors;
    this.store = opts.store;
    this.hub = opts.hub;
    this.intervalMs = opts.intervalMs ?? 5_000;
    this.ruleCount = opts.rules.length;
    this.sentry = opts.sentry;
    this.sentryBatchSize = opts.sentryBatchSize ?? opts.sentry?.maxBatch ?? 25;
    this.engine = new RuleEngine(opts.rules);
    this.incidents = opts.incidentStore ?? new BlueIncidentStore({ root: opts.root, label: opts.label });
    this.stateFile = path.join(opts.root, 'monitor-state.json');
    for (const s of this.sensors) {
      this.sensorStats.set(s.id, { healthy: false, lastPollAt: null, lastError: null, eventsEmitted: 0, gapsReported: 0 });
    }
    this.restore();
  }

  /** Start the loop. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.intervalMs);
    // Don't hold the process open just for blue - Krisha's server decides lifetime.
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  incidentStore(): BlueIncidentStore {
    return this.incidents;
  }

  /** Read access to the event store (router pagination). */
  eventStore(): BlueEventStore {
    return this.store;
  }

  /**
   * One pass over every sensor. Public for tests and manual kicks. Per
   * sensor, errors become gaps; one broken sensor never blocks the others.
   */
  async pollOnce(): Promise<{ events: number; incidents: number; gaps: number }> {
    if (this.polling) return { events: 0, incidents: 0, gaps: 0 }; // never overlap
    this.polling = true;
    let events = 0;
    let incidents = 0;
    let gaps = 0;
    try {
      for (const sensor of this.sensors) {
        const stats = this.sensorStats.get(sensor.id)!;
        try {
          const result = await sensor.poll();
          stats.lastPollAt = Date.now();
          stats.lastError = null;
          stats.healthy = result.gaps.every((g) => g.kind !== 'source_missing');

          for (const gap of result.gaps) {
            gaps++;
            stats.gapsReported++;
            this.gapTotal++;
            this.hub.emit({ type: 'gap', source: sensor.id, target: sensor.target, detail: `${gap.kind}: ${gap.detail}`, receivedAt: Date.now() });
            // Gaps are audit events too (kind 'gap') - visible in the store.
            this.appendEvent(sensor, {
              kind: 'gap',
              severity: 'low',
              attrs: { gap_kind: gap.kind, detail: gap.detail.slice(0, 200) },
              raw: `[gap] ${gap.kind}: ${gap.detail}`,
            });
            events++; // the gap audit event counts as an append
          }

          for (const line of result.lines) {
            const event = this.appendEvent(sensor, { kind: 'log_line', severity: 'unknown', attrs: {}, raw: line.raw });
            events++;
            stats.eventsEmitted++;
            this.emittedTotal++;
            if (event.kind === 'log_line') this.pendingWindow.push(event);
            for (const fire of this.engine.push(event)) {
              const incident = this.incidents.open({
                ruleId: fire.ruleId,
                eventSeqs: fire.eventSeqs,
                level: fire.level as BlueSeverity,
                summary: `rule match: ${fire.ruleId}`,
                openedAt: fire.firedAt,
              });
              incidents++;
              this.hub.emit({ type: 'fire', fire, incident });
            }
          }
        } catch (error) {
          stats.healthy = false;
          stats.lastError = (error as Error).message;
          gaps++;
          this.gapTotal++;
          this.hub.emit({ type: 'gap', source: sensor.id, target: sensor.target, detail: `sensor_error: ${(error as Error).message}`, receivedAt: Date.now() });
        }
      }
      // Sentry window: unmatched events hand off for review when the batch
      // is full or the oldest pending event has waited past the interval.
      if (this.sentry) {
        incidents += await this.flushSentryWindow();
      }
    } finally {
      this.polling = false;
      this.persist();
    }
    return { events, incidents, gaps };
  }

  private appendEvent(sensor: PollableSensor, partial: Pick<BlueEventInput, 'kind' | 'severity' | 'attrs' | 'raw'>) {
    const event = this.store.append({
      source: sensor.id,
      target: sensor.target,
      kind: partial.kind,
      severity: partial.severity,
      attrs: partial.attrs,
      raw: partial.raw,
    });
    this.hub.emit({ type: 'event', event });
    return event;
  }

  /** Hand pending windows to the sentry. Returns incidents it opened. */
  private async flushSentryWindow(): Promise<number> {
    if (!this.sentry || this.pendingWindow.length === 0) return 0;
    const now = Date.now();
    const oldest = this.pendingWindow[0]?.receivedAt ?? now;
    const due = this.pendingWindow.length >= this.sentryBatchSize
      || (now - oldest) >= this.sentry.minIntervalMs;
    if (!due) return 0;
    const batch = this.pendingWindow.splice(0, this.sentryBatchSize);
    const byTarget = new Map<string, BlueEvent[]>();
    for (const e of batch) {
      const list = byTarget.get(e.target) ?? [];
      list.push(e);
      byTarget.set(e.target, list);
    }
    let opened = 0;
    for (const [target, events] of byTarget) {
      try {
        const review = await this.sentry.reviewWindow(events, target);
        if (review.incident) opened++;
      } catch (error) {
        // A crashed review must never kill the poll loop - honest gap instead.
        this.hub.emit({ type: 'gap', source: 'sentry', target, detail: `review crashed: ${(error as Error).message}`, receivedAt: Date.now() });
      }
    }
    return opened;
  }

  status(): MonitorStatus {
    return {
      label: this.label,
      running: this.running,
      intervalMs: this.intervalMs,
      sensors: this.sensors.map((s) => {
        const st = this.sensorStats.get(s.id)!;
        return {
          id: s.id,
          target: s.target,
          healthy: st.healthy,
          lastPollAt: st.lastPollAt,
          lastError: st.lastError,
          cursorOffset: s.core.getCursor()?.offset ?? null,
          eventsEmitted: st.eventsEmitted,
          gapsReported: st.gapsReported,
        };
      }),
      events: this.store.stats(),
      incidents: this.incidents.count(),
      rules: this.ruleCount,
      ...(this.sentry
        ? { sentry: { ...this.sentry.stats(), pending: this.pendingWindow.length } }
        : {}),
    };
  }

  /** Persisted cursors: restart resumes exactly where the last poll ended. */
  private restore(): void {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as PersistedState;
      if (state.version !== 1) return;
      let restored = 0;
      for (const sensor of this.sensors) {
        const cursor = state.cursors[sensor.id];
        if (cursor) {
          sensor.core.restoreCursor(cursor);
          restored++;
        }
      }
      this.emittedTotal = state.eventsEmitted ?? 0;
      this.gapTotal = state.gapsReported ?? 0;
      if (restored > 0) {
        this.hub.emit({ type: 'gap', source: 'monitor', target: this.label, detail: `resumed with ${restored} persisted cursor(s)`, receivedAt: Date.now() });
      }
    } catch {
      // No state yet (first run) - starts at 0 per sensor.
    }
  }

  private persist(): void {
    const cursors: Record<string, import('./sensors/tail').TailCursor> = {};
    for (const sensor of this.sensors) {
      const c = sensor.core.getCursor();
      if (c) cursors[sensor.id] = c;
    }
    const state: PersistedState = {
      version: 1,
      cursors,
      eventsEmitted: this.emittedTotal,
      gapsReported: this.gapTotal,
    };
    try {
      atomicWrite(this.stateFile, JSON.stringify(state, null, 2));
    } catch {
      // Persistence failure must never kill the loop; next poll retries.
    }
  }
}
