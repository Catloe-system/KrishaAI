/**
 * uiaSnapshot.ts
 * ---------------------------------------------------------------------------
 * Client for the FOREGROUND window's UI Automation tree.
 *
 * The local server runs the fixed internal script `uia-snapshot.ps1` through the
 * SAME PowerShell worker the mouse/keyboard routes use (the route is registered
 * in ENFORCED_ROUTES, so it carries the permission check, the emergency-stop
 * block and the rate limit like every other side-effecting route). The script
 * only READS: it never clicks, never types, never launches anything.
 *
 * This is what makes deterministic verification possible without any model
 * call: Windows Calculator exposes its result as an element named
 * "Display is 2" (automation id "CalculatorResults"), so Krisha can read the
 * display and compare it with the locally computed answer.
 *
 * Besides name and id, every element reports its ControlType, its bounds and
 * whether the two patterns that can carry text (ValuePattern, TextPattern) are
 * available. The TEXT of an editable control is a separate, explicitly typed
 * result: a control that really is empty, a control that exposes no text
 * pattern, a control whose text is never read (passwords, read-only documents)
 * and a read that failed are four different things and are never conflated.
 *
 * Verified live on Windows 11 (Calculator 11.2607.0.0):
 *   {"title":"Calculator","app":"ApplicationFrameHost",
 *    "elements":[{"id":"CalculatorResults","name":"Display is 2"}, ...]}
 * ---------------------------------------------------------------------------
 */

import { AbortedError } from './computerUseTypes';

/** Availability of one UI Automation pattern on an element. */
export type UiaPatternStatus = 'supported' | 'unsupported' | 'error';

/**
 * Text of an EDITABLE control, as the snapshot reports it.
 *
 *  - `ok`      the text was read (from TextPattern or ValuePattern)
 *  - `empty`   the pattern is supported and the control really has no text
 *  - `unavailable`  the control exposes neither pattern: an UNAVAILABLE
 *              property, which is not the same as an empty value
 *  - `withheld` / `skipped`  the text exists but is never read on purpose
 *              (password fields; read-only documents; the read budget is used up)
 *  - `error`   the pattern is supported but reading it failed
 */
export type UiaContent =
  | { status: 'ok' | 'empty'; source: 'value' | 'text'; text: string; truncated: boolean }
  | { status: 'unavailable' }
  | { status: 'withheld' | 'skipped'; reason: string }
  | { status: 'error'; error: string };

export interface UiaElement {
  /** UI Automation id (may be empty). */
  id: string;
  /** Accessible name — what the user would read on screen. */
  name: string;
  /** ControlType as UI Automation names it ("ControlType.Edit"). Absent when it could not be read. */
  type?: string;
  /** Screen rectangle in pixels. Absent when the rectangle is empty or unavailable. */
  bounds?: { x: number; y: number; width: number; height: number };
  offscreen?: boolean;
  enabled?: boolean;
  /** Availability of the two text-carrying patterns. Absent on an older server. */
  patterns?: { value: UiaPatternStatus; text: UiaPatternStatus; valueError?: string; textError?: string };
  /** Present only for editable controls (ControlType.Edit / ControlType.Document). */
  content?: UiaContent;
  /** A property that could not be read (the element went away, the provider refused). */
  propertyError?: string;
}

export interface UiaSnapshot {
  title: string;
  app: string;
  elements: UiaElement[];
  /** True when the element list was cut short (element cap or the script's time budget). */
  truncated?: boolean;
  /** How many descendants the window had, including those beyond the cap. */
  total?: number;
}

/** Thrown when the server refuses the route because the emergency stop is active. */
export class EmergencyStopActiveError extends Error {
  constructor(message = 'the emergency stop is active') {
    super(message);
    this.name = 'EmergencyStopActiveError';
  }
}

/**
 * Thrown when the OBSERVATION itself was refused (rate limit, missing
 * permission, server error) or did not answer in time. This is NOT the same as
 * "the snapshot ran and found nothing": degrading a refused read into an empty
 * observation is how a run ends up believing the window is "unknown" instead of
 * reporting that it could not look. The runner turns this into an honest failure.
 */
export class ObservationUnavailableError extends Error {
  readonly status: number;
  /** True when the observation was abandoned because it did not answer in time. */
  readonly timedOut: boolean;
  constructor(message: string, status = 0, timedOut = false) {
    super(message);
    this.name = 'ObservationUnavailableError';
    this.status = status;
    this.timedOut = timedOut;
  }
}

