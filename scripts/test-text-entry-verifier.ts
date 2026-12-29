/**
 * Text-entry workflow test (STAGE 2) — SYNTHETIC.
 * ---------------------------------------------------------------------------
 * "Open Notepad and type ..." must be typed AND verified by reading the text
 * back. This suite runs the REAL recipe (parser, decider, verifier), the REAL
 * goal runner and the REAL recipe dispatch against a synthetic Notepad
 * (scripts/fakeTextApp.ts). Nothing here touches a desktop, PowerShell or UI
 * Automation: the document is a string. The UI Automation side is covered by
 * scripts/test-uia-element-info.ts (client) and scripts/test-uia-snapshot-script.ts
 * (the shipped PowerShell, with fake elements).
 *
 * Run: npx --no-install tsx scripts/test-text-entry-verifier.ts
 * (also part of `npm run test:repairs`)
 */
import assert from 'node:assert/strict';
import { achieveGoal, matchRecipe } from '../src/agent/computerUseGoal/achieve';
import {
  checkAppText,
  createTextEntryVerifier,
  mainTextControl,
  parseTextEntryGoal,
  textEntryRecipe,
  MAX_TYPED_CHARS,
} from '../src/agent/computerUseGoal/textEntryRecipe';
import type { Action, DriverCapabilities, TextControl } from '../src/agent/computerUseGoal/computerUseTypes';
import type { TypedAfter } from '../src/agent/computerUseGoal/textEntryRecipe';
import { NOTEPAD_TITLE, textWorld } from './fakeTextApp';

let passed = 0;
let failed = 0;
const t = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn();
    passed++;
    console.log('  ok  ', name);
  } catch (e: any) {
    failed++;
    console.log('  FAIL', name, '\n      ', e.message);
    process.exitCode = 1;
  }
};

const achieve = (goal: string, w: ReturnType<typeof textWorld>, extra: Record<string, unknown> = {}) =>
  achieveGoal(goal, { driver: w.app.driver, clock: w.clock, ...extra } as any);
const typed = (w: ReturnType<typeof textWorld>) => w.app.typedTexts();
const kinds = (w: ReturnType<typeof textWorld>) => w.app.log.map((a) => a.type);

