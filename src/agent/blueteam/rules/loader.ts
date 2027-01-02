/**
 * Blue Team Plane - rule loader (Phase B0).
 *
 * Fail-closed JSONL loader, mirroring AutoBot's Rust `autobot-blue` crate
 * (which deliberately diverged from their Python loader's skip-on-error
 * behavior): every malformed line is REJECTED with a `file:line` prefix -
 * a rule set either loads whole or not at all. Never silently skip.
 *
 * Format (AutoBot-compatible, see types.ts for the full contract):
 *   {"id","level"?,"mitre"?, "match": {field: pattern}}
 *   {"id","level"?,"mitre"?", "selections": {name:{field:pattern}},
 *    "condition": "a and (b or not c)", "count"?, "withinSeconds"?, "groupBy"?}
 *
 * Matching semantics: `re:` prefixes a case-insensitive regex; anything else
 * is a case-insensitive substring match. (SUPERSET aggregation keys are
 * validated here and enforced by RuleEngine.)
 */

import * as fs from 'node:fs';

import { BLUE_SEVERITIES, type BlueRule, type BlueSeverity } from './types';

const SEVERITY_SET = new Set<string>(BLUE_SEVERITIES);
const RULE_KEYS = new Set([
  'id',
  'level',
  'title',
  'mitre',
  'match',
  'selections',
  'condition',
  // Krisha superset
  'count',
  'withinSeconds',
  'groupBy',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate one decoded JSONL entry (already stripped of file context). */
function ruleFromEntry(entry: unknown): BlueRule {
  if (!isPlainObject(entry)) {
    throw new Error('rule line must be a JSON object');
  }
  const id = entry.id;
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('rule needs a non-empty string id');
  }
  const where = `rule ${id}`;

  const unknown = Object.keys(entry).filter((k) => !RULE_KEYS.has(k));
  if (unknown.length > 0) {
    throw new Error(`${where}: unknown keys ${JSON.stringify(unknown.sort())}`);
  }

  const levelRaw = typeof entry.level === 'string' ? entry.level.toLowerCase() : 'medium';
  if (!SEVERITY_SET.has(levelRaw)) {
    throw new Error(`${where}: level must be one of ${BLUE_SEVERITIES.join(', ')}`);
  }
  const level = levelRaw as BlueSeverity;

  const mitreRaw = entry.mitre ?? [];
  if (!Array.isArray(mitreRaw) || mitreRaw.some((m) => typeof m !== 'string')) {
    throw new Error(`${where}: mitre must be a list of strings`);
  }

  const hasMatch = entry.match !== undefined;
  const hasSelections = entry.selections !== undefined;
  if (hasMatch && hasSelections) {
    throw new Error(`${where}: use either match or selections, not both`);
  }

  let selections: Record<string, Record<string, string>>;
  let condition: string;

  if (hasMatch) {
    // AutoBot bootstrap form: {"match": {field: pattern}} -> one selection.
    if (!isPlainObject(entry.match) || Object.keys(entry.match).length === 0) {
      throw new Error(`${where}: match must be a non-empty object`);
    }
    selections = { match: validatePatterns(entry.match, `${where}: match`) };
    condition = 'match';
  } else if (hasSelections) {
    if (!isPlainObject(entry.selections) || Object.keys(entry.selections).length === 0) {
      throw new Error(`${where}: selections must be a non-empty object`);
    }
    selections = {};
    for (const [name, fields] of Object.entries(entry.selections)) {
      if (!isPlainObject(fields) || Object.keys(fields).length === 0) {
        throw new Error(`${where}: selection '${name}' must map field names to patterns`);
      }
      selections[name] = validatePatterns(fields, `${where}: selection '${name}'`);
    }
    condition = typeof entry.condition === 'string' && entry.condition.trim()
      ? entry.condition
      : Object.keys(selections).join(' ');
  } else {
    throw new Error(`${where}: needs either match or selections`);
  }

  // The condition may reference only declared selections (validated by the
  // tokenizer; throws with a precise message on unknown tokens).
  validateCondition(condition, selections, where);

  // Krisha superset: aggregation keys.
  let count = 1;
  if (entry.count !== undefined) {
    if (typeof entry.count !== 'number' || !Number.isInteger(entry.count) || entry.count < 1) {
      throw new Error(`${where}: count must be an integer >= 1`);
    }
    count = entry.count;
  }
  let withinSeconds: number | undefined;
  if (entry.withinSeconds !== undefined) {
    if (
      typeof entry.withinSeconds !== 'number'
      || !Number.isFinite(entry.withinSeconds)
      || entry.withinSeconds <= 0
    ) {
      throw new Error(`${where}: withinSeconds must be a positive number`);
    }
    withinSeconds = entry.withinSeconds;
  }
  let groupBy: string | undefined;
  if (entry.groupBy !== undefined) {
    if (typeof entry.groupBy !== 'string' || !entry.groupBy.trim()) {
      throw new Error(`${where}: groupBy must be a non-empty string`);
    }
    groupBy = entry.groupBy;
  }
  if (count > 1 && withinSeconds === undefined) {
    throw new Error(`${where}: count > 1 requires withinSeconds`);
  }
  if (count === 1 && (withinSeconds !== undefined || groupBy !== undefined)) {
    throw new Error(`${where}: withinSeconds/groupBy require count > 1`);
  }

  return {
    id,
    level,
    title: typeof entry.title === 'string' && entry.title.trim() ? entry.title : id,
    mitre: (mitreRaw as string[]).map((m) => m),
    selections,
    condition,
    count,
    withinSeconds,
    groupBy,
  };
}

/** Validate a field->pattern mapping. Empty patterns are rejected. */
function validatePatterns(
  raw: Record<string, unknown>,
  where: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, pattern] of Object.entries(raw)) {
    if (typeof pattern !== 'string') {
      throw new Error(`${where}: pattern for field '${field}' must be a string`);
    }
    if (!pattern) {
      throw new Error(`${where}: pattern for field '${field}' must be non-empty`);
    }
    if (pattern.startsWith('re:')) {
      // Compile now - a broken regex must fail at LOAD time, not match time.
      const body = pattern.slice(3);
      try {
        new RegExp(body, 'i');
      } catch (error) {
        throw new Error(`${where}: invalid regex for field '${field}': ${(error as Error).message}`);
      }
    }
    out[field] = pattern;
  }
  return out;
}

