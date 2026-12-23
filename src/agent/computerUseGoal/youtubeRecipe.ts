/**
 * youtubeRecipe.ts
 * ---------------------------------------------------------------------------
 * Deterministic routine for "Open YouTube, search for <song>, and play it".
 *
 *   open Chrome -> https://www.youtube.com -> wait for the home page
 *   -> focus the search box -> type the exact song title -> Enter
 *   -> wait for results -> pick the most relevant matching result
 *   -> wait for the video page -> start playback (click Play if paused)
 *   -> verify the correct video is playing (title + Pause control).
 *
 * Zero model calls. Success is reported ONLY when the verifier sees the
 * correct video page AND a playing state (the Pause control). Opening YouTube
 * or opening a video is never enough. A failure stops with a message that
 * names the exact step that failed.
 * ---------------------------------------------------------------------------
 */

import type {
  Action,
  Decider,
  DecideContext,
  Decision,
  DriverCapabilities,
  Observation,
  Recipe,
  RecipePlan,
  ScreenElement,
  Verifier,
  VerifyResult,
} from './computerUseTypes';
import { elementCenter, normalizeScreenLabel } from './screenGrounding';
import { stripVocativePrefix } from '../vocative';

export interface YouTubePlayGoal {
  query: string;
  label: string;
}

/* ------------------------------- Parsing -------------------------------- */

const LEAD = String.raw`(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?`;
const YT = String.raw`(?:the\s+)?(?:youtube(?:\.com)?|you\s+tube)`;
const CONNECT = String.raw`(?:\s*,\s*(?:and\s+(?:then\s+)?)?|\s+(?:and\s+(?:then\s+)?|then\s+)?)`;
const BEFORE_PLAY = String.raw`(?:\s*,\s*(?:and\s+|then\s+)?|\s+(?:and\s+|then\s+)?)`;
const PLAY_TAIL = String.raw`(?:play(?:\s+(?:it|that|this|the\s+(?:song|video|track|first\s+(?:result|video)|top\s+(?:result|video))))?|start\s+(?:playing|playback)(?:\s+(?:it|that))?|stream\s+it)`;

const OPEN_SEARCH_PLAY = new RegExp(
  String.raw`^${LEAD}(?:open|launch|start|go\s+to|visit)\s+${YT}${CONNECT}(?:search\s+(?:for\s+)?|find\s+|look\s+up\s+)(.+?)${BEFORE_PLAY}${PLAY_TAIL}\s*[.!?]*$`,
  'i',
);
const SEARCH_YOUTUBE_PLAY = new RegExp(
  String.raw`^${LEAD}(?:search|find|look\s+up)\s+(?:on\s+)?${YT}\s+(?:for\s+)?(.+?)${BEFORE_PLAY}${PLAY_TAIL}\s*[.!?]*$`,
  'i',
);
const OPEN_YOUTUBE_PLAY = new RegExp(
  String.raw`^${LEAD}(?:open|launch|start|go\s+to|visit)\s+${YT}${CONNECT}(?:play|stream|start)\s+(?:(?:the\s+)?(?:song|music|video|track)\s+)?(.+?)\s*[.!?]*$`,
  'i',
);
const PLAY_ON_YOUTUBE = new RegExp(
  String.raw`^${LEAD}(?:play|stream|start)\s+(?:(?:the\s+)?(?:song|music|video|track)\s+)?(.+?)\s+(?:on|in|from)\s+${YT}\s*[.!?]*$`,
  'i',
);

/** A second task after playing ("... and then open Notepad") is NOT covered here. */
const COMPOUND_TAIL = /\b(?:and\s+then|then|after\s+that)\s+(?:open|launch|start|send|type|click|write|create|go\s+to|visit|search|play|close|save|turn|set)\b|\band\s+(?:open|launch|send|type|click|write|create)\b/i;

