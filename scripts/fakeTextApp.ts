/**
 * fakeTextApp.ts — TEST ONLY. A synthetic "Notepad" that implements the same
 * ComputerDriver contract the real driver does — a window, an editable text
 * control whose text changes as keystrokes land, a content-aware fingerprint
 * and a FRESH read on every readTextControls() — so the text-entry workflow
 * can be exercised end to end with no desktop, no PowerShell and no UI
 * Automation. Everything here is synthetic: the document is a string.
 *
 * It models what makes real typing hard: an app that opens late, a window
 * that steals the focus after the launch, keystrokes that are dropped or
 * swallowed, a text control that exposes no text pattern, and a snapshot that
 * reports no control at all.
 *
 * Usage mirrors src/agent/computerUseGoal/simDesktop.ts (the reference suite's
 * fake desktop): create a FakeClock, pass it in, and wire `clock.onAdvance`.
 */
import {
  AbortedError,
  hashString,
  type Action,
  type Clock,
  type ComputerDriver,
  type DriverCapabilities,
  type RawObservation,
  type TextControl,
  type TextControlsRead,
} from '../src/agent/computerUseGoal/computerUseTypes';

export class FakeClock implements Clock {
  t = 1_700_000_000_000;
  onAdvance?: () => void;
  now(): number {
    return this.t;
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new AbortedError();
    this.t += ms;
    this.onAdvance?.();
  }
}

export const NOTEPAD_TITLE = 'Untitled - Notepad';

export interface FakeTextAppOptions {
  clock: FakeClock;
  /** Notepad is already open and in front. */
  startOpen?: boolean;
  /** The title of the window that is in front at the start (default: Krisha). */
  startWindow?: string;
  /** The window in front has NO editable text control. */
  noTextControl?: boolean;
  /** Launching never produces a Notepad window. */
  neverOpen?: boolean;
  launchDelayMs?: number;
  /** A chat window takes the front right after Notepad opens (focus theft). */
  stealFocus?: boolean;
  /** This many characters are dropped from the start of EVERY typed text. */
  dropChars?: number;
  /** The editor adds this after every typed text (an auto-completed bracket, a stray character). */
  typedSuffix?: string;
  /** Typed text never reaches the document. */
  swallowKeys?: boolean;
  /** What the text control exposes. Default 'readable'. */
  exposes?: 'readable' | 'unavailable' | 'password' | 'readonly-unknown' | 'error';
  /** The document's text at the start. */
  initialText?: string;
  /** The snapshot was cut short. */
  truncated?: boolean;
  /** The text control reports no screen bounds. */
  noBounds?: boolean;
  /** What Windows opened instead of Notepad (e.g. a Store prompt). */
  openTitle?: string;
  /** Line ending the editor reports for a line break. Default "\r\n" (what a Windows editor reports). */
  eol?: string;
  /** Whether the driver can bring a window to the front. Default true; the real driver cannot. */
  focus?: boolean;
}

export class FakeTextApp {
  readonly log: Action[] = [];
  /** Text typed while Notepad was NOT in front. */
  readonly stray: string[] = [];
  readonly clock: FakeClock;
  /** The document. */
  doc: string;
  notepadOpen: boolean;
  /** Title of the window in front. */
  active: string;
  /** How many times readTextControls() took a fresh look. */
  reads = 0;
  /** Every signal the driver was given, in order (runSignal bookkeeping). */
  readonly signals: (AbortSignal | undefined)[] = [];
  readonly caps: DriverCapabilities;
  readonly driver: ComputerDriver;
  private scheduled: { at: number; fn: () => void }[] = [];
  private selectAll = false;

  constructor(private o: FakeTextAppOptions) {
    this.clock = o.clock;
    this.doc = o.initialText ?? '';
    this.notepadOpen = !!o.startOpen;
    this.active = o.startOpen ? NOTEPAD_TITLE : (o.startWindow ?? 'Krisha');
    this.caps = { activeWindow: true, visibleText: true, readElement: false, launch: true, focus: o.focus !== false, readContent: true };
    const self = this;
    this.driver = {
      capabilities: this.caps,
      observe: () => self.observe(),
      perform: (a) => self.perform(a),
      readTextControls: () => self.readTextControls(),
      setAbortSignal: (signal) => {
        self.signals.push(signal);
      },
    };
  }

  /** Run whatever the clock has made due. */
  pump(): void {
    const now = this.o.clock.now();
    const due = this.scheduled.filter((e) => e.at <= now).sort((a, b) => a.at - b.at);
    this.scheduled = this.scheduled.filter((e) => e.at > now);
    for (const e of due) e.fn();
  }

