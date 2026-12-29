/**
 * Red Team Plane — output tiering (Red Team Phase 0).
 *
 * Port of Decepticon's tiered output handling (their thresholds, proven
 * numbers): inline small output into the specialist context, offload large
 * output to the engagement evidence store, watchdog-kill runaway output.
 * Raw tool output is evidence; the prompt only ever sees a bounded digest.
 */

export const TIER_INLINE_MAX = 15_000;      // ≤ 15K chars → inline
export const TIER_OFFLOAD_MAX = 100_000;    // 15K–100K → offload + digest
export const WATCHDOG_OUTPUT_MAX = 5_000_000; // > 5M → kill, keep partial
export const DIGEST_HEAD_CHARS = 2_000;
export const DIGEST_TAIL_CHARS = 2_000;

export type OutputTier = 'inline' | 'offload' | 'watchdog';

export function classifyOutput(output: string): OutputTier {
  if (output.length <= TIER_INLINE_MAX) return 'inline';
  if (output.length <= TIER_OFFLOAD_MAX) return 'offload';
  return 'watchdog';
}

/** Head + tail digest for offloaded evidence. Bounded, deterministic. */
export function buildDigest(output: string, evidencePath?: string): string {
  const lines = output.split('\n').length;
  const header = `[output offloaded: ${output.length} chars, ${lines} lines${evidencePath ? `, evidence: ${evidencePath}` : ''}]`;
  if (output.length <= DIGEST_HEAD_CHARS + DIGEST_TAIL_CHARS) {
    return `${header}\n${output}`;
  }
  const head = output.slice(0, DIGEST_HEAD_CHARS);
  const tail = output.slice(-DIGEST_TAIL_CHARS);
  return `${header}\n--- head ---\n${head}\n--- tail ---\n${tail}`;
}

/**
 * Decide what the specialist's prompt gets, given captured output.
 * Returns the text to inline (never unbounded) plus the tier decision.
 */
export function tierOutput(output: string, evidencePath?: string): {
  tier: OutputTier;
  promptText: string;
  truncated: boolean;
} {
  const tier = classifyOutput(output);
  if (tier === 'inline') {
    return { tier, promptText: output, truncated: false };
  }
  if (tier === 'offload') {
    return { tier, promptText: buildDigest(output, evidencePath), truncated: true };
  }
  // Watchdog tier: the EXECUTOR is expected to have killed the command;
  // if raw output still reached here, give the model the smallest legal hint.
  return {
    tier,
    promptText: buildDigest(output.slice(0, TIER_OFFLOAD_MAX), evidencePath) +
      '\n[WATCHDOG: output exceeded the 5M char cap — command was killed]',
    truncated: true,
  };
}
