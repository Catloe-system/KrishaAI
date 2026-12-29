/**
 * krishaDriver.ts
 * ---------------------------------------------------------------------------
 * The ComputerDriver adapter — the ONLY project-specific piece of the goal
 * runner. It is a thin layer over code Krisha already has:
 *
 *   observe()  → UI Automation tree (server route, local, no AI) + a LOCAL
 *                screen capture (the same capture source the screen observer
 *                uses). No model call happens here — the vision call lives in
 *                the vision adapter (krishaVision.ts), exactly one per step.
 *   perform()  → the existing Phase 5 mouse service and Phase 6 keyboard
 *                service. Nothing new is invented; the same permission checks,
 *                validation and OS backends apply.
 *
 * Key names are the runner's lowercase chords ("enter", "escape", "win",
 * "ctrl+l"). The keyboard service takes modifiers and a key separately, so a
 * chord is split here.
 * ---------------------------------------------------------------------------
 */
import type { Action, ComputerDriver, ElementQuery, RawObservation, ScreenElement, TextControl, TextControlsRead } from './computerUseTypes';
import { AbortedError, hashString } from './computerUseTypes';
import type { ComputerControlService } from '../computer/computerControl';
import type { KeyboardControlService } from '../computer/keyboardControl';
import type { ClickKind } from '../computer/mouseTypes';
import type { ScreenBounds } from '../computer/mouseTypes';
import type { CapturedFrame } from '../vision/visionTypes';
import {
  readUiaSnapshot,
  visibleTextOf,
  isStopError,
  ObservationUnavailableError,
  isTextControlType,
  controlTypeName,
  type UiaContent,
  type UiaSnapshot,
} from './uiaSnapshot';

/** A local screen capture — never a model call. */
export type LocalCapture = () => Promise<CapturedFrame | null>;
/** Real screen size in pixels (cached; it does not change while running). */
export type ScreenBoundsReader = () => Promise<ScreenBounds | null>;

export interface KrishaDriverDeps {
  mouse: ComputerControlService;
  keyboard: KeyboardControlService;
  /** Local capture of the screen (no analysis, no model). */
  capture: LocalCapture;
  /** Real screen bounds in pixels. */
  screenBounds: ScreenBoundsReader;
  /** Foreground-window UI Automation reader (server route). Receives the run's cancellation signal. */
  uia?: (signal?: AbortSignal) => Promise<UiaSnapshot | null>;
  /** How long a capture may take before it counts as "no image" (ms). */
  captureTimeoutMs?: number;
  /** Optional callback for per-phase timing (start/end ms, Date.now() base). */
  onTiming?: (phase: string, startMs: number, endMs: number) => void;
}

/**
 * How long one capture may take. A capture that never settles is FATAL: the
 * runner checks its budget only BETWEEN steps, so a hanging observe() would
 * run past the goal budget and die on the agent-core step timeout instead of
 * finishing. A capture that does not answer in time is treated as "no image
 * this step" — the run continues on UI Automation text alone.
 */
const CAPTURE_TIMEOUT_MS = 5_000;

/**
 * Resolve to the value, or to null when the promise does not settle in time.
 * Never rejects: a late rejection must not become an unhandled rejection.
 */
function settleOrNull<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * The encoded frame is reused for this long. The runner polls the screen every
 * ~150 ms while it settles; re-encoding a JPEG on every poll would burn CPU
 * for no new information (change detection uses the UI Automation text).
 */
const FRAME_TTL_MS = 250;

/** A plain wait (the launch needs a moment for the shell to react). */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const NOT_READ_BECAUSE: Record<string, string> = {
  password: 'the control is a password field; its text is never read',
  'read-only': 'the control is read-only; its text is not read',
  'read-only-status-unknown': 'the control does not say whether it is read-only, so its text was not read',
  'text-read-budget': 'the window has more editable controls than are read in one look',
};

/**
 * The snapshot's statement about one control's text, in the runner's
 * vocabulary: read, unavailable (no text pattern), or inaccessible (never
 * read on purpose, or the read failed). "Could not read" and "read an empty
 * string" stay two different results all the way up.
 */
