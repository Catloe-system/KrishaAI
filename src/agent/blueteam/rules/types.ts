/**
 * Blue Team Plane - substrate types (Phase B0).
 *
 * The data model for the blue substrate: events, rules, incidents. Severity
 * is OCSF-lite (AutoBot-compatible names); nothing here executes anything.
 *
 * Part of the native rebuild of AutoBot's shipped half (sensors/rules/
 * monitor/watch) inside Krisha - see krisha-blue-team-blueprint.md. Rules
 * are a SUPERSET of AutoBot's JSONL format: every valid AutoBot rule loads
 * unchanged, and rules may additionally declare aggregation (count /
 * withinSeconds / groupBy) which AutoBot's per-event matcher cannot
 * express (e.g. "5 auth failures in 60 seconds").
 */

/** OCSF-lite severity names (AutoBot `level` vocabulary). */
export type BlueSeverity = 'unknown' | 'low' | 'medium' | 'high' | 'critical';

export const BLUE_SEVERITIES: readonly BlueSeverity[] = [
  'unknown',
  'low',
  'medium',
  'high',
  'critical',
];

/**
 * One observed fact from a sensor. `receivedAt` is the RECEIVER clock - the
 * only clock used for correlation (source clocks are untrusted data, see the
 * AutoBot log-reader discipline in the blueprint).
 */
export interface BlueEvent {
  /** Monotonic per-store sequence number (store-assigned, 1-based). */
  seq: number;
  /** Receiver clock (ms since epoch). The only join clock. */
  receivedAt: number;
  /** Sensor id, e.g. 'ssh:vsftpd.log' or 'local:web.log'. */
  source: string;
  /** Lab host the event was observed for (allowlist-checked by sensors in B1). */
  target: string;
  /** Event kind: 'log_line' | 'gap' | 'hunt_note' | ... */
  kind: string;
  /** Severity (from a rule match, else 'unknown'). Never verified impact. */
  severity: BlueSeverity;
  /** Parsed attributes (user, ip, cmd, uri, cve, ioc, ...). Flat strings. */
  attrs: Record<string, string>;
  /** Original raw payload. Complete UTF-8 lines only (tail contract, B1). */
  raw: string;
}

/** Event minus store-assigned fields - what sensors/monitors submit. */
export type BlueEventInput = Omit<BlueEvent, 'seq' | 'receivedAt'> & {
  /** Receiver-clock override (tests/backtest). Defaults to Date.now(). */
  receivedAt?: number;
};

/**
 * A detection rule - AutoBot's JSONL format, plus aggregation.
 *
 * AutoBot compatibility: `{"id","level"?,"mitre"?, "match": {field:pattern}}`
 * (bootstrap form) or `{"selections": {name: {field: pattern}},"condition"}`
 * with `re:` prefixing a case-insensitive regex, otherwise a case-insensitive
 * substring match. Everything below marked SUPERSET is Krisha-only:
 *
 *   count         N >= 1 events must match within the window (default 1 =
 *                 plain AutoBot stateless per-event behavior).
 *   withinSeconds window for `count > 1` (required then). Sliding window,
 *                 episode semantics: after firing the group's window is
 *                 cleared (fail2ban-style maxretry), so a sustained burst
 *                 re-arms instead of re-firing on every subsequent line.
 *   groupBy       Optional attrs field (e.g. 'user'); the count is kept per
 *                 distinct value. Default: one global group.
 */
export interface BlueRule {
  id: string;
  level: BlueSeverity;
  title: string;
  mitre: string[];
  /** Named selections: field -> pattern ('re:' = case-insensitive regex). */
  selections: Record<string, Record<string, string>>;
  /** Boolean expression over selection names: 'a and (b or not c)'. */
  condition: string;
  /** SUPERSET: events required inside the window (default 1 = stateless). */
  count?: number;
  /** SUPERSET: window size in seconds (required when count > 1). */
  withinSeconds?: number;
  /** SUPERSET: attrs field to group the count by (optional). */
  groupBy?: string;
}

/** A rule firing - the evidence is always cited by sequence numbers. */
export interface RuleFire {
  ruleId: string;
  /** Contributing event sequence numbers, ascending. Never empty. */
  eventSeqs: number[];
  /** Severity carried from the rule. */
  level: BlueSeverity;
  /** When the fire condition became true (receiver clock of last event). */
  firedAt: number;
}

/**
 * An incident - a rule match or (later, B2) a sentry alert. Advisory
 * observation, never a confirmed incident; triage is advisory only.
 */
export interface BlueIncident {
  id: string;
  engagementLabel: string;
  /** Rule id, or null for agent/sentry alerts. */
  ruleId: string | null;
  /** Cited evidence. A match without cited seqs is invalid by contract. */
  eventSeqs: number[];
  openedAt: number;
  level: BlueSeverity;
  /** Free-form summary (rule title or sentry rationale). */
  summary: string;
}
