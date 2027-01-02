/**
 * Blue Team Plane - incident store (Phase B1).
 *
 * Append-only JSON array with the red plane's atomicWrite idiom. An
 * incident is opened by a rule fire (cited event seqs) or, later (B2), by
 * a sentry alert. It is an OBSERVATION to be triaged - never a confirmed
 * incident, never an action.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { BlueIncident, BlueSeverity } from '../rules/types';

function atomicWrite(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

export interface BlueIncidentStoreOptions {
  /** incidents.json lives here (the blue store root for one engagement). */
  root: string;
  /** Engagement label carried on incidents. */
  label: string;
  /** Max retained incidents (default 10_000, trimmed to newest). */
  maxIncidents?: number;
}

export class BlueIncidentStore {
  private readonly file: string;
  private readonly label: string;
  private readonly maxIncidents: number;
  private incidents: BlueIncident[] = [];
  private counter = 0;
  private evicted = 0;

  constructor(opts: BlueIncidentStoreOptions) {
    this.file = path.join(opts.root, 'incidents.json');
    this.label = opts.label;
    this.maxIncidents = opts.maxIncidents ?? 10_000;
    fs.mkdirSync(opts.root, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        this.incidents = JSON.parse(fs.readFileSync(this.file, 'utf8')) as BlueIncident[];
      } catch {
        // Corrupt store (crash mid-write): start empty, keep the honest gap.
        this.incidents = [];
      }
    }
    // Resume the id counter past anything already persisted.
    for (const inc of this.incidents) {
      const m = /^bi-(\d+)$/.exec(inc.id);
      if (m) this.counter = Math.max(this.counter, Number(m[1]));
    }
  }

  /** Open one incident. Evidence seqs are mandatory - no citation, no incident. */
  open(input: {
    ruleId: string | null;
    eventSeqs: number[];
    level: BlueSeverity;
    summary: string;
    openedAt?: number;
  }): BlueIncident {
    if (!input.eventSeqs || input.eventSeqs.length === 0) {
      throw new Error(`incident requires cited event seqs (${input.ruleId ?? 'sentry'})`);
    }
    this.counter++;
    const incident: BlueIncident = {
      id: `bi-${this.counter}`,
      engagementLabel: this.label,
      ruleId: input.ruleId,
      eventSeqs: [...input.eventSeqs].sort((a, b) => a - b),
      openedAt: input.openedAt ?? Date.now(),
      level: input.level,
      summary: input.summary,
    };
    this.incidents.push(incident);
    this.persist();
    return incident;
  }

  list(limit = 100): BlueIncident[] {
    return this.incidents.slice(Math.max(0, this.incidents.length - limit));
  }

  count(): number {
    return this.incidents.length;
  }

  stats(): { count: number; evicted: number } {
    return { count: this.incidents.length, evicted: this.evicted };
  }

  private persist(): void {
    if (this.incidents.length > this.maxIncidents) {
      this.evicted += this.incidents.length - this.maxIncidents;
      this.incidents = this.incidents.slice(this.incidents.length - this.maxIncidents);
    }
    atomicWrite(this.file, JSON.stringify(this.incidents, null, 2));
  }
}