export function toContentRead(content: UiaContent | undefined): TextControl['content'] {
  if (!content) return { status: 'unavailable', detail: 'the snapshot did not report text for this control' };
  if (content.status === 'ok' || content.status === 'empty') {
    return { status: content.status, source: content.source, text: content.text, truncated: content.truncated };
  }
  if (content.status === 'unavailable') {
    return { status: 'unavailable', detail: 'the control does not expose its text through UI Automation (no ValuePattern or TextPattern)' };
  }
  if (content.status === 'error') {
    return { status: 'inaccessible', detail: `reading the text failed (${content.error.trim() || 'the text could not be read'})` };
  }
  if (content.status !== 'withheld' && content.status !== 'skipped') {
    return { status: 'inaccessible', detail: 'the text was not read' };
  }
  return { status: 'inaccessible', detail: NOT_READ_BECAUSE[content.reason] ?? `the text was not read (${content.reason})` };
}

/** The editable text controls of a snapshot (text inputs and documents only). */
export function textControlsOf(snapshot: UiaSnapshot | null): TextControl[] {
  if (!snapshot) return [];
  const out: TextControl[] = [];
  for (const e of snapshot.elements) {
    if (!isTextControlType(e.type)) continue;
    out.push({
      ...(e.id ? { id: e.id } : {}),
      name: e.name,
      type: controlTypeName(e.type) || 'unknown',
      ...(e.bounds ? { bounds: e.bounds } : {}),
      ...(typeof e.offscreen === 'boolean' ? { offscreen: e.offscreen } : {}),
      ...(typeof e.enabled === 'boolean' ? { enabled: e.enabled } : {}),
      content: toContentRead(e.content),
    });
  }
  return out;
}

