/**
 * chromeRecipe.ts
 * ---------------------------------------------------------------------------
 * "Open Chrome and search for X" / "Google X" / "open Chrome and go to <url>"
 * — deterministic, zero model calls.
 *
 * Chrome is opened (if needed), the address bar is focused with Ctrl+L, the
 * query or URL is typed, Enter is pressed, and success is only reported when
 * the Chrome window title or the visible text really shows the query/URL.
 * A compound goal ("...and then open Notepad") does NOT match.
 * ---------------------------------------------------------------------------
 */

import type { Action, Decider, DecideContext, Decision, DriverCapabilities, Recipe, RecipePlan, Verifier, VerifyResult } from './computerUseTypes';
import { includesCI } from './computerUseTypes';
import { stripVocativePrefix } from '../vocative';

export interface ChromeGoal {
  kind: 'search' | 'url';
  /** What is typed into the address bar. */
  target: string;
  /** Text that proves the page loaded (query or host). */
  needle: string;
  /** Human-readable label for messages. */
  label: string;
}

const LEAD = String.raw`(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?`;
const CHROME = String.raw`(?:google\s+)?chrome(?:\s+(?:browser|app))?`;

const SEARCH_OPEN = new RegExp(
  String.raw`^${LEAD}(?:open|launch|start|use)\s+${CHROME}\s*(?:,\s*|\s+)and\s+(?:search(?:\s+(?:google|on\s+google|the\s+web|web|online))?\s+(?:for\s+)?|google\s+)(.+?)\s*[.!?]*$`,
  'i',
);
const SEARCH_DIRECT = new RegExp(
  String.raw`^${LEAD}(?:search\s+(?:google|on\s+google|the\s+web|web|online)\s+for|google)\s+(.+?)\s*[.!?]*$`,
  'i',
);
const URL_OPEN = new RegExp(
  String.raw`^${LEAD}(?:open|launch|start|use)\s+${CHROME}\s*(?:,\s*|\s+)and\s+(?:go\s+to|open|visit|navigate\s+to)\s+(.+?)\s*[.!?]*$`,
  'i',
);
const URL_IN_CHROME = new RegExp(
  String.raw`^${LEAD}(?:go\s+to|open|visit|navigate\s+to)\s+(https?:\/\/\S+|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?)\s+(?:in|with|using)\s+${CHROME}\s*[.!?]*$`,
  'i',
);

function toUrl(raw: string): { url: string; host: string } | null {
  let s = raw.trim().replace(/[.,;!?]+$/, '');
  if (!s || /\s/.test(s)) return null;
  if (!/^https?:\/\//i.test(s)) {
    // Only a domain-like string becomes a URL ("example.com", "example.com/path").
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(s)) return null;
    s = `https://${s}`;
  }
  try {
    const u = new URL(s);
    if (!u.hostname.includes('.')) return null;
    return { url: u.toString(), host: u.hostname.replace(/^www\./i, '') };
  } catch {
    return null;
  }
}

/** A second task after a connector ("...and then open Notepad") is NOT covered by this recipe. */
const COMPOUND_TAIL = /\b(?:and\s+then|then|and)\s+(?:open|launch|start|send|type|click|write|create|go\s+to|visit|search|play|close|save)\b/i;