function cleanQuery(raw: string): string | null {
  let q = raw.replace(/\s+/g, ' ').trim();
  const stripQuotes = () => {
    q = q.replace(/^[\s"'`\u201c\u201d\u2018\u2019]+/, '').replace(/[\s"'`\u201c\u201d\u2018\u2019]+$/, '').trim();
  };
  stripQuotes();
  q = q.replace(/^the\s+(?:song|video|track)\s+/i, '').trim();
  stripQuotes();
  q = q.replace(/[\s.,;:!?]+$/, '').trim();
  if (!q || q.length > 150) return null;
  if (/[\u0000-\u001f\u007f]/.test(q)) return null;
  if (COMPOUND_TAIL.test(q)) return null;
  if (!/[\p{L}\p{N}]/u.test(q)) return null;
  return q;
}

export function parseYouTubePlayGoal(goal: string): YouTubePlayGoal | null {
  if (typeof goal !== 'string' || goal.length > 500) return null;
  const g = stripVocativePrefix(goal).replace(/\s+/g, ' ').trim();
  if (!g) return null;
  for (const re of [OPEN_SEARCH_PLAY, SEARCH_YOUTUBE_PLAY, OPEN_YOUTUBE_PLAY, PLAY_ON_YOUTUBE]) {
    const m = re.exec(g);
    if (!m) continue;
    const query = cleanQuery(m[1] ?? '');
    if (query) return { query, label: `open YouTube, search for "${query}" and play it` };
  }
  return null;
}

/* --------------------------- Screen helpers ----------------------------- */

const normalizeWords = (s: string): string =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const tokenize = (s: string): string[] => {
  const n = normalizeWords(s);
  return n ? n.split(' ') : [];
};

const hasAllTokens = (text: string, tokens: string[]): boolean => {
  if (tokens.length === 0) return false;
  const words = new Set(tokenize(text));
  return tokens.every((t) => words.has(t));
};

type ObsLike = Pick<Observation, 'activeWindow' | 'visibleText' | 'elements' | 'screen'>;

const isChromeObs = (obs: ObsLike): boolean => /chrome/i.test(obs.activeWindow?.title ?? '');

const titleMatchesQuery = (obs: ObsLike, query: string): boolean => hasAllTokens(obs.activeWindow?.title ?? '', tokenize(query));

const controlRe = (word: 'play' | 'pause'): RegExp =>
  word === 'pause' ? /^pause(?:\s*\(.*\))?$/i : /^play(?:\s*\(.*\))?$/i;

function controlElement(obs: ObsLike, word: 'play' | 'pause'): ScreenElement | null {
  const re = controlRe(word);
  const matches = (obs.elements ?? [])
    .filter(
      (e) =>
        e &&
        typeof e.name === 'string' &&
        e.bounds &&
        e.bounds.width > 0 &&
        e.bounds.height > 0 &&
        re.test(normalizeScreenLabel(e.name)),
    )
    .sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height);
  return matches[0] ?? null;
}

function hasControl(obs: ObsLike, word: 'play' | 'pause'): boolean {
  if (controlElement(obs, word)) return true;
  const re = controlRe(word);
  const lines = (obs.visibleText ?? '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => re.test(normalizeScreenLabel(l)));
}

export function isYouTubePlaying(obs: ObsLike): boolean {
  return hasControl(obs, 'pause');
}

const videoErrorText = (obs: ObsLike): string | null => {
  const text = obs.visibleText ?? '';
  const m = /\b(video unavailable|this video (?:isn't|is not) available|sign in to confirm|private video|has been removed|playback on other websites)\b/i.exec(text);
  return m ? m[1] : null;
};

const youtubeHomeLoaded = (obs: ObsLike): boolean => {
  if (!isChromeObs(obs)) return false;
  const title = obs.activeWindow?.title ?? '';
  const text = obs.visibleText ?? '';
  if (/new tab/i.test(title)) return false;
  if (/\byoutube\b/i.test(title)) return true;
  return /\byoutube\b/i.test(text) && /\b(?:search|shorts|subscriptions|home)\b/i.test(text);
};

const isAnyWatchPage = (obs: ObsLike): boolean => {
  if (!isChromeObs(obs)) return false;
  const text = obs.visibleText ?? '';
  if (/\bFilters?\b/i.test(text)) return false;
  return hasControl(obs, 'play') || hasControl(obs, 'pause') || /\bSubscribe\b/i.test(text) || /\bVideo unavailable\b|\bThis video is not available\b/i.test(text);
};

const noResultsText = (obs: ObsLike): boolean => /\bno results found\b|\bdidn't match any\b|\btry different keywords\b/i.test(obs.visibleText ?? '');

const BLOCKED_LABELS = new Set([
  'search', 'search youtube', 'search query', 'search box', 'search by voice', 'voice search', 'clear search',
  'filter', 'filters', 'all', 'videos', 'shorts', 'watch later', 'share', 'more actions', 'settings', 'sign in',
  'home', 'subscriptions', 'you', 'history', 'playlists', 'your videos', 'liked videos', 'library', 'trending',
  'music', 'live', 'news', 'gaming', 'movies', 'play', 'pause', 'subscribe', 'like', 'dislike', 'save', 'report',
  'next', 'previous', 'autoplay', 'google chrome', 'youtube',
]);

interface RankedResult {
  el: ScreenElement;
  norm: string;
  score: number;
}

const elementArea = (e: ScreenElement): number => e.bounds.width * e.bounds.height;

function rankedResults(obs: ObsLike, query: string): RankedResult[] {
  const qNorm = normalizeWords(query);
  const qTokens = tokenize(query);
  if (!qNorm || qTokens.length === 0) return [];
  const screen = obs.screen;
  const best = new Map<string, RankedResult>();
  for (const e of obs.elements ?? []) {
    if (!e || typeof e.name !== 'string' || !e.bounds) continue;
    const { y, width, height } = e.bounds;
    if (!(width > 0 && height > 0)) continue;
    if (screen && screen.width > 0 && screen.height > 0 && width * height > screen.width * screen.height * 0.2) continue;
    const label = e.name.replace(/\s+/g, ' ').trim();
    if (!label || label.length > 180) continue;
    const norm = normalizeWords(label);
    if (!norm || BLOCKED_LABELS.has(norm)) continue;
    if (!hasAllTokens(label, qTokens)) continue;
    const score =
      norm === qNorm
        ? 1000
        : norm.startsWith(qNorm + ' ') || norm.startsWith(qNorm)
          ? 800
          : norm.includes(' ' + qNorm + ' ') || norm.endsWith(' ' + qNorm)
            ? 600
            : 400;
    const prev = best.get(norm);
    if (
      !prev ||
      y < prev.el.bounds.y ||
      (y === prev.el.bounds.y && elementArea(e) < elementArea(prev.el))
    ) {
      best.set(norm, { el: e, norm, score });
    }
  }
  return [...best.values()].sort(
    (a, b) =>
      b.score - a.score ||
      a.el.bounds.y - b.el.bounds.y ||
      a.el.bounds.x - b.el.bounds.x ||
      elementArea(a.el) - elementArea(b.el),
  );
}

const resultsVisible = (obs: ObsLike, query: string): boolean => {
  if (!isChromeObs(obs)) return false;
  if (isAnyWatchPage(obs)) return false;
  const text = obs.visibleText ?? '';
  const markers = /\bFilters?\b|\bSearch results\b|\bResults\b/i.test(text) || rankedResults(obs, query).length > 0;
  const queryShown = titleMatchesQuery(obs, query) || hasAllTokens(text, tokenize(query));
  return markers && queryShown;
};

const failedNote = (ctx: DecideContext): boolean => ctx.notes.some((n) => /no visible control|failed:/i.test(n));

/* ------------------------------- Verifier -------------------------------- */

function createYouTubeVerifier(goal: YouTubePlayGoal): Verifier {
  return {
    name: 'youtube-playback',
    async check(obs): Promise<VerifyResult> {
      const title = obs.activeWindow?.title ?? '';
      if (!isChromeObs(obs)) {
        return {
          ok: false,
          detail: `Chrome is not in front (the active window is "${title || 'unknown'}"), so YouTube playback is not confirmed`,
          expected: goal.query,
        };
      }
      if (!titleMatchesQuery(obs, goal.query)) {
        return {
          ok: false,
          detail: `the YouTube video title does not match "${goal.query}" (window title: "${title || 'unknown'}")`,
          expected: goal.query,
          actual: title,
        };
      }
      if (!isYouTubePlaying(obs)) {
        return {
          ok: false,
          detail: `the YouTube video page for "${goal.query}" is open, but YouTube does not show the Pause control, so playback is not confirmed`,
          expected: 'playing (Pause control)',
          actual: title,
        };
      }
      return {
        ok: true,
        detail: `the YouTube window "${title}" shows the video for "${goal.query}" and the Pause control, so playback is running`,
        expected: goal.query,
        actual: title,
      };
    },
  };
}

/* ------------------------------- Decider --------------------------------- */

type Phase =
  | 'open'
  | 'address'
  | 'type-url'
  | 'enter-url'
  | 'home-wait'
  | 'search-click'
  | 'search-type'
  | 'search-enter'
  | 'search-hotkey'
  | 'hotkey-select'
  | 'hotkey-type'
  | 'results-wait'
  | 'result-click'
  | 'watch-wait'
  | 'back-wait'
  | 'play-wait';

const SEARCH_NAMES = ['Search', 'Search YouTube', 'Search query'];
const OPEN_POLLS = 20;
const OPEN_POLL_MS = 300;
const HOME_POLLS = 30;
const RESULTS_POLLS = 25;
const WATCH_POLLS = 20;
const BACK_POLLS = 15;
const PLAY_POLLS = 15;
const POLL_MS = 400;
const MAX_FOCUS_RETRIES = 2;
const MAX_SEARCH_RETRIES = 1;
const MAX_RESULT_RETRIES = 2;
const MAX_WRONG_RETRIES = 2;
const MAX_PLAY_CLICKS = 2;

function stageText(phase: Phase): string {
  switch (phase) {
    case 'open':
    case 'address':
    case 'type-url':
    case 'enter-url':
    case 'home-wait':
      return 'open YouTube';
    case 'search-click':
    case 'search-type':
    case 'search-enter':
    case 'search-hotkey':
    case 'hotkey-select':
    case 'hotkey-type':
    case 'results-wait':
      return 'search YouTube for the song';
    case 'result-click':
    case 'watch-wait':
    case 'back-wait':
      return 'open the matching YouTube video';
    case 'play-wait':
      return 'start and verify YouTube playback';
  }
}

function createYouTubeDecider(goal: YouTubePlayGoal): Decider {
  let phase: Phase = 'open';
  let launched = false;
  let openPolls = 0;
  let homePolls = 0;
  let homeReloads = 0;
  let searchClicks = 0;
  let searchRetries = 0;
  let resultsPolls = 0;
  let watchPolls = 0;
  let backPolls = 0;
  let playPolls = 0;
  let playClicks = 0;
  let resultRetries = 0;
  let wrongRetries = 0;
  let focusRetries = 0;
  let pendingPickName = '';
  let lastWrongName = '';
  const tried = new Set<string>();

  const act = (action: Action, reason: string, extra: Partial<Extract<Decision, { kind: 'act' }>> = {}): Decision => ({
    kind: 'act',
    action,
    reason,
    ...extra,
  });
  const blocked = (reason: string): Decision => ({ kind: 'blocked', reason });

  return {
    usesModel: false,
    async decide(ctx: DecideContext): Promise<Decision> {
      const title = ctx.obs.activeWindow?.title ?? '';
      const text = ctx.obs.visibleText ?? '';
      const isChrome = /chrome/i.test(title);

      for (;;) {
        if (phase !== 'open' && !isChrome) {
          if (focusRetries < MAX_FOCUS_RETRIES) {
            focusRetries++;
            const action: Action = ctx.caps.focus ? { type: 'focus', title: 'Chrome' } : { type: 'launch', app: 'chrome' };
            return act(action, 'bring Chrome back to the front', { expect: { windowTitleIncludes: 'Chrome' } });
          }
          return blocked(
            `Chrome is not in front (the active window is "${title || 'unknown'}"), so I could not ${stageText(phase)}`,
          );
        }

        switch (phase) {
          case 'open': {
            if (isChrome) {
              phase = 'address';
              continue;
            }
            if (!launched) {
              launched = true;
              return act({ type: 'launch', app: 'chrome' }, 'open Chrome for YouTube', {
                expect: { windowTitleIncludes: 'Chrome' },
              });
            }
            if (openPolls < OPEN_POLLS) {
              openPolls++;
              return act({ type: 'wait', ms: OPEN_POLL_MS }, 'wait for Chrome to open');
            }
            return blocked(
              `Chrome did not open (the active window is "${title || 'unknown'}"), so YouTube was not opened and playback did not start`,
            );
          }
          case 'address': {
            phase = 'type-url';
            return act({ type: 'key', keys: 'ctrl+l' }, 'focus the Chrome address bar', { intoWindow: 'Chrome' });
          }
          case 'type-url': {
            if (failedNote(ctx)) {
              phase = 'address';
              continue;
            }
            phase = 'enter-url';
            return act({ type: 'type', text: 'https://www.youtube.com' }, 'open YouTube', { intoWindow: 'Chrome' });
          }
          case 'enter-url': {
            if (failedNote(ctx)) {
              phase = 'address';
              continue;
            }
            phase = 'home-wait';
            homePolls = 0;
            return act({ type: 'key', keys: 'enter' }, 'load YouTube', { intoWindow: 'Chrome' });
          }
          case 'home-wait': {
            if (youtubeHomeLoaded(ctx.obs)) {
              phase = 'search-click';
              searchClicks = 0;
              continue;
            }
            const errorPage = /this site can't be reached|err_connection|not reachable|took too long to respond/i.test(text);
            if (errorPage && homePolls >= 2 && homeReloads < 1) {
              homeReloads++;
              phase = 'address';
              continue;
            }
            if (homePolls < HOME_POLLS) {
              homePolls++;
              return act({ type: 'wait', ms: POLL_MS }, 'wait for YouTube to load');
            }
            if (homeReloads < 1) {
              homeReloads++;
              phase = 'address';
              continue;
            }
            return blocked(
              `YouTube did not load (the active window is "${title || 'unknown'}"), so the search did not start and playback did not start`,
            );
          }
          case 'search-click': {
            if (failedNote(ctx)) {
              searchClicks++;
              if (searchClicks >= SEARCH_NAMES.length) {
                phase = 'search-hotkey';
                continue;
              }
            }
            const name = SEARCH_NAMES[Math.min(searchClicks, SEARCH_NAMES.length - 1)];
            phase = 'search-type';
            return act({ type: 'click_text', text: name }, `click the YouTube search box ("${name}")`, {
              intoWindow: 'Chrome',
            });
          }
          case 'search-type': {
            if (failedNote(ctx)) {
              phase = 'search-click';
              continue;
            }
            phase = 'search-enter';
            return act({ type: 'type', text: goal.query }, `type the exact song title "${goal.query}"`, {
              intoWindow: 'Chrome',
            });
          }
          case 'search-enter': {
            if (failedNote(ctx)) {
              phase = 'search-type';
              continue;
            }
            phase = 'results-wait';
            resultsPolls = 0;
            return act({ type: 'key', keys: 'enter' }, `submit the YouTube search for "${goal.query}"`, {
              intoWindow: 'Chrome',
            });
          }
          case 'search-hotkey': {
            phase = 'hotkey-select';
            return act({ type: 'key', keys: '/' }, 'focus the YouTube search box with the / shortcut', {
              intoWindow: 'Chrome',
            });
          }
          case 'hotkey-select': {
            if (failedNote(ctx)) {
              return blocked(
                `I could not focus the YouTube search box for "${goal.query}" (the / shortcut failed), so the search did not start and playback did not start`,
              );
            }
            phase = 'hotkey-type';
            return act({ type: 'key', keys: 'ctrl+a' }, 'select the old search text', { intoWindow: 'Chrome' });
          }
          case 'hotkey-type': {
            if (failedNote(ctx)) {
              return blocked(
                `I could not type the song title "${goal.query}" into the YouTube search box, so the search did not start and playback did not start`,
              );
            }
            phase = 'search-enter';
            return act({ type: 'type', text: goal.query }, `type the exact song title "${goal.query}"`, {
              intoWindow: 'Chrome',
            });
          }
          case 'results-wait': {
            if (noResultsText(ctx.obs)) {
              return blocked(
                `YouTube shows no results for "${goal.query}" (the search page says no results matched), so no video was opened and playback did not start`,
              );
            }
            if (resultsVisible(ctx.obs, goal.query)) {
              phase = 'result-click';
              continue;
            }
            if (resultsPolls < RESULTS_POLLS) {
              resultsPolls++;
              return act({ type: 'wait', ms: POLL_MS }, `wait for the YouTube search results for "${goal.query}"`);
            }
            if (searchRetries < MAX_SEARCH_RETRIES) {
              searchRetries++;
              resultsPolls = 0;
              phase = 'search-hotkey';
              continue;
            }
            return blocked(
              `the YouTube search for "${goal.query}" did not show results (the active window is "${title || 'unknown'}"), so no video was selected and playback did not start`,
            );
          }
          case 'result-click': {
            const candidates = rankedResults(ctx.obs, goal.query).filter((c) => !tried.has(c.norm));
            if (candidates.length === 0) {
              if (tried.size > 0) {
                return blocked(
                  `I opened "${lastWrongName}", but that video did not match "${goal.query}", and YouTube shows no other matching result, so playback did not start`,
                );
              }
              return blocked(
                `YouTube shows no result that matches "${goal.query}", so no video was opened and playback did not start`,
              );
            }
            const pick = candidates[0].el;
            const center = elementCenter(pick);
            pendingPickName = pick.name;
            phase = 'watch-wait';
            watchPolls = 0;
            return act(
              { type: 'click', x: center.x, y: center.y, text: pick.name },
              `open the YouTube result "${pick.name}"`,
            );
          }
          case 'watch-wait': {
            if (failedNote(ctx)) {
              if (resultRetries < MAX_RESULT_RETRIES) {
                resultRetries++;
                phase = 'result-click';
                continue;
              }
              return blocked(
                `I could not click the YouTube result "${pendingPickName}" for "${goal.query}", so no video was opened and playback did not start`,
              );
            }
            const err = videoErrorText(ctx.obs);
            if (err) {
              return blocked(
                `the selected YouTube video for "${goal.query}" is not available ("${err}"), so playback did not start`,
              );
            }
            if (isAnyWatchPage(ctx.obs)) {
              if (titleMatchesQuery(ctx.obs, goal.query)) {
                phase = 'play-wait';
                playPolls = 0;
                playClicks = 0;
                continue;
              }
              lastWrongName = pendingPickName;
              if (pendingPickName) tried.add(normalizeWords(pendingPickName));
              if (wrongRetries < MAX_WRONG_RETRIES) {
                wrongRetries++;
                phase = 'back-wait';
                backPolls = 0;
                return act({ type: 'key', keys: 'alt+left' }, 'go back from the wrong video to the YouTube results', {
                  intoWindow: 'Chrome',
                });
              }
              return blocked(
                `I opened "${pendingPickName}", but the video page title did not match "${goal.query}", so the correct video was not opened and playback did not start`,
              );
            }
            if (watchPolls < WATCH_POLLS) {
              watchPolls++;
              return act({ type: 'wait', ms: POLL_MS }, `wait for the YouTube video for "${goal.query}" to open`);
            }
            if (resultsVisible(ctx.obs, goal.query)) {
              if (resultRetries < MAX_RESULT_RETRIES) {
                resultRetries++;
                phase = 'result-click';
                continue;
              }
              return blocked(
                `I clicked the YouTube result "${pendingPickName}", but the video page did not open (the active window is "${title || 'unknown'}"), so playback did not start`,
              );
            }
            if (resultRetries < MAX_RESULT_RETRIES) {
              resultRetries++;
              phase = 'result-click';
              continue;
            }
            return blocked(
              `the YouTube video for "${goal.query}" did not open (the active window is "${title || 'unknown'}"), so playback did not start`,
            );
          }
          case 'back-wait': {
            if (failedNote(ctx)) {
              return blocked(
                `I could not go back to the YouTube results after opening the wrong video "${lastWrongName}", so the correct video was not opened and playback did not start`,
              );
            }
            if (resultsVisible(ctx.obs, goal.query)) {
              phase = 'result-click';
              continue;
            }
            if (backPolls < BACK_POLLS) {
              backPolls++;
              return act({ type: 'wait', ms: POLL_MS }, 'wait to return to the YouTube results');
            }
            return blocked(
              `YouTube did not return to the results after opening the wrong video "${lastWrongName}" (the active window is "${title || 'unknown'}"), so the correct video was not opened and playback did not start`,
            );
          }
          case 'play-wait': {
            const err = videoErrorText(ctx.obs);
            if (err) {
              return blocked(
                `the selected YouTube video for "${goal.query}" is not available ("${err}"), so playback did not start`,
              );
            }
            if (!titleMatchesQuery(ctx.obs, goal.query)) {
              return blocked(
                `the YouTube video page does not show the title for "${goal.query}" any more (the active window is "${title || 'unknown'}"), so playback could not be verified`,
              );
            }
            if (isYouTubePlaying(ctx.obs)) {
              if (playPolls < PLAY_POLLS) {
                playPolls++;
                return act({ type: 'wait', ms: 200 }, 'let YouTube playback settle');
              }
              return blocked(
                `playback could not be verified for "${goal.query}", so I am not claiming it started`,
              );
            }
            const playEl = controlElement(ctx.obs, 'play');
            if (playEl && playClicks < MAX_PLAY_CLICKS) {
              playClicks++;
              const c = elementCenter(playEl);
              return act(
                { type: 'click', x: c.x, y: c.y, text: playEl.name },
                `click Play to start the YouTube video "${goal.query}"`,
              );
            }
            if (playPolls < PLAY_POLLS) {
              playPolls++;
              return act({ type: 'wait', ms: POLL_MS }, `wait for YouTube playback of "${goal.query}" to start`);
            }
            return blocked(
              `playback did not start: the YouTube video page for "${goal.query}" is open, but YouTube does not show a Pause control or a working Play button (the active window is "${title || 'unknown'}"), so playback could not be verified`,
            );
          }
        }
      }
    },
  };
}

/* -------------------------------- Recipe --------------------------------- */

export const youtubePlayRecipe: Recipe = {
  id: 'youtube-play',
  match(goal: string, caps: DriverCapabilities): RecipePlan | null {
    if (!caps.activeWindow || !caps.visibleText || !caps.clickText) return null;
    const parsed = parseYouTubePlayGoal(goal);
    if (!parsed) return null;
    return {
      recipeId: 'youtube-play',
      description: parsed.label,
      decider: createYouTubeDecider(parsed),
      verifiers: [createYouTubeVerifier(parsed)],
      allowedWindows: [],
      limits: {
        maxNoEffect: 8,
        maxSteps: 220,
        maxActions: 220,
        maxActionErrors: 8,
        maxPolicyBlocks: 4,
        maxSameAction: 4,
        maxMs: 6 * 60_000,
      },
      describeSuccess: (results) =>
        `I opened YouTube, searched for "${parsed.query}", opened the matching result and started playback; ${results[0].detail}.`,
    };
  },
};
