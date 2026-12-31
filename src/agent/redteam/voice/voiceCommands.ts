/**
 * Red Team Plane — voice command bridge (Phase 3 groundwork).
 *
 * Deterministic intent parsing for operator utterances ("Krisha, status",
 * "approve", "abort the engagement", "start an engagement against ...").
 * The parser is PURE and model-free: fast, predictable, and unspoofable by
 * fuzzy semantics. Krisha's existing chat/TTS pipeline routes matching
 * utterances here (POST /api/redteam/voice) and speaks `spoken` back.
 *
 * SAFETY: voice "approve" only ever resolves commands ALREADY QUEUED by
 * the HITL interrupt flow — it can never originate an action. The
 * wake-word + confirmation-phrase requirement lives upstream in Krisha's
 * voice stack (blueprint §12: TTS never speaks the confirmation phrase).
 */

export type VoiceIntent =
  | { intent: 'status' }
  | { intent: 'list' }
  | { intent: 'start'; target?: string }
  | { intent: 'pause' }
  | { intent: 'resume' }
  | { intent: 'abort' }
  | { intent: 'approve' }
  | { intent: 'deny' }
  | { intent: 'report' }
  | { intent: 'help' }
  | { intent: 'unknown' };

const HAS = (text: string, re: RegExp): boolean => re.test(text);

/**
 * Parse an utterance. Order matters: the more specific intents are matched
 * before the generic ones. Unknown → 'unknown' (the caller answers with
 * help text instead of guessing).
 */
export function parseVoiceIntent(raw: string): VoiceIntent {
  const text = (raw ?? '').toLowerCase().trim();
  if (!text) return { intent: 'unknown' };

  if (HAS(text, /\b(status|how.{0,10}(engagement|scan|going)|what.{0,15}(status|state))\b/)) {
    return { intent: 'status' };
  }
  if (HAS(text, /\b(list|which|what) (engagements|assessments|scans)\b/) || /\bshow (engagements|me the list)\b/.test(text)) {
    return { intent: 'list' };
  }
  if (HAS(text, /\b(approve|confirmed|go ahead|allow it)\b/)) {
    return { intent: 'approve' };
  }
  if (HAS(text, /\b(deny|reject|veto|no,? (don'?t|do not))\b/)) {
    return { intent: 'deny' };
  }
  if (HAS(text, /\b(abort|kill|cancel) (the |this )?(engagement|assessment|everything|run)\b/) || /\bemergency (stop|abort)\b/.test(text)) {
    return { intent: 'abort' };
  }
  if (HAS(text, /\b(pause|hold) (the |this )?(engagement|assessment|run)\b/)) {
    return { intent: 'pause' };
  }
  if (HAS(text, /\b(resume|continue) (the |this )?(engagement|assessment|run)\b/)) {
    return { intent: 'resume' };
  }
  if (HAS(text, /\b(report|read (the |me the )?report|summarize|summary)\b/)) {
    return { intent: 'report' };
  }
  // "start an engagement against 192.168.56.20" — extract a target if spoken.
  const startMatch = text.match(
    /\b(?:start|begin|run|launch|kick off)\b.{0,30}?\b(?:engagement|assessment|scan)\b(?:\s+(?:against|on|of|targeting)\s+((?:\d{1,3}\.){3}\d{1,3}|[a-z0-9.-]+\.[a-z]{2,}))?/
  );
  if (startMatch) {
    return { intent: 'start', target: startMatch[1] };
  }
  if (HAS(text, /\b(help|what can (you|we) do|commands)\b/)) {
    return { intent: 'help' };
  }
  return { intent: 'unknown' };
}

// ---------------------------------------------------------------------------
// Spoken-response helpers (TTS-ready, no jargon dumps)
// ---------------------------------------------------------------------------

export interface VoiceContext {
  activeTitle?: string;
  activeStatus?: string;
  currentObjective?: string;
  findingsCount?: number;
  pendingApprovals?: number;
  engagementCount?: number;
}

export function spokenFor(intent: VoiceIntent, ctx: VoiceContext): string {
  switch (intent.intent) {
    case 'status': {
      if (!ctx.activeTitle) return 'No engagement is currently running. Say "start an engagement" to begin one.';
      const approvalPart = (ctx.pendingApprovals ?? 0) > 0
        ? ` There ${(ctx.pendingApprovals ?? 0) > 1 ? 'are' : 'is'} ${ctx.pendingApprovals} command${(ctx.pendingApprovals ?? 0) > 1 ? 's' : ''} waiting for your approval.`
        : '';
      return `Engagement ${ctx.activeTitle} is ${ctx.activeStatus}. Currently working: ${ctx.currentObjective ?? 'nothing pending'}. ${ctx.findingsCount ?? 0} findings so far.${approvalPart}`;
    }
    case 'list':
      return `You have ${ctx.engagementCount ?? 0} engagement${(ctx.engagementCount ?? 1) === 1 ? '' : 's'} on record.`;
    case 'approve':
      return (ctx.pendingApprovals ?? 0) > 0
        ? 'Approved. The command is now running inside the sandbox.'
        : 'Nothing is waiting for approval right now.';
    case 'deny':
      return (ctx.pendingApprovals ?? 0) > 0
        ? 'Denied. The specialist was told to adapt within scope.'
        : 'Nothing is waiting for approval right now.';
    case 'abort':
      return ctx.activeTitle
        ? `Engagement ${ctx.activeTitle} aborted. All sandbox commands were killed.`
        : 'No engagement was running, so there was nothing to abort.';
    case 'pause':
      return ctx.activeTitle ? `Engagement ${ctx.activeTitle} paused.` : 'Nothing to pause.';
    case 'resume':
      return ctx.activeTitle ? `Resuming ${ctx.activeTitle}.` : 'No paused engagement found.';
    case 'report':
      return (ctx.findingsCount ?? 0) > 0
        ? `The engagement has ${ctx.findingsCount} findings. The full report is on the dashboard, and as a file in the engagement folder.`
        : 'No findings recorded yet, so there is nothing to report.';
    case 'start':
      return 'Drafting a new lab engagement. Confirm the scope on the dashboard, then say "start".';
    case 'help':
      return 'You can say: status, list engagements, start an engagement against a target, approve, deny, pause, resume, abort, or report.';
    case 'unknown':
    default:
      return "I didn't catch a red-team command in that. Say help for what I can do.";
  }
}