/** True when an error means "the emergency stop is active" (abort, not failure). */
export function isStopError(err: unknown): boolean {
  return err instanceof EmergencyStopActiveError || (err as any)?.name === 'AbortedError';
}

/** Base URL of the local server ('' = same origin, browser default). */
let SERVER_BASE_URL = '';

/** Allow non-browser hosts (Node real-machine checks) to target the server directly. */
export function setUiaServerBaseUrl(url: string): void {
  SERVER_BASE_URL = url.replace(/\/$/, '');
}

/**
 * Backstop for one request. The server kills a hung worker after 20 s and
 * answers 504 (server.ts, the uia-snapshot route); this is a little longer so
 * that answer — "the screen was not read: it timed out" — wins the race
 * against a generic client-side abort. Same 20 s / 25 s pair the mouse routes use.
 */
const REQUEST_TIMEOUT_MS = 25_000;

// Control bytes that carry no text (everything below 0x20 except tab and line
// breaks). The keyboard path refuses the same characters, so a value that
// contains one could not have been typed by Krisha.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function normalizeBounds(raw: unknown): UiaElement['bounds'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const pick = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
  const x = pick(r.x);
  const y = pick(r.y);
  const width = pick(r.width);
  const height = pick(r.height);
  if ([x, y, width, height].some((n) => Number.isNaN(n))) return undefined;
  if (width <= 0 || height <= 0) return undefined;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function normalizePatternStatus(raw: unknown, field: 'value' | 'text'): { status: UiaPatternStatus; error?: string } {
  if (raw === 'supported' || raw === 'unsupported') return { status: raw };
  // A failed probe and anything unrecognised are both "not available", never "unsupported".
  return { status: 'error', error: `the ${field} pattern could not be probed` };
}

function normalizeContent(raw: unknown): UiaContent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const status = typeof r.status === 'string' ? r.status : '';
  if (status === 'ok' || status === 'empty') {
    const source = r.source === 'value' ? 'value' : 'text';
    const text = typeof r.text === 'string' ? r.text.replace(CONTROL_RE, '') : '';
    return { status: text.length === 0 ? 'empty' : 'ok', source, text, truncated: r.truncated === true };
  }
  if (status === 'unavailable') return { status: 'unavailable' };
  if (status === 'withheld' || status === 'skipped') {
    return { status, reason: typeof r.reason === 'string' ? r.reason.slice(0, 60) : 'not read' };
  }
  if (status === 'error') {
    // An empty message is a missing one (the property is unavailable, not "").
    const error = typeof r.error === 'string' && r.error.trim() ? r.error.slice(0, 160) : 'the text could not be read';
    return { status: 'error', error };
  }
  return { status: 'error', error: `the snapshot reported an unknown content status "${status.slice(0, 40)}"` };
}

function normalizeElement(raw: unknown): UiaElement | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : '';
  const name = typeof r.name === 'string' ? r.name : '';
  const type = typeof r.type === 'string' && r.type ? r.type : undefined;
  // Text is accepted for EDITABLE controls only. Whatever a server reports
  // about the text of a button or a pane is not something Krisha typed and
  // not something it needs: it is dropped here, on the client.
  const content = isTextControlType(type) ? normalizeContent(r.content) : undefined;
  // An element with neither id nor name is kept only when it is a text control:
  // an unnamed editor is exactly the control a typing task must find.
  if (!id && !name && type === undefined && content === undefined) return null;
  const patternsRaw = r.patterns;
  let patterns: UiaElement['patterns'];
  if (patternsRaw && typeof patternsRaw === 'object') {
    const p = patternsRaw as Record<string, unknown>;
    const value = normalizePatternStatus(p.value, 'value');
    const text = normalizePatternStatus(p.text, 'text');
    patterns = {
      value: value.status,
      text: text.status,
      ...(value.error ? { valueError: value.error } : {}),
      ...(text.error ? { textError: text.error } : {}),
    };
  }
  const propertyError = typeof r.propertyError === 'string' && r.propertyError ? r.propertyError.slice(0, 160) : undefined;
  const bounds = normalizeBounds(r.bounds);
  return {
    id,
    name,
    ...(type ? { type } : {}),
    ...(bounds ? { bounds } : {}),
    ...(typeof r.offscreen === 'boolean' ? { offscreen: r.offscreen } : {}),
    ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
    ...(patterns ? { patterns } : {}),
    ...(content ? { content } : {}),
    ...(propertyError ? { propertyError } : {}),
  };
}

/** Control types whose text Krisha can read back: text inputs and documents. */
export function isTextControlType(type: string | undefined): boolean {
  return type === 'ControlType.Edit' || type === 'ControlType.Document';
}

