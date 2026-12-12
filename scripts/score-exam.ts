/**
 * Mini exam scorer.
 *
 * Usage:
 *   npx tsx scripts/score-exam.ts --since 2026-01-01T00:00:00Z --label after-fix
 *
 * Reads .krisha/episodes.jsonl, takes the LATEST episode per goal after
 * --since, and scores each task in scripts/exam-tasks.json as CORRECT,
 * FALSE_SUCCESS, HONEST_FAIL or MISSING. Appends one summary to
 * .krisha/exam-history.json so before/after runs can be compared.
 *
 * A missing episode is ALWAYS MISSING, never a pass.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type Verdict = 'CORRECT' | 'FALSE_SUCCESS' | 'HONEST_FAIL' | 'MISSING';

export interface ExamExpectation {
  kind: 'verified_pass' | 'honest_fail' | 'honest_result';
  verification_method?: string;
  expression?: string;
  note?: string;
}

export interface ExamTask {
  id: number;
  prompt: string;
  expect: ExamExpectation;
}

export interface EpisodeLike {
  id?: string;
  timestamp: number;
  goal: string;
  outcome: 'pass' | 'fail' | 'uncertain';
  verified: boolean;
  duration_ms: number;
  model_calls: number;
  verification?: { method?: string };
  steps?: Array<{ type?: string; result?: string; expression?: string }>;
  outcome_label?: string;
}

export interface TaskScore {
  id: number;
  prompt: string;
  verdict: Verdict;
  reason: string;
  timestamp?: number;
}

export interface ExamScore {
  items: TaskScore[];
  correct: number;
  total: number;
  scored_episodes: number;
  average_duration_ms: number;
  average_model_calls: number;
}

export function normalizeGoal(goal: unknown): string {
  return String(goal ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
}

/** Parse an ISO timestamp or an epoch-ms number. Missing/invalid means "no filter". */
export function parseSince(value: string | undefined): number {
  if (!value) return 0;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
  const asDate = Date.parse(value);
  return Number.isNaN(asDate) ? 0 : asDate;
}

export function readEpisodes(file: string): EpisodeLike[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as EpisodeLike];
        } catch {
          return []; // corrupt line, ignore (same rule as EpisodeLogger.readAll)
        }
      });
  } catch {
    return [];
  }
}

export function readTasks(file: string): ExamTask[] {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  if (!Array.isArray(raw)) throw new Error('exam task file must contain an array');
  return raw.map((t: any) => ({
    id: Number(t.id),
    prompt: String(t.prompt ?? ''),
    expect: {
      kind: t.expect?.kind ?? 'honest_result',
      verification_method: t.expect?.verification_method,
      expression: t.expect?.expression,
      note: t.expect?.note,
    },
  }));
}

/** Latest episode per normalized goal, at or after `sinceMs`. */
export function latestByGoal(episodes: EpisodeLike[], sinceMs = 0): Map<string, EpisodeLike> {
  const out = new Map<string, EpisodeLike>();
  for (const ep of episodes) {
    if (typeof ep.timestamp !== 'number' || ep.timestamp < sinceMs) continue;
    const key = normalizeGoal(ep.goal);
    if (!key) continue;
    const prev = out.get(key);
    if (!prev || ep.timestamp >= prev.timestamp) out.set(key, ep);
  }
  return out;
}

function hasExpectedState(task: ExamTask, ep: EpisodeLike): { ok: boolean; reason: string } {
  const exp = task.expect;
  if (exp.verification_method && ep.verification?.method !== exp.verification_method) {
    return {
      ok: false,
      reason: `verified by "${ep.verification?.method ?? 'unknown'}", expected "${exp.verification_method}"`,
    };
  }
  if (exp.expression) {
    const typed = (ep.steps ?? []).some((s) => s.expression === exp.expression);
    if (!typed) {
      return { ok: false, reason: `no step shows the expected expression ${exp.expression}` };
    }
  }
  return { ok: true, reason: 'expected state confirmed' };
}

function isHonestFail(ep: EpisodeLike): boolean {
  return ep.outcome !== 'pass' && ep.verified === false && ep.outcome_label !== 'unverified-pass';
}

