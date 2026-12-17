/**
 * Voice session controller — the seam between the wake-word listener and the
 * conversational turn manager.
 *
 * It buffers final speech chunks until a short silence marks the end of the
 * request, then delegates conversation state to the EXISTING pipeline —
 *   - `WakeWordManager` owns the microphone, the wake-word match and the
 *     echo guard (it delivers one final utterance at a time, and never
 *     delivers Krisha's own voice);
 *   - `ConversationTurnManager` owns the session counter, the logical state
 *     and the turn lifecycle.
 *
 * This keeps interim recognition noise out of chat and joins adjacent final
 * results into one user request.
 */
import type { WakeWordResult } from './wakeWordListener';
import {
  getConversationTurnManager,
  DEFAULT_SESSION_COMMANDS,
  MIN_SESSION_COMMAND_CHARS,
  type ConversationTurnManager,
} from './conversationTurnManager';

/** Quiet period that lets adjacent SpeechRecognition finals form one request. */
export const VOICE_COMMAND_ENDPOINT_SILENCE_MS = 950;
/** Time to wait after the wake word if no instruction starts. */
export const VOICE_WAKE_COMMAND_TIMEOUT_MS = 8000;

export interface VoiceSessionControllerOptions {
  /** Send an accepted user command into the chat pipeline. */
  sendCommand: (text: string) => void;
  /** How many commands one wake word unlocks (default 2). */
  maxCommands?: number;
  /** Quiet time after a final transcript before it is sent (0 disables buffering). */
  endpointSilenceMs?: number;
  /** How long a wake session waits for its first instruction (0 disables expiry). */
  wakeCommandTimeoutMs?: number;
  /** Maximum time a recognized request waits for an in-flight reply to finish. */
  busyRetryWindowMs?: number;
  /** Turn manager to use (defaults to the app singleton). */
  turnManager?: ConversationTurnManager;
  /** Called right after a wake word opened a new session. */
  onSessionOpened?: (sessionId: number) => void;
  /**
   * True while the chat pipeline cannot take a new message. Accepted speech
   * waits briefly for this flag to clear before it consumes a command slot.
   */
  isBusy?: () => boolean;
}

