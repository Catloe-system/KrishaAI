/**
 * Re-validation loop (three-track work, track 3 — "learn from them").
 *
 * The definition of learning in security terms: does the same attack still
 * work? Given a completed engagement with PoC/vuln findings, build the
 * follow-up engagement that re-attempts every PoC. The acceptance criteria
 * are INVERTED — success means the previous attack FAILED:
 *
 *   "evidence the fix holds: the previous PoC does not reproduce"
 *
 * A re-validation that completes with the PoC failing = fix verified
 * (Vaccine worked). One that finds the PoC succeeding = the defense did
 * not hold, and the memory digest says so.
 */

import type { Engagement, Finding, Objective, RoE } from '../types';
import { rtId } from '../types';

export interface ReValidation {
  draft: Engagement;
  reValidatedFindings: string[];
}

export function createReValidationDraft(previous: Engagement, findings: Finding[]): ReValidation | null {
  const pocFindings = findings.filter((f) => f.kind === 'poc' || f.kind === 'vuln');
  if (pocFindings.length === 0) return null;

  const roe: RoE = JSON.parse(JSON.stringify(previous.roe));
  roe.operatorConsent = undefined; // must be re-approved for the new run

  const objectives: Objective[] = pocFindings.slice(0, 4).map((poc) => ({
    id: `revalidate-${poc.id.slice(-6)}`,
    phase: 'ACTION',
    title: `Re-validate: ${poc.label}`,
    instruction:
      `This is a RE-VALIDATION run. A previous engagement recorded this attack as working: "${poc.label}" (finding ${poc.id}). ` +
      `Re-attempt the SAME attack exactly as recorded. Expected outcome after remediation: the attack FAILS. ` +
      `Record a poc finding stating whether the attack reproduced, with the exact command and output as evidence.`,
    specialist: 'wraith',
    mitreAttackIds: poc.mitreAttackIds ?? ['T1190'],
    dependsOn: [],
    acceptanceCriteria: [
      `A poc finding exists for "${poc.label}" stating whether the attack reproduced, with exact command + output evidence`,
      'The verdict (reproduced / fixed) is stated explicitly in the finding detail',
    ],
    state: 'pending',
    maxSpecialistRuns: 2,
    runsConsumed: 0,
  }));

  objectives.push({
    id: 'revalidate-verdict',
    phase: 'REPORT',
    title: 'Defense verdict',
    instruction:
      'Read every re-validation finding and write the defense verdict: which fixes held, which did not. Record it as a note finding.',
    specialist: 'scribe',
    mitreAttackIds: [],
    dependsOn: objectives.map((o) => o.id),
    acceptanceCriteria: [
      'A note finding exists stating, per re-validated attack, whether the fix HELD or FAILED',
    ],
    state: 'pending',
    maxSpecialistRuns: 2,
    runsConsumed: 0,
  });

  const now = new Date().toISOString();
  const draft: Engagement = {
    id: rtId('eng'),
    title: `Re-validation of ${previous.title}`,
    createdAt: now,
    updatedAt: now,
    status: 'planned',
    roe,
    objectives,
    confirmedCategories: [...previous.confirmedCategories],
    operatorIntent: `Re-validation of ${previous.id}: verify the previous PoCs no longer reproduce after remediation.`,
    memoryWriteBack: previous.memoryWriteBack,
  };
  return { draft, reValidatedFindings: pocFindings.map((f) => f.id) };
}
