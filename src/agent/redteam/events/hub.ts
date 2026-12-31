/**
 * Red Team Plane — event hub (Phase 3 groundwork).
 *
 * In-memory pub/sub feeding the dashboard's SSE stream. Bounded buffer
 * (replay for late subscribers) + live listeners. The plane's emit path
 * already carries every interesting moment (approvals, refusals, findings,
 * objective transitions, emergency stop) — this is the fan-out.
 */

import type { RedTeamEvent } from '../types';

const BUFFER_LIMIT = 500;

export class RedTeamEventHub {
  private buffer: RedTeamEvent[] = [];
  private listeners = new Set<(e: RedTeamEvent) => void>();

  emit(event: RedTeamEvent): void {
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
  subscribe(listener: (e: RedTeamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Most recent n events (oldest first) — replay for late subscribers. */
  recent(n = 50): RedTeamEvent[] {
    return this.buffer.slice(-n);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}