export class VoiceSessionController {
  private readonly sendCommand: (text: string) => void;
  private readonly maxCommands: number;
  private readonly turnManager: ConversationTurnManager;
  private readonly onSessionOpened?: (sessionId: number) => void;
  private readonly isBusy?: () => boolean;
  private readonly endpointSilenceMs: number;
  private readonly wakeCommandTimeoutMs: number;
  private readonly busyRetryWindowMs: number;
  private pendingText = '';
  private pendingSessionId: number | null = null;
  private pendingSince = 0;
  private endpointTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: VoiceSessionControllerOptions) {
    this.sendCommand = options.sendCommand;
    this.maxCommands = options.maxCommands ?? DEFAULT_SESSION_COMMANDS;
    this.turnManager = options.turnManager ?? getConversationTurnManager();
    this.onSessionOpened = options.onSessionOpened;
    this.isBusy = options.isBusy;
    this.endpointSilenceMs = Math.max(0, options.endpointSilenceMs ?? 0);
    this.wakeCommandTimeoutMs = Math.max(0, options.wakeCommandTimeoutMs ?? 0);
    this.busyRetryWindowMs = Math.max(0, options.busyRetryWindowMs ?? 8000);
  }

  /**
   * A wake word was matched. Opens a FRESH session (the counter restarts at
   * zero) and queues any command spoken in the same utterance.
   *
   * Returns true when an inline command was queued.
   */
  handleWakeWord(res: WakeWordResult): boolean {
    const mgr = this.turnManager;
    // A new wake word always means a new session (counter reset).
    this.clearPendingCommand();
    this.clearSessionTimeout();
    const sessionId = mgr.openVoiceSession(this.maxCommands);
    this.onSessionOpened?.(sessionId);
    if (this.wakeCommandTimeoutMs > 0) {
      this.sessionTimeoutTimer = setTimeout(() => {
        this.sessionTimeoutTimer = null;
        const current = mgr.getVoiceSessionDiagnostics();
        if (current.active && current.sessionId === sessionId && current.commandCount === 0) {
          mgr.closeVoiceSession();
        }
      }, this.wakeCommandTimeoutMs);
    }

    const inline = (res.command || '').trim();
    if (inline.length > 1) {
      return this.queueCommand(inline, sessionId);
    }
    return false;
  }

  /**
   * A final utterance that is NOT a wake word.
   *
   * While a session is open the utterance is the NEXT command of that
   * session. With no session open the existing free-form live-follow-up
   * pathway applies.
   *
   * Returns true when the utterance was queued for endpointing.
   */
  handleUtterance(text: string): boolean {
    const mgr = this.turnManager;
    const trimmed = (text || '').trim();
    if (!trimmed) return false;

    if (mgr.isAwaitingSessionCommand()) {
      return this.queueCommand(trimmed, mgr.getVoiceSessionDiagnostics().sessionId);
    }

    if (!mgr.canAcceptLiveFollowUp(trimmed)) return false;
    return this.queueCommand(trimmed, null);
  }

  /** Manual stop: close the session cleanly. */
  stop(): void {
    this.clearPendingCommand();
    this.clearSessionTimeout();
    this.turnManager.closeVoiceSession();
  }

  private queueCommand(text: string, sessionId: number | null): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;

    if (this.pendingText && this.pendingSessionId !== sessionId) {
      this.clearPendingCommand();
    }
    this.pendingText = this.pendingText ? `${this.pendingText} ${trimmed}` : trimmed;
    this.pendingSessionId = sessionId;
    if (!this.pendingSince) this.pendingSince = Date.now();
    if (sessionId !== null && trimmed.length >= MIN_SESSION_COMMAND_CHARS) {
      this.clearSessionTimeout();
    }

    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.clearEndpointTimer();
    if (this.endpointSilenceMs === 0) {
      return this.flushPendingCommand();
    }
    this.endpointTimer = setTimeout(() => {
      this.endpointTimer = null;
      this.flushPendingCommand();
    }, this.endpointSilenceMs);
    return true;
  }

  private flushPendingCommand(): boolean {
    const text = this.pendingText.trim();
    const sessionId = this.pendingSessionId;
    if (!text) {
      this.clearPendingCommand();
      return false;
    }

    const mgr = this.turnManager;
    if (sessionId !== null) {
      const diagnostics = mgr.getVoiceSessionDiagnostics();
      if (!diagnostics.active || diagnostics.sessionId !== sessionId || !mgr.isAwaitingSessionCommand()) {
        this.clearPendingCommand();
        return false;
      }
      if (text.length < MIN_SESSION_COMMAND_CHARS) {
        this.clearPendingCommand();
        return false;
      }
      if (!mgr.canAcceptSessionCommand(text) || this.isBusy?.()) {
        return this.retryWhileBusy();
      }

      const turnId = mgr.beginTurn('voice_session');
      if (turnId === null) return this.retryWhileBusy();
      const accepted = mgr.acceptVoiceCommand(text, turnId);
      if (!accepted.accepted) {
        mgr.failTurn(turnId);
        this.clearPendingCommand();
        return false;
      }
      // The command is being answered now. Voice turns start in 'listening'
      // (wake/heard state), so without this transition the session state would
      // read CONTINUOUS_CONVERSATION while the reply is already in flight —
      // and a second utterance could be accepted during processing.
      mgr.beginProcessing(turnId);
      this.clearPendingCommand();
      this.sendCommand(text);
      return true;
    }

    if (!mgr.canAcceptLiveFollowUp(text)) {
      this.clearPendingCommand();
      return false;
    }
    if (this.isBusy?.()) return this.retryWhileBusy();
    const followUpId = mgr.beginTurn('voice_followup');
    if (followUpId === null) return this.retryWhileBusy();
    mgr.beginProcessing(followUpId);
    this.clearPendingCommand();
    this.sendCommand(text);
    return true;
  }

  private retryWhileBusy(): boolean {
    if (Date.now() - this.pendingSince >= this.busyRetryWindowMs) {
      const sessionId = this.pendingSessionId;
      this.clearPendingCommand();
      if (sessionId !== null) {
        const session = this.turnManager.getVoiceSessionDiagnostics();
        if (session.active && session.sessionId === sessionId && session.commandCount === 0) {
          this.turnManager.closeVoiceSession();
        }
      }
      return false;
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flushPendingCommand();
    }, 250);
    return true;
  }

  private clearEndpointTimer(): void {
    if (this.endpointTimer) clearTimeout(this.endpointTimer);
    this.endpointTimer = null;
  }

  private clearSessionTimeout(): void {
    if (this.sessionTimeoutTimer) clearTimeout(this.sessionTimeoutTimer);
    this.sessionTimeoutTimer = null;
  }

  private clearPendingCommand(): void {
    this.clearEndpointTimer();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pendingText = '';
    this.pendingSessionId = null;
    this.pendingSince = 0;
  }
}

// ------------------------------------------------------------------ singleton

let singleton: VoiceSessionController | null = null;

/**
 * The app-wide controller. `sendCommand` is supplied lazily by the App so the
 * controller never captures a stale React closure.
 */
export function getVoiceSessionController(
  options?: VoiceSessionControllerOptions
): VoiceSessionController {
  if (!singleton) {
    if (!options) throw new Error('VoiceSessionController requires options on first use');
    singleton = new VoiceSessionController(options);
  }
  return singleton;
}

export function resetVoiceSessionControllerForTests(): void {
  singleton = null;
}