/* ================= 1. recognising the request (pure) ===================== */
console.log('--- the request is recognised as a text-entry task ---');
await t('the shapes people use are recognised with the right app, mode and text', async () => {
  const cases: [string, string, string | undefined, string | undefined][] = [
    ['Open Notepad and type hello world', 'type', 'Notepad', 'hello world'],
    ['open notepad and type hello', 'type', 'notepad', 'hello'],
    ['Open Notepad and write hello world', 'type', 'Notepad', 'hello world'],
    ['krisha, please open notepad and type hello', 'type', 'notepad', 'hello'],
    ['In Notepad, type hello', 'type', 'Notepad', 'hello'],
    ['in notepad write hello', 'type', 'notepad', 'hello'],
    ['Type this into Notepad: hello', 'type', 'Notepad', 'hello'],
    ['Type "hello world" into Notepad', 'type', 'Notepad', 'hello world'],
    ['Write hello world in Notepad', 'type', 'Notepad', 'hello world'],
    ['Put hello in notepad', 'type', 'notepad', 'hello'],
    ['Enter hello in notepad', 'type', 'notepad', 'hello'],
    ['Type hello in the notepad app', 'type', 'notepad', 'hello'],
    ['Replace the existing text in Notepad with hello', 'replace', 'Notepad', 'hello'],
    ['verify that "hello world" was typed correctly', 'verify', undefined, 'hello world'],
    ['check whether the text was typed correctly in notepad', 'verify', 'notepad', undefined],
  ];
  for (const [goal, mode, app, text] of cases) {
    const r = parseTextEntryGoal(goal);
    assert.ok(r, `${goal}: not recognised`);
    assert.equal(r.mode, mode, `${goal}: mode`);
    assert.equal(r.app, app, `${goal}: app`);
    assert.equal(r.text, text, `${goal}: text`);
  }
});
await t('a reference to text that was not supplied is NOT taken as the text', async () => {
  for (const goal of ['Replace the existing text with this.', 'Write this text in Notepad.', 'Check whether the text was entered correctly.']) {
    const r = parseTextEntryGoal(goal);
    assert.ok(r, goal);
    assert.equal(r.text, undefined, `${goal}: "this" is not a text to type`);
  }
  const handoff = parseTextEntryGoal('In Notepad, type the exact requested sentence. Do not perform any other action.');
  assert.ok(handoff);
  assert.equal(handoff.app, 'Notepad');
  assert.equal(handoff.text, undefined, 'the sentence was not supplied');
});
await t('quoted text is kept exactly (line breaks, punctuation, a closing period)', async () => {
  const r = parseTextEntryGoal('replace the text in notepad with "line one\nline two."');
  assert.ok(r);
  assert.equal(r.text, 'line one\nline two.');
  assert.equal(r.verbatim, true);
  const q = parseTextEntryGoal('Open Notepad and type "hello. world?"');
  assert.equal(q?.text, 'hello. world?');
});
await t('one closing sentence mark and anything after a connector are not part of the text', async () => {
  assert.equal(parseTextEntryGoal('Open Notepad and type hello world.')?.text, 'hello world');
  assert.equal(parseTextEntryGoal('Open Notepad and type hello, and then click Save')?.text, 'hello');
  assert.equal(parseTextEntryGoal('Open Notepad and type: hello world')?.text, 'hello world');
  assert.equal(parseTextEntryGoal('Open Notepad and type 3.14')?.text, '3.14');
});
await t('a note about a topic, a file, a field, a box or a place is NOT a text-entry task', async () => {
  for (const goal of [
    'write a note on typhoid in notepad',
    'open notepad and write a note on anemia in it',
    'create a txt file named notes.txt with content hello',
    'Open Notepad',
    'open calculator and do 1+1',
    'search for cats in chrome',
    'open chrome and search for cats',
    'type hello into the search box',
    'write the report in the folder',
    'put the file in the documents folder',
    'write hello in the browser',
    'how do I replace the existing text with this?',
    'check whether the text is grammatically correct',
    'what is the capital of France',
  ]) {
    assert.equal(parseTextEntryGoal(goal), null, `${goal} must not be recognised`);
  }
});
await t('a text that cannot be typed, or is too long to type and read back, is refused up front', async () => {
  assert.ok(parseTextEntryGoal('Open Notepad and type hello\u0007world')?.problem, /cannot be typed/);
  const tooLong = parseTextEntryGoal(`Open Notepad and type ${'a'.repeat(MAX_TYPED_CHARS + 1)}`);
  assert.match(tooLong?.problem ?? '', /at most 500/);
  assert.equal(tooLong?.text, undefined, 'a refused text is not kept as something to type');
});

/* ================= 2. the comparison (pure) ============================== */
console.log('--- the comparison: match, mismatch, unverified ---');
const ctl = (text: string | null, extra: Partial<TextControl> = {}): TextControl => ({
  type: 'Document',
  name: '',
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  content:
    text === null
      ? { status: 'unavailable', detail: 'no text pattern' }
      : { status: text ? 'ok' : 'empty', source: 'text', text, truncated: false },
  ...extra,
});
const check = (controls: TextControl[], expected?: string, mode: 'type' | 'replace' | 'verify' = 'type', typedAfter?: TypedAfter) =>
  checkAppText(controls, expected, mode, NOTEPAD_TITLE, typedAfter);