export function createKrishaDriver(deps: KrishaDriverDeps): ComputerDriver {
  const { mouse, keyboard, capture, screenBounds } = deps;
  const readUia = deps.uia ?? ((signal?: AbortSignal) => readUiaSnapshot(signal));
  const captureTimeoutMs = deps.captureTimeoutMs ?? CAPTURE_TIMEOUT_MS;
  const onTiming = deps.onTiming;

  /** The cancellation signal of the run currently using the driver (see setAbortSignal). */
  let runSignal: AbortSignal | undefined;
  const throwIfAborted = () => {
    if (runSignal?.aborted) throw new AbortedError('the run was stopped');
  };

  const timed = async <T>(phase: string, fn: () => Promise<T>): Promise<T> => {
    if (!onTiming) return await fn();
    const startMs = Date.now();
    try {
      return await fn();
    } finally {
      onTiming(phase, startMs, Date.now());
    }
  };

  let bounds: ScreenBounds | null = null;
  let frame: { dataUrl: string; at: number } | null = null;

  const currentBounds = async (): Promise<ScreenBounds | null> => {
    if (bounds) return bounds;
    try {
      bounds = await screenBounds();
    } catch {
      bounds = null;
    }
    return bounds;
  };

  /** Local capture, cached briefly so settling polls stay cheap. */
  const currentFrame = async (): Promise<string | undefined> => {
    const now = Date.now();
    if (frame && now - frame.at < FRAME_TTL_MS) return frame.dataUrl;
    // Bounded: a capture that never answers must not hang the whole run.
    return await timed('capture', async () => {
      const captured = await settleOrNull(capture(), captureTimeoutMs);
      if (!captured?.dataUrl) return undefined;
      frame = { dataUrl: captured.dataUrl, at: now };
      return frame.dataUrl;
    });
  };

  /**
   * Read the foreground window, turning an active emergency stop into an abort.
   *
   * A TRANSIENT failure (the server hiccuped) is retried twice — the screen
   * settles and a run should not die because one poll missed. A REFUSAL (rate
   * limit, missing permission) is NOT retried: it is reported, because "I could
   * not look" must never look like "there was nothing there". A read that TIMED
   * OUT is not retried either: it already cost most of what one step may spend,
   * and a provider that did not answer in 20 s will not answer in the next 20.
   */
  const readForeground = async (): Promise<UiaSnapshot | null> => {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted();
      try {
        return await readUia(runSignal);
      } catch (err) {
        // A cancellation (emergency stop, step deadline, operator) stays an abort.
        if (err instanceof AbortedError) throw err;
        if (isStopError(err)) throw new AbortedError('the emergency stop is active');
        const transient =
          err instanceof ObservationUnavailableError && !err.timedOut && (err.status === 0 || err.status >= 500);
        if (!transient || attempt >= 2) throw err;
        // Short bounded retry: a transient hiccup should cost ~0.5 s total,
        // not 1.2 s of blind sleeps.
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
  };

  /**
   * Poll the foreground window at a short interval until `ready` is true or a
   * bounded deadline passes. Replaces long blind sleeps: the first moment the
   * UI is actually ready is the moment we move on.
   */
  const pollUntilReady = async (
    ready: (snapshot: UiaSnapshot | null) => boolean,
    timeoutMs: number,
    intervalMs = 100
  ): Promise<UiaSnapshot | null> => {
    const deadline = Date.now() + timeoutMs;
    let snapshot: UiaSnapshot | null = null;
    for (;;) {
      snapshot = await readForeground();
      if (ready(snapshot)) return snapshot;
      if (Date.now() >= deadline) return snapshot;
      await sleep(intervalMs);
    }
  };

  /**
   * Open an app through the Start-menu search — VERIFIED before typing.
   *
   * The app name has to land in the SEARCH BOX. A blind "win + type + enter"
   * types into whatever window happens to hold the focus (another app, a chat
   * box): that is both unsafe and unreliable. So the search box has to be
   * positively identified first — the foreground window is the SearchHost
   * ("Search", element "Search box"). A window that cannot be read is NOT
   * taken for the search box: nothing is typed until the search box is really
   * there.
   */
  const launchApp = async (app: string): Promise<void> => {
    return await timed('launch', async () => {
      const name = app.trim();
      const isSearch = (s: UiaSnapshot | null): boolean =>
        s !== null && (/\bsearch\b/i.test(s.title ?? '') || s.elements.some((e) => e.id === 'SearchTextBox' || /^search\s?box$/i.test(e.name ?? '')));

      await keyboard.pressKey('win', { verify: false }, runSignal);
      const search = await pollUntilReady(isSearch, 1500);
      if (!isSearch(search)) {
        throw new Error(
          `the Start-menu search did not open (the focused window is "${search?.title || 'not readable'}"), so the app name was not typed anywhere`
        );
      }

      await keyboard.type(name, { verify: false }, runSignal);
      // Poll for the typed query to be visible before committing with Enter.
      await pollUntilReady(
        (s) => s !== null && s.elements.some((e) => e.name?.toLowerCase().includes(name.toLowerCase())),
        800
      );

      await keyboard.pressKey('enter', { verify: false }, runSignal);
      // The search UI can stay on top briefly after Enter. Poll until it is
      // gone instead of sleeping a fixed 500 ms; the app window may be there.
      let after = await pollUntilReady((s) => !isSearch(s), 1500);
      if (isSearch(after)) {
        await keyboard.pressKey('escape', { verify: false }, runSignal);
        after = await pollUntilReady((s) => !isSearch(s), 500);
      }
      if (isSearch(after)) {
        throw new Error(`the Start-menu search is still in front, so ${name} could not be confirmed as open`);
      }
    });
  };

  return {
    capabilities: {
      // observe() fills activeWindow (the real foreground window title).
      activeWindow: true,
      // observe() fills visibleText (UI Automation accessible names).
      visibleText: true,
      // readElementText() is implemented — this is the reliable Calculator check.
      readElement: true,
      // The runner opens apps through the Start-menu search, and this driver
      // implements that launch NATIVELY (capabilities.launch = true) because
      // it has to VERIFY that the search box really has the focus before a
      // single character is typed (see launchApp below).
      launch: true,
      // No focus implementation: the runner refuses to type into the wrong
      // window instead of guessing which window to raise.
      focus: false,
      // uia-snapshot.ps1 now reports element bounds, but click_text grounding is
      // still not wired through perform(); keeping this false prevents
      // click_text recipes from clicking blind.
      clickText: false,
      // readTextControls() is implemented: the text of an editable control can
      // be read back and compared — the deterministic check for typing tasks.
      readContent: true,
    },

    setAbortSignal(signal: AbortSignal | undefined): void {
      runSignal = signal;
    },

    async observe(): Promise<RawObservation> {
      return await timed('observe', async () => {
        const snapshot = await readForeground();
        const boundsNow = await currentBounds();
        const image = await currentFrame();
        const observation: RawObservation = {};
        if (snapshot && snapshot.title) {
          observation.activeWindow = { title: snapshot.title, app: snapshot.app || undefined };
        }
        const text = visibleTextOf(snapshot);
        if (text !== undefined) observation.visibleText = text;
        if (image) observation.image = image;
        if (boundsNow) observation.screen = { width: boundsNow.width, height: boundsNow.height };
        if (snapshot) {
          if (snapshot.truncated) observation.snapshotTruncated = true;
          // Elements that have screen bounds (what grounding needs).
          const elements: ScreenElement[] = [];
          for (const e of snapshot.elements) {
            if (!e.bounds) continue;
            elements.push({ ...(e.id ? { id: e.id } : {}), name: e.name, role: controlTypeName(e.type) || undefined, bounds: e.bounds });
          }
          if (elements.length > 0) observation.elements = elements;
          // Editable text controls, listed separately: their text never enters
          // `visibleText`, which is what the model is shown.
          const textControls = textControlsOf(snapshot);
          if (textControls.length > 0) {
            observation.textControls = textControls;
            // Change detection must SEE typed text: accessible names do not
            // change when a document does, so without this a keystroke that
            // landed would look like "no effect".
            const digest = textControls
              .map((c) => (c.content.status === 'ok' || c.content.status === 'empty' ? `${c.content.text}\u0002${c.content.truncated ? 1 : 0}` : ''))
              .join('\u0003');
            observation.fingerprint = hashString(`${snapshot.title ?? ''}\u0001${text ?? ''}\u0001${digest}`);
          }
        }
        return observation;
      });
    },

    async perform(action: Action): Promise<void> {
      const phase = `action:${action.type}`;
      await timed(phase, async () => {
        // A run that was stopped (emergency stop, step deadline) performs no
        // further input. The signal is also handed to every service call, so a
        // call that is in flight when the stop comes fails fast.
        throwIfAborted();
        switch (action.type) {
        case 'click': {
          const kind: ClickKind = action.double ? 'double' : action.button === 'right' ? 'right' : 'left';
          // verify:false — the runner verifies by re-observing after the screen
          // settles; the service's own change detection would duplicate that.
          await mouse.click(kind, { coordinates: { x: action.x, y: action.y }, verify: false }, runSignal);
          return;
        }
        case 'move': {
          await mouse.moveTo({ coordinates: { x: action.x, y: action.y }, verify: false }, runSignal);
          return;
        }
        case 'type': {
          await keyboard.type(action.text, { verify: false }, runSignal);
          return;
        }
        case 'key': {
          const keys = action.keys.trim().toLowerCase();
          const parts = keys.split('+').map((p) => p.trim()).filter(Boolean);
          const main = parts.pop() ?? '';
          const modifiers = parts;
          if (modifiers.length === 0) {
            await keyboard.pressKey(main, { verify: false }, runSignal);
            return;
          }
          await keyboard.hotkey(modifiers, main, { verify: false }, runSignal);
          return;
        }
        case 'scroll': {
          const boundsNow = await currentBounds();
          const coordinates =
            action.x !== undefined && action.y !== undefined
              ? { x: action.x, y: action.y }
              : boundsNow
                ? { x: Math.round(boundsNow.width / 2), y: Math.round(boundsNow.height / 2) }
                : undefined;
          await mouse.scroll({ deltaY: action.dy, coordinates, verify: false }, runSignal);
          return;
        }
        case 'wait': {
          await new Promise((resolve) => setTimeout(resolve, action.ms));
          return;
        }
        case 'launch': {
          await launchApp(action.app);
          return;
        }
        case 'click_text': {
          throw new Error(`click_text("${action.text}") requires UI Automation element bounds, which this driver does not provide yet`);
        }
        default:
          throw new Error(`unsupported action ${(action as Action).type}`);
      }
    });
    },

    async readElementText(query: ElementQuery): Promise<string | null> {
      return await timed('readElement', async () => {
        const snapshot = await readForeground();
      if (!snapshot) return null;
      if (query.automationId) {
        const byId = snapshot.elements.find((e) => e.id === query.automationId);
        if (byId) return byId.name || null;
      }
      if (query.name) {
        const needle = query.name.toLowerCase();
        const byName = snapshot.elements.find((e) => e.name.toLowerCase() === needle);
        if (byName) return byName.name || null;
      }
      if (query.role) {
        const role = query.role.toLowerCase();
        const byRole = snapshot.elements.find((e) => e.id.toLowerCase() === role || e.name.toLowerCase() === role);
        if (byRole) return byRole.name || null;
      }
      return null;
      });
    },

    /**
     * A FRESH read of the foreground window's editable controls. The verifier
     * calls this itself, so its evidence is a second look and not the same
     * observation the decider acted on.
     */
    async readTextControls(): Promise<TextControlsRead> {
      return await timed('readTextControls', async () => {
        const snapshot = await readForeground();
        if (!snapshot) throw new ObservationUnavailableError('the screen observation produced no result');
        return {
          ...(snapshot.title ? { window: { title: snapshot.title, app: snapshot.app || undefined } } : {}),
          controls: textControlsOf(snapshot),
          ...(snapshot.truncated ? { truncated: true } : {}),
        };
      });
    },
  };
}
