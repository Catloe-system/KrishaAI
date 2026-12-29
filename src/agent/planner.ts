/**
 * Planner (Phase 1) — basic planning.
 *
 * Decomposes multi-step requests into an ordered plan by reusing the existing
 * pure intent detectors (webActions / appLauncher / fileSystemAccess / location).
 * Every clause that cannot be classified becomes an honest `system.note` step
 * rather than being silently dropped. LLM-assisted planning arrives later; this
 * heuristic planner is deterministic and fully testable.
 */
import type { AgentGoal, AgentPlan, PlanStep } from './types';
import { detectAndParseWebAction } from '../utils/webActions';
import { detectAndParseAppLaunchCommand } from '../utils/appLauncher';
import { parseFileCommand } from '../utils/fileSystemAccess';
import { isLocationIntent } from '../utils/locationService';
import { isKnownKey, isKnownModifier } from './computer/keyboardTypes';
import { looksLikeReminderRequest } from './reminders/reminderParser';
import { matchScreenGoal } from './computerUseGoal/screenGoalDetection';
import { parseOpenAppGoal } from './computerUseGoal/openAppRecipe';
import { parseTextEntryGoal } from './computerUseGoal/textEntryRecipe';
import { stripVocativePrefix } from './vocative';

export const REPORT_CLAUSE_RE =
  /\b(?:tell\s+me|report|summarize|let\s+me\s+know|what\s+(?:is|was)\s+the\s+result|the\s+result)\b/i;

export const SEQUENCE_RE =
  /,?\s*\b(?:and\s+then|then|after\s+that|afterwards|after\s+which)\b\s*|\s*;\s*|\n+\s*|\s+and\s+(?=(?:tell\s+me|report|summarize|show|open|launch|start|run|search|find|check|scan|type|play|watch|go|visit|create|write|list|locate)\b)/i;

const IMPERATIVE_VERBS_RE =
  /^(?:open|launch|start|run|go|visit|search|find|look|scan|check|inspect|type|write|create|play|watch|listen|download|compare|organize|close|set|turn|show|get|make|fix|read|open\s+up|browse|tell|report|summarize|list|locate|remember|note|click|double|scroll|drag|move|press|copy|paste|select|hotkey|delete|rename|focus)\b/i;

const MAX_PLAN_STEPS = 10;

/** Default directory where Krisha stores created notes and text files. */
export const KRISHA_NOTES_DIR = "C:\\Users\\Expert\\OneDrive\\Documents\\Desktop\\Krisha's folder";

