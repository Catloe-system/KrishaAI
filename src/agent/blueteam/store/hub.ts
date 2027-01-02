/**
 * Blue Team Plane - event hub (Phase B0 groundwork).
 *
 * In-memory pub/sub for the substrate's moments (events appended, incidents
 * opened, fires). Mirrors the red plane's events/hub.ts: bounded replay
 * buffer for late subscribers + live listeners; a broken subscriber never
 * breaks the emitter. The B1 monitor and dashboard SSE feed off this.
 */

import type { BlueEvent, BlueIncident, RuleFire } from '../rules/types';

export type BlueHubEvent =
  | { type: 'event'; event: BlueEvent }
  | { type: 'fire'; fire: RuleFire; incident: BlueIncident }
  | { type: 'gap'; source: string; target: string; detail: string; receivedAt: number };

const BUFFER_LIMIT = 500;

export class BlueEventHub {
  private buffer: BlueHubEvent[] = [];
  private listeners = new Set<(e: BlueHubEvent) => void>();

  emit(event: BlueHubEvent): void {
    this.buffer.push(event);
    if (this.buffer.length > BUFFER_LIMIT) {
      this.buffer.splice(0, this.buffer.length - BUFFER_LIMIT);
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // a broken subscriber never breaks the emitter
      }
    }
  }

  /** Subscribe to live events. Returns the unsubscribe function. */
  subscribe(listener: (e: BlueHubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Most recent n events (oldest first) - replay for late subscribers. */
  recent(n = BUFFER_LIMIT): BlueHubEvent[] {
    return this.buffer.slice(Math.max(0, this.buffer.length - n));
  }
}
