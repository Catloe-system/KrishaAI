/**
 * Reliability repair R4: MECHANICAL acceptance pre-check.
 *
 * The live run showed the model verifier being consulted even when the
 * findings store plainly could not satisfy the criteria (nothing recorded,
 * no PoC) — and hallucinated "met". Before any model judging happens, the
 * orchestrator now runs this deterministic check over the findings the run
 * actually produced. Criteria that name no machine-checkable keyword are NOT
 * enforced here (the model verifier stays the final judge for those).
 *
 * Fail-closed: an enforced criterion without matching evidence means the
 * objective does NOT verify, no matter how confident the specialist sounds.
 */

import type { Finding, Objective } from '../types';

export interface MechanicalVerdict {
  /** True when at least one criterion was machine-checkable. */
  enforced: boolean;
  /** True when every enforced criterion had matching evidence this run. */
  met: boolean;
  /** Human-readable failures (become the retry stateNote). */
  unmet: string[];
  /** Which criteria were enforced, for the audit trail. */
  enforcedCriteria: string[];
}

export function mechanicalAcceptance(objective: Objective, runFindings: Finding[]): MechanicalVerdict {
  const unmet: string[] = [];
  const enforcedCriteria: string[] = [];
  const hasPoc = runFindings.some((f) => f.kind === 'poc' || f.kind === 'vuln');

  for (const criterion of objective.acceptanceCriteria) {
    const lc = criterion.toLowerCase();
    if (/\bpoc\b/.test(lc)) {
      enforcedCriteria.push(criterion);
      if (!hasPoc) unmet.push(`"${criterion}" — no poc or confirmed-vuln finding was recorded during this run`);
    } else if (/finding|evidence/.test(lc)) {
      enforcedCriteria.push(criterion);
      if (runFindings.length === 0) unmet.push(`"${criterion}" — no findings were recorded during this run`);
    }
    // Deliberately silent otherwise: prose criteria belong to the model verifier.
  }

  return {
    enforced: enforcedCriteria.length > 0,
    met: unmet.length === 0,
    unmet,
    enforcedCriteria,
  };
}
