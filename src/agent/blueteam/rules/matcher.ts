/**
 * Blue Team Plane - rule matcher / detection engine (Phase B0).
 *
 * Two layers:
 *
 *  1. `evaluateRuleOnEvent` - the AutoBot-compatible stateless layer:
 *     selection matching (case-insensitive substring or `re:` regex) over
 *     resolved event fields, combined by the rule's and/or/not condition.
 *  2. `RuleEngine` - the stateful SUPERSET layer: aggregation rules
 *     (count/withinSeconds/groupBy) with sliding windows and episode
 *     semantics (after a fire the group resets, fail2ban-style).
 *
 * A fire is always cited evidence (`eventSeqs`); it is an observation, never
 * a confirmed incident. Nothing here executes anything.
 */

import { parseCondition } from './loader';
import type { BlueEvent, BlueRule, RuleFire } from './types';

/** Field resolution order: parsed attrs first, then top-level event fields. */
export function resolveField(event: BlueEvent, field: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(event.attrs, field)) {
    const v = event.attrs[field];
    return v === undefined ? undefined : String(v);
  }
  const top: Record<string, unknown> = {
    source: event.source,
    target: event.target,
    kind: event.kind,
    severity: event.severity,
    raw: event.raw,
  };
  if (Object.prototype.hasOwnProperty.call(top, field)) {
    const v = top[field];
    return v === undefined ? undefined : String(v);
  }
  return undefined;
}

/** Precompile a selection's patterns once per rule (load-time cost only). */
interface CompiledSelection {
  fields: { field: string; test: (value: string) => boolean }[];
}

function compileSelection(patterns: Record<string, string>): CompiledSelection {
  return {
    fields: Object.entries(patterns).map(([field, pattern]) => ({
      field,
      test: pattern.startsWith('re:')
        ? makeRegexTest(pattern.slice(3))
        : (value: string) => value.toLowerCase().includes(pattern.toLowerCase()),
    })),
  };
}

function makeRegexTest(body: string): (value: string) => boolean {
  const re = new RegExp(body, 'i');
  return (value: string) => re.test(value);
}

/** Does one selection match one event? Every field must resolve and match. */
function selectionMatches(sel: CompiledSelection, event: BlueEvent): boolean {
  for (const { field, test } of sel.fields) {
    const value = resolveField(event, field);
    if (value === undefined) return false;
    if (!test(value)) return false;
  }
  return true;
}

/** Stateless layer: would this rule match this single event? (AutoBot parity) */
export function evaluateRuleOnEvent(rule: BlueRule, event: BlueEvent): boolean {
  return ruleMatchesEvent(rule, event);
}

function ruleMatchesEvent(rule: BlueRule, event: BlueEvent): boolean {
  const compiled = compileRule(rule);
  return compiled(event);
}

interface CompiledRule {
  rule: BlueRule;
  evalCondition: (ctx: (name: string) => boolean) => boolean;
  selections: Record<string, CompiledSelection>;
}

function compileRule(rule: BlueRule): (event: BlueEvent) => boolean {
  const selections: Record<string, CompiledSelection> = {};
  for (const [name, patterns] of Object.entries(rule.selections)) {
    selections[name] = compileSelection(patterns);
  }
  const names = new Set(Object.keys(selections));
  const evalCondition = parseCondition(rule.condition, names);
  return (event: BlueEvent) => evalCondition((name) => selectionMatches(selections[name], event));
}

/**
 * The detection engine: stateless rules fire per event; aggregation rules
 * keep per-group sliding windows over `receivedAt`.
 */
export class RuleEngine {
  private readonly rules: CompiledRule[] = [];
  /** ruleId -> groupKey -> window of contributing events. */
  private readonly windows = new Map<string, Map<string, BlueEvent[]>>();

  constructor(rules: BlueRule[]) {
    for (const rule of rules) {
      const names = new Set(Object.keys(rule.selections));
      const evalCondition = parseCondition(rule.condition, names);
      const selections: Record<string, CompiledSelection> = {};
      for (const [name, patterns] of Object.entries(rule.selections)) {
        selections[name] = compileSelection(patterns);
      }
      this.rules.push({ rule, evalCondition, selections });
    }
  }

  /** Push one event; return the fires it caused (possibly several, possibly none). */
  push(event: BlueEvent): RuleFire[] {
    const fires: RuleFire[] = [];
    for (const compiled of this.rules) {
      const base = compiled.rule.count && compiled.rule.count > 1
        ? this.evalAggregate(compiled, event)
        : this.evalStateless(compiled, event);
      if (base) fires.push(base);
    }
    return fires;
  }

  private evalStateless(compiled: CompiledRule, event: BlueEvent): RuleFire | null {
    if (!this.testRule(compiled, event)) return null;
    return {
      ruleId: compiled.rule.id,
      eventSeqs: [event.seq],
      level: compiled.rule.level,
      firedAt: event.receivedAt,
    };
  }

  /**
   * Aggregation: sliding window per groupBy value. Episode semantics - on
   * fire, the group's window is cleared, so a sustained burst re-arms
   * (fail2ban maxretry behavior) instead of re-firing on every later line.
   */
  private evalAggregate(compiled: CompiledRule, event: BlueEvent): RuleFire | null {
    const { rule } = compiled;
    const count = rule.count!;
    const windowMs = rule.withinSeconds! * 1000;
    const groupKey = rule.groupBy ? (event.attrs[rule.groupBy] ?? '\u0000unset') : '\u0000global';

    let byGroup = this.windows.get(rule.id);
    if (!byGroup) {
      byGroup = new Map();
      this.windows.set(rule.id, byGroup);
    }
    const win = byGroup.get(groupKey) ?? [];

    if (!this.testRule(compiled, event)) {
      // Non-matching event: still ages the window out (drop expired entries).
      const kept = pruneExpired(win, event.receivedAt, windowMs);
      byGroup.set(groupKey, kept);
      return null;
    }

    win.push(event);
    const kept = pruneExpired(win, event.receivedAt, windowMs);
    byGroup.set(groupKey, kept);

    if (kept.length >= count) {
      byGroup.set(groupKey, []); // episode reset
      return {
        ruleId: rule.id,
        eventSeqs: kept.map((e) => e.seq).sort((a, b) => a - b),
        level: rule.level,
        firedAt: event.receivedAt,
      };
    }
    return null;
  }

  private testRule(compiled: CompiledRule, event: BlueEvent): boolean {
    return compiled.evalCondition((name) => selectionMatches(compiled.selections[name], event));
  }

  /** Drop windows entirely (tests / backtest replay restart). */
  reset(): void {
    this.windows.clear();
  }
}

function pruneExpired(win: BlueEvent[], now: number, windowMs: number): BlueEvent[] {
  // Half-open window: keep events with receivedAt > now - windowMs.
  const cutoff = now - windowMs;
  let start = 0;
  while (start < win.length && win[start].receivedAt <= cutoff) start++;
  return start === 0 ? win : win.slice(start);
}
