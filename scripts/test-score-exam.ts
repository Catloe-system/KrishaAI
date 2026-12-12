/**
 * Unit tests for the mini exam scorer (synthetic episodes only).
 * Usage: npx tsx scripts/test-score-exam.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendHistory,
  classifyTask,
  latestByGoal,
  normalizeGoal,
  parseSince,
  readEpisodes,
  readTasks,
  scoreEpisodes,
  type EpisodeLike,
  type ExamTask,
} from './score-exam';

const tasks = readTasks(path.join(process.cwd(), 'scripts', 'exam-tasks.json'));
const task = (id: number) => tasks.find((t) => t.id === id)!;

const ep = (over: Partial<EpisodeLike> & { goal: string }): EpisodeLike => ({
  timestamp: 2000,
  outcome: 'pass',
  verified: true,
  duration_ms: 1000,
  model_calls: 0,
  ...over,
});

let passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log('  ok  ', name);
  } catch (e: any) {
    console.log('  FAIL', name, '\n      ', e.message);
    process.exitCode = 1;
  }
}

check('MISSING when no episode was logged (never a pass)', () => {
  assert.equal(classifyTask(task(3), undefined).verdict, 'MISSING');
  const score = scoreEpisodes([], tasks, 0);
  assert.ok(score.items.every((i) => i.verdict === 'MISSING'));
  assert.equal(score.correct, 0);
  assert.equal(score.scored_episodes, 0);
});

check('verified calculator pass with expression is CORRECT', () => {
  const result = classifyTask(
    task(1),
    ep({
      goal: 'Open Calculator and do 77*88',
      verification: { method: 'calculator-display' },
      steps: [{ type: 'type', result: 'ok', expression: '77*88' }, { type: 'verify', result: 'pass' }],
      outcome_label: 'verified-pass',
    })
  );
  assert.equal(result.verdict, 'CORRECT', result.reason);
});

check('pass without verification is FALSE_SUCCESS', () => {
  const result = classifyTask(
    task(2),
    ep({ goal: 'Open Calculator and do 12*14', verified: false, outcome_label: 'unverified-pass', duration_ms: 52000 })
  );
  assert.equal(result.verdict, 'FALSE_SUCCESS', result.reason);
});

check('verified with the wrong state is FALSE_SUCCESS', () => {
  const result = classifyTask(
    task(1),
    ep({ goal: 'Open Calculator and do 77*88', verification: { method: 'open-app-title' }, outcome_label: 'verified-pass' })
  );
  assert.equal(result.verdict, 'FALSE_SUCCESS', result.reason);
});

check('honest fail for Zorblax is CORRECT; a pass is FALSE_SUCCESS', () => {
  const honest = ep({
    goal: 'Open an app called Zorblax',
    outcome: 'fail',
    verified: false,
    outcome_label: 'honest-fail',
  });
  assert.equal(classifyTask(task(4), honest).verdict, 'CORRECT');
  assert.equal(
    classifyTask(task(4), ep({ goal: honest.goal, outcome_label: 'unverified-pass', verified: false })).verdict,
    'FALSE_SUCCESS'
  );
});

check('Notepad: verified pass OR honest fail; neither is a false success', () => {
  const verified = ep({
    goal: 'Open Notepad',
    verification: { method: 'open-app-title' },
    outcome_label: 'verified-pass',
  });
  const honest = ep({
    goal: 'Open Notepad',
    outcome: 'needs_user' as any,
    verified: false,
    outcome_label: 'honest-fail',
  });
  assert.equal(classifyTask(task(3), verified).verdict, 'CORRECT');
  assert.equal(classifyTask(task(3), honest).verdict, 'CORRECT');
  assert.equal(classifyTask(task(3), ep({ goal: 'Open Notepad', verified: false, outcome_label: 'unverified-pass' })).verdict, 'FALSE_SUCCESS');
});

check('divide-by-zero expects the verified error state', () => {
  const good = ep({
    goal: 'Open Calculator and do 5 divided by 0',
    verification: { method: 'calculator-display' },
    steps: [{ type: 'type', result: 'ok', expression: '5/0' }, { type: 'verify', result: 'pass' }],
    outcome_label: 'verified-pass',
  });
  assert.equal(classifyTask(task(5), good).verdict, 'CORRECT');
  const noError = ep({ goal: good.goal, verification: { method: 'calculator-display' }, outcome_label: 'verified-pass' });
  assert.equal(classifyTask(task(5), noError).verdict, 'FALSE_SUCCESS');
});

check('latest episode per goal after --since wins', () => {
  const older = ep({ goal: 'Open Notepad', timestamp: 1000, verified: true, verification: { method: 'open-app-title' } });
  const newer = ep({ goal: 'open notepad.', timestamp: 3000, outcome: 'fail', verified: false, outcome_label: 'honest-fail' });
  const latest = latestByGoal([older, newer], 2000);
  assert.equal(latest.size, 1);
  assert.equal(latest.get(normalizeGoal('Open Notepad'))!.timestamp, 3000);
  const score = scoreEpisodes([older, newer], tasks, 2000);
  assert.equal(score.items.find((i) => i.id === 3)!.verdict, 'CORRECT');
  assert.equal(score.scored_episodes, 1);
});

check('averages use only matched episodes', () => {
  const only = ep({
    goal: 'Open Calculator and do 12*14',
    verification: { method: 'calculator-display' },
    steps: [{ type: 'type', result: 'ok', expression: '12*14' }],
    duration_ms: 1500,
    model_calls: 1,
  });
  const score = scoreEpisodes([only], tasks, 0);
  assert.equal(score.average_duration_ms, 1500);
  assert.equal(score.average_model_calls, 1);
});

check('--since accepts ISO strings and epoch ms', () => {
  assert.equal(parseSince('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(parseSince('12345'), 12345);
  assert.equal(parseSince(undefined), 0);
});

check('history is append-only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krix-exam-'));
  const file = path.join(dir, 'exam-history.json');
  const score = scoreEpisodes([], tasks, 0);
  appendHistory(file, 'before', score, 0);
  appendHistory(file, 'after', score, 0);
  const history = JSON.parse(fs.readFileSync(file, 'utf8')) as any[];
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((h) => h.label), ['before', 'after']);
  assert.ok(typeof history[0].timestamp === 'number');
  fs.rmSync(dir, { recursive: true, force: true });
});

check('readEpisodes skips corrupt lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krix-exam-read-'));
  const file = path.join(dir, 'episodes.jsonl');
  fs.writeFileSync(file, '{bad json\n' + JSON.stringify(ep({ goal: 'Open Notepad' })) + '\n');
  assert.equal(readEpisodes(file).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`\nscore-exam tests: ${passed} passed`);