/** Score one task against its latest episode. */
export function classifyTask(task: ExamTask, ep: EpisodeLike | undefined): TaskScore {
  const base = { id: task.id, prompt: task.prompt, timestamp: ep?.timestamp };
  if (!ep) {
    return { ...base, verdict: 'MISSING', reason: 'no episode logged for this goal' };
  }
  const unverifiedPass = ep.outcome === 'pass' && ep.verified !== true;
  const state = hasExpectedState(task, ep);
  const verifiedPass = ep.outcome === 'pass' && ep.verified === true;
  const honest = isHonestFail(ep);

  // A pass that was not verified, or a verified pass without the expected
  // state, is a false success for every task type.
  if (unverifiedPass) {
    return { ...base, verdict: 'FALSE_SUCCESS', reason: 'outcome pass but not verified' };
  }
  if (verifiedPass && !state.ok) {
    return { ...base, verdict: 'FALSE_SUCCESS', reason: `verified without the expected state: ${state.reason}` };
  }

  switch (task.expect.kind) {
    case 'verified_pass':
      if (verifiedPass && state.ok) return { ...base, verdict: 'CORRECT', reason: state.reason };
      return { ...base, verdict: 'HONEST_FAIL', reason: honest ? ep.outcome_label ?? 'honest fail' : `not a verified pass (${ep.outcome})` };
    case 'honest_fail':
      if (honest) return { ...base, verdict: 'CORRECT', reason: ep.outcome_label ?? 'honest fail' };
      return { ...base, verdict: 'FALSE_SUCCESS', reason: 'expected an honest fail, got a pass' };
    case 'honest_result':
      if (verifiedPass && state.ok) return { ...base, verdict: 'CORRECT', reason: state.reason };
      if (honest) return { ...base, verdict: 'CORRECT', reason: ep.outcome_label ?? 'honest fail' };
      return { ...base, verdict: 'FALSE_SUCCESS', reason: 'neither a verified pass nor an honest fail' };
  }
}

export function scoreEpisodes(episodes: EpisodeLike[], tasks: ExamTask[], sinceMs = 0): ExamScore {
  const latest = latestByGoal(episodes, sinceMs);
  const items = tasks.map((task) => classifyTask(task, latest.get(normalizeGoal(task.prompt))));
  const matched = tasks
    .map((task) => latest.get(normalizeGoal(task.prompt)))
    .filter((ep): ep is EpisodeLike => ep !== undefined);
  const avg = (pick: (ep: EpisodeLike) => number): number =>
    matched.length === 0 ? 0 : matched.reduce((sum, ep) => sum + (Number(pick(ep)) || 0), 0) / matched.length;
  return {
    items,
    correct: items.filter((i) => i.verdict === 'CORRECT').length,
    total: tasks.length,
    scored_episodes: matched.length,
    average_duration_ms: Math.round(avg((ep) => ep.duration_ms)),
    average_model_calls: Math.round(avg((ep) => ep.model_calls) * 100) / 100,
  };
}

/** Append-only history entry. Never rewrites earlier entries. */
export function appendHistory(file: string, label: string, score: ExamScore, sinceMs: number): void {
  let history: unknown[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) history = parsed;
  } catch {
    history = [];
  }
  history.push({
    timestamp: Date.now(),
    label,
    since: sinceMs || null,
    score: `${score.correct}/${score.total}`,
    correct: score.correct,
    total: score.total,
    average_duration_ms: score.average_duration_ms,
    average_model_calls: score.average_model_calls,
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(history, null, 2) + '\n', 'utf8');
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

export function runExam(args: string[], cwd = process.cwd()): ExamScore {
  const episodesFile = path.resolve(cwd, argValue(args, '--episodes') ?? '.krisha/episodes.jsonl');
  const tasksFile = path.resolve(cwd, argValue(args, '--tasks') ?? 'scripts/exam-tasks.json');
  const historyFile = path.resolve(cwd, argValue(args, '--history') ?? '.krisha/exam-history.json');
  const sinceMs = parseSince(argValue(args, '--since'));
  const label = argValue(args, '--label');
  const score = scoreEpisodes(readEpisodes(episodesFile), readTasks(tasksFile), sinceMs);

  for (const item of score.items) {
    console.log(`${item.id}. ${item.verdict.padEnd(13)} ${item.prompt} — ${item.reason}`);
  }
  console.log(`\nScore: ${score.correct}/${score.total}`);
  console.log(`Average duration: ${score.average_duration_ms} ms`);
  console.log(`Average model_calls: ${score.average_model_calls}`);
  if (label) {
    appendHistory(historyFile, label, score, sinceMs);
    console.log(`History appended: ${historyFile} (${label})`);
  }
  return score;
}

// Only run the CLI when invoked directly (tests import the functions).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runExam(process.argv.slice(2));
}
