/**
 * textEntryRecipe.ts
 * ---------------------------------------------------------------------------
 * "Open Notepad and type hello world" — deterministic, zero model calls, and
 * VERIFIED by reading the document back.
 *
 * A keystroke that was sent is not text that landed. This recipe therefore
 * never treats a successful `type` action as the result. After typing it reads
 * the text of the editable control back through UI Automation (TextPattern, or
 * ValuePattern where that is what the control offers) and compares it with the
 * text that was asked for. Only that comparison — made by code, on a FRESH
 * read — can turn the run into a verified success.
 *
 * Three outcomes, never blended:
 *   match       the document really contains the text
 *   mismatch    the document was read and does not contain it (expected vs actual)
 *   unverified  the text could not be read back (no text control; the control
 *               exposes no text pattern; the read failed; the document is
 *               longer than can be read). The run is NOT a success.
 *
 * Matching rule (checkAppText):
 *   replace     the whole document must be the text
 *   type        the document must be what it held BEFORE the typing plus the
 *               text. Only that is "the text was entered": a document that
 *               merely contains the text may also hold dropped, doubled or
 *               stray characters around it.
 *               (Before anything is typed — "is the text already there?" — and
 *               when the earlier content could not be read, containing the
 *               text is what is checked.)
 *   verify      the document must contain the text (nothing was typed in this
 *               run, so there is no "before" to compare with)
 *   exact       the raw strings satisfy the rule
 *   normalized  they satisfy it once line endings are equalised (\r\n, \r and
 *               \n are all "a new line": the keyboard sends Enter for a line
 *               break and Windows editors report "\r\n") and trailing
 *               whitespace at the very end of the document is ignored.
 *               Nothing else is normalised — case, spaces and punctuation
 *               inside the text are significant, so a missing space is a
 *               mismatch, not a match.
 *
 * Privacy: the text read back never enters `visibleText` (which is what the
 * model is shown) and never enters the episode log. It appears only in the
 * final message, and only as a short excerpt.
 * ---------------------------------------------------------------------------
 */

import type {
  Action,
  Decider,
  DecideContext,
  Decision,
  DriverCapabilities,
  Recipe,
  RecipePlan,
  TextControl,
  TextControlsRead,
  Verifier,
  VerifyResult,
} from './computerUseTypes';
import { AbortedError, includesCI } from './computerUseTypes';
import { appLabel, isStorePrompt } from './openAppRecipe';
import { stripVocativePrefix } from '../vocative';

export interface TextEntryGoal {
  /** type = enter the text at the end of the document; replace = the document becomes this text; verify = only check. */
  mode: 'type' | 'replace' | 'verify';
  /** The application named in the request. Undefined = the window already in front. */
  app?: string;
  /** The text that was asked for. Undefined when the request only said "this" / "it". */
  text?: string;
  /** True when the text was quoted or followed a colon: kept exactly as written. */
  verbatim: boolean;
  /** Set when the request cannot be carried out as asked; the run says so before touching anything. */
  problem?: string;
}

/**
 * Longest text typed in one verified run. One `type` action, the runner's own
 * per-action limit: a longer text is refused up front rather than split into
 * pieces that each could fail on their own.
 */
export const MAX_TYPED_CHARS = 500;

/* ------------------------------- grammar --------------------------------- */

const LEAD = String.raw`(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?`;
const VERB = String.raw`(?:type|write|enter|put)`;
const APP = String.raw`([A-Za-z][A-Za-z0-9 .+_-]{0,39}?)`;
const QUOTED = String.raw`(?:"([^"\n]{1,500})"|“([^”\n]{1,500})”|'([^'\n]{1,500})')`;
const INTO_APP = String.raw`(?:\s+(?:in|into)\s+(?:the\s+|my\s+)?${APP})?`;

/*
 * Capture groups, by index (QUOTED contributes three: "…", “…” and '…'):
 *   OPEN_THEN_TYPE_RE        1 app      2 text (bare)
 *   IN_APP_TYPE_RE           1 app      2 text (bare)
 *   TYPE_IN_APP_RE           1-3 quoted 4 text (bare)   5 app
 *   TYPE_INTO_APP_COLON_RE   1 app      2 text (verbatim)
 *   REPLACE_IN_APP_RE        1 app      2-4 quoted       5 text (bare)
 *   REPLACE_NO_APP_RE        1-3 quoted 4 text (bare)
 *   VERIFY_NAMED_RE          1 app
 *   VERIFY_QUOTED_RE         1-3 quoted 4 app
 */