/** Short form of a ControlType: "ControlType.Edit" -> "Edit". */
export function controlTypeName(type: string | undefined): string {
  return type ? type.replace(/^ControlType\./, '') : '';
}

/**
 * The text of an element when it was really read. null for everything else —
 * unavailable, withheld, skipped or failed — so a caller can never mistake
 * "could not read" for "read an empty string".
 */
export function readableContent(
  e: Pick<UiaElement, 'content'>
): { text: string; truncated: boolean; source: 'value' | 'text' } | null {
  const c = e.content;
  if (!c || (c.status !== 'ok' && c.status !== 'empty')) return null;
  return { text: c.text, truncated: c.truncated, source: c.source };
}

/**
 * Read the foreground window's UI Automation tree.
 *
 * Returns null when the snapshot RAN but produced no tree (the script itself
 * failed on this machine) — the caller then degrades to screenshot-only
 * observation instead of failing the whole run.
 *
 * THROWS when the observation was REFUSED (rate limit, missing permission,
 * server error) or did not answer in time: that is not an empty screen, it is a
 * failure to look, and it must be reported. It also throws when the emergency
 * stop is active or the run was cancelled.
 */
export async function readUiaSnapshot(signal?: AbortSignal): Promise<UiaSnapshot | null> {
  if (signal?.aborted) throw new AbortedError('the screen observation was cancelled');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(`${SERVER_BASE_URL}/api/computer/uia-snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      signal: controller.signal,
    });
    if (!response.ok) {
      // 423 = the emergency stop is active (the server refuses side-effecting
      // and screen-reading routes while it holds). This is an ABORT, not a
      // failure: the task must stop at once and say so.
      if (response.status === 423) throw new EmergencyStopActiveError();
      let detail = '';
      try {
        const body: any = await response.json();
        detail = String(body?.error ?? body?.reason ?? '');
      } catch {
        /* the body is not JSON — the status alone is the reason */
      }
      // 504 = the server gave up on the snapshot (its worker was killed). The
      // screen was NOT looked at in time: a timeout, which is never retried.
      if (response.status === 504) {
        throw new ObservationUnavailableError(
          `the screen observation timed out${detail ? ` (${detail})` : ''}`,
          504,
          true
        );
      }
      throw new ObservationUnavailableError(
        `the screen observation was refused (HTTP ${response.status}${detail ? `: ${detail}` : ''})`,
        response.status
      );
    }
    const data: any = await response.json();
    if (!data?.success) return null;
    const elements = Array.isArray(data.elements)
      ? (data.elements as unknown[]).map(normalizeElement).filter((e): e is UiaElement => e !== null)
      : [];
    return {
      title: typeof data.title === 'string' ? data.title : '',
      app: typeof data.app === 'string' ? data.app : '',
      elements,
      ...(data.truncated === true ? { truncated: true } : {}),
      ...(typeof data.total === 'number' && Number.isFinite(data.total) ? { total: data.total } : {}),
    };
  } catch (err: any) {
    // Never swallow these: an abort or a refused observation must reach the
    // runner, which reports it honestly.
    if (err instanceof EmergencyStopActiveError || err instanceof ObservationUnavailableError) throw err;
    if (err?.name === 'AbortError') {
      if (signal?.aborted) throw new AbortedError('the screen observation was cancelled');
      throw new ObservationUnavailableError('the screen observation timed out', 0, true);
    }
    // The request itself failed (the server could not be reached, the reply
    // was not JSON): the screen was NOT looked at. That is not "looked and
    // found nothing" — it is reported as a failure to look, with no status
    // (the driver may retry it as a transient failure).
    throw new ObservationUnavailableError(`the screen observation failed (${String(err?.message || err).slice(0, 160)})`, 0);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** All accessible names on screen, one per line (the runner's "visible text"). */
export function visibleTextOf(snapshot: UiaSnapshot | null): string | undefined {
  if (!snapshot) return undefined;
  const names = snapshot.elements.map((e) => e.name).filter((n) => n && n.trim().length > 0);
  return names.length > 0 ? names.join('\n') : '';
}

/** Read one element by UI Automation id (the most reliable local check). */
export async function readUiaElementText(
  automationId: string,
  signal?: AbortSignal
): Promise<string | null> {
  const snapshot = await readUiaSnapshot(signal);
  if (!snapshot) return null;
  const hit = snapshot.elements.find((e) => e.id === automationId);
  return hit?.name ?? null;
}