/** "the document held this when the typing started" */
const was = (before: string): TypedAfter => ({ before });
await t('exact match', async () => {
  const r = check([ctl('hello world')], 'hello world');
  assert.equal(r.outcome, 'match');
  assert.equal(r.match, 'exact');
});
await t('line endings are equalised, and that is reported as a normalized match', async () => {
  const r = check([ctl('line one\r\nline two\r\n')], 'line one\nline two', 'replace');
  assert.equal(r.outcome, 'match');
  assert.equal(r.match, 'normalized');
  // ... including the line breaks of the content that was already there.
  const appended = check([ctl('a\r\nbc\r\nd')], 'c\nd', 'type', was('a\nb'));
  assert.equal(appended.outcome, 'match');
  assert.equal(appended.match, 'normalized');
});
await t('"replace" needs the document to BE the text', async () => {
  assert.equal(check([ctl('hello world extra')], 'hello world', 'replace').outcome, 'mismatch');
  assert.equal(check([ctl('hello world')], 'hello world', 'replace').outcome, 'match');
  assert.equal(check([ctl('hello world')], 'hello world', 'replace').rule, 'whole');
});
await t('after typing, "type" needs the document to BE what it was before plus the text', async () => {
  const r = check([ctl('old text, hello')], 'hello', 'type', was('old text, '));
  assert.equal(r.outcome, 'match');
  assert.equal(r.rule, 'appended');
  // The text is in there, but so is more than what was there before: NOT a match.
  for (const [doc, before] of [
    ['hello world extra', ''],
    ['xhello world', ''],
    ['hello  world', ''],
    ['hello', ''],
    ['old text hello world', 'old text, '],
    ['hello worldhello world', ''],
  ] as const) {
    const m = check([ctl(doc)], 'hello world', 'type', was(before));
    assert.equal(m.outcome, 'mismatch', `${JSON.stringify(doc)} after ${JSON.stringify(before)}`);
    assert.equal(m.kind, 'different');
    assert.equal(m.expected, 'hello world');
    assert.equal(m.actual, doc);
    assert.match(m.detail, /does not (?:match|contain) what you asked for|not what was there before plus that text/);
  }
  // A document that contains the text but holds more says so explicitly.
  const stray = check([ctl('hello world!')], 'hello world', 'type', was(''));
  assert.match(stray.detail, /is in .*Untitled - Notepad.*, but the document is not what was there before plus that text/);
});
await t('before anything is typed — or when the earlier content could not be read — "type" only asks whether the text is there', async () => {
  assert.equal(check([ctl('old text, hello')], 'hello').outcome, 'match', 'no typing yet: is the text already there?');
  assert.equal(check([ctl('old text, hello')], 'hello').rule, 'contains');
  assert.equal(check([ctl('old text, hello')], 'hello', 'type', { before: null }).outcome, 'match', 'earlier content unknown');
});
await t('"verify" (nothing was typed in this run) needs the document to CONTAIN the text', async () => {
  const r = check([ctl('old text, hello')], 'hello', 'verify');
  assert.equal(r.outcome, 'match');
  assert.equal(r.rule, 'contains');
  assert.equal(check([ctl('old text, hel')], 'hello', 'verify').outcome, 'mismatch');
});
await t('a missing space or a different case is a MISMATCH, not a match', async () => {
  for (const [doc, expected] of [['helloworld', 'hello world'], ['Hello World', 'hello world'], ['hello  world', 'hello world'], ['hello', 'hello world']]) {
    const r = check([ctl(doc)], expected);
    assert.equal(r.outcome, 'mismatch', `${doc} vs ${expected}`);
    assert.equal(r.kind, 'different');
    assert.equal(r.expected, expected);
    assert.equal(r.actual, doc);
    assert.match(r.detail, /You asked for/);
  }
});
await t('an empty document is a mismatch that says so', async () => {
  const r = check([ctl('')], 'hello');
  assert.equal(r.outcome, 'mismatch');
  assert.equal(r.kind, 'empty-document');
});
await t('text that could not be read is UNVERIFIED — never a match, never "empty"', async () => {
  assert.equal(check([], 'hello').kind, 'no-text-control');
  assert.equal(check([ctl(null)], 'hello').kind, 'unsupported');
  const pw = check([ctl(null, { content: { status: 'inaccessible', detail: 'the control is a password field; its text is never read' } })], 'hello');
  assert.equal(pw.outcome, 'unverified');
  assert.equal(pw.kind, 'inaccessible');
  assert.equal(check([ctl('abc')], undefined).kind, 'no-expected-text');
  assert.equal(check([ctl('abc')], '').kind, 'no-expected-text');
});
await t('a document longer than can be read back is UNVERIFIED when the text is not in the readable part', async () => {
  const long = check([ctl('x'.repeat(2000), { content: { status: 'ok', source: 'text', text: 'x'.repeat(2000), truncated: true } })], 'hello');
  assert.equal(long.outcome, 'unverified');
  assert.equal(long.kind, 'truncated-document');
  // ... but a text that IS in the readable part is a match.
  const found = check([ctl('x'.repeat(2000), { content: { status: 'ok', source: 'text', text: 'hello world' + 'x'.repeat(1989), truncated: true } })], 'hello world');
  assert.equal(found.outcome, 'match');
});
await t('the document control is picked over a field, and a readable one over one that cannot be read', async () => {
  const field: TextControl = { type: 'Edit', name: 'Find', content: { status: 'ok', source: 'value', text: 'search', truncated: false } };
  const unreadable = ctl(null);
  const doc = ctl('some long document text');
  assert.equal(mainTextControl([field, unreadable, doc]), doc);
  assert.equal(mainTextControl([field, unreadable]), field);
  assert.equal(mainTextControl([]), undefined);
});
await t('several controls: the text may be in any of them', async () => {
  const a = ctl('first');
  const b: TextControl = { type: 'Edit', name: '', content: { status: 'ok', source: 'value', text: 'second', truncated: false } };
  assert.equal(check([a, b], 'second').outcome, 'match');
  assert.equal(check([a, b], 'third').outcome, 'mismatch');
});