/** "open <app> and type <text>" */
const OPEN_THEN_TYPE_RE = new RegExp(
  String.raw`^${LEAD}(?:open|launch|start|run)\s+(?:the\s+)?${APP}\s*(?:,|and(?:\s+then)?|then)\s+${VERB}\b\s*[:：]?\s*([\s\S]+)$`,
  'i'
);
/** "in <app>, type <text>" */
const IN_APP_TYPE_RE = new RegExp(
  String.raw`^${LEAD}(?:in|on)\s+(?:the\s+|my\s+)?${APP}\s*[,:—-]?\s*(?:please\s+)?${VERB}\b\s*[:：]?\s*([\s\S]+)$`,
  'i'
);
/** "type <text> in <app>" (quoted or bare text) */
const TYPE_IN_APP_RE = new RegExp(
  String.raw`^${LEAD}${VERB}\s+(?:${QUOTED}|([\s\S]{1,500}?))\s+(?:into|in)\s+(?:the\s+|my\s+)?${APP}\s*[.?!]*$`,
  'i'
);
/** "type this into <app>: <text>" */
const TYPE_INTO_APP_COLON_RE = new RegExp(
  String.raw`^${LEAD}${VERB}\s+(?:(?:this|that|it)(?:\s+(?:text|message|sentence))?|the\s+(?:text|following|message))?\s*(?:into|in)\s+(?:the\s+|my\s+)?${APP}\s*[:：]\s*([\s\S]+)$`,
  'i'
);
const REPLACE_IN_APP_RE = new RegExp(
  String.raw`^${LEAD}replace\s+(?:the\s+)?(?:existing\s+|current\s+|old\s+)?(?:text|content|document|everything)\s+(?:in|of)\s+(?:the\s+|my\s+)?${APP}\s+with\s+(?:${QUOTED}|([\s\S]{1,500}?))\s*[.?!]*$`,
  'i'
);
const REPLACE_NO_APP_RE = new RegExp(
  String.raw`^${LEAD}replace\s+(?:the\s+)?(?:existing\s+|current\s+|old\s+)?(?:text|content|document|everything)\s+with\s+(?:${QUOTED}|([\s\S]{1,500}?))\s*[.?!]*$`,
  'i'
);
const VERIFY_NAMED_RE = new RegExp(
  String.raw`^${LEAD}(?:check|verify|confirm)\s+(?:that\s+|whether\s+)?(?:the\s+)?(?:text|sentence|message|content)\b[\s\S]{0,80}?\b(?:was|has\s+been|is|got)\s+(?:entered|typed|input|put\s+in)\b(?:\s+(?:correctly|properly|exactly|right))?${INTO_APP}\s*[.?!]*$`,
  'i'
);
const VERIFY_QUOTED_RE = new RegExp(
  String.raw`^${LEAD}(?:check|verify|confirm)\s+(?:that\s+|whether\s+)?${QUOTED}\s+was\s+(?:entered|typed|input|put\s+in)\b(?:\s+(?:correctly|properly|exactly|right))?${INTO_APP}\s*[.?!]*$`,
  'i'
);

/**
 * A request for a NOTE about a topic, or for a FILE, belongs to the file
 * workflow: its words are not the text to type. It is left alone unless the
 * request says "type" or quotes the text (then the words are literal).
 */
const TOPIC_OR_FILE_RE =
  /\b(?:note|notes|summary|essay|article|report|letter|guide|information|info|overview|paragraph)\s+(?:on|about)\b|\b(?:txt|text)\s+file\b|\bfile\s+(?:named|called)\b/i;

/** Words that name a control, a place or a thing — not an application. */
const NOT_AN_APP = new Set([
  'and', 'then', 'to', 'in', 'into', 'with', 'for', 'the', 'a', 'an', 'it', 'its', 'this', 'that', 'these', 'those',
  'there', 'here', 'me', 'my', 'your', 'of', 'on', 'at', 'is', 'was',
  'box', 'field', 'bar', 'area', 'window', 'tab', 'page', 'document', 'file', 'editor', 'form', 'input', 'cell',
  'chat', 'search', 'folder', 'directory', 'files', 'folders',
  'browser', 'website', 'site', 'internet', 'online', 'computer', 'laptop', 'desktop', 'phone', 'app',
]);

