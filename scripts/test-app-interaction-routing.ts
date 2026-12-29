/**
 * Intent routing for application interaction (STAGE 2) — SYNTHETIC (pure functions).
 * ---------------------------------------------------------------------------
 * "Open Notepad.", "Type this into Notepad.", "Write this text in Notepad.",
 * "Replace the existing text with this." and "Check whether the text was
 * entered correctly." are requests to WORK WITH AN APPLICATION. Before Stage 2
 * four of them were routed to the note workflow (a topic note, a file) or to
 * inline chat; they now reach the screen-control tool, which types the text
 * and reads it back.
 *
 * This suite runs the REAL client-side gate predicates (the ones App.tsx's
 * handleSendMessage uses), the REAL HeuristicPlanner and the REAL recipe
 * grammar. Nothing is executed: no desktop, no PowerShell, no UI Automation.
 *
 * Run: npx --no-install tsx scripts/test-app-interaction-routing.ts
 * (also part of `npm run test:repairs`)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  HeuristicPlanner,
  isComputerAchieveRequest,
  isKeyboardIntent,
  isMouseIntent,
  isMultiStepRequest,
  isPresentationIntent,
  isResearchIntent,
  isScreenIntent,
  isSpreadsheetIntent,
  isSystemIntent,
} from '../src/agent/planner';
import { looksLikeReminderRequest } from '../src/agent/reminders/reminderParser';
import { parseTextEntryGoal } from '../src/agent/computerUseGoal/textEntryRecipe';
import { matchRecipe } from '../src/agent/computerUseGoal/achieve';
import type { DriverCapabilities } from '../src/agent/computerUseGoal/computerUseTypes';
import type { Plan, PlanStep } from '../src/agent/types';

let passed = 0;
let failed = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    passed++;
    console.log('  ok  ', name);
  } catch (e: any) {
    failed++;
    console.log('  FAIL', name, '\n      ', e.message);
    process.exitCode = 1;
  }
};

const planner = new HeuristicPlanner();
/** The client gate, exactly as src/App.tsx handleSendMessage evaluates it. */
function gate(text: string) {
  const reminder = looksLikeReminderRequest(text) && !isMultiStepRequest(text);
  const predicates = {
    multi: isMultiStepRequest(text),
    achieve: isComputerAchieveRequest(text),
    screen: isScreenIntent(text),
    mouse: isMouseIntent(text),
    keyboard: isKeyboardIntent(text),
    system: isSystemIntent(text),
    research: isResearchIntent(text),
    sheet: isSpreadsheetIntent(text),
    deck: isPresentationIntent(text),
  };
  const toAgent = !reminder && Object.values(predicates).some(Boolean);
  return { reminder, toAgent, via: Object.entries(predicates).filter(([, v]) => v).map(([k]) => k) };
}
const planFor = (text: string): Plan => planner.makePlan({ description: text, rawInput: text, kind: 'command' } as any);
const tools = (text: string): string[] => planFor(text).steps.map((s: PlanStep) => s.toolName);
const CAPS: DriverCapabilities = { activeWindow: true, visibleText: true, readElement: true, launch: true, focus: false, clickText: false, readContent: true };
/** Where a note about a topic or a file ends up — never the route of a text-entry request. */
const NOTE_OR_FILE = new Set(['system.note', 'note.draft', 'filesystem.create', 'filesystem.write', 'filesystem.open_file']);

console.log('--- the example requests are application interaction ---');
const EXAMPLES: string[] = [
  'Open Notepad.',
  'Type this into Notepad.',
  'Write this text in Notepad.',
  'Replace the existing text with this.',
  'Check whether the text was entered correctly.',
];
for (const text of EXAMPLES) {
  t(`"${text}" goes to the agent and becomes a screen-control task`, () => {
    const g = gate(text);
    assert.equal(g.reminder, false, 'not the reminder path');
    assert.equal(g.toAgent, true, `the client gate must hand it to the agent (via ${g.via.join(',') || 'nothing'})`);
    assert.ok(g.via.includes('achieve'), `the screen-control predicate recognises it (via ${g.via.join(',') || 'nothing'})`);
    const plan = planFor(text);
    assert.equal(plan.planningError, undefined, String(plan.planningError));
    assert.ok(plan.steps.length >= 1, 'no step was planned');
    for (const step of plan.steps) assert.ok(!NOTE_OR_FILE.has(step.toolName), `${step.toolName} is a note/file step`);
    const achieve = plan.steps.find((s) => s.toolName === 'computer.achieve');
    assert.ok(achieve, `no screen-control step: [${tools(text).join(' | ')}]`);
    assert.equal((achieve.input as { goal?: string }).goal, text, 'the request reaches the runner word for word');
    assert.match(achieve.description, /screen/i, `description: ${achieve.description}`);
  });
}