/**
 * Tokenize + validate the condition expression. Grammar (AutoBot contract):
 *   expr   := term (and|or term)*
 *   term   := 'not'? atom
 *   atom   := selectionName | '(' expr ')'
 * Selection names may not collide with the keywords and/or/not.
 */
export function validateCondition(
  condition: string,
  selections: Record<string, Record<string, string>>,
  where: string,
): void {
  const names = new Set(Object.keys(selections));
  for (const name of names) {
    if (['and', 'or', 'not'].includes(name.toLowerCase())) {
      throw new Error(`${where}: selection name '${name}' collides with a condition keyword`);
    }
  }
  try {
    parseCondition(condition, names);
  } catch (error) {
    throw new Error(`${where}: ${(error as Error).message}`);
  }
}

/** Condition tokens: selection names, and/or/not, parentheses. */
function tokenizeCondition(condition: string): string[] {
  const tokens: string[] = [];
  const src = condition.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ');
  for (const piece of src.split(/\s+/)) {
    if (piece) tokens.push(piece);
  }
  return tokens;
}

/** Shared recursive-descent parser (load-time validation, match-time eval). */
export function parseCondition(
  condition: string,
  names: Set<string>,
): (ctx: (name: string) => boolean) => boolean {
  const tokens = tokenizeCondition(condition);
    let pos = 0;
    const peek = (): string | undefined => tokens[pos];
    const next = (): string | undefined => tokens[pos++];

    function parseExpr(): (ctx: (name: string) => boolean) => boolean {
      let left = parseTerm();
      for (;;) {
        const op = peek()?.toLowerCase();
        if (op !== 'and' && op !== 'or') return left;
        next();
        const right = parseTerm();
        const prevLeft = left;
        if (op === 'and') {
          left = (ctx) => prevLeft(ctx) && right(ctx);
        } else {
          left = (ctx) => prevLeft(ctx) || right(ctx);
        }
      }
    }

    function parseTerm(): (ctx: (name: string) => boolean) => boolean {
      if (peek()?.toLowerCase() === 'not') {
        next();
        const inner = parseTerm();
        return (ctx) => !inner(ctx);
      }
      return parseAtom();
    }

    function parseAtom(): (ctx: (name: string) => boolean) => boolean {
      const tok = next();
      if (tok === undefined) throw new Error('condition ended unexpectedly');
      if (tok === '(') {
        const inner = parseExpr();
        const close = next();
        if (close !== ')') throw new Error(`missing ')' in condition near '${tok}'`);
        return inner;
      }
      if (tok === ')') throw new Error(`unexpected ')' in condition`);
      if (['and', 'or', 'not'].includes(tok.toLowerCase())) {
        throw new Error(`unexpected keyword '${tok}' in condition`);
      }
      if (!names.has(tok)) {
        throw new Error(`condition references unknown selection '${tok}'`);
      }
      return (ctx) => ctx(tok);
    }

    const compiled = parseExpr();
    if (pos !== tokens.length) {
      throw new Error(`trailing tokens in condition: ${tokens.slice(pos).join(' ')}`);
    }
    return compiled;
  }

/**
 * Load a rules file, fail-closed. Every line must be valid JSON and a
 * valid rule; the first problem aborts the whole load with `file:line`.
 */
export function loadRulesFile(filePath: string): BlueRule[] {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`${filePath}: cannot read rules file: ${(error as Error).message}`);
  }
  const rules: BlueRule[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${i + 1}: invalid JSON: ${(error as Error).message}`);
    }
    try {
      const rule = ruleFromEntry(decoded);
      if (seen.has(rule.id)) {
        throw new Error(`duplicate rule id '${rule.id}'`);
      }
      seen.add(rule.id);
      rules.push(rule);
    } catch (error) {
      throw new Error(`${filePath}:${i + 1}: ${(error as Error).message}`);
    }
  }
  if (rules.length === 0) {
    throw new Error(`${filePath}: rules file contains no rules`);
  }
  return rules;
}

export { ruleFromEntry };