function sanitizeCreatedFileName(rawName: string, fallback: string): string {
  const leaf = rawName.trim().split(/[\\/]/).pop()?.trim() ?? '';
  return leaf
    .replace(/[<>:"|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .slice(0, 100) || fallback;
}

/** Capabilities the Phase 7 computer-use orchestrator can execute. */
export const COMPUTER_USE_CAPABILITIES = new Set([
  'computer.click', 'computer.double_click', 'computer.right_click', 'computer.move_cursor',
  'computer.scroll', 'computer.drag', 'keyboard.type', 'keyboard.press_key', 'keyboard.hotkey',
  'keyboard.key_down', 'keyboard.key_up', 'keyboard.copy', 'keyboard.paste', 'keyboard.select_all',
]);

/** Capabilities the Phase 8 browser agent can execute (incl. Phase 1 web open/search). */
export const BROWSER_USE_CAPABILITIES = new Set([
  'browser.find', 'browser.click', 'browser.type', 'browser.scroll_until', 'browser.scroll',
  'browser.wait', 'browser.verify', 'browser.back', 'browser.refresh',
  'browser.open_url', 'browser.search',
]);

const BROWSER_INTERACTION_CAPABILITIES = new Set([
  'browser.find', 'browser.click', 'browser.type', 'browser.scroll_until', 'browser.scroll', 'browser.wait', 'browser.verify',
]);

/**
 * Browser on-page interaction phrases (Phase 8). Requires an explicit
 * page/tab/browser context word so ordinary chat is never hijacked.
 */
export function classifyBrowserPhrase(clause: string): StepClassification | null {
  const text = clause.trim();
  // "scroll until X" is unambiguous on its own; everything else needs an
  // explicit page/tab/browser context word.
  if (!/\b(page|tab|browser)\b/i.test(text) && !/^scroll\s+until\b/i.test(text)) return null;

  let m: RegExpMatchArray | null;

  if ((m = text.match(/^find\s+(.+?)\s+on\s+(?:this\s+|the\s+)?page$/i))) {
    return { toolName: 'browser.find', capability: 'browser.find', description: `Find "${m[1].trim()}" on the page`, input: { query: m[1].trim() } };
  }
  if ((m = text.match(/^scroll\s+until\s+(.+?)(?:\s+(?:is|are)?\s*visible)?$/i))) {
    return { toolName: 'browser.scroll_until', capability: 'browser.scroll_until', description: `Scroll until "${m[1].trim()}" is visible`, input: { query: m[1].trim() } };
  }
  if ((m = text.match(/^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d+))?(?:\s+on\s+(?:this\s+|the\s+)?page)?$/i))) {
    return {
      toolName: 'browser.scroll',
      capability: 'browser.scroll',
      description: `Scroll ${m[1].toLowerCase()} on the page`,
      input: { direction: m[1].toLowerCase(), amount: m[2] ? parseInt(m[2], 10) : undefined },
    };
  }
  if ((m = text.match(/^click\s+(?:the\s+)?(.+?)\s+(?:link|button|element)?\s*on\s+(?:this\s+|the\s+)?page$/i))) {
    return { toolName: 'browser.click', capability: 'browser.click', description: `Click "${m[1].trim()}" on the page`, input: { target: m[1].trim() } };
  }
  if ((m = text.match(/^type\s+(?:"([^"]+)"|'([^']+)'|(.+?))\s+into\s+(?:the\s+)?(.+?)\s+on\s+(?:this\s+|the\s+)?page$/i))) {
    const value = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    return { toolName: 'browser.type', capability: 'browser.type', description: `Type into "${m[4].trim()}" on the page`, input: { text: value, field: m[4].trim() } };
  }
  if ((m = text.match(/^wait\s+(?:for|until)\s+(?:the\s+)?(?:page\s+)?(?:shows|contains|loads)\s+(.+)$/i))) {
    return { toolName: 'browser.wait', capability: 'browser.wait', description: `Wait for the page to show "${m[1].trim()}"`, input: { textContains: m[1].trim() } };
  }
  if (/^go\s+back(\s+on\s+(?:this\s+|the\s+)?page)?$/i.test(text)) {
    return { toolName: 'browser.back', capability: 'browser.back', description: 'Navigate back', input: {} };
  }
  if (/^refresh(\s+(?:this\s+|the\s+)?page)?$/i.test(text)) {
    return { toolName: 'browser.refresh', capability: 'browser.refresh', description: 'Refresh the page', input: {} };
  }
  if ((m = text.match(/^verify\s+(?:the\s+)?(?:page\s+)?(?:shows|contains)\s+(.+)$/i))) {
    return { toolName: 'browser.wait', capability: 'browser.verify', description: `Verify the page shows "${m[1].trim()}"`, input: { textContains: m[1].trim() } };
  }
  return null;
}

/** True when the goal is a compound browser task (≥2 browser clauses, ≥1 interactive). */
export function isBrowserUseRequest(text: string): boolean {
  const clauses = splitIntoClauses(text);
  if (clauses.length < 2) return false;
  let browser = 0;
  let interactive = 0;
  for (const clause of clauses) {
    const cls = classifyStep(clause);
    if (!cls) continue;
    if (cls.capability && BROWSER_USE_CAPABILITIES.has(cls.capability)) {
      browser++;
      if (BROWSER_INTERACTION_CAPABILITIES.has(cls.capability)) interactive++;
    } else if (cls.toolName !== 'chat.report') {
      return false;
    }
  }
  return browser >= 2 && interactive >= 1;
}

/** Capabilities the Phase 9 filesystem/application layer can execute. */
export const SYSTEM_USE_CAPABILITIES = new Set([
  'filesystem.list', 'filesystem.search', 'filesystem.inspect', 'filesystem.read', 'filesystem.create',
  'filesystem.rename', 'filesystem.copy', 'filesystem.move', 'filesystem.delete', 'filesystem.open_file',
  'filesystem.find_open', 'application.find', 'application.launch', 'application.status',
  'application.close', 'application.focus',
]);

/**
 * Filesystem/application intent phrases (Phase 9). Explicit verbs only —
 * ordinary chat is never hijacked. 'open X' app launching stays on the
 * Phase 1 app-intent detector.
 */
export function classifySystemIntent(clause: string): StepClassification | null {
  const text = clause.trim();
  if (!text) return null;

  let m: RegExpMatchArray | null;

  // Compound: find X and open it (direct FS APIs — not computer.use).
  if ((m = text.match(/^find\s+(?:the\s+)?(.+?)\s+and\s+open\s+it$/i))) {
    return {
      toolName: 'filesystem.find_open',
      capability: 'filesystem.find_open',
      description: `Find "${m[1].trim()}" on disk and open it`,
      input: { root: '', query: m[1].trim() },
    };
  }

  if ((m = text.match(/^(?:create|make)\s+(?:a\s+|an\s+|the\s+)?(file|folder|directory)(?:\s+(?:named|called)\s*"?([^"]+?)"?)?(?:\s+in\s+(?:the\s+|my\s+)?(.+))?$/i))) {
    const kindWord = m[1].toLowerCase();
    const type = kindWord === 'file' ? 'file' : 'dir';
    const name = (m[2] ?? (type === 'file' ? 'new-file.txt' : 'new-folder')).trim();
    const location = (m[3] ?? '').trim().replace(/[\\/]+$/, '');
    const pathValue = location
      ? `${location}\\${name}`
      : type === 'file' && !/[\\/]/.test(name)
        ? `${KRISHA_NOTES_DIR}\\${name}`
        : name;
    return {
      toolName: 'filesystem.create',
      capability: 'filesystem.create',
      description: `Create ${type === 'file' ? 'file' : 'directory'} "${name}"${location ? ` in ${location}` : ''}`,
      input: { path: pathValue, type },
    };
  }

  // "Write the file X with content Y" — the existing filesystem.create tool
  // supports content, so this natural phrasing maps to it instead of falling
  // to an honest "not executable yet" note. Conservative: explicit 'write'
  // verb, a path-ish target (same guard as read/delete), and an explicit
  // 'with content' clause — ordinary chat is never hijacked.
  if ((m = text.match(/^write\s+(?:the\s+)?(?:file\s+)?(.+?)\s+with\s+content\s+(.+)$/i))) {
    const target = m[1].trim();
    if (!/\.\w{1,5}$/.test(target) && !/[\\/]/.test(target)) return null;
    const content = m[2].trim().replace(/^["']+|["']+$/g, '');
    return {
      toolName: 'filesystem.create',
      capability: 'filesystem.create',
      description: `Write ${content.length} characters to "${target}"`,
      input: { path: target, type: 'file', content },
    };
  }

  if ((m = text.match(/^delete\s+(?:the\s+)?(?:file|folder|directory)?\s*:?\s*(.+)$/i))) {
    const target = m[1].trim();
    if (!/[\\/]/.test(target) && !/\.\w{1,5}$/i.test(target)) return null; // require a path-ish target
    return { toolName: 'filesystem.delete', capability: 'filesystem.delete', description: `Delete "${target}"`, input: { path: target } };
  }

  if ((m = text.match(/^rename\s+(.+?)\s+to\s+(.+)$/i))) {
    return { toolName: 'filesystem.rename', capability: 'filesystem.rename', description: `Rename "${m[1].trim()}" to "${m[2].trim()}"`, input: { path: m[1].trim(), newName: m[2].trim() } };
  }

  if ((m = text.match(/^(copy|move)\s+(.+?)\s+to\s+(.+)$/i)) && !/\b(cursor|mouse)\b/i.test(text)) {
    const kind = m[1].toLowerCase();
    return {
      toolName: kind === 'copy' ? 'filesystem.copy' : 'filesystem.move',
      capability: kind === 'copy' ? 'filesystem.copy' : 'filesystem.move',
      description: `${kind === 'copy' ? 'Copy' : 'Move'} "${m[2].trim()}" to "${m[3].trim()}"`,
      input: { from: m[2].trim(), to: m[3].trim() },
    };
  }

  if ((m = text.match(/^list\s+(?:the\s+)?(?:files\s+(?:in|of)\s+|contents\s+of\s+)?(?:folder\s+|directory\s+)?(.+)$/i))) {
    return { toolName: 'filesystem.list', capability: 'filesystem.list', description: `List "${m[1].trim()}"`, input: { path: m[1].trim() } };
  }

  if ((m = text.match(/^search\s+(?:the\s+)?(?:filesystem|disk|computer)\s+for\s+(.+)$/i))) {
    return { toolName: 'filesystem.search', capability: 'filesystem.search', description: `Search the filesystem for "${m[1].trim()}"`, input: { root: '', query: m[1].trim() } };
  }

  if ((m = text.match(/^read\s+(?:the\s+)?(?:file\s+)?(.+)$/i))) {
    const target = m[1].trim();
    if (!/\.\w{1,5}$/.test(target) && !/[\\/]/.test(target)) return null;
    return { toolName: 'filesystem.read', capability: 'filesystem.read', description: `Read "${target}"`, input: { path: target } };
  }

  if ((m = text.match(/^open\s+(?:the\s+)?(?:file\s+)?(?:at\s+)?((?:[a-zA-Z]:)?[\\/].+)$/i))) {
    return { toolName: 'filesystem.open_file', capability: 'filesystem.open_file', description: `Open "${m[1].trim()}" with its associated application`, input: { path: m[1].trim() } };
  }

  if ((m = text.match(/^is\s+(.+?)\s+running\??$/i))) {
    return { toolName: 'application.status', capability: 'application.status', description: `Check whether "${m[1].trim()}" is running`, input: { name: m[1].trim() } };
  }
  if ((m = text.match(/^close\s+(?:the\s+)?(.+?)(?:\s+app(?:lication)?)?$/i)) && !/\bpage\b|\btab\b/i.test(text)) {
    return { toolName: 'application.close', capability: 'application.close', description: `Close "${m[1].trim()}"`, input: { name: m[1].trim() } };
  }
  if ((m = text.match(/^focus\s+(?:the\s+)?(.+?)(?:\s+(?:app|window))?(?:lication)?$/i)) && /\bapp\b|\bwindow\b|\bnotepad\b|\bchrome\b/i.test(text)) {
    return { toolName: 'application.focus', capability: 'application.focus', description: `Focus "${m[1].trim()}"`, input: { name: m[1].trim() } };
  }
  return null;
}

export function isSystemIntent(text: string): boolean {
  return classifySystemIntent(text) !== null;
}

/**
 * Reminder & alarm intents (Reminders & Alarms).
 *
 * The classifier decides only THAT a clause is a reminder request and hands
 * the user's own words to the deterministic server-side parser. It never
 * resolves a time itself — deciding when an alarm rings is exactly the job a
 * language model must not do.
 */
export function classifyReminderIntent(text: string): StepClassification | null {
  const clean = text.trim();
  if (!clean) return null;
  if (!looksLikeReminderRequest(clean)) return null;

  const lower = clean.toLowerCase();

  if (/\b(?:cancel|delete|remove|drop|clear|get\s+rid\s+of)\b/.test(lower)) {
    return {
      toolName: 'reminder.cancel',
      capability: 'reminder.cancel',
      description: `Cancel the reminder: "${clean.slice(0, 60)}"`,
      input: { text: clean },
    };
  }
  if (/\b(?:mark|complete|finish|done|check\s+off|tick\s+off)\b/.test(lower)) {
    return {
      toolName: 'reminder.complete',
      capability: 'reminder.complete',
      description: `Mark the reminder as done: "${clean.slice(0, 60)}"`,
      input: { text: clean },
    };
  }
  if (/\b(?:reschedule|postpone|push\s+back|bring\s+forward|change|move|shift|delay)\b/.test(lower)) {
    return {
      toolName: 'reminder.update',
      capability: 'reminder.update',
      description: `Reschedule the reminder: "${clean.slice(0, 60)}"`,
      input: { text: clean },
    };
  }
  if (/^(?:please\s+)?(?:list|show|display|what|which)\b/.test(lower)) {
    return {
      toolName: 'reminder.list',
      capability: 'reminder.list',
      description: 'List the scheduled reminders',
      input: {},
    };
  }
  return {
    toolName: 'reminder.create',
    capability: 'reminder.create',
    description: `Schedule the reminder: "${clean.slice(0, 60)}"`,
    input: { text: clean },
  };
}

export function isReminderIntent(text: string): boolean {
  return classifyReminderIntent(text) !== null;
}

export interface StepClassification {
  toolName: string;
  /** Capability tag; the registry/selector resolves the concrete tool (Phase 3). */
  capability?: string;
  description: string;
  input: Record<string, unknown>;
}

/** Read the recorded briefing for an explicitly named project root. */
export function classifyProjectBriefing(text: string): StepClassification | null {
  const match = text.trim().match(/^(?:please\s+)?(?:show\s+(?:me\s+)?(?:the\s+)?|give\s+me\s+(?:the\s+)?|)project\s+briefing\s+for\s+(.+)$/i);
  if (!match) return null;
  const root = match[1].trim().replace(/^["']|["']$/g, '');
  if (!root || root.length > 500) return null;
  return {
    toolName: 'project.status',
    capability: 'project.status',
    description: 'Read the recorded project briefing',
    input: { root },
  };
}

/** True when the request should be handled by the Agent Core instead of the single-shot chat flow. */
export function isMultiStepRequest(text: string): boolean {
  const clean = text.trim();
  if (clean.length < 8) return false;
  if (classifyProjectBriefing(clean)) return true;

  // A COMPOUND SCREEN TASK ("open Calculator and do 1+1") is one clause to the
  // splitter, but it is still a multi-step task: it must reach the Agent Core
  // so the computer-use goal runner can drive it to a VERIFIED result instead
  // of a single click/type that merely reports success.
  if (matchScreenGoal(clean)) return true;

  if (
    extractTextFileCreationRequest(clean) ||
    extractWhatsAppFileRequest(clean) ||
    extractWhatsAppExistingFileRequest(clean)
  ) return true;

  // A TOPIC NOTE request ("write a note on typhoid in notepad") is planned as a
  // multi-step task (draft, save, open, report) even when it has one clause.
  // Without this it falls through to inline chat, which can only claim success.
  if (extractTopicNoteRequest(clean)) return true;

  const clauses = splitIntoClauses(clean);
  if (clauses.length < 2) return false;

  // Pure questions about sequences are chat, not tasks ("what did you do then?").
  if (/\?\s*$/.test(clean) && !IMPERATIVE_VERBS_RE.test(clauses[0])) {
    return false;
  }

  return IMPERATIVE_VERBS_RE.test(clauses[0]);
}

export function splitIntoClauses(text: string): string[] {
  return text
    .split(SEQUENCE_RE)
    .map((c) => c.trim().replace(/^[\s,]+|[\s,.:;]+$/g, ''))
    .filter((c) => c.length > 1);
}

export function extractGoal(text: string): AgentGoal {
  const clean = text.trim();
  const description = clean
    .replace(/^(?:hey|hi|hello|ok|okay|krisha)[,\s]+/i, '')
    .replace(/^(?:can\s+you|could\s+you|would\s+you|please)\s+/i, '')
    .trim();
  return {
    description: description || clean,
    rawInput: clean,
    kind: 'command',
  };
}

/**
 * Screen-intent classification (Phase 4). Requires an explicit screen/display
 * word so ordinary chat is never hijacked.
 */
export function classifyScreenIntent(text: string): StepClassification | null {
  const clean = text.trim();
  if (!/\b(screen|display|monitor|window|desktop)\b/i.test(clean) && !/\b(read|see|look at)\s+(?:user's|the|my)?\s*(?:screen|display|monitor)\b/i.test(clean)) return null;

  if (/what\s+changed?|did\s+the\s+screen\s+change|any\s+changes?\s+on/i.test(clean)) {
    return {
      toolName: 'screen.detect_changes',
      capability: 'screen.detect_changes',
      description: 'Detect what changed on the screen',
      input: {},
    };
  }
  if (/\bcompare\b/i.test(clean)) {
    return {
      toolName: 'screen.compare',
      capability: 'screen.compare',
      description: 'Compare recent screen observations',
      input: {},
    };
  }
  if (
    /what(?:'s| is| am i)|\bread\b|\bsee\b|\bcheck\b|look\s+at|describe|analyze|inspect|observe|wrong|error|dialog|popup|notification|visible|do\s+you\s+see|is\s+there|tell\s+me|show\s+me|view|watch|vision/i.test(clean) ||
    /\b(read|see|look at|view)\s+(?:user's|the|my)?\s*screen\b/i.test(clean)
  ) {
    return {
      toolName: 'screen.observe',
      capability: 'screen.observe',
      description: 'Observe and visually read the user screen with Gemini vision',
      input: { question: clean },
    };
  }
  return null;
}

export function isScreenIntent(text: string): boolean {
  return classifyScreenIntent(text) !== null;
}

/**
 * Mouse-control intent classification (Phase 5). Conservative: the clause must
 * START with an explicit mouse verb so ordinary chat is never hijacked.
 */
export function classifyMouseIntent(text: string): StepClassification | null {
  const clean = text.trim();
  if (!clean) return null;

  let m: RegExpMatchArray | null;

  if ((m = clean.match(/^double[-\s]?click\s+(?:on\s+|the\s+)?(.+)$/i))) {
    return {
      toolName: 'computer.double_click',
      capability: 'computer.double_click',
      description: `Double-click "${m[1].trim().slice(0, 50)}"`,
      input: { target: { text: m[1].trim() } },
    };
  }
  if ((m = clean.match(/^right[-\s]?click\s+(?:on\s+|the\s+)?(.+)$/i))) {
    return {
      toolName: 'computer.right_click',
      capability: 'computer.right_click',
      description: `Right-click "${m[1].trim().slice(0, 50)}"`,
      input: { target: { text: m[1].trim() } },
    };
  }
  if ((m = clean.match(/^click\s+(?:on\s+|the\s+)?(.+)$/i))) {
    return {
      toolName: 'computer.click',
      capability: 'computer.click',
      description: `Click "${m[1].trim().slice(0, 50)}"`,
      input: { target: { text: m[1].trim() } },
    };
  }
  if ((m = clean.match(/^move\s+(?:the\s+)?(?:mouse|cursor)\s+to\s+(.+)$/i))) {
    const coordMatch = m[1].match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
    const input = coordMatch
      ? { coordinates: { x: parseFloat(coordMatch[1]), y: parseFloat(coordMatch[2]) } }
      : { target: { text: m[1].trim() } };
    return {
      toolName: 'computer.move_cursor',
      capability: 'computer.move_cursor',
      description: `Move the cursor to ${m[1].trim().slice(0, 40)}`,
      input,
    };
  }
  if ((m = clean.match(/^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d+))?(?:\s+(?:times|clicks|notches))?/i))) {
    const amount = m[2] ? parseInt(m[2], 10) : undefined;
    return {
      toolName: 'computer.scroll',
      capability: 'computer.scroll',
      description: `Scroll ${m[1].toLowerCase()}${amount ? ` ${amount}` : ''}`,
      input: { direction: m[1].toLowerCase() as 'up' | 'down', amount },
    };
  }
  if ((m = clean.match(/^drag\s+(.+?)\s+to\s+(.+)$/i))) {
    return {
      toolName: 'computer.drag',
      capability: 'computer.drag',
      description: `Drag "${m[1].trim().slice(0, 40)}" to "${m[2].trim().slice(0, 40)}"`,
      input: { from: { text: m[1].trim() }, to: { text: m[2].trim() } },
    };
  }
  return null;
}

export function isMouseIntent(text: string): boolean {
  return classifyMouseIntent(text) !== null;
}

/**
 * Keyboard intent classification (Phase 6). Requires an explicit keyboard
 * verb AND a valid key/combination (or quoted text for typing) so ordinary
 * chat ("copy this file") is never hijacked.
 */
export function classifyKeyboardIntent(text: string): StepClassification | null {
  const clean = text.trim();
  if (!clean) return null;

  let m: RegExpMatchArray | null;

  // Typing: quoted text, or plain text with an optional "into <target>" part.
  if ((m = clean.match(/^type\s+(?:"([^"]{1,500})"|'([^']{1,500})'|(.+))$/i))) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw) return null;
    const intoMatch = !m[1] && !m[2] ? raw.match(/^(.+?)\s+into\s+(?:the\s+|my\s+|this\s+|that\s+)?(.+)$/i) : null;
    if (intoMatch) {
      const typeText = intoMatch[1].trim().replace(/^["']|["']$/g, '');
      if (!typeText) return null;
      return {
        toolName: 'computer.click',
        capability: 'computer.click',
        description: `Click the "${intoMatch[2].trim().slice(0, 40)}" field to focus it`,
        input: { target: { text: intoMatch[2].trim() } },
      };
    }
    return {
      toolName: 'computer.type',
      capability: 'keyboard.type',
      description: `Type ${raw.length > 24 ? `${raw.length} characters` : `"${raw}"`}`,
      input: { text: raw },
    };
  }

  if ((m = clean.match(/^press\s+(?:the\s+)?(.+)$/i)) || (m = clean.match(/^hotkey\s+(.+)$/i))) {
    const combo = m[1].trim().toLowerCase().replace(/[.!]+$/, '');
    const parts = combo.split(/\s*\+\s*|\s+/).filter(Boolean);
    if (parts.length < 1 || parts.length > 5) return null;
    const mods = parts.slice(0, -1);
    const key = parts[parts.length - 1];
    if (!isKnownKey(key)) return null;
    for (const mod of mods) {
      if (!isKnownModifier(mod)) return null;
    }
    if (mods.length === 0) {
      return {
        toolName: 'computer.press_key',
        capability: 'keyboard.press_key',
        description: `Press ${key}`,
        input: { key },
      };
    }
    return {
      toolName: 'computer.hotkey',
      capability: 'keyboard.hotkey',
      description: `Press ${mods.join('+')}+${key}`,
      input: { modifiers: mods, key },
    };
  }

  if (/^copy$/i.test(clean)) {
    return { toolName: 'computer.copy', capability: 'keyboard.copy', description: 'Copy the current selection (Ctrl+C)', input: {} };
  }
  if (/^paste$/i.test(clean)) {
    return { toolName: 'computer.paste', capability: 'keyboard.paste', description: 'Paste from the clipboard (Ctrl+V)', input: {} };
  }
  if (/^select\s+all$/i.test(clean)) {
    return { toolName: 'computer.select_all', capability: 'keyboard.select_all', description: 'Select all content (Ctrl+A)', input: {} };
  }
  return null;
}

export function isKeyboardIntent(text: string): boolean {
  return classifyKeyboardIntent(text) !== null;
}

/**
 * Research intent classification (Deep Research capability — outside the
 * numbered roadmap). Conservative:
 * explicit research verbs only, so ordinary chat is never hijacked. "Compare"
 * additionally requires an explicit comparative structure (X and/vs Y).
 * File-like targets stay on the filesystem detectors.
 */
const FILE_TARGET_RE = /\.(?:pdf|docx?|xlsx?|pptx?|txt|csv|jpe?g|png|gif|zip|rar|mp3|mp4|exe|md)\b/i;

export function classifyResearchIntent(clause: string): StepClassification | null {
  const text = clause.trim();
  if (!text || text.length < 10) return null;
  if (FILE_TARGET_RE.test(text)) return null;

  const researchVerb =
    /^(?:research|investigate|dig\s+into|look\s+into|find\s+out|do\s+(?:some\s+)?research|gather\s+(?:some\s+)?(?:info|information)|study\s+up\s+on|compare)\b/i;
  if (!researchVerb.test(text)) return null;

  if (/^(?:compare)\b/i.test(text) && !/\b(?:vs\.?|versus|and|with)\b/i.test(text)) return null;

  return {
    toolName: 'research.run',
    capability: 'research.run',
    description: `Research: ${text.length > 80 ? `${text.slice(0, 77)}...` : text}`,
    input: { goal: text },
  };
}

export function isResearchIntent(text: string): boolean {
  return classifyResearchIntent(text) !== null;
}

/**
 * True when a request should run as ONE deep-research task: the first clause
 * carries an explicit research phrase and the remaining clauses are only
 * reporting ("...and tell me what you find"). Mixed requests fall through to
 * per-clause planning, where the research clause still becomes research.run.
 */
export function isResearchRequest(text: string): boolean {
  const clauses = splitIntoClauses(text);
  if (clauses.length === 0) return false;
  if (!classifyResearchIntent(clauses[0])) return false;
  return clauses.slice(1).every((clause) => REPORT_CLAUSE_RE.test(clause));
}

/**
 * Office intents (spreadsheet + presentation). Conservative: the clause must
 * START with an explicit office verb ("create/make/read a spreadsheet/excel/
 * presentation/pptx…"), so ordinary chat and file searches are never hijacked.
 *
 * Two creation paths, honestly distinct:
 *  - about X     → *.generate tools: the server drafts content with one
 *                  bounded text-only model call (online content acquisition)
 *                  and writes the local file;
 *  - named/with… → *.create / *.edit tools: deterministic, no model call.
 * Bare file names resolve to the user's Documents folder server-side.
 */

/** "5.5" → number, "true"/"false" → boolean, else string — typed cells. */
function coerceOfficeCell(raw: string): string | number | boolean | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
  return t.replace(/^["']|["']$/g, '');
}

function slugifyFileName(topic: string, ext: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${slug || 'krisha-file'}${ext}`;
}

/** Pull an explicitly named office file off the front of a create request. */
function extractNamedOfficeFile(rest: string): { fileName: string; remainder: string } | null {
  const match = rest.match(/^(?:named|called)\s+(?:"([^"]{1,100})"|'([^']{1,100})'|(.+?))(?=\s+(?:with|having|about|on|of|covering)\b|$)\s*(.*)$/i);
  const rawName = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  if (!rawName) return null;
  return { fileName: rawName, remainder: (match?.[4] ?? '').trim() };
}

/** Office writers produce modern .xlsx/.pptx files and never overwrite by default. */
function officeFileName(raw: string, extension: '.xlsx' | '.pptx', fallback: string): string {
  const leaf = (raw || fallback)
    .trim()
    .split(/[\\/]/)
    .pop()!
    .replace(/[<>:"|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .slice(0, 100) || fallback;
  const withoutOfficeExtension = leaf.replace(/\.(?:xlsx?|pptx?)$/i, '');
  return `${withoutOfficeExtension || fallback.replace(/\.(?:xlsx|pptx)$/i, '')}${extension}`;
}

export function classifySpreadsheetIntent(clause: string): StepClassification | null {
  const clean = clause.trim();
  if (!clean) return null;

  let m: RegExpMatchArray | null;

  // Edit: "add a row to budget.xlsx: milk, 5.5" / "add rows to budget.xlsx: a,b | c,d"
  if ((m = clean.match(/^add\s+(?:an?\s+)?rows?\s+to\s+(?:"([^"]+)"|([\w\-.]+\.(?:xlsx|xls)))(?::\s*(.+))?$/i))) {
    const path = (m[1] ?? m[2] ?? '').trim();
    const data = (m[3] ?? '').trim();
    if (!path || !data) return null;
    const rows = data
      .split(/\s*\|\s*/)
      .map((line) => line.split(',').map(coerceOfficeCell))
      .filter((r) => r.some((c) => c !== null && c !== ''));
    if (rows.length === 0) return null;
    return {
      toolName: 'spreadsheet.edit',
      capability: 'spreadsheet.edit',
      description: `Append ${rows.length} row${rows.length > 1 ? 's' : ''} to ${path}`,
      input: { path, ops: rows.map((r) => ({ type: 'append_rows', rows: [r] })) },
    };
  }

  // Read: "read/show the spreadsheet budget.xlsx" or a bare xlsx path.
  // ("open X.xlsx" intentionally stays with the filesystem layer — that opens
  // the workbook in Excel rather than reading its data into chat.)
  if ((m = clean.match(/^(?:read|show)\s+(?:the\s+|my\s+)?(?:excel|spreadsheet|xlsx\s+file)\s+(?:"([^"]+)"|([\w\-.]+\.(?:xlsx|xls)))$/i)) ||
      (m = clean.match(/^read\s+(?:"([^"]+)"|([\w\-.]+\.(?:xlsx|xls)))$/i))) {
    const path = (m[1] ?? m[2] ?? '').trim();
    if (!path) return null;
    return {
      toolName: 'spreadsheet.read',
      capability: 'spreadsheet.read',
      description: `Read the spreadsheet ${path}`,
      input: { path },
    };
  }

  const createMatch = clean.match(/^(?:create|make|build|new|generate)\s+(?:an?\s+|the\s+)?(?:excel|spreadsheet|xlsx)(?:\s+file)?\s*(.*)$/i);
  if (createMatch) {
    const rest = (createMatch[1] ?? '').trim();
    const named = extractNamedOfficeFile(rest);
    const remainder = named?.remainder ?? rest;
    const pathName = named ? officeFileName(named.fileName, '.xlsx', 'krisha-sheet.xlsx') : '';
    // "about X" / "of X" → content generation (online research + local file).
    const aboutMatch = remainder.match(/^(?:about|on the topic of|with data (?:about|on)|of)\s+(.+)$/i);
    if (aboutMatch) {
      const topic = aboutMatch[1].trim();
      if (topic) {
        return {
          toolName: 'spreadsheet.generate',
          capability: 'spreadsheet.generate',
          description: `Create a spreadsheet about "${topic.slice(0, 50)}"`,
          input: { path: pathName || slugifyFileName(topic, '.xlsx'), topic },
        };
      }
    }

    // A plain workbook name may precede the optional header definition.
    const plainPath = !named ? remainder.match(/^([\w .-]+\.(?:xlsx?|xls))(?=\s|$)\s*(.*)$/i) : null;
    const effectiveRemainder = plainPath ? plainPath[2].trim() : remainder;
    const effectivePath = pathName || (plainPath ? officeFileName(plainPath[1], '.xlsx', 'krisha-sheet.xlsx') : '');
    // "with columns A, B, C" → deterministic create with a header row.
    const columnsMatch = effectiveRemainder.match(/^with(?:\s+the)?\s+columns?\s+(.+)$/i);
    if (!effectiveRemainder || columnsMatch) {
      const columns = columnsMatch?.[1]
        ? columnsMatch[1].split(',').map((c) => c.trim()).filter(Boolean)
        : [];
      const path = effectivePath || officeFileName('', '.xlsx', 'krisha-sheet.xlsx');
      return {
        toolName: 'spreadsheet.create',
        capability: 'spreadsheet.create',
        description: columns.length > 0
          ? `Create the spreadsheet ${path} with columns: ${columns.join(', ')}`
          : `Create the empty spreadsheet ${path}`,
        input: {
          path,
          sheets: [{ name: 'Data', rows: columns.length > 0 ? [columns] : [[]] }],
        },
      };
    }
  }
  return null;
}

export function isSpreadsheetIntent(text: string): boolean {
  return classifySpreadsheetIntent(text) !== null;
}

export function classifyPresentationIntent(clause: string): StepClassification | null {
  const clean = clause.trim();
  if (!clean) return null;

  let m: RegExpMatchArray | null;
  const createMatch = clean.match(/^(?:create|make|build|new|generate)\s+(?:an?\s+|the\s+)?(?:presentation|pptx|ppt|powerpoint(?:\s+presentation)?|slide\s+deck|deck)(?:\s+file)?\s*(.*)$/i);
  if (!createMatch) return null;
  const rest = (createMatch[1] ?? '').trim();
  const named = extractNamedOfficeFile(rest);
  const remainder = named?.remainder ?? rest;
  const pathName = named ? officeFileName(named.fileName, '.pptx', 'krisha-deck.pptx') : '';

  // Allow "create presentation deck.pptx ..." in addition to "named deck".
  const plainPath = !named ? remainder.match(/^([\w .-]+\.(?:pptx?))(?=\s|$)\s*(.*)$/i) : null;
  const effectiveRemainder = plainPath ? plainPath[2].trim() : remainder;
  const effectivePath = pathName || (plainPath ? officeFileName(plainPath[1], '.pptx', 'krisha-deck.pptx') : '');

  // Explicit slide titles: "… with slides: Intro; Data; Conclusion"
  const slidesMatch = effectiveRemainder.match(/^with\s+slides?\s*[:：]\s*(.+)$/i);
  if (slidesMatch && slidesMatch[1]) {
    const path = effectivePath || officeFileName('', '.pptx', 'krisha-deck.pptx');
    const titles = slidesMatch[1]
      .split(/\s*[;]\s*|\s+then\s+/i)
      .map((t) => t.trim())
      .filter(Boolean);
    if (titles.length > 0) {
      return {
        toolName: 'presentation.create',
        capability: 'presentation.create',
        description: `Create the presentation ${path || 'krisha-deck.pptx'} with ${titles.length} slide(s)`,
        input: {
          path,
          title: titles[0],
          slides: titles.map((t) => ({ title: t, bullets: [] })),
        },
      };
    }
  }

  // "about X" → content generation. Optional slide count: "with 8 slides about X"
  const aboutMatch = effectiveRemainder.match(/^(?:(?:with|having)\s+(\d{1,2})\s+slides?\s+)?(?:about|on|on the topic of|covering)\s+(.+)$/i);
  if (aboutMatch && aboutMatch[2]) {
    const trailingSlideCount = aboutMatch[2].match(/^(.*?)\s+(?:with|having)\s+(\d{1,2})\s+slides?$/i);
    const slideCount = aboutMatch[1]
      ? parseInt(aboutMatch[1], 10)
      : trailingSlideCount
        ? parseInt(trailingSlideCount[2], 10)
        : undefined;
    const topic = (trailingSlideCount?.[1] ?? aboutMatch[2]).trim();
    return {
      toolName: 'presentation.generate',
      capability: 'presentation.generate',
      description: `Create a presentation about "${topic.slice(0, 50)}"${slideCount ? ` (${slideCount} slides)` : ''}`,
      input: { path: effectivePath || slugifyFileName(topic, '.pptx'), topic, ...(slideCount ? { slides: slideCount } : {}) },
    };
  }

  // A blank PowerPoint still needs a slide before it can be opened as a valid
  // presentation. Give it a simple title slide, with names preserved.
  if (!effectiveRemainder) {
    const path = effectivePath || officeFileName('', '.pptx', 'krisha-deck.pptx');
    const title = named ? path.replace(/\.pptx$/i, '') : 'Title';
    return {
      toolName: 'presentation.create',
      capability: 'presentation.create',
      description: `Create an empty presentation file ${path}`,
      input: { path, title, slides: [{ title }] },
    };
  }
  return null;
}

export function isPresentationIntent(text: string): boolean {
  return classifyPresentationIntent(text) !== null;
}

/**
 * Code-review intent (bug hunting in code files). Conservative: the clause
 * must contain an explicit bug/review verb ("find bugs in X", "review X for
 * bugs", "check my code"), so ordinary chat and file searches are never
 * hijacked. The target may be a file or folder; optional focus after "for".
 */
export function classifyCodeReviewIntent(clause: string): StepClassification | null {
  const text = clause.trim();
  if (!text) return null;

  let m: RegExpMatchArray | null;

  // "find bugs in server.ts" / "check src/agent for bugs" / "look for bugs in my code"
  if ((m = text.match(/^(?:find|look\s+for|hunt(?:\s+for)?|check)\s+(?:the\s+)?(?:bugs?|issues?|problems?|errors?)\s+(?:in|on|at|under)\s+(.+)$/i))) {
    const target = m[1].trim().replace(/[.?!]+$/, '');
    if (!target) return null;
    return {
      toolName: 'code.review',
      capability: 'code.review',
      description: `Find bugs in ${target.slice(0, 60)}`,
      input: { path: target },
    };
  }

  // "review server.ts" / "review src/agent for bugs" / "review the code in X for security bugs"
  if ((m = text.match(/^review\s+(?:the\s+|my\s+)?(?:code\s+(?:in|of)\s+)?(.+?)(?:\s+for\s+((?:bugs?|issues?|problems?|errors?|security|crashes?|memory).*))?$/i))) {
    const target = m[1].trim().replace(/^["']|["']$/g, '').replace(/[.?!]+$/, '');
    if (!target) return null;
    // "review the situation" is ordinary chat, not a code review — require a
    // code-ish target: a known extension, a path separator, or a code word.
    const codeish = /\.[a-z0-9]{1,5}$/i.test(target) || /[\\/]/.test(target) || /\b(code|app|project|src|lib|server|client|api|module|component|service)\b/i.test(target);
    if (!codeish) return null;
    const focus = m[2] ? m[2].trim() : undefined;
    return {
      toolName: 'code.review',
      capability: 'code.review',
      description: `Review ${target.slice(0, 60)}${focus ? ` (focus: ${focus.slice(0, 40)})` : ' for bugs'}`,
      input: { path: target, ...(focus ? { focus } : {}) },
    };
  }

  // "what bugs are in X" / "are there any bugs in X"
  if ((m = text.match(/^(?:what|which)\s+bugs?\s+(?:are\s+)?(?:there\s+)?in\s+(.+)$/i)) || (m = text.match(/^are\s+there\s+any\s+(?:bugs?|issues?)\s+in\s+(.+)$/i))) {
    const target = m[1].trim().replace(/[.?!]+$/, '');
    if (!target) return null;
    return {
      toolName: 'code.review',
      capability: 'code.review',
      description: `Find bugs in ${target.slice(0, 60)}`,
      input: { path: target },
    };
  }

  // "debug server.ts" / "debug my code"
  if ((m = text.match(/^debug\s+(?:the\s+|my\s+)?(.+)$/i))) {
    const target = m[1].trim().replace(/[.?!]+$/, '');
    const codeish = /\.[a-z0-9]{1,5}$/i.test(target) || /[\\/]/.test(target) || /\b(code|app|project|src|lib|server|client|api|module|component|service)\b/i.test(target);
    if (!target || !codeish) return null;
    return {
      toolName: 'code.review',
      capability: 'code.review',
      description: `Debug ${target.slice(0, 60)} — scan for bugs`,
      input: { path: target },
    };
  }

  return null;
}

export function isCodeReviewIntent(text: string): boolean {
  return classifyCodeReviewIntent(text) !== null;
}

/**
 * Computer-achievement intent (goal runner) — a SCREEN TASK that must run
 * closed-loop until it is verified: opening/using a desktop app together with
 * an on-screen action ("open Calculator and do 1+1", "open Notepad and type
 * hello"), or arithmetic in Calculator ("calculate 12*7 in calculator").
 *
 * Conservative: a bare "open <app>" stays on the existing application-launch
 * path, and a reporting-only tail ("... and tell me the result") is not an
 * action. These requests become ONE `computer.achieve` step so a successful
 * single click/type can never be reported as the completed task.
 */
const SCREEN_TASK_ACTION_RE =
  /\b(?:type|enter|click|double[-\s]?click|right[-\s]?click|press|scroll|drag|move|fill|select|copy|paste|save|close|minimi[sz]e|switch|focus|calculate|compute|solve|evaluate|work\s+out|add|subtract|multiply|divide|do|send|message|attach|upload|share)\b/i;
const NEGATED_SCREEN_ACTION_RE =
  /\b(?:do\s+not|don't|never|avoid|without)\s+(?:[\w'-]+\s+){0,2}(?:type|enter|click|double[-\s]?click|right[-\s]?click|press|scroll|drag|move|fill|select|copy|paste|save|close|minimi[sz]e|switch|focus|calculate|compute|solve|evaluate|work\s+out|add|subtract|multiply|divide|do|send|message|attach|upload|share)\b[^.!?;\n]*(?:[.!?;]|$)/gi;

function hasPositiveScreenAction(text: string): boolean {
  return SCREEN_TASK_ACTION_RE.test(text.replace(NEGATED_SCREEN_ACTION_RE, ' '));
}
const OPEN_AND_ACT_RE =
  /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:open|launch|start|run)\s+(?:the\s+)?(?:app\s+)?([a-z0-9][a-z0-9 .+_-]{0,40}?)(?:\s+app|\s+application)?\s*(?:,|and(?:\s+then)?|then)\s+(.+)$/i;
const CALC_ON_SCREEN_RE =
  /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:do|calculate|compute|solve|evaluate|work\s+out)\s+(.+?)\s+(?:in|on|using|with|via)\s+(?:the\s+)?calc(?:ulator)?(?:\s+app)?[.?!]*$/i;
const REPORT_ONLY_RE = /^(?:tell|report|summari[sz]e|let\s+me\s+know|show\s+me\s+the\s+result)\b/i;

export function classifyComputerAchieveIntent(clause: string): StepClassification | null {
  // A vocative ("krisha, please open calculator and do 1+1") is addressed TO
  // Krisha, not part of the request: strip it, so the request is recognised
  // and the goal handed to the goal runner is the request itself.
  const text = stripVocativePrefix(clause);
  if (!text) return null;

  // A browser-specific action has its own DOM-aware path. Preserve it when
  // the request explicitly names a page, tab, or browser; desktop control is
  // for controls on the live screen outside that browser-specific route.
  if (/\b(?:page|tab|browser)\b/i.test(text) && classifyBrowserPhrase(text)) return null;

  const openAct = OPEN_AND_ACT_RE.exec(text);
  if (openAct) {
    const actionPart = (openAct[2] ?? '').trim();
    if (actionPart && !REPORT_ONLY_RE.test(actionPart)) {
      const looksLikeScreenAction = hasPositiveScreenAction(actionPart) || /\d\s*[-+*/]\s*\d/.test(actionPart);
      if (looksLikeScreenAction) {
        return {
          toolName: 'computer.achieve',
          capability: 'computer.achieve',
          description: `Achieve on screen: ${text.slice(0, 80)}`,
          input: { goal: text },
        };
      }
    }
  }

  if (CALC_ON_SCREEN_RE.test(text) && /\d/.test(text)) {
    return {
      toolName: 'computer.achieve',
      capability: 'computer.achieve',
      description: `Calculate on screen: ${text.slice(0, 80)}`,
      input: { goal: text },
    };
  }

  // Route an explicitly targeted UI action through the same closed-loop
  // runner as larger desktop tasks. A primitive click only confirms that an
  // input was dispatched; this path re-observes the screen and checks the
  // requested result before Krisha reports success.
  const mouseAction = classifyMouseIntent(text);
  if (
    mouseAction &&
    ['computer.click', 'computer.double_click', 'computer.right_click'].includes(mouseAction.toolName)
  ) {
    return {
      toolName: 'computer.achieve',
      capability: 'computer.achieve',
      description: `Verify the screen action: ${text.slice(0, 80)}`,
      input: { goal: text },
    };
  }

  // Typing into a named control is a multi-action screen task: locate and
  // focus the field, enter the text, then check that it landed there.
  if (/^type\s+(?:"[^"\n]{1,500}"|'[^'\n]{1,500}'|.{1,500}?)\s+into\s+(?:the\s+|my\s+|this\s+|that\s+)?(?:.{1,100})$/i.test(text)) {
    return {
      toolName: 'computer.achieve',
      capability: 'computer.achieve',
      description: `Enter text into the on-screen control and verify it: ${text.slice(0, 70)}`,
      input: { goal: text },
    };
  }

  // Text entry into an APPLICATION, in the shapes people actually use:
  // "In Notepad, type hello", "write this text in Notepad", "put hello in
  // notepad", "replace the existing text with this", "check whether the text
  // was entered correctly". The recipe's own grammar decides (one grammar for
  // routing and for execution, so the two cannot drift apart); it already
  // refuses a note about a topic, a file, a field or a box. These used to fall
  // through to a `system.note` step or to plain chat, where the task could
  // only be talked about. One closed-loop step types AND reads the text back.
  if (parseTextEntryGoal(text)) {
    return {
      toolName: 'computer.achieve',
      capability: 'computer.achieve',
      description: `Enter text on screen and verify it: ${text.slice(0, 70)}`,
      input: { goal: text },
    };
  }

  const explicit = text.match(/^(?:use|control)\s+(?:the|my)\s+(?:computer|pc|desktop)\s+to\s+(.+)$/i);
  if (explicit && hasPositiveScreenAction(explicit[1] ?? '')) {
    return {
      toolName: 'computer.achieve',
      capability: 'computer.achieve',
      description: `Achieve on screen: ${text.slice(0, 80)}`,
      input: { goal: text },
    };
  }
  return null;
}

/** Whole-request check (clauses may separate "open X" from "do Y"). */
export function isComputerAchieveRequest(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  // File workflows have their own filesystem tools. In particular, a
  // negated tail such as "do not send this yet" must not turn file creation
  // into a generic desktop task.
  if (
    extractTextFileCreationRequest(clean) ||
    extractTopicNoteRequest(clean) ||
    extractWhatsAppFileRequest(clean) ||
    extractWhatsAppExistingFileRequest(clean)
  ) return false;
  if (classifyComputerAchieveIntent(clean)) return true;
  // Direct in-app actions such as "send this to Alex in WhatsApp" are also
  // closed-loop screen tasks and need the same session-scoped mouse/keyboard
  // grants as "open WhatsApp and send this to Alex".
  if (matchScreenGoal(clean)) return true;
  // A bare "open <app>" (including "open an app called X") is NOT handled by
  // the one-shot app launcher: that path reports success from a protocol click
  // without ever looking at the screen, and never writes an episode. Send it
  // through computer.achieve, whose openAppRecipe verifies the front window.
  if (parseOpenAppGoal(clean)) return true;
  const clauses = splitIntoClauses(clean);
  // Bundle a sequence of visible screen actions into one goal-runner session
  // so it can carry screen context forward and verify the final state.
  if (clauses.length >= 2) {
    let hasScreenAction = false;
    const allScreenTask = clauses.every((part) => {
      if (REPORT_CLAUSE_RE.test(part)) return true;
      const classified = classifyStep(part);
      if (!classified) return false;
      if (classified.toolName === 'computer.achieve') {
        hasScreenAction = true;
        return true;
      }
      if (['computer.click', 'computer.double_click', 'computer.right_click'].includes(classified.toolName)) {
        hasScreenAction = true;
        return true;
      }
      // Primitive keyboard clauses are part of the same screen sequence when
      // another clause is a screen action (e.g. "type hello then click Save").
      // Keeping them separate made the keyboard input run unverified before
      // the closed-loop step; the whole sequence must be one goal.
      if (['computer.type', 'computer.press_key', 'computer.hotkey'].includes(classified.toolName)) {
        return true;
      }
      return classified.toolName === 'app.launch';
    });
    if (allScreenTask && hasScreenAction) return true;
  }
  if (clauses.length >= 2) {
    const first = classifyStep(clauses[0]);
    if (first?.toolName === 'app.launch' && clauses.slice(1).some(hasPositiveScreenAction)) return true;
  }
  return false;
}

/**
 * Diagnostic intent classification (Self-Diagnostics v1).
 * Conservative: matches explicit diagnostic queries ("check system health", "run diagnostics", "self-diagnostics").
 */
export function classifyDiagnosticIntent(clause: string): StepClassification | null {
  const text = clause.trim();
  if (!text) return null;

  if (
    /^(?:run\s+)?(?:system\s+)?(?:self-?)?diagnostics(?:\s+(?:check|report|suite))?$/i.test(text) ||
    /^(?:check\s+)?(?:your|system|operational|runtime)?\s*(?:health|diagnostics)(?:\s+(?:check|status|report))?$/i.test(text) ||
    /^(?:how\s+are\s+you\s+(?:doing|functioning)|system\s+health\s+check)$/i.test(text)
  ) {
    return {
      toolName: 'diagnostics.health',
      capability: 'diagnostics.health',
      description: 'Check system health and runtime diagnostics',
      // Passive diagnostics are cache-first by default. A caller may request a
      // refresh explicitly through the tool, but ordinary health questions do
      // not need to re-run deterministic local checks.
      input: {},
    };
  }

  const inspectMatch = text.match(/^(?:inspect|diagnose)\s+(?:the\s+)?(core|intelligence|execution|models|persistence|system)\s+(?:subsystem|health)$/i);
  if (inspectMatch) {
    return {
      toolName: 'diagnostics.inspect',
      capability: 'diagnostics.inspect',
      description: `Inspect ${inspectMatch[1]} subsystem diagnostics`,
      input: { subsystem: inspectMatch[1].toLowerCase() },
    };
  }

  return null;
}

export function isDiagnosticIntent(text: string): boolean {
  return classifyDiagnosticIntent(text) !== null;
}

/** Classify one clause into an intent (capability) + fallback tool name using the existing detectors. */
export function classifyStep(clause: string): StepClassification | null {
  const text = clause.trim();
  if (!text) return null;
  const projectBriefing = classifyProjectBriefing(text);
  if (projectBriefing) return projectBriefing;

  // These requests are expanded into a dedicated multi-step workflow by
  // HeuristicPlanner. Keep embedded verbs such as "open it" or "send it" from
  // being mistaken for an app launch or a standalone screen action here.
  if (
    extractTextFileCreationRequest(text) ||
    extractTopicNoteRequest(text) ||
    extractWhatsAppFileRequest(text) ||
    extractWhatsAppExistingFileRequest(text)
  ) {
    return {
      toolName: 'system.note',
      capability: 'system.note',
      description: 'Use the dedicated file workflow for this request',
      input: { text },
    };
  }

  // 0. Reminder intents run FIRST: "remind me …" is explicit and must never
  //    be hijacked by the filesystem / web / report detectors below. The time
  //    itself is resolved by the deterministic server-side parser.
  const reminderIntent = classifyReminderIntent(text);
  if (reminderIntent) return reminderIntent;

  // 0. Office intents (spreadsheet/presentation) run FIRST: their patterns
  // require explicit office nouns ("spreadsheet/excel/xlsx/pptx/presentation/
  // deck"), so they can never hijack ordinary clauses — but they must beat the
  // generic filesystem "read <path>" detector ("read the spreadsheet X.xlsx"
  // reads the workbook, it does not open it with an association).
  const spreadsheetIntent = classifySpreadsheetIntent(text);
  if (spreadsheetIntent) return spreadsheetIntent;
  const presentationIntent = classifyPresentationIntent(text);
  if (presentationIntent) return presentationIntent;

  // 0.05 Code-review intents ("find bugs in X", "review X for bugs") —
  // explicit bug/review verbs only; must beat the research/file detectors.
  const codeReviewIntent = classifyCodeReviewIntent(text);
  if (codeReviewIntent) return codeReviewIntent;

  // 0.07 Screen TASKS ("open Calculator and do 1+1") run through the
  // closed-loop goal runner as ONE verified step — before the single-action
  // mouse/keyboard/app classifiers, so one successful primitive can never end
  // the task. Bare "open <app>" is deliberately NOT matched here.
  const achieveIntent = classifyComputerAchieveIntent(text);
  if (achieveIntent) return achieveIntent;

  // 0.1 Filesystem/application intents (Phase 9) — explicit verbs like
  // "find X and open it" must win over the report-clause matcher, which
  // would otherwise fire on the word "report".
  const systemIntent = classifySystemIntent(text);
  if (systemIntent) return systemIntent;

  // 1. Report step — the terminal conversational step. A clause naming a FILE
  // ("open the report.pdf") is a file command, not a report request — the word
  // "report" in a filename must not hijack it.
  if (REPORT_CLAUSE_RE.test(text) && text.split(/\s+/).length <= 8 && !/\.[a-z0-9]{2,5}\b/i.test(text)) {
    return {
      toolName: 'chat.report',
      capability: 'communication.report',
      description: `Report the result to the user`,
      input: { topic: text },
    };
  }

  // 2. Explicit remember commands route to the memory tool layer.
  const rememberMatch = text.match(/^remember(?:\s+that)?\s+(.{4,})$/i);
  if (rememberMatch) {
    return {
      toolName: 'memory.remember',
      capability: 'memory.store',
      description: `Remember: "${rememberMatch[1].trim().slice(0, 60)}"`,
      input: { text: rememberMatch[1].trim() },
    };
  }

  // 3. Screen observation intents (before other detectors).
  const screenIntent = classifyScreenIntent(text);
  if (screenIntent) return screenIntent;

  // 3.4 Browser on-page interaction phrases ("click X on the page").
  const browserPhrase = classifyBrowserPhrase(text);
  if (browserPhrase) return browserPhrase;

  // 3.5 Mouse-control intents.
  const mouseIntent = classifyMouseIntent(text);
  if (mouseIntent) return mouseIntent;

  // 3.6 Keyboard-control intents.
  const keyboardIntent = classifyKeyboardIntent(text);
  if (keyboardIntent) return keyboardIntent;

  // 3.7 Deep-research intents (additional Deep Research capability) — explicit
  // verbs, file targets stay on the filesystem detectors below.
  const researchIntent = classifyResearchIntent(text);
  if (researchIntent) return researchIntent;

  // 3.8 Self-diagnostics intents (Self-Diagnostics v1)
  const diagnosticIntent = classifyDiagnosticIntent(text);
  if (diagnosticIntent) return diagnosticIntent;

  // 4. Files (before web: "find resume.pdf" must not become a Google search).
  const fileCmd = parseFileCommand(text);
  if (fileCmd.isFileCommand) {
    if (fileCmd.action === 'scan_folder') {
      return {
        toolName: 'files.scan',
        capability: 'filesystem.scan',
        description: `Scan folder${fileCmd.targetFolder ? ` "${fileCmd.targetFolder}"` : 's'}${fileCmd.targetQuery ? ` for "${fileCmd.targetQuery}"` : ''}`,
        input: { query: fileCmd.targetQuery || '', folderName: fileCmd.targetFolder || '' },
      };
    }
    return {
      toolName: 'files.open',
      capability: 'filesystem.open',
      description: `Find and open "${fileCmd.targetQuery || 'files'}"`,
      input: { query: fileCmd.targetQuery || '', folderName: fileCmd.targetFolder || '' },
    };
  }

  // 5. Web (open or search within a known platform / URL).
  const webAction = detectAndParseWebAction(text);
  if (webAction) {
    const isSearch = webAction.type === 'search_website';
    return {
      toolName: isSearch ? 'web.search_website' : 'web.open_website',
      capability: isSearch ? 'browser.search' : 'browser.open_url',
      description: isSearch
        ? `Search ${webAction.siteName} for "${webAction.query ?? ''}"`
        : `Open ${webAction.siteName}`,
      input: { action: webAction },
    };
  }

  // 6. Laptop application launch.
  const appCmd = detectAndParseAppLaunchCommand(text);
  const apparentAppName = appCmd.app?.name ?? appCmd.rawAppName ?? '';
  if (
    appCmd.isAppCommand &&
    /\b(?:file|files|document|documents|folder|directory|path)\b/i.test(apparentAppName) &&
    !/^\s*file\s+explorer\s*$/i.test(apparentAppName)
  ) {
    return {
      toolName: 'system.note', capability: 'system.note',
      description: `I need a specific file path to open "${text}"`,
      input: { text },
    };
  }
  if (appCmd.isAppCommand) {
    if (appCmd.action === 'list_apps') {
      return {
        toolName: 'app.list',
        capability: 'application.list',
        description: 'Show installed laptop apps',
        input: {},
      };
    }
    if (appCmd.app) {
      return {
        toolName: 'app.launch',
        capability: 'application.launch',
        description: `Launch ${appCmd.app.name}`,
        input: { app: appCmd.app },
      };
    } else if (appCmd.rawAppName) {
      return {
        toolName: 'app.launch',
        capability: 'application.launch',
        description: `Launch ${appCmd.rawAppName}`,
        input: {
          app: {
            id: appCmd.rawAppName.toLowerCase(),
            name: appCmd.rawAppName,
            category: 'system',
            protocol: `${appCmd.rawAppName.toLowerCase()}:`,
            iconName: 'AppWindow',
            description: `Application: ${appCmd.rawAppName}`,
            aliases: [appCmd.rawAppName.toLowerCase()],
            executableName: `${appCmd.rawAppName}.exe`,
          },
        },
      };
    }
  }

  // 7. Location.
  if (isLocationIntent(text)) {
    return {
      toolName: 'location.get',
      capability: 'location.current',
      description: 'Check the user\'s current location',
      input: { text },
    };
  }

  // 8. Unclassified clause — honest note step instead of silent drop.
  return {
    toolName: 'system.note',
    capability: 'system.note',
    description: `Noted (not executable yet): "${text}"`,
    input: { text },
  };
}

export interface Planner {
  makePlan(goal: AgentGoal): AgentPlan;
  /** Phase 11 hook: propose an alternative step after a failure. Returns null for now. */
  proposeAlternative(step: PlanStep, error: string): PlanStep | null;
}

export function extractTopicNoteRequest(raw: string): { topic: string; openInNotepad: boolean } | null {
  const text = raw.trim();
  const hasNotepad = /\bnotepad\b/i.test(text);
  const m = text.match(
    /^(?:open\s+notepad\s*(?:,|and|then)?\s*)?(?:(?:create|make|open)\s+(?:a\s+)?(?:new\s+)?(?:txt|text)?\s*file\s*(?:,|and|then)?\s*)?(?:write|draft|make|create)\s+(?:a\s+)?(?:new\s+)?(?:(?:txt|text)\s+)?(?:note|notes|info|information|summary|article|essay|paragraph)?\s*(?:on|about)\s+(.+)$/i
  );
  if (!m) return null;
  const topic = m[1]
    .replace(/\s+(?:in\s+(?:it|notepad|a\s+new\s+txt\s+file|new\s+txt\s+file|txt\s+file)|into\s+it|there)\s*$/i, '')
    .replace(/^["']+|["'.!?]+$/g, '')
    .trim();
  if (!topic || topic.length > 140) return null;
  return { topic, openInNotepad: hasNotepad || /\b(?:txt|text)\s*file\b/i.test(text) };
}

export interface TextFileCreationRequest {
  fileName: string;
  content?: string;
  topic?: string;
  openAfter: boolean;
}

/**
 * Turn an explicit text-file request into a filesystem workflow before the
 * broader screen/app heuristics see words like "open" or a negated "send".
 */
export function extractTextFileCreationRequest(raw: string): TextFileCreationRequest | null {
  const text = stripVocativePrefix(raw.trim());
  if (
    !/\b(?:create|make|write|generate)\b/i.test(text) ||
    !/\b(?:txt|text)\s+file\b/i.test(text) ||
    extractWhatsAppFileRequest(text)
  ) return null;

  const stop = String.raw`(?=\s+(?:containing|with\s+(?:the\s+)?(?:exact\s+)?(?:content|text)|about|on|save|open|and\s+then|then|and\s+tell|tell\s+me|do\s+not|don't|never)\b|[.!?]*$)`;
  const named = text.match(new RegExp(String.raw`\bfile\s+(?:named|called)\s+["']?([\w .-]+?)${stop}`, 'i'));
  const safeName = sanitizeCreatedFileName(named?.[1] ?? '', `krisha-note-${Date.now()}`);
  const fileName = /\.[a-z0-9]{1,8}$/i.test(safeName) ? safeName : `${safeName || 'krisha-note'}.txt`;

  const topicMatch = text.match(/\b(?:note|summary|guide|article|information|info|overview|paragraph)\s+(?:about|on)\s+([\s\S]+?)(?=\s+(?:save|open|and\s+then|then|and\s+tell|tell\s+me|do\s+not|don't|never)\b|[.!?]*$)/i);
  let topic = topicMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '').replace(/[.!?]+$/, '');

  const contentMatch = text.match(/\b(?:containing|with\s+(?:the\s+)?(?:exact\s+)?(?:content|text))\s*:?\s*([\s\S]+?)(?=\s+(?:save|open|and\s+then|then|and\s+tell|tell\s+me|do\s+not|don't|never)\b|$)/i);
  let content = contentMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  // Descriptions such as "containing a concise educational note about X" ask
  // Krisha to draft X, rather than to put that instruction verbatim in the file.
  if (content) {
    const impliedTopic = content.match(/^(?:a\s+)?(?:(?:concise|short|brief|educational|structured)\s+)*(?:plain[- ]text\s+)?(?:note|summary|guide|article|information|overview|paragraph)\s+(?:about|on)\s+(.+)$/i);
    if (impliedTopic) {
      topic ??= impliedTopic[1].trim().replace(/^['"]|['"]$/g, '').replace(/[.!?]+$/, '');
      content = undefined;
    }
  }
  if (topic && topic.length > 140) return null;
  if (content && content.length > 20_000) return null;
  const openAfter = /\bopen\b/i.test(text) && /\b(?:file|it|document)\b/i.test(text);
  return { fileName, ...(content ? { content } : {}), ...(topic ? { topic } : {}), openAfter };
}

export interface WhatsAppFileRequest {
  recipient: string;
  fileName: string;
  content?: string;
  topic?: string;
}

/** Match only explicit create-a-file + send-to-a-named-WhatsApp-chat requests. */
export function extractWhatsAppFileRequest(raw: string): WhatsAppFileRequest | null {
  const text = raw.trim();
  if (!/\bwhats?app\b/i.test(text) || !/\b(?:create|make|write|generate)\b/i.test(text) || !/\bfile\b/i.test(text)) return null;
  const send = text.match(/\b(?:send|share)\s+(?:(?:it|the file|that file)\s+)?to\s+(?:the\s+chat\s+(?:named\s+)?|chat\s+)?["']?(.+?)["']?\s+(?:on|via|using)\s+whats?app\b/i);
  if (!send) return null;
  const recipient = send[1].trim().replace(/[.!?,;]+$/, '');
  if (!recipient || recipient.length > 80) return null;

  const stopBeforeSend = /\s*(?:,?\s*(?:and\s+then|then|and)\s+)?(?:send|share)\b[\s\S]*$/i;
  const contentMatch = text.match(/\b(?:with\s+(?:the\s+)?content|containing|with\s+text)\s+["']?([\s\S]+?)["']?(?=\s*(?:,?\s*(?:and\s+then|then|and)\s+)?(?:send|share)\b|$)/i);
  const topicMatch = text.match(/\b(?:about|on)\s+["']?([\s\S]+?)["']?(?=\s*(?:,?\s*(?:and\s+then|then|and)\s+)?(?:send|share)\b|$)/i);
  const nameMatch = text.match(/\b(?:create|make|write|generate)\s+(?:a\s+|an\s+|the\s+)?(?:(?:txt|text)\s+)?file\s+(?:named|called)\s+["']?([\w .-]+?)(?:["']?\s+(?:with\s+(?:the\s+)?content|containing|with\s+text|about|on)\b|["']?\s*,?\s*(?:and\s+then|then|and)\s+send\b|$)/i);
  const safeName = sanitizeCreatedFileName(nameMatch?.[1] ?? '', `krisha-transfer-${Date.now()}`);
  const fileName = /\.[a-z0-9]{1,8}$/i.test(safeName) ? safeName : `${safeName || 'krisha-transfer'}.txt`;
  let content = contentMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  const topic = topicMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '').replace(/[.!?]+$/, '');
  if (content && content.length > 20_000) return null;
  let cleanTopic = topic?.replace(stopBeforeSend, '').trim();
  if (content) {
    const impliedTopic = content.match(/^(?:a\s+)?(?:(?:concise|short|brief|educational|structured)\s+)*(?:plain[- ]text\s+)?(?:note|summary|guide|article|information|overview|paragraph)\s+(?:about|on)\s+(.+)$/i);
    if (impliedTopic) {
      cleanTopic ??= impliedTopic[1].trim().replace(/^['"]|['"]$/g, '').replace(/[.!?]+$/, '');
      content = undefined;
    }
  }
  // Avoid interpreting the recipient phrase as part of a topic when no
  // explicit send conjunction separated the clauses.
  return { recipient, fileName, ...(content ? { content } : {}), ...(!content && cleanTopic ? { topic: cleanTopic } : {}) };
}

/** Match a follow-up command that sends a previously created named file. */
export function extractWhatsAppExistingFileRequest(raw: string): Pick<WhatsAppFileRequest, 'recipient' | 'fileName'> | null {
  const text = raw.trim();
  if (!/\bwhats?app\b/i.test(text)) return null;
  // A create-file request is handled by extractWhatsAppFileRequest (create,
  // open, verify, then send). Without this guard the greedy existing-file
  // matcher reads "create ... file named X with content ... and send it" as
  // a send of an already-existing file named "X with content ... and send it",
  // and the create step is silently dropped from the plan.
  if (/\b(?:create|make|write|generate)\b/i.test(text) && /\bfile\b/i.test(text)) return null;
  const destination = text.match(/\b(?:send|share)\b[\s\S]*?\bto\s+(?:the\s+chat\s+(?:named\s+)?|chat\s+)?["']?(.+?)["']?\s+(?:on|via|using)\s+whats?app\b/i);
  const named = text.match(/\b(?:file|document)\s+(?:named|called)\s+["']?([\w .-]+?)(?:["']?\s+to\s+|["']?\s+(?:on|via)\s+whats?app\b|$)/i);
  const extensionName = text.match(/\b([\w .-]+\.(?:txt|pdf|docx?|xlsx?|pptx?))\b/i);
  const rawName = (named?.[1] ?? extensionName?.[1] ?? '').trim().replace(/[. ]+$/, '');
  const rawRecipient = destination?.[1].trim().replace(/[.!?,;]+$/, '');
  if (!rawName || !rawRecipient || rawName.length > 100 || rawRecipient.length > 80) return null;
  const safeName = sanitizeCreatedFileName(rawName, '');
  const fileName = /\.[a-z0-9]{1,8}$/i.test(safeName) ? safeName : `${safeName}.txt`;
  return { recipient: rawRecipient, fileName };
}

function slugifyTopic(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'note';
}

export class HeuristicPlanner implements Planner {
  makePlan(goal: AgentGoal): AgentPlan {
    const plan = this.buildPlan(goal);
    const unclassified = plan.steps.find((step) => step.toolName === 'system.note');
    if (unclassified) {
      plan.planningError = `Cannot execute every requested action. ${unclassified.description}`;
    }
    if (splitIntoClauses(goal.rawInput).length > MAX_PLAN_STEPS) {
      plan.planningError = 'The request exceeds the supported plan length.';
    }
    return plan;
  }

  private buildPlan(goal: AgentGoal): AgentPlan {
    const clauses = splitIntoClauses(goal.rawInput);
    const usableClauses = clauses.length > 0 ? clauses : [goal.rawInput];
    const steps: PlanStep[] = [];
    const now = Date.now();

    // Multi-step topic note workflow (e.g. "open notepad and write a note on anemia in it"):
    // 1) research/draft info on the topic, 2) save .txt in Krisha's folder,
    // 3) open the .txt file in Notepad, 4) report completion.
    const rawText = (goal.rawInput || goal.description || '').trim();
    const existingWhatsAppFile = extractWhatsAppFileRequest(rawText) ? null : extractWhatsAppExistingFileRequest(rawText);
    if (existingWhatsAppFile) {
      const filePath = `${KRISHA_NOTES_DIR}\\${existingWhatsAppFile.fileName}`;
      steps.push({
        id: `step_${now}_1`, description: `Open the previously created file ${existingWhatsAppFile.fileName}`,
        toolName: 'filesystem.open_file', capability: 'filesystem.open_file',
        input: { path: filePath }, status: 'pending', attempts: 0,
      });
      steps.push({
        id: `step_${now}_2`, description: `Read ${existingWhatsAppFile.fileName} to confirm it is available`,
        toolName: 'filesystem.read', capability: 'filesystem.read',
        input: { path: filePath }, outputKey: 'verifiedTransferFile', status: 'pending', attempts: 0,
      });
      steps.push({
        id: `step_${now}_3`, description: `Send ${existingWhatsAppFile.fileName} to WhatsApp chat "${existingWhatsAppFile.recipient}"`,
        toolName: 'whatsapp.send_file', capability: 'whatsapp.send_file',
        input: { path: filePath, recipient: existingWhatsAppFile.recipient }, status: 'pending', attempts: 0,
      });
      return { goal, steps, createdAt: now, revision: 1, objective: `Send ${existingWhatsAppFile.fileName} to ${existingWhatsAppFile.recipient} on WhatsApp` };
    }
    const whatsappFileReq = extractWhatsAppFileRequest(rawText);
    if (whatsappFileReq) {
      const filePath = `${KRISHA_NOTES_DIR}\\${whatsappFileReq.fileName}`;
      let stepNumber = 1;
      if (whatsappFileReq.topic) {
        steps.push({
          id: `step_${now}_${stepNumber++}`,
          description: `Draft file contents about "${whatsappFileReq.topic}"`,
          toolName: 'note.draft', capability: 'note.draft',
          input: { topic: whatsappFileReq.topic }, outputKey: 'transferFileDraft', status: 'pending', attempts: 0,
        });
      }
      steps.push({
        id: `step_${now}_${stepNumber++}`,
        description: `Create ${whatsappFileReq.fileName} for the WhatsApp handoff`,
        toolName: 'filesystem.create', capability: 'filesystem.create',
        input: {
          path: filePath,
          type: 'file',
          content: whatsappFileReq.content ?? (whatsappFileReq.topic ? { $context: 'transferFileDraft.summary' } : `Created by Krisha for ${whatsappFileReq.recipient}.`),
        },
        outputKey: 'createdTransferFile', status: 'pending', attempts: 0,
      });
      steps.push({
        id: `step_${now}_${stepNumber++}`,
        description: `Open the file Krisha created: ${whatsappFileReq.fileName}`,
        toolName: 'filesystem.open_file', capability: 'filesystem.open_file',
        input: { path: { $context: 'createdTransferFile.path' } }, status: 'pending', attempts: 0,
      });
      steps.push({
        id: `step_${now}_${stepNumber++}`,
        description: `Read back the created file before sending it`,
        toolName: 'filesystem.read', capability: 'filesystem.read',
        input: { path: { $context: 'createdTransferFile.path' } }, outputKey: 'verifiedTransferFile', status: 'pending', attempts: 0,
      });
      steps.push({
        id: `step_${now}_${stepNumber}`,
        description: `Send Krisha's created file to the WhatsApp chat "${whatsappFileReq.recipient}"`,
        toolName: 'whatsapp.send_file', capability: 'whatsapp.send_file',
        input: { path: { $context: 'createdTransferFile.path' }, recipient: whatsappFileReq.recipient }, status: 'pending', attempts: 0,
      });
      return { goal, steps, createdAt: now, revision: 1, objective: `Create, open, verify, and send ${whatsappFileReq.fileName} to ${whatsappFileReq.recipient} on WhatsApp` };
    }

    const textFileReq = extractTextFileCreationRequest(rawText);
    if (textFileReq) {
      const filePath = `${KRISHA_NOTES_DIR}\\${textFileReq.fileName}`;
      let stepNumber = 1;
      if (textFileReq.topic) {
        steps.push({
          id: `step_${now}_${stepNumber++}`,
          description: `Draft the requested note about "${textFileReq.topic}"`,
          toolName: 'note.draft', capability: 'note.draft',
          input: { topic: textFileReq.topic }, outputKey: 'textFileDraft', status: 'pending', attempts: 0,
        });
      }
      steps.push({
        id: `step_${now}_${stepNumber++}`,
        description: `Create ${textFileReq.fileName} in Krisha's folder`,
        toolName: 'filesystem.create', capability: 'filesystem.create',
        input: {
          path: filePath,
          type: 'file',
          content: textFileReq.content ?? (textFileReq.topic ? { $context: 'textFileDraft.summary' } : `Created by Krisha.`),
        },
        outputKey: 'createdTextFile', status: 'pending', attempts: 0,
      });
      if (textFileReq.openAfter) {
        steps.push({
          id: `step_${now}_${stepNumber++}`,
          description: `Open the exact file Krisha created: ${textFileReq.fileName}`,
          toolName: 'filesystem.open_file', capability: 'filesystem.open_file',
          input: { path: { $context: 'createdTextFile.path' } }, status: 'pending', attempts: 0,
        });
      }
      steps.push({
        id: `step_${now}_${stepNumber++}`,
        description: `Read back ${textFileReq.fileName} to verify its contents`,
        toolName: 'filesystem.read', capability: 'filesystem.read',
        input: { path: { $context: 'createdTextFile.path' } }, outputKey: 'verifiedTextFile', status: 'pending', attempts: 0,
      });
      steps.push({
        id: `step_${now}_${stepNumber}`,
        description: `Report the verified path of ${textFileReq.fileName}`,
        toolName: 'chat.report', capability: 'chat.report',
        input: {
          topic: `Created and verified ${filePath}.${textFileReq.openAfter ? ' Sent an open request to its associated app; the visible window was not independently confirmed.' : ''}`,
        },
        status: 'pending', attempts: 0,
      });
      return { goal, steps, createdAt: now, revision: 1, objective: `Create and verify ${textFileReq.fileName}${textFileReq.openAfter ? ' and open it' : ''}` };
    }

    const noteReq = extractTopicNoteRequest(rawText);
    if (noteReq) {
      const slug = slugifyTopic(noteReq.topic);
      const shortTs = String(now).slice(-6);
      const filePath = `${KRISHA_NOTES_DIR}\\${slug}-note-${shortTs}.txt`;

      steps.push({
        id: `step_${now}_1`,
        description: `Draft structured note on "${noteReq.topic}"`,
        toolName: 'note.draft',
        capability: 'note.draft',
        input: { topic: noteReq.topic },
        outputKey: 'topicNote',
        status: 'pending',
        attempts: 0,
      });
      steps.push({
        id: `step_${now}_2`,
        description: `Create "${slug}-note-${shortTs}.txt" in Krisha's folder`,
        toolName: 'filesystem.create',
        capability: 'filesystem.create',
        input: {
          path: filePath,
          type: 'file',
          content: { $context: 'topicNote.summary' },
        },
        outputKey: 'createdNoteFile',
        status: 'pending',
        attempts: 0,
      });
      if (noteReq.openInNotepad) {
        steps.push({
          id: `step_${now}_3`,
          description: `Open "${slug}-note-${shortTs}.txt" in Notepad`,
          toolName: 'filesystem.open_file',
          capability: 'filesystem.open_file',
          input: { path: { $context: 'createdNoteFile.path' } },
          status: 'pending',
          attempts: 0,
        });
      }
      steps.push({
        id: `step_${now}_${noteReq.openInNotepad ? 4 : 3}`,
        description: `Confirm note on "${noteReq.topic}" saved to Krisha's folder`,
        toolName: 'chat.report',
        capability: 'chat.report',
        input: {
          topic: `Saved note on ${noteReq.topic} to ${filePath}.${noteReq.openInNotepad ? ' Sent an open request to Notepad; the visible window was not independently confirmed.' : ''}`,
        },
        status: 'pending',
        attempts: 0,
      });
      return {
        goal,
        steps,
        createdAt: now,
        revision: 1,
        objective: `Write a note on ${noteReq.topic} in ${KRISHA_NOTES_DIR}`,
      };
    }

    // Screen TASK (e.g. "Open Calculator and do 1+1"): ONE closed-loop
    // `computer.achieve` step owns observation, action, settling and
    // independent verification. This runs before per-clause planning so a
    // single click/type result can never finish the task on its own; the
    // step's verified message becomes the final answer (agentCore summary).
    const achieveGoalText = goal.rawInput.trim();
    const explicitAppTyping = /^(?:in|on)\s+[^,.]{1,60},\s*(?:please\s+)?type\b/i.test(achieveGoalText);
    const openSearchPlay = /\bopen\s+youtube\b/i.test(achieveGoalText) &&
      /\bsearch\b/i.test(achieveGoalText) && /\bplay\b/i.test(achieveGoalText);
    if (explicitAppTyping || openSearchPlay || isComputerAchieveRequest(achieveGoalText)) {
      steps.push({
        id: `step_${now}_1`,
        description: `Achieve on screen: ${achieveGoalText.slice(0, 80)}`,
        toolName: 'computer.achieve',
        capability: 'computer.achieve',
        input: { goal: achieveGoalText },
        status: 'pending',
        attempts: 0,
      });
      return { goal, steps, createdAt: now, revision: 1, objective: goal.description };
    }

    // Compound desktop tasks (≥2 computer-action clauses, nothing else) run
    // through the Phase 7 computer-use orchestrator as one closed-loop step.
    const overflow = usableClauses.length > MAX_PLAN_STEPS;
    const planned = overflow ? usableClauses.slice(0, MAX_PLAN_STEPS - 1) : usableClauses;

    const classifications = planned.map((clause) => ({ clause, cls: classifyStep(clause) }));
    const computerActions = classifications.filter((x) => x.cls && x.cls.capability && COMPUTER_USE_CAPABILITIES.has(x.cls.capability));
    const browserActions = classifications.filter((x) => x.cls && x.cls.capability && BROWSER_USE_CAPABILITIES.has(x.cls.capability));
    const browserInteractive = classifications.filter(
      (x) => x.cls?.capability && ['browser.find', 'browser.click', 'browser.type', 'browser.scroll_until', 'browser.scroll', 'browser.wait', 'browser.verify'].includes(x.cls.capability)
    );
    const nonComputer = classifications.filter(
      (x) => x.cls && !COMPUTER_USE_CAPABILITIES.has(x.cls.capability ?? '') && x.cls.toolName !== 'chat.report'
    );
    const nonBrowser = classifications.filter(
      (x) => x.cls && !BROWSER_USE_CAPABILITIES.has(x.cls.capability ?? '') && x.cls.toolName !== 'chat.report'
    );

    const pushReportStep = (idSuffix: string): void => {
      const last = classifications[classifications.length - 1];
      if (last.cls?.toolName === 'chat.report') {
        steps.push({
          id: `step_${now}_${idSuffix}`,
          description: last.cls.description,
          toolName: 'chat.report',
          capability: last.cls.capability,
          input: last.cls.input,
          status: 'pending',
          attempts: 0,
        });
      }
    };
    const pushOverflowNote = (idSuffix: string): void => {
      if (overflow) {
        steps.push({
          id: `step_${now}_${idSuffix}`,
          description: `Note: request had ${usableClauses.length} parts; only the first ${MAX_PLAN_STEPS - 1} were planned`,
          toolName: 'system.note',
          capability: 'system.note',
          input: { text: 'plan truncated' },
          status: 'pending',
          attempts: 0,
        });
      }
    };

    // A COMPOUND SCREEN TASK ("open Calculator and do 1+1") becomes ONE
    // computer.achieve step. The goal runner owns the loop: it keeps going
    // until an independent check confirms the goal, and a successful single
    // click/type can therefore never end the task or produce the final
    // "I did it" answer. Splitting it into per-clause click/type steps is
    // exactly what made her stop after the first action.
    const screenGoal = matchScreenGoal(goal.rawInput);
    if (screenGoal) {
      steps.push({
        id: `step_${now}_1`,
        description: `Achieve on screen: ${goal.description.slice(0, 80)}`,
        toolName: 'computer.achieve',
        capability: 'computer.achieve',
        input: { goal: goal.rawInput },
        status: 'pending',
        attempts: 0,
      });
      pushReportStep('2');
      pushOverflowNote('3');
      return { goal, steps, createdAt: now, revision: 1 };
    }

    if (computerActions.length >= 2 && nonComputer.length === 0) {
      steps.push({
        id: `step_${now}_1`,
        description: `Perform computer task: ${goal.description.slice(0, 80)}`,
        toolName: 'computer.use',
        capability: 'computer.use',
        input: { goal: goal.rawInput },
        status: 'pending',
        attempts: 0,
      });
      pushReportStep('2');
      pushOverflowNote('3');
      return { goal, steps, createdAt: now, revision: 1 };
    }

    // Compound browser tasks (≥2 browser clauses incl. ≥1 on-page interaction)
    // run through the Phase 8 browser agent as one closed-loop step.
    if (browserActions.length >= 2 && browserInteractive.length >= 1 && nonBrowser.length === 0) {
      steps.push({
        id: `step_${now}_1`,
        description: `Perform browser task: ${goal.description.slice(0, 80)}`,
        toolName: 'browser.use',
        capability: 'browser.use',
        input: { goal: goal.rawInput },
        status: 'pending',
        attempts: 0,
      });
      pushReportStep('2');
      pushOverflowNote('3');
      return { goal, steps, createdAt: now, revision: 1 };
    }

    // Deep-research requests (additional Deep Research capability) run as ONE
    // bounded research loop that
    // plans sub-questions, searches across rounds, cross-checks sources and
    // synthesizes a cited report through the registered research tools. The
    // research GOAL is the first (research-phrased) clause — trailing report
    // clauses are not part of what should be researched.
    if (isResearchRequest(goal.rawInput)) {
      const researchClause = splitIntoClauses(goal.rawInput)[0] ?? goal.rawInput;
      steps.push({
        id: `step_${now}_1`,
        description: `Research: ${goal.description.slice(0, 80)}`,
        toolName: 'research.run',
        capability: 'research.run',
        input: { goal: researchClause },
        status: 'pending',
        attempts: 0,
      });
      pushReportStep('2');
      pushOverflowNote('3');
      return {
        goal,
        steps,
        createdAt: now,
        revision: 1,
        objective: goal.description,
      };
    }

    if (overflow) {
      planned.push(`Note: request had ${usableClauses.length} parts; only the first ${MAX_PLAN_STEPS - 1} were planned`);
    }

    planned.forEach((clause, index) => {
      const classification = classifyStep(clause) ?? {
        toolName: 'system.note',
        capability: 'system.note',
        description: `Noted (not executable yet): "${clause}"`,
        input: { text: clause } as Record<string, unknown>,
      };
      // Verification is left to the tool's declared strategy; the core defaults
      // to tool_success when a tool declares nothing.
      steps.push({
        id: `step_${now}_${index + 1}`,
        description: classification.description,
        toolName: classification.toolName,
        capability: classification.capability,
        input: classification.input,
        status: 'pending',
        attempts: 0,
      });
    });

    // Phase 10 tool chaining: a filesystem.search followed by a
    // read/inspect/open without an absolute path chains via the task context —
    // the search result feeds the later step's input.
    for (let i = 0; i < steps.length - 1; i++) {
      const producer = steps[i];
      const consumer = steps[i + 1];
      if (
        producer.toolName === 'filesystem.search' &&
        (consumer.toolName === 'filesystem.read' || consumer.toolName === 'filesystem.inspect' || consumer.toolName === 'filesystem.open_file')
      ) {
        const pathValue = String(consumer.input.path ?? '');
        if (!/^[a-zA-Z]:[\\/]/.test(pathValue)) {
          producer.outputKey = 'found';
          consumer.input = { path: { $context: 'found.matches.0.path' } } as Record<string, unknown>;
        }
      }
    }

    return {
      goal,
      steps,
      createdAt: now,
      revision: 1,
      objective: goal.description,
    };
  }

  proposeAlternative(_step: PlanStep, _error: string): PlanStep | null {
    // Phase 11 (Error Recovery) will implement strategy changes.
    return null;
  }
}