  private inNotepad(): boolean {
    return this.notepadOpen && this.active === NOTEPAD_TITLE;
  }

  async perform(a: Action): Promise<void> {
    this.pump();
    this.log.push(a);
    switch (a.type) {
      case 'launch': {
        const delay = this.o.launchDelayMs ?? 600;
        this.scheduled.push({
          at: this.clock.now() + delay,
          fn: () => {
            if (this.o.neverOpen) return;
            this.notepadOpen = this.o.openTitle === undefined;
            this.active = this.o.openTitle ?? NOTEPAD_TITLE;
            if (this.o.stealFocus) this.active = 'Messenger';
          },
        });
        return;
      }
      case 'focus': {
        if (this.o.focus === false) throw new Error('this driver cannot focus windows');
        if (!this.notepadOpen) throw new Error(`no window titled "${a.title}"`);
        this.active = NOTEPAD_TITLE;
        return;
      }
      case 'click':
      case 'move':
      case 'scroll':
      case 'wait':
        return;
      case 'key': {
        // Ctrl+A selects everything: the next typed text REPLACES the document.
        if (a.keys === 'ctrl+a' && this.inNotepad()) this.selectAll = true;
        return;
      }
      case 'type': {
        if (!this.inNotepad()) {
          this.stray.push(a.text);
          return;
        }
        if (this.o.swallowKeys) return;
        if (this.selectAll) {
          this.doc = '';
          this.selectAll = false;
        }
        this.doc += a.text.slice(this.o.dropChars ?? 0) + (this.o.typedSuffix ?? '');
        return;
      }
    }
  }

  /** What the text control exposes, in the driver's vocabulary. */
  private content(): TextControl['content'] {
    switch (this.o.exposes ?? 'readable') {
      case 'unavailable':
        return { status: 'unavailable', detail: 'the control does not expose its text through UI Automation (no ValuePattern or TextPattern)' };
      case 'password':
        return { status: 'inaccessible', detail: 'the control is a password field; its text is never read' };
      case 'readonly-unknown':
        return { status: 'inaccessible', detail: 'the control does not say whether it is read-only, so its text was not read' };
      case 'error':
        return { status: 'inaccessible', detail: 'reading the text failed (E_FAIL)' };
      default: {
        const text = this.doc.replace(/\n/g, this.o.eol ?? '\r\n');
        return { status: text.length === 0 ? 'empty' : 'ok', source: 'text', text, truncated: false };
      }
    }
  }

  /** The editable text controls of the window in front (none in other windows). */
  textControls(): TextControl[] {
    if (this.o.noTextControl || !this.inNotepad()) return [];
    return [
      {
        id: '15',
        name: 'Text editor',
        type: 'Document',
        ...(this.o.noBounds ? {} : { bounds: { x: 8, y: 40, width: 1000, height: 600 } }),
        enabled: true,
        offscreen: false,
        content: this.content(),
      },
    ];
  }

  async observe(): Promise<RawObservation> {
    this.pump();
    const isNotepad = this.inNotepad();
    const raw: RawObservation = {
      activeWindow: { title: this.active, app: isNotepad ? 'notepad' : 'other' },
      visibleText: `${this.active}\nFile Edit View Help`,
      screen: { width: 1920, height: 1080 },
      ...(this.o.truncated ? { snapshotTruncated: true } : {}),
    };
    const controls = this.textControls();
    if (controls.length > 0) {
      raw.textControls = controls;
      // Like the real driver: the fingerprint must SEE typed text.
      raw.fingerprint = hashString(`${this.active}\u0001${this.doc}`);
    }
    return raw;
  }

  async readTextControls(): Promise<TextControlsRead> {
    this.reads++;
    const controls = this.textControls();
    return {
      window: { title: this.active, app: this.inNotepad() ? 'notepad' : 'other' },
      controls,
      ...(this.o.truncated ? { truncated: true } : {}),
    };
  }

  /** How often a text was typed into the document. */
  typedTexts(): string[] {
    return this.log.filter((a): a is Extract<Action, { type: 'type' }> => a.type === 'type').map((a) => a.text);
  }
}

/** Build a world: a clock and the app wired to it. */
export function textWorld(o: Omit<FakeTextAppOptions, 'clock'> = {}): { clock: FakeClock; app: FakeTextApp } {
  const clock = new FakeClock();
  const app = new FakeTextApp({ clock, ...o });
  clock.onAdvance = () => app.pump();
  return { clock, app };
}