export function parseChromeGoal(goal: string): ChromeGoal | null {
  if (typeof goal !== 'string' || goal.length > 400) return null;
  const g = stripVocativePrefix(goal).replace(/\s+/g, ' ').trim();
  let m = SEARCH_OPEN.exec(g) ?? SEARCH_DIRECT.exec(g);
  if (m) {
    const query = m[1].trim().replace(/^["'`]|["'`]$/g, '').trim();
    if (!query || query.length > 200 || COMPOUND_TAIL.test(query)) return null;
    return { kind: 'search', target: query, needle: query, label: `search Chrome for "${query}"` };
  }
  m = URL_OPEN.exec(g) ?? URL_IN_CHROME.exec(g);
  if (m) {
    if (COMPOUND_TAIL.test(m[1])) return null;
    const u = toUrl(m[1]);
    if (!u) return null;
    return { kind: 'url', target: u.url, needle: u.host, label: `open ${u.url} in Chrome` };
  }
  return null;
}

function createChromeVerifier(goal: ChromeGoal): Verifier {
  return {
    name: 'chrome-page',
    async check(obs): Promise<VerifyResult> {
      const title = obs.activeWindow?.title ?? '';
      if (!/chrome/i.test(title)) {
        return { ok: false, detail: `Chrome is not in front (the active window is "${title || 'unknown'}")`, expected: goal.needle };
      }
      if (includesCI(title, goal.needle)) {
        return { ok: true, detail: `Chrome shows "${title}"`, expected: goal.needle, actual: title };
      }
      if (includesCI(obs.visibleText, goal.needle)) {
        return { ok: true, detail: `Chrome shows "${goal.needle}" on the page`, expected: goal.needle, actual: goal.needle };
      }
      return { ok: false, detail: `Chrome does not show "${goal.needle}" yet`, expected: goal.needle, actual: title };
    },
  };
}

function createChromeDecider(goal: ChromeGoal): Decider {
  let launched = false;
  let polls = 0;
  let waits = 0;
  let phase: 'open' | 'url' | 'enter' | 'wait' = 'open';
  const act = (action: Action, reason: string, extra: Partial<Extract<Decision, { kind: 'act' }>> = {}): Decision => ({
    kind: 'act',
    action,
    reason,
    ...extra,
  });

  return {
    usesModel: false,
    async decide(ctx: DecideContext): Promise<Decision> {
      const title = ctx.obs.activeWindow?.title ?? '';
      const isChrome = /chrome/i.test(title);

      if (phase === 'open') {
        if (!isChrome) {
          if (!launched) {
            launched = true;
            return act({ type: 'launch', app: 'chrome' }, 'open Chrome', { expect: { windowTitleIncludes: 'Chrome' } });
          }
          if (polls < 20) {
            polls++;
            return act({ type: 'wait', ms: 300 }, 'wait for Chrome to open');
          }
          return { kind: 'blocked', reason: `Chrome did not open (the active window is "${title || 'unknown'}")` };
        }
        phase = 'url';
        return act({ type: 'key', keys: 'ctrl+l' }, 'focus the Chrome address bar', { intoWindow: 'Chrome' });
      }

      if (!isChrome) {
        return { kind: 'blocked', reason: `Chrome is not in front (the active window is "${title || 'unknown'}")` };
      }

      if (phase === 'url') {
        phase = 'enter';
        return act({ type: 'type', text: goal.target }, `type ${goal.target}`, { intoWindow: 'Chrome' });
      }
      if (phase === 'enter') {
        phase = 'wait';
        return act({ type: 'key', keys: 'enter' }, goal.kind === 'search' ? 'run the search' : 'open the page', { intoWindow: 'Chrome' });
      }
      // phase === 'wait': the runner already checked the verifier and it failed.
      if (waits < 15) {
        waits++;
        return act({ type: 'wait', ms: 300 }, `wait for Chrome to show ${goal.needle}`);
      }
      return { kind: 'blocked', reason: `Chrome did not show ${goal.kind === 'search' ? `results for "${goal.needle}"` : goal.needle}` };
    },
  };
}

export const chromeRecipe: Recipe = {
  id: 'chrome-page',
  match(goal: string, caps: DriverCapabilities): RecipePlan | null {
    if (!caps.activeWindow || !caps.visibleText) return null; // cannot verify the page
    const parsed = parseChromeGoal(goal);
    if (!parsed) return null;
    return {
      recipeId: 'chrome-page',
      description: parsed.label,
      decider: createChromeDecider(parsed),
      verifiers: [createChromeVerifier(parsed)],
      allowedWindows: [],
      limits: { maxNoEffect: 6, maxSteps: 30, maxActions: 30 },
      describeSuccess: (results) => `I opened Chrome and ${parsed.label === `search Chrome for "${parsed.needle}"` ? `searched for "${parsed.needle}"` : `opened ${parsed.target}`}; ${results[0].detail}.`,
    };
  },
};