/** Where the bare (unquoted) text ends: a sequence connector or a new sentence. */
const BARE_STOP_RE =
  /(?:\s+(?:and\s+then|then|and\s+(?:click|press|save|hit|tap|open|close|select)|after\s+that|afterwards)\b|[.!?]\s+(?:do\s+not|don't|never|without|but\s+do\s+not|please\s+do\s+not)\b)[\s\S]*$/i;

const QUALIFIER = String.raw`(?:exact\s+|requested\s+|following\s+|above\s+|given\s+|just\s+|previous\s+)*`;
const THING = String.raw`(?:text|sentence|message|words|content|paragraph|line|note)`;
/** "this", "that text", "the exact requested sentence": a reference to text that was not supplied. */
const REFERENT_RE = new RegExp(
  String.raw`^(?:(?:this|that|it|these|those)(?:\s+${QUALIFIER}${THING}s?)?|the\s+${QUALIFIER}${THING}s?|what\s+i\s+(?:gave|sent|typed|wrote)\s+you)$`,
  'i'
);
// eslint-disable-next-line no-control-regex
const UNTYPABLE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function isReferent(text: string): boolean {
  return REFERENT_RE.test(text.toLowerCase().replace(/[.!?]+$/, '').trim());
}

/** An application name: 1–3 plain words that do not name a control or a place. */
function cleanApp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const name = raw.trim().replace(/\s+/g, ' ').replace(/\s+(?:app|application|program)$/i, '');
  const words = name.split(' ');
  if (words.length < 1 || words.length > 3) return undefined;
  if (!words.every((w) => /^[a-z0-9][a-z0-9.+_-]*$/i.test(w))) return undefined;
  if (words.some((w) => NOT_AN_APP.has(w.toLowerCase()))) return undefined;
  return /[a-z]{2}/i.test(name) ? name : undefined;
}

function bareText(raw: string): { text?: string; verbatim: boolean } {
  const t0 = raw.trim();
  const wrapped = t0.match(/^"([\s\S]{1,500})"$|^“([\s\S]{1,500})”$|^'([\s\S]{1,500})'$/);
  if (wrapped) return { text: wrapped[1] ?? wrapped[2] ?? wrapped[3], verbatim: true };
  let t = t0;
  let verbatim = false;
  if (/^[:：]/.test(t)) {
    t = t.replace(/^[:：]\s*/, '');
    verbatim = true;
  }
  if (!verbatim) {
    t = t.replace(BARE_STOP_RE, '').replace(/[\s,;]+$/, '');
    // One closing sentence mark belongs to the sentence, not to the text.
    if (t.length > 1 && /[.!?]$/.test(t) && !/[.!?][.!?]$/.test(t)) t = t.slice(0, -1);
  }
  t = t.trim();
  if (!t || (!verbatim && isReferent(t))) return { verbatim };
  return { text: t, verbatim };
}

/** The text of a match: the quoted group when it took part, else the bare group. */
function textOf(m: RegExpExecArray, quotedAt: number, bareAt: number): { text?: string; verbatim: boolean } {
  const quoted = m[quotedAt] ?? m[quotedAt + 1] ?? m[quotedAt + 2];
  if (quoted !== undefined) return { text: quoted.trim() || undefined, verbatim: true };
  return bareText(m[bareAt] ?? '');
}

function finish(goal: TextEntryGoal): TextEntryGoal {
  if (goal.text === undefined || goal.mode === 'verify') return goal;
  if (UNTYPABLE_RE.test(goal.text)) {
    return { ...goal, text: undefined, problem: 'The text contains characters that cannot be typed, so nothing was typed.' };
  }
  if (goal.text.length > MAX_TYPED_CHARS) {
    return {
      ...goal,
      text: undefined,
      problem: `That text is ${goal.text.length} characters long; I can type at most ${MAX_TYPED_CHARS} in one run and still read it back, so nothing was typed.`,
    };
  }
  if (goal.text.trim().length === 0) return { ...goal, text: undefined };
  return goal;
}

/**
 * Recognise a text-entry request. Returns null for anything else, so every
 * other request keeps the route it had.
 */
/** Why a control's text was not read, in the driver's words (see krishaDriver.toContentRead). */
const NOT_READ_BECAUSE = {
  password: 'the control is a password field; its text is never read',
  'read-only': 'the control is read-only; its text is not read',
  'read-only-status-unknown': 'the control does not say whether it is read-only, so its text was not read',
  'text-read-budget': 'the window has more editable controls than are read in one look',
} as const;

export function parseTextEntryGoal(goal: string): TextEntryGoal | null {
  if (typeof goal !== 'string' || goal.length === 0 || goal.length > 600) return null;
  // Whitespace inside the request is NOT collapsed: a quoted text may contain
  // line breaks that must be typed.
  const g = stripVocativePrefix(goal).trim();
  if (!g) return null;
  const literal = /["“”']/.test(g) || /\btype\b/i.test(g);
  let m: RegExpExecArray | null;

  if ((m = VERIFY_QUOTED_RE.exec(g))) {
    const app = cleanApp(m[4]);
    if (m[4] && !app) return null;
    return finish({ mode: 'verify', verbatim: true, text: m[1] ?? m[2] ?? m[3], ...(app ? { app } : {}) });
  }
  if ((m = VERIFY_NAMED_RE.exec(g))) {
    const app = cleanApp(m[1]);
    if (m[1] && !app) return null;
    return finish({ mode: 'verify', verbatim: false, ...(app ? { app } : {}) });
  }
  if (!literal && TOPIC_OR_FILE_RE.test(g)) return null;

  if ((m = REPLACE_IN_APP_RE.exec(g))) {
    const app = cleanApp(m[1]);
    if (app) return finish({ mode: 'replace', app, ...textOf(m, 2, 5) });
  }
  if ((m = REPLACE_NO_APP_RE.exec(g))) {
    return finish({ mode: 'replace', ...textOf(m, 1, 4) });
  }
  if ((m = TYPE_INTO_APP_COLON_RE.exec(g))) {
    const app = cleanApp(m[1]);
    if (!app) return null;
    return finish({ mode: 'type', verbatim: true, app, text: m[2].trim() });
  }
  if ((m = TYPE_IN_APP_RE.exec(g))) {
    const app = cleanApp(m[5]);
    if (!app) return null;
    return finish({ mode: 'type', app, ...textOf(m, 1, 4) });
  }
  if ((m = IN_APP_TYPE_RE.exec(g))) {
    const app = cleanApp(m[1]);
    if (!app) return null;
    return finish({ mode: 'type', app, ...bareText(m[2]) });
  }
  if ((m = OPEN_THEN_TYPE_RE.exec(g))) {
    const app = cleanApp(m[1]);
    if (!app) return null;
    return finish({ mode: 'type', app, ...bareText(m[2]) });
  }
  return null;
}

/* ----------------------------- the comparison ---------------------------- */

export type AppTextMatch = 'exact' | 'normalized';

/** Which rule produced the result: the document must BE the text, BE the earlier content plus the text, or CONTAIN the text. */
export type AppTextRule = 'whole' | 'appended' | 'contains';

/**
 * What the document held when the typing started. The "type" check requires
 * the document to be `before` + the text, so dropped, doubled or stray
 * characters are a mismatch even when the text can be found in there.
 * `before: null` when the earlier content could not be read at that moment —
 * the check then only requires the text to be in the document.
 */
export interface TypedAfter {
  before: string | null;
}

export type AppTextCheck =
  | { outcome: 'match'; match: AppTextMatch; rule: AppTextRule; detail: string; expected: string; actual: string }
  | { outcome: 'mismatch'; kind: 'empty-document' | 'different'; detail: string; expected: string; actual: string }
  | {
      outcome: 'unverified';
      kind: 'no-expected-text' | 'no-text-control' | 'unsupported' | 'inaccessible' | 'truncated-document';
      detail: string;
      expected?: string;
      actual?: string;
    };

/** Line breaks are one thing; trailing whitespace at the very end is not content. */
export function normalizeDocumentText(s: string): string {
  return s.replace(/\r\n?/g, '\n').trimEnd();
}

function readableText(c: TextControl): string | null {
  return c.content.status === 'ok' || c.content.status === 'empty' ? c.content.text : null;
}

/** Why a control's text was not read (for controls that were not read). */
function unreadableReason(c: TextControl | undefined): string {
  const content = c?.content;
  if (content && (content.status === 'inaccessible' || content.status === 'unavailable')) return content.detail;
  return 'no editable text control';
}

/** A short, single-line quote of a text. */
export function excerpt(text: string, max = 64): string {
  const visible = text
    .replace(/\r\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return visible.length > max ? `${visible.slice(0, max)}…` : visible;
}

/** The control that holds the document: the readable one with the most text, a Document before an Edit. */
export function mainTextControl(controls: TextControl[]): TextControl | undefined {
  let best: TextControl | undefined;
  let bestScore = -Infinity;
  for (const c of controls) {
    const text = readableText(c);
    const score =
      (text !== null ? 1e9 : 0) +
      (c.type === 'Document' ? 1e8 : 0) +
      (text !== null ? Math.min(text.length, 1e6) : 0) +
      (c.enabled === false ? -5e7 : 0) +
      (c.bounds ? 1e3 : 0);
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

const RULE_WORDS = {
  exact: {
    whole: 'is exactly the text you asked for',
    appended: 'is what was there before plus the text you asked for, character for character',
    contains: 'contains the text you asked for, character for character',
  },
  normalized: {
    whole: 'is the text you asked for (line endings aside)',
    appended: 'is what was there before plus the text you asked for (line endings aside)',
    contains: 'contains the text you asked for (line endings aside)',
  },
} as const;

/**
 * The rule the comparison uses, and what the document has to be. Pure.
 *   whole     "replace": the document must be the text
 *   appended  "type", with the earlier content known: the document must be that content plus the text
 *   contains  "verify"; "type" before anything is typed or with the earlier content unknown
 */
function ruleFor(mode: TextEntryGoal['mode'], typedAfter?: TypedAfter): { rule: AppTextRule; target: (expected: string) => string } {
  if (mode === 'replace') return { rule: 'whole', target: (expected) => expected };
  if (mode === 'type' && typedAfter && typedAfter.before !== null) {
    return { rule: 'appended', target: (expected) => `${typedAfter.before}${expected}` };
  }
  return { rule: 'contains', target: (expected) => expected };
}

function satisfiedBy(actual: string, target: string, rule: AppTextRule): AppTextMatch | null {
  if (rule === 'contains' ? actual.includes(target) : actual === target) return 'exact';
  const a = normalizeDocumentText(actual);
  const t = normalizeDocumentText(target);
  if (rule === 'contains' ? a.includes(t) : a === t) return 'normalized';
  return null;
}

/**
 * Compare the text that was asked for with what the controls really hold.
 * Pure: the same inputs always give the same outcome, and nothing here can
 * turn an unreadable document into a match.
 *
 * `typedAfter` is what the document held when the typing started (see
 * TypedAfter). Without it, "type" only asks whether the text is in the
 * document — the question before anything is typed, never the proof that
 * typing worked.
 */
export function checkAppText(
  controls: TextControl[],
  expected: string | undefined,
  mode: TextEntryGoal['mode'],
  windowTitle: string | undefined,
  typedAfter?: TypedAfter
): AppTextCheck {
  const where = windowTitle !== undefined ? `"${windowTitle}"` : 'the window in front';
  if (expected === undefined || expected.length === 0) {
    return { outcome: 'unverified', kind: 'no-expected-text', detail: 'no text was given to compare the document with' };
  }
  if (controls.length === 0) {
    return {
      outcome: 'unverified',
      kind: 'no-text-control',
      detail: `there is no editable text control in ${where} to read`,
      expected,
    };
  }
  const readable = controls.filter((c) => readableText(c) !== null);
  if (readable.length === 0) {
    const first = controls[0];
    return first.content.status === 'unavailable'
      ? {
          outcome: 'unverified',
          kind: 'unsupported',
          detail: `the text control in ${where} does not expose its text through UI Automation, so it cannot be read back`,
          expected,
        }
      : {
          outcome: 'unverified',
          kind: 'inaccessible',
          detail: `the text in ${where} could not be read (${unreadableReason(first)})`,
          expected,
        };
  }
  const { rule, target } = ruleFor(mode, typedAfter);
  for (const c of readable) {
    const actual = readableText(c) as string;
    const match = satisfiedBy(actual, target(expected), rule);
    if (match) {
      return { outcome: 'match', match, rule, detail: `the document in ${where} ${RULE_WORDS[match][rule]}`, expected, actual };
    }
  }
  const main = mainTextControl(readable) as TextControl;
  const text = readableText(main) as string;
  const wasCut = main.content.status === 'ok' || main.content.status === 'empty' ? main.content.truncated : false;
  if (wasCut) {
    return {
      outcome: 'unverified',
      kind: 'truncated-document',
      detail: `the document in ${where} is longer than I can read back, and the text you asked for is not in the part I could read, so I cannot confirm it`,
      expected,
      actual: text,
    };
  }
  if (text.trim().length === 0) {
    return {
      outcome: 'mismatch',
      kind: 'empty-document',
      detail: `the document in ${where} is empty — the text you asked for was not entered`,
      expected,
      actual: text,
    };
  }
  // "The text is in there, but the document is not what it should be" is
  // worth saying on its own: it is what dropped, doubled or stray characters
  // look like.
  const textItselfIsThere = satisfiedBy(text, expected, 'contains') !== null;
  const detail =
    rule === 'appended' && textItselfIsThere
      ? `the text you asked for is in ${where}, but the document is not what was there before plus that text. ` +
        `You asked for "${excerpt(expected)}"; the document shows "${excerpt(text)}"`
      : `the text in ${where} does not ${rule === 'contains' ? 'contain' : 'match'} what you asked for. ` +
        `You asked for "${excerpt(expected)}"; the document shows "${excerpt(text)}"`;
  return { outcome: 'mismatch', kind: 'different', detail, expected, actual: text };
}

/* ------------------------------- decider --------------------------------- */

const blocked = (reason: string): Decision => ({ kind: 'blocked', reason });

/**
 * Deterministic. The decider ACTS; it never decides that the goal is reached.
 * When it cannot continue it says exactly why, and the verifier alone can
 * turn the run into a success.
 *
 * `progress` is what the decider hands to the verifier: what the document
 * held at the moment the typing started. The verifier then requires the
 * document to be exactly that plus the text.
 */
export function createTextEntryDecider(goal: TextEntryGoal, progress: { typedAfter?: TypedAfter } = {}): Decider {
  const label = goal.app ? appLabel(goal.app) : undefined;
  let launches = 0;
  let waits = 0;
  let focusTries = 0;
  let focused = false;
  let selectedAll = false;
  let movedToEnd = false;
  let typed = false;
  let settleWaits = 0;
  const act = (action: Action, reason: string, intoWindow?: string): Decision => ({
    kind: 'act',
    action,
    reason,
    ...(intoWindow ? { intoWindow } : {}),
  });

  return {
    usesModel: false,
    async decide(ctx: DecideContext): Promise<Decision> {
      const title = ctx.obs.activeWindow?.title;
      const where = title !== undefined ? `"${title}"` : 'the window in front';

      // 1. Nothing can be typed yet: say so BEFORE touching anything.
      if (goal.problem) return blocked(goal.problem);
      if (goal.mode !== 'verify' && goal.text === undefined) {
        return blocked(
          `you did not say which text to ${goal.mode === 'replace' ? 'replace the existing text with' : `type into ${label ?? 'the window in front'}`}, so nothing was typed`
        );
      }

      // 2. The requested application must be in front.
      if (label) {
        if (title === undefined) return blocked('I cannot see which window is in front, so nothing was typed');
        if (!includesCI(title, label)) {
          if (isStorePrompt(title, label)) {
            return blocked(`Windows tried to open the Microsoft Store instead of ${label} (the front window is "${title}")`);
          }
          if (launches === 0) {
            launches++;
            return act({ type: 'launch', app: goal.app ?? label }, `open ${label}`);
          }
          if (waits < 8) {
            waits++;
            return act({ type: 'wait', ms: 200 }, `wait for ${label} to appear`);
          }
          if (ctx.caps.focus && focusTries < 2) {
            focusTries++;
            return act({ type: 'focus', title: label }, `bring ${label} to the front`);
          }
          if (launches < 2) {
            launches++;
            waits = 0;
            return act({ type: 'launch', app: goal.app ?? label }, `try opening ${label} again`);
          }
          if (waits < 12) {
            waits++;
            return act({ type: 'wait', ms: 200 }, `keep waiting for ${label}`);
          }
          return blocked(`${label} did not come to the front (the active window is "${title}")`);
        }
      }

      // 3. There must be an editable text control to work in.
      const controls = ctx.obs.textControls ?? [];
      if (controls.length === 0) {
        const more = ctx.obs.snapshotTruncated ? ' (the list of controls was cut short, so there may be one further down)' : '';
        return blocked(
          goal.mode === 'verify'
            ? `I cannot find an editable text control in ${where}${more}, so there is no text to check`
            : `I cannot find an editable text control in ${where}${more}, so nothing was typed`
        );
      }
      const target = mainTextControl(controls);
      const check = checkAppText(controls, goal.text, goal.mode, title);

      // The only editable control must not be a password field: its text can
      // never be read back, and typing into it is never what a text task means.
      if (target && target.content.status === 'inaccessible' && target.content.detail === NOT_READ_BECAUSE.password) {
        return blocked(`the only editable control in ${where} is a password field, so nothing was typed`);
      }

      // 4. A check only reads.
      if (goal.mode === 'verify') {
        if (goal.text === undefined) {
          const content = target?.content;
          if (content && readableText(target as TextControl) !== null) {
            const text = readableText(target as TextControl) as string;
            return blocked(
              text.length === 0
                ? `the document in ${where} is empty. You did not say which text should be there, so I cannot confirm anything was entered`
                : `I read "${excerpt(text, 120)}" in ${where}. You did not say which text it should be compared with, so I cannot confirm it was entered correctly`
            );
          }
          return blocked(
            `I could not read the text in ${where} (${unreadableReason(target)}), so I cannot confirm it was entered correctly`
          );
        }
        // The runner has already run the check on this very observation: being
        // asked means it did not pass.
        return blocked(check.outcome === 'match' ? 'the text was found on a second look' : check.detail);
      }

      // 5. Never type a text that is already there — it would end up there twice.
      if (!typed && check.outcome === 'match') {
        return blocked(
          goal.mode === 'replace'
            ? `the document in ${where} already is exactly the text you asked for, so I left it unchanged`
            : `the text you asked for is already in ${where} (I read it there before typing anything), so I did not type it again`
        );
      }

      // 6. Focus the document: one click near its top-left corner, so the
      //    keystrokes go into the text and not into a menu or a search box.
      const pin = label ?? title;
      if (!focused) {
        focused = true;
        const b = target?.bounds;
        if (b && target?.offscreen !== true) {
          const x = Math.round(b.x + Math.min(b.width / 4, 160));
          const y = Math.round(b.y + Math.min(b.height / 4, 80));
          const s = ctx.obs.screen;
          if (!s || (x >= 0 && y >= 0 && x < s.width && y < s.height)) {
            return act({ type: 'click', x, y }, 'focus the text area');
          }
        }
      }
      // 7. "type" enters the text after what is already there.
      if (goal.mode === 'type' && !movedToEnd) {
        movedToEnd = true;
        const text = target ? readableText(target) : null;
        if (text !== null && text.length > 0) return act({ type: 'key', keys: 'ctrl+end' }, 'move to the end of the document', pin);
      }
      // 8. "replace" selects the existing text first; typing then replaces it.
      if (goal.mode === 'replace' && !selectedAll) {
        selectedAll = true;
        return act({ type: 'key', keys: 'ctrl+a' }, 'select the existing text', pin);
      }
      // 9. Type — once. From here on the document has to BE what it is now
      //    plus the text (see TypedAfter).
      if (!typed) {
        typed = true;
        const before = goal.mode === 'type' && target ? readableText(target) : null;
        progress.typedAfter = { before };
        return act({ type: 'type', text: goal.text as string }, 'type the text', pin);
      }
      // 10. Give the text a moment to land.
      if (settleWaits < 2) {
        settleWaits++;
        return act({ type: 'wait', ms: 200 }, 'give the text a moment to appear');
      }
      // 11. Still not confirmed. Say what the document shows — never claim it.
      const now = checkAppText(controls, goal.text, goal.mode, title, progress.typedAfter);
      if (now.outcome === 'match') return { kind: 'done', summary: `typed the text into ${where}` };
      return blocked(
        now.outcome === 'mismatch'
          ? now.detail
          : `I typed the text into ${where} but could not read it back (${now.detail}), so I am not going to claim it worked`
      );
    },
  };
}

/* ------------------------------- verifier -------------------------------- */

type TextVerifyResult = VerifyResult & { match?: AppTextMatch; rule?: AppTextRule };

/**
 * The deterministic check. It makes its OWN fresh read of the controls (a
 * second look, independent of the observation the decider acted on) and
 * compares that with the requested text — for "type", with what the document
 * held before the typing plus the text (`state.typedAfter`, set by the
 * decider). Nothing typed yet in this run: nothing to confirm.
 */
export function createTextEntryVerifier(
  goal: TextEntryGoal,
  state: { typedAfter?: TypedAfter } = {},
  onWindow?: (title: string) => void
): Verifier {
  const label = goal.app ? appLabel(goal.app) : undefined;
  return {
    name: 'app-text-content',
    async check(obs, driver): Promise<TextVerifyResult> {
      const title = obs.activeWindow?.title;
      if (title === undefined) return { ok: false, detail: 'I cannot see which window is in front' };
      if (label && !includesCI(title, label)) return { ok: false, detail: `the front window is "${title}", not ${label}` };
      // The text being in the document before anything was typed proves
      // nothing about this run.
      if (goal.mode === 'type' && !state.typedAfter) return { ok: false, detail: 'nothing has been typed in this run yet' };
      let read: TextControlsRead;
      try {
        read = driver.readTextControls
          ? await driver.readTextControls()
          : { window: obs.activeWindow, controls: obs.textControls ?? [], truncated: obs.snapshotTruncated };
      } catch (err) {
        // A stop is a stop; anything else means the text could not be looked at.
        if (err instanceof AbortedError) throw err;
        return { ok: false, detail: `the text in "${title}" could not be read (${String((err as Error)?.message || err)})` };
      }
      const freshTitle = read.window?.title ?? title;
      onWindow?.(freshTitle);
      if (label && !includesCI(freshTitle, label)) return { ok: false, detail: `the front window is now "${freshTitle}", not ${label}` };
      const check = checkAppText(read.controls, goal.text, goal.mode, freshTitle, state.typedAfter);
      if (check.outcome === 'match') {
        return { ok: true, detail: check.detail, expected: check.expected, actual: check.actual, match: check.match, rule: check.rule };
      }
      return { ok: false, detail: check.detail, expected: check.expected, actual: check.actual };
    },
  };
}

function describeGoal(goal: TextEntryGoal): string {
  const app = goal.app ? appLabel(goal.app) : 'the window in front';
  if (goal.mode === 'verify') return `Check the text in ${app}`;
  if (goal.mode === 'replace') return `Replace the text in ${app}`;
  return `Type text into ${app} and read it back`;
}

function describeSuccess(goal: TextEntryGoal, results: VerifyResult[], seenWindow: string | undefined): string {
  const r = results[0] as TextVerifyResult;
  const win = seenWindow !== undefined ? `"${seenWindow}"` : 'the window in front';
  const aside = r.match === 'normalized' ? ' (line endings aside)' : ', character for character';
  const exactly = r.match === 'normalized' ? ' (line endings aside)' : ' exactly';
  // Say which rule was satisfied, in the words of what was done.
  const how =
    r.rule === 'appended'
      ? `is what was there before plus the text you asked for${aside}`
      : r.rule === 'contains'
        ? `contains the text you asked for${aside}`
        : `matches what you asked for${exactly}`;
  const read =
    typeof r.actual === 'string'
      ? ` It reads "${excerpt(r.actual)}"${r.actual.length > 64 ? ` (${r.actual.length} characters)` : ''}.`
      : '';
  if (goal.mode === 'verify') return `The text in ${win} is there: the document ${how}.${read}`;
  if (goal.mode === 'replace') return `I replaced the text in ${win} and read the document back: it ${how}.${read}`;
  return `I typed the text into ${win} and read the document back: it ${how}.${read}`;
}

export const textEntryRecipe: Recipe = {
  id: 'text-entry',
  match(goal: string, caps: DriverCapabilities): RecipePlan | null {
    // Without reading text back there is no way to verify typing, so the goal
    // keeps the route it had: this recipe will not type what it cannot check.
    if (!caps.activeWindow || !caps.readContent) return null;
    const parsed = parseTextEntryGoal(goal);
    if (!parsed) return null;
    let seenWindow: string | undefined;
    // Shared by the decider and the verifier: what the document held when the typing started.
    const progress: { typedAfter?: TypedAfter } = {};
    return {
      recipeId: 'text-entry',
      description: describeGoal(parsed),
      decider: createTextEntryDecider(parsed, progress),
      verifiers: [createTextEntryVerifier(parsed, progress, (title) => { seenWindow = title; })],
      allowedWindows: parsed.app ? [appLabel(parsed.app)] : [],
      limits: { maxTypedChars: MAX_TYPED_CHARS },
      requireActionBeforeDone: parsed.mode !== 'verify',
      // This recipe reads the document back; its verdict is the evidence. The
      // vision loop cannot read the text — it could only type it again, and
      // could never confirm it.
      allowVisionFallback: false,
      describeSuccess: (results) => describeSuccess(parsed, results, seenWindow),
    };
  },
};
