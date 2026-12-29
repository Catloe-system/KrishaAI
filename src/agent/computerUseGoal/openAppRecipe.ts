/**
 * openAppRecipe.ts
 * ---------------------------------------------------------------------------
 * "Open Notepad" / "launch Paint" — deterministic, zero model calls. Success
 * means the foreground window title really contains the app's name, checked on
 * the screen after the app had time to appear (not just "the launch command ran").
 *
 * Only matches a bare "open <app>" goal (1–3 plain words). Anything with extra
 * instructions ("open calculator and do 1+1", "open chrome and search ...")
 * does NOT match, so the extra part is never silently dropped.
 * ---------------------------------------------------------------------------
 */

import type { Action, Decider, DecideContext, Decision, DriverCapabilities, Recipe, RecipePlan, Verifier, VerifyResult } from './computerUseTypes';
import { includesCI } from './computerUseTypes';

const ALIASES: Record<string, string> = {
  calc: 'Calculator',
  explorer: 'File Explorer',
  'file manager': 'File Explorer',
  vscode: 'Visual Studio Code',
  'vs code': 'Visual Studio Code',
  'visual studio code': 'Visual Studio Code',
  cmd: 'Command Prompt',
  terminal: 'Terminal',
};

/** Words that mean the goal contains more than "open <app>". */
const CONNECTORS = new Set([
  'and', 'then', 'to', 'in', 'with', 'for', 'using', 'do', 'calculate', 'compute', 'type', 'write', 'search', 'go', 'play',
  'click', 'enter', 'on', 'at', 'from', 'that', 'so', 'after', 'before', 'while', 'also', 'plus',
]);

const OPEN_RE = /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:open|launch|start|run)\s+(?:the\s+)?(.+?)(?:\s+(?:app|application|program))?\s*[.!?]*$/i;
/** "open an app called Zorblax" is still a bare open-app request. */
const CALLED_RE = /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:open|launch|start|run)\s+(?:an?\s+)?(?:app|application|program)\s+(?:called|named)\s+(.+?)\s*[.!?]*$/i;

/** A Store / "get this app" page is NOT the app the user asked for. */
export function isStorePrompt(title: string | undefined, requested?: string): boolean {
  if (!title) return false;
  // Asking for the Store itself is a legitimate open-app goal.
  if (requested && (/microsoft\s+store/i.test(requested) || /^\s*store\s*$/i.test(requested))) return false;
  return /\bmicrosoft\s+store\b|\bget\s+(?:an?\s+)?app\b|\bget\s+this\s+app\b|\bstore\b/i.test(title);
}

/** The name of an app as a window title shows it ("vscode" -> "Visual Studio Code"). */
export function appLabel(spoken: string): string {
  const clean = spoken.trim().replace(/\s+/g, ' ');
  return ALIASES[clean.toLowerCase()] ?? clean.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

export function parseOpenAppGoal(goal: string): { spoken: string; label: string } | null {
  if (typeof goal !== 'string' || goal.length > 100) return null;
  const cleaned = goal.trim();
  const called = CALLED_RE.exec(cleaned);
  const m = called ?? OPEN_RE.exec(cleaned);
  if (!m) return null;
  const spoken = m[1].trim().replace(/\s+/g, ' ');
  const words = spoken.split(' ');
  if (words.length < 1 || words.length > 3) return null;
  if (!words.every((w) => /^[a-z0-9][a-z0-9.+_-]*$/i.test(w))) return null;
  if (words.some((w) => CONNECTORS.has(w.toLowerCase()))) return null;
  return { spoken, label: appLabel(spoken) };
}

function createOpenAppVerifier(label: string): Verifier {
  return {
    name: 'open-app-title',
    async check(obs): Promise<VerifyResult> {
      const title = obs.activeWindow?.title;
      if (title === undefined) return { ok: false, detail: 'I cannot see which window is in front' };
      if (isStorePrompt(title, label)) {
        // The launch may have "succeeded" (a protocol was dispatched), but the
        // user did NOT get the app: Windows offered to buy/download it instead.
        return {
          ok: false,
          detail: `Windows tried to open the Microsoft Store instead of ${label} (the front window is "${title}")`,
          expected: label,
          actual: title,
        };
      }
      return includesCI(title, label)
        ? { ok: true, detail: `the front window is "${title}"`, expected: label, actual: title }
        : { ok: false, detail: `the front window is "${title}", not ${label}`, expected: label, actual: title };
    },
  };
}

function createOpenAppDecider(spoken: string, label: string): Decider {
  let launches = 0;
  let waits = 0;
  let focusTries = 0;
  const act = (action: Action, reason: string): Decision => ({ kind: 'act', action, reason });
  return {
    usesModel: false,
    async decide(ctx: DecideContext): Promise<Decision> {
      // A Store page is the answer Windows gave instead of the app. Retrying a
      // protocol click that produced it will only produce it again.
      const title = ctx.obs.activeWindow?.title;
      if (isStorePrompt(title, label)) {
        return { kind: 'blocked', reason: `Windows tried to open the Microsoft Store instead of ${label} (the front window is "${title ?? 'unknown'}")` };
      }
      // The runner already confirmed the title does not match yet.
      if (launches === 0) {
        launches++;
        return act({ type: 'launch', app: spoken }, `open ${label}`);
      }
      if (waits < 8) {
        waits++;
        // Short bounded poll instead of one long blind sleep: the runner
        // re-observes (and settles) after every action, so each wait is a new
        // chance to see the window rather than a fixed 700 ms pause.
        return act({ type: 'wait', ms: 200 }, `poll for ${label} to appear`);
      }
      if (ctx.caps.focus && focusTries < 2) {
        focusTries++;
        return act({ type: 'focus', title: label }, `bring ${label} to the front`);
      }
      if (launches < 2) {
        launches++;
        waits = 0;
        return act({ type: 'launch', app: spoken }, `try opening ${label} again`);
      }
      if (waits < 12) {
        waits++;
        return act({ type: 'wait', ms: 200 }, `keep polling for ${label}`);
      }
      return { kind: 'blocked', reason: `${label} did not come to the front (the active window is "${ctx.obs.activeWindow?.title ?? 'unknown'}")` };
    },
  };
}

export const openAppRecipe: Recipe = {
  id: 'open-app',
  match(goal: string, caps: DriverCapabilities): RecipePlan | null {
    if (!caps.activeWindow) return null; // cannot verify the window title
    const parsed = parseOpenAppGoal(goal);
    if (!parsed) return null;
    return {
      recipeId: 'open-app',
      description: `Open ${parsed.label}`,
      decider: createOpenAppDecider(parsed.spoken, parsed.label),
      verifiers: [createOpenAppVerifier(parsed.label)],
      allowedWindows: [],
      describeSuccess: (results) => `I opened ${parsed.label}; ${results[0].detail}.`,
    };
  },
};