/* ================= 3. the workflow (runner + synthetic Notepad) ========== */
console.log('--- "Open Notepad and type hello world" ---');
await t('opens Notepad, focuses the text control, types ONCE, reads the text back and reports a VERIFIED success', async () => {
  const w = textWorld();
  const r = await achieve('Open Notepad and type hello world', w);
  assert.equal(r.status, 'success', r.message);
  assert.equal(r.verified, true);
  assert.equal(r.verification?.method, 'verifier');
  assert.equal(r.route, 'recipe');
  assert.equal(r.recipeId, 'text-entry');
  assert.equal(r.stats.modelCalls, 0, 'no model call is needed to type and to check');
  assert.equal(w.app.doc, 'hello world');
  assert.deepEqual(typed(w), ['hello world'], 'the text is typed exactly once');
  assert.equal(w.app.stray.length, 0, 'nothing is typed into another window');
  const k = kinds(w);
  assert.ok(k.includes('launch'), 'Notepad was opened');
  const click = k.indexOf('click');
  const typeAt = k.indexOf('type');
  assert.ok(click !== -1 && click < typeAt, 'the text control is focused before anything is typed');
  const c = w.app.log[click] as Extract<Action, { type: 'click' }>;
  assert.ok(c.x > 8 && c.x < 1008 && c.y > 40 && c.y < 640, `the focus click is inside the text control: (${c.x}, ${c.y})`);
  assert.ok(w.app.reads >= 1, 'the verifier took its own fresh read');
  assert.match(r.message, /read the document back/);
  assert.match(r.message, /what was there before plus the text you asked for, character for character/, 'the answer says which rule was checked');
  assert.match(r.message, /hello world/, 'the answer reports the text that was read back');
  assert.equal(r.finalWindow, NOTEPAD_TITLE);
});
await t('many phrasings work, with the app closed or already open', async () => {
  const cases: [string, boolean][] = [
    ['open notepad and type hello', false],
    ['In Notepad, type hello', false],
    ['Type "hello world" into Notepad', false],
    ['Write hello world in Notepad', false],
    ['Put hello in notepad', false],
    ['krisha, please open notepad and type hello', false],
    ['In Notepad, type hello', true],
    ['Replace the existing text in Notepad with fresh text', true],
  ];
  for (const [goal, open] of cases) {
    const w = textWorld({ startOpen: open, initialText: open ? 'something is already here' : undefined });
    const r = await achieve(goal, w);
    assert.equal(r.status, 'success', `${goal}: ${r.message}`);
    assert.equal(r.verified, true, goal);
    assert.equal(r.stats.modelCalls, 0, goal);
    assert.equal(w.app.stray.length, 0, `${goal}: nothing typed elsewhere`);
    const text = goal.includes('hello world') ? 'hello world' : goal.includes('fresh text') ? 'fresh text' : 'hello';
    if (goal.startsWith('Replace')) assert.equal(w.app.doc, text, `${goal}: replace`);
    else assert.equal(w.app.doc, open ? `something is already here${text}` : text, `${goal}: "type" appends`);
  }
});
await t('line breaks typed as Enter read back as "\\r\\n": verified as a normalized match', async () => {
  const w = textWorld({ startOpen: true });
  const r = await achieve('Open Notepad and type "line one\nline two"', w);
  assert.equal(r.status, 'success', r.message);
  assert.equal(w.app.doc, 'line one\nline two');
  assert.match(r.message, /line endings aside/);
});
await t('"type" enters the text AFTER what is already in the document', async () => {
  const w = textWorld({ startOpen: true, initialText: 'SYNTHETIC KRISHA LINE 42' });
  const r = await achieve('In Notepad, type SYNTHETIC CHECK OK', w);
  assert.equal(r.status, 'success', r.message);
  assert.equal(w.app.doc, 'SYNTHETIC KRISHA LINE 42SYNTHETIC CHECK OK');
  assert.ok(kinds(w).includes('key'), 'the caret was moved to the end first');
});
await t('the longest text is typed and verified as a whole; one character more is refused with nothing typed', async () => {
  const limit = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima '.repeat(11).slice(0, MAX_TYPED_CHARS);
  assert.equal(limit.length, MAX_TYPED_CHARS);
  const w = textWorld({ startOpen: true });
  const r = await achieve(`Open Notepad and type "${limit}"`, w);
  assert.equal(r.status, 'success', r.message);
  assert.equal(w.app.doc, limit);
  assert.deepEqual(typed(w), [limit], 'typed once');
  const w2 = textWorld({ startOpen: true });
  const r2 = await achieve(`Open Notepad and type "${limit}x"`, w2);
  assert.notEqual(r2.status, 'success');
  assert.equal(w2.app.log.length, 0, 'nothing was typed');
  assert.equal(w2.app.doc, '');
  assert.match(r2.message, /at most 500/);
});
await t('without a way to focus a window (the real driver) a stolen focus means NOTHING is typed', async () => {
  const w = textWorld({ stealFocus: true, focus: false });
  const r = await achieve('Open Notepad and type hello', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(typed(w).length, 0, 'Notepad never came to the front, so the text was never typed');
  assert.equal(w.app.stray.length, 0);
  assert.match(r.message, /did not come to the front/);
});
await t('with a way to focus a window, the focus is restored and the text still goes only to Notepad', async () => {
  const w = textWorld({ stealFocus: true });
  const r = await achieve('Open Notepad and type hello', w);
  assert.equal(r.status, 'success', r.message);
  assert.ok(kinds(w).includes('focus'), 'focus was restored');
  assert.equal(w.app.doc, 'hello');
  assert.equal(w.app.stray.length, 0, 'nothing is typed into the window that stole the focus');
});

console.log('--- an honest answer instead of success ---');
await t('MISMATCHED content: dropped characters are caught by reading the text back', async () => {
  const w = textWorld({ startOpen: true, dropChars: 1 });
  const r = await achieve('Open Notepad and type hello world', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(r.verification, undefined);
  assert.deepEqual(typed(w), ['hello world'], 'typed once, and not typed again');
  assert.equal(w.app.doc, 'ello world');
  assert.match(r.message, /does not match what you asked for/);
  assert.match(r.message, /"hello world"/);
  assert.match(r.message, /"ello world"/, 'the answer says what the document really shows');
});
await t('STRAY characters around the text are a mismatch too, although the text itself is in the document', async () => {
  const w = textWorld({ startOpen: true, typedSuffix: '!' });
  const r = await achieve('Open Notepad and type hello world', w);
  assert.notEqual(r.status, 'success', 'containing the text is not the same as being the typed text');
  assert.equal(r.verified, false);
  assert.equal(r.verification, undefined);
  assert.equal(w.app.doc, 'hello world!');
  assert.match(r.message, /is in .*Notepad.*, but the document is not what was there before plus that text/);
});
await t('MISSING content: keystrokes that never landed are an honest empty-document result', async () => {
  const w = textWorld({ startOpen: true, swallowKeys: true });
  const r = await achieve('Open Notepad and type hello world', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.match(r.message, /is empty/);
  assert.deepEqual(typed(w), ['hello world']);
});
await t('UNSUPPORTED text retrieval: typed once, then reported as NOT confirmed — never a success', async () => {
  const w = textWorld({ startOpen: true, exposes: 'unavailable' });
  const r = await achieve('Open Notepad and type hello world', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(r.verification, undefined);
  assert.deepEqual(typed(w), ['hello world']);
  assert.equal(w.app.doc, 'hello world', 'the text was typed (the user asked for it)');
  assert.match(r.message, /could not read it back/);
  assert.match(r.message, /does not expose its text/);
  assert.match(r.message, /not going to claim it worked/);
});
await t('a failed read of the text is also reported as NOT confirmed', async () => {
  const w = textWorld({ startOpen: true, exposes: 'error' });
  const r = await achieve('Open Notepad and type hello world', w);
  assert.notEqual(r.status, 'success');
  assert.match(r.message, /reading the text failed/);
});
await t('the only editable control is a password field: nothing is typed into it', async () => {
  const w = textWorld({ startOpen: true, exposes: 'password' });
  const r = await achieve('Open Notepad and type hunter2', w);
  assert.notEqual(r.status, 'success');
  assert.equal(typed(w).length, 0);
  assert.match(r.message, /password field/);
});
await t('APPLICATION/CONTROL UNAVAILABLE: no editable text control — nothing is typed or clicked', async () => {
  const w = textWorld({ startOpen: true, noTextControl: true });
  const r = await achieve('Open Notepad and type hello', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(w.app.log.length, 0, 'no action at all');
  assert.match(r.message, /cannot find an editable text control/);
});
await t('a cut-short snapshot says so instead of claiming there is no control', async () => {
  const w = textWorld({ startOpen: true, noTextControl: true, truncated: true });
  const r = await achieve('Open Notepad and type hello', w);
  assert.match(r.message, /cut short/);
  assert.equal(w.app.log.length, 0);
});
await t('the application never opens: an honest stop, nothing typed anywhere', async () => {
  const w = textWorld({ neverOpen: true });
  const r = await achieve('Open Notepad and type hello', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(typed(w).length, 0);
  assert.equal(w.app.stray.length, 0);
  assert.match(r.message, /did not come to the front/);
});
await t('Windows opened the Store instead of Notepad: reported, nothing typed', async () => {
  const w = textWorld({ openTitle: 'Get Notepad from the Microsoft Store' });
  const r = await achieve('Open Notepad and type hello', w);
  assert.equal(typed(w).length, 0);
  assert.equal(w.app.stray.length, 0);
  assert.match(r.message, /Microsoft Store/);
});
await t('no text was supplied: Krisha asks BEFORE touching anything', async () => {
  const w = textWorld();
  const r = await achieve('Write this text in Notepad.', w);
  assert.equal(w.app.log.length, 0, 'Notepad is not even opened');
  assert.match(r.message, /did not say which text/);
  const w2 = textWorld({ startOpen: true });
  const r2 = await achieve('Replace the existing text with this.', w2);
  assert.equal(w2.app.log.length, 0);
  assert.equal(w2.app.doc, '');
  assert.match(r2.message, /did not say which text/);
});
await t('a text that is already in the document is NOT typed again', async () => {
  const w = textWorld({ startOpen: true, initialText: 'hello world' });
  const r = await achieve('Open Notepad and type hello world', w);
  assert.notEqual(r.status, 'success');
  assert.equal(typed(w).length, 0);
  assert.equal(w.app.doc, 'hello world');
  assert.match(r.message, /already in/);
});
await t('"replace" really replaces: select-all first, and the document must BE the new text', async () => {
  const w = textWorld({ startOpen: true, initialText: 'the old text' });
  const r = await achieve('Replace the existing text in Notepad with the new text', w);
  assert.equal(r.status, 'success', r.message);
  assert.equal(w.app.doc, 'the new text');
  const k = kinds(w);
  assert.ok(k.indexOf('key') < k.indexOf('type'), 'select-all precedes typing');
  const bad = textWorld({ startOpen: true, initialText: 'the old text', dropChars: 1 });
  const rb = await achieve('Replace the existing text in Notepad with the new text', bad);
  assert.notEqual(rb.status, 'success');
  assert.match(rb.message, /does not match what you asked for/);
});

console.log('--- "check whether the text was entered correctly" ---');
await t('a check only READS: success with zero actions when the text is there', async () => {
  const w = textWorld({ startOpen: true, initialText: 'hello world' });
  const r = await achieve('verify that "hello world" was typed correctly in notepad', w);
  assert.equal(r.status, 'success', r.message);
  assert.equal(r.verified, true);
  assert.equal(r.verification?.method, 'verifier');
  assert.equal(r.stats.actions, 0, 'a check performs no action');
  assert.equal(w.app.log.length, 0);
  assert.match(r.message, /is there/);
});
await t('a check that fails is an honest answer, with no action', async () => {
  const w = textWorld({ startOpen: true, initialText: 'helo world' });
  const r = await achieve('verify that "hello world" was typed correctly in notepad', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.equal(w.app.log.length, 0);
  assert.match(r.message, /does not contain what you asked for/);
  assert.match(r.message, /"helo world"/);
});
await t('a check without an expected text reports what the document holds and says it cannot confirm', async () => {
  const w = textWorld({ startOpen: true, initialText: 'SYNTHETIC KRISHA LINE 42' });
  const r = await achieve('Check whether the text was entered correctly.', w);
  assert.notEqual(r.status, 'success');
  assert.equal(r.verified, false);
  assert.match(r.message, /SYNTHETIC KRISHA LINE 42/);
  assert.match(r.message, /did not say which text/);
  const empty = textWorld({ startOpen: true });
  const re = await achieve('Check whether the text was entered correctly.', empty);
  assert.match(re.message, /is empty/);
  const none = textWorld({ startOpen: true, noTextControl: true });
  const rn = await achieve('Check whether the text was entered correctly.', none);
  assert.match(rn.message, /no text to check/);
});

console.log('--- independence and scope ---');
await t('the verifier reads the screen ITSELF: a stale observation cannot make it pass or fail', async () => {
  const parsed = parseTextEntryGoal('verify that "hello world" was typed correctly in notepad')!;
  const verifier = createTextEntryVerifier(parsed);
  const w = textWorld({ startOpen: true, initialText: 'hello' });
  // The observation says the text is there, but the screen (fresh read) does not.
  const stale: any = {
    activeWindow: { title: NOTEPAD_TITLE },
    textControls: [{ type: 'Document', name: '', content: { status: 'ok', source: 'text', text: 'hello world', truncated: false } }],
  };
  w.app.doc = 'helo world';
  assert.equal((await verifier.check(stale, w.app.driver)).ok, false);
  // The observation says it is not there, but the screen (fresh read) says it is.
  const stale2: any = {
    activeWindow: { title: NOTEPAD_TITLE },
    textControls: [{ type: 'Document', name: '', content: { status: 'ok', source: 'text', text: 'nothing', truncated: false } }],
  };
  w.app.doc = 'hello world';
  const ok = await verifier.check(stale2, w.app.driver);
  assert.equal(ok.ok, true);
  assert.equal(ok.match, 'exact');
  assert.equal(ok.rule, 'contains');
});
await t('nothing typed yet in this run: the verifier cannot pass, even if the text is already in the document', async () => {
  const parsed = parseTextEntryGoal('Open Notepad and type hello')!;
  const w = textWorld({ startOpen: true, initialText: 'hello' });
  const obs: any = { activeWindow: { title: NOTEPAD_TITLE } };
  const early = await createTextEntryVerifier(parsed).check(obs, w.app.driver);
  assert.equal(early.ok, false);
  assert.match(early.detail, /nothing has been typed/);
  // Once the typing started, the document must be what it was plus the text...
  w.app.doc = 'hello';
  const state = { typedAfter: { before: '' } };
  assert.equal((await createTextEntryVerifier(parsed, state).check(obs, w.app.driver)).ok, true);
  // ... and a document that merely contains the text does not pass.
  w.app.doc = 'hello hello';
  const both = await createTextEntryVerifier(parsed, state).check(obs, w.app.driver);
  assert.equal(both.ok, false);
  assert.match(both.detail, /not what was there before plus that text/);
});
await t('the verifier refuses a different window than the one that was asked for', async () => {
  const parsed = parseTextEntryGoal('Open Notepad and type hello')!;
  const w = textWorld({ startOpen: true, initialText: 'hello', startWindow: 'Terminal' });
  // Notepad holds the text, but another window is in front.
  const obs: any = { activeWindow: { title: 'Terminal' } };
  const r = await createTextEntryVerifier(parsed).check(obs, w.app.driver);
  assert.equal(r.ok, false);
  assert.match(r.detail, /not Notepad/);
});
await t('the recipe never hands a typing task to the model loop', async () => {
  let calls = 0;
  const w = textWorld({ startOpen: true, swallowKeys: true });
  const r = await achieve('Open Notepad and type hello', w, { visionCall: async () => { calls++; return '{"kind":"done","summary":"done"}'; } });
  assert.equal(r.route, 'recipe');
  assert.equal(calls, 0, 'no model call: the model cannot read the text and could only type it again');
  assert.notEqual(r.status, 'success');
});
await t('the recipe claims only what it can verify, and only a driver that can read text back', async () => {
  const full: DriverCapabilities = { activeWindow: true, visibleText: true, readElement: true, launch: true, focus: false, readContent: true };
  assert.ok(textEntryRecipe.match('Open Notepad and type hello', full));
  assert.ok(textEntryRecipe.match('Replace the existing text with this.', full));
  assert.equal(textEntryRecipe.match('Open Notepad and type hello', { ...full, readContent: false }), null, 'cannot read text back: not this recipe');
  assert.equal(textEntryRecipe.match('Open Notepad and type hello', { ...full, activeWindow: false }), null);
  assert.equal(textEntryRecipe.match('Open Notepad', full), null, 'a bare open stays with the open-app recipe');
  assert.equal(textEntryRecipe.match('open calculator and do 1+1', full), null);
  assert.equal(textEntryRecipe.match('write a note on typhoid in notepad', full), null);
  assert.equal(matchRecipe('Open Notepad and type hello', full)?.recipeId, 'text-entry');
  assert.equal(matchRecipe('Open Notepad', full)?.recipeId, 'open-app');
  const plan = textEntryRecipe.match('Open Notepad and type hello', full)!;
  assert.deepEqual(plan.allowedWindows, ['Notepad']);
  assert.equal(plan.allowVisionFallback, false);
  assert.equal(plan.requireActionBeforeDone, true);
  assert.equal(textEntryRecipe.match('Check whether the text was entered correctly.', full)?.requireActionBeforeDone, false);
});

console.log(`\n${passed} passed, ${failed} failed (synthetic: no desktop, no PowerShell, no UI Automation)`);
if (failed > 0) process.exitCode = 1;