console.log('--- the runner has a routine for each of them ---');
t('each example is recognised by a built-in routine — no model needed to find the route', () => {
  assert.equal(matchRecipe('Open Notepad.', CAPS)?.recipeId, 'open-app');
  for (const text of ['Type this into Notepad.', 'Write this text in Notepad.', 'Replace the existing text with this.', 'Check whether the text was entered correctly.']) {
    const plan = matchRecipe(text, CAPS);
    assert.equal(plan?.recipeId, 'text-entry', `${text}: ${plan?.recipeId}`);
    assert.ok(parseTextEntryGoal(text), text);
  }
  assert.deepEqual(
    ['Type this into Notepad.', 'Write this text in Notepad.', 'Replace the existing text with this.', 'Check whether the text was entered correctly.'].map((x) => parseTextEntryGoal(x)!.mode),
    ['type', 'type', 'replace', 'verify']
  );
  // With the words supplied, the text is parsed too.
  assert.deepEqual(parseTextEntryGoal('Type this into Notepad: hello world'), { mode: 'type', app: 'Notepad', text: 'hello world', verbatim: true });
  assert.deepEqual(parseTextEntryGoal('Replace the existing text in Notepad with "fresh text"'), { mode: 'replace', app: 'Notepad', text: 'fresh text', verbatim: true });
});

console.log('--- more phrasings of the same requests ---');
for (const text of [
  'Open Notepad',
  'Open Notepad and type hello world',
  'open notepad and type hello',
  'Type this into Notepad: hello',
  'Type "hello world" into Notepad',
  'Write hello world in Notepad',
  'In Notepad, type hello',
  'Replace the existing text in Notepad with hello',
  'Check whether the text was typed correctly in Notepad',
  'Enter hello in Notepad',
  'Put hello in notepad',
  'krisha, please open notepad and type hello',
]) {
  t(`"${text}"`, () => {
    const g = gate(text);
    assert.equal(g.toAgent, true, `via ${g.via.join(',') || 'nothing'}`);
    for (const step of planFor(text).steps) assert.ok(!NOTE_OR_FILE.has(step.toolName), step.toolName);
    assert.deepEqual(tools(text), ['computer.achieve']);
  });
}

console.log('--- unrelated requests keep their route ---');
const UNCHANGED: [string, string[] | 'inline' | 'reminder'][] = [
  // A note ABOUT a topic is the note workflow: its words are not the text to type.
  ['write a note on typhoid in notepad', ['note.draft', 'filesystem.create', 'filesystem.open_file', 'chat.report']],
  ['open notepad and write a note on anemia in it', ['note.draft', 'filesystem.create', 'filesystem.open_file', 'chat.report']],
  ['create a txt file named notes.txt with content hello', ['filesystem.create', 'filesystem.read', 'chat.report']],
  ['remind me to call mom at 5pm', 'reminder'],
  ['what is the capital of France', 'inline'],
  ['tell me about the weather', 'inline'],
  ['summarize this article for me', 'inline'],
  ['search for cats in chrome', ['web.search_website']],
  ['is notepad running', ['application.status']],
  ['close notepad', ['application.close']],
];
for (const [text, expected] of UNCHANGED) {
  t(`"${text}" → ${expected === 'inline' ? 'inline chat' : expected === 'reminder' ? 'the reminder path' : `[${expected.join(' | ')}]`}`, () => {
    const g = gate(text);
    if (expected === 'inline') {
      assert.equal(g.toAgent, false, `it now goes to the agent via ${g.via.join(',')}`);
      return;
    }
    if (expected === 'reminder') {
      assert.equal(g.reminder, true, 'it is no longer recognised as a reminder');
      assert.deepEqual(tools(text), ['reminder.create']);
      return;
    }
    assert.deepEqual(tools(text), expected);
  });
}

console.log('--- the same grammar decides the route and the run ---');
t('a request the text-entry routine refuses is not routed to it either', () => {
  // No application and no text: nothing to type, nothing to check.
  for (const text of ['type hello into the search box', 'write hello in the browser', 'put the file in the documents folder']) {
    assert.equal(parseTextEntryGoal(text), null, text);
    assert.equal(matchRecipe(text, CAPS)?.recipeId ?? null, null, `${text}: not the text-entry routine`);
  }
});

console.log('--- source pin (not a behaviour test) ---');
t('the App\u2019s send handler still consults the screen-control predicate (source pin)', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf8');
  assert.match(app, /import\s*\{[^}]*\bisComputerAchieveRequest\b[^}]*\}\s*from\s*['"]\.\/agent\/bridge['"]/, 'App.tsx no longer imports isComputerAchieveRequest through the bridge');
  assert.match(app, /isComputerAchieveRequest\(text\)/, 'App.tsx no longer calls isComputerAchieveRequest at the gate');
  const bridge = fs.readFileSync(path.join(process.cwd(), 'src', 'agent', 'bridge.ts'), 'utf8');
  assert.match(bridge, /import\s*\{[^}]*\bisComputerAchieveRequest\b[^}]*\}\s*from\s*['"]\.\/planner['"]/, 'the bridge no longer takes the predicate from the planner');
  assert.match(bridge, /export\s*\{[^}]*\bisComputerAchieveRequest\b[^}]*\}/, 'the bridge no longer re-exports it');
  // The predicate the handler relies on is the planner's, which now consults the recipe grammar.
  const plannerSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'agent', 'planner.ts'), 'utf8');
  assert.match(plannerSrc, /import\s*\{\s*parseTextEntryGoal\s*\}\s*from\s*['"]\.\/computerUseGoal\/textEntryRecipe['"]/, 'planner.ts no longer uses the text-entry grammar');
  assert.match(plannerSrc, /if\s*\(\s*parseTextEntryGoal\(\w+\)\s*\)/, 'planner.ts no longer routes by the recipe grammar');
});

console.log(`\n${passed} passed, ${failed} failed (synthetic: pure planning functions, nothing is executed)`);
if (failed > 0) process.exitCode = 1;
