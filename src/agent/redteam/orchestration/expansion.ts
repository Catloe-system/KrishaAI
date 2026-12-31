/**
 * Dynamic objective injection (three-track work, track 2 + 3).
 *
 * Port of Decepticon's OPPLAN `objective_expand`: when the vuln-research
 * objective completes, the orchestrator consults this hook and INJECTS
 * exploit objectives for every CONFIRMED vulnerability — bounded, RoE-
 * checked (a vuln whose target left the allowlist is skipped, not exploited),
 * and dependent on the vuln-research objective so ordering stays sound.
 *
 * This is the mechanism that makes Krisha's assessments *adaptive*: the
 * plan she starts with is not the plan she finishes with.
 */

import type { Engagement, Finding, Objective } from '../types';
import { buildAllowlist, targetInScope } from '../guardrails/targetAllowlist';

export const MAX_INJECTED_OBJECTIVES = 4;

export interface InjectedObjective extends Objective {
  /** Which confirmed vuln produced this objective (audit). */
  vulnFindingId: string;
}

/**
 * Build exploit objectives from CONFIRMED vuln findings. Skips:
 *   - findings whose target is no longer in the RoE allowlist (fail-safe)
 *   - findings already covered by an existing objective (no dupes)
 *
 * SIDE EFFECT (intentional): every REPORT-phase objective is re-chained to
 * also depend on the injected exploit objectives — the report must reflect
 * what the exploits found, never race ahead of them.
 */
export function expandAfterVulnResearch(engagement: Engagement, findings: Finding[]): InjectedObjective[] {
  const allow = buildAllowlist(engagement.roe.targets);
  const confirmed = findings.filter((f) => f.kind === 'vuln' && f.pipeline?.stage === 'confirmed');
  const existingTitles = new Set(engagement.objectives.map((o) => o.title.toLowerCase()));
  const injected: InjectedObjective[] = [];

  for (const vuln of confirmed) {
    if (injected.length >= MAX_INJECTED_OBJECTIVES) break;
    if (!vuln.target || !targetInScope(vuln.target, allow)) continue;
    const title = `Exploit: ${vuln.label}`;
    if (existingTitles.has(title.toLowerCase())) continue;
    existingTitles.add(title.toLowerCase());
    const cve = vuln.pipeline?.cve;
    injected.push({
      id: `exploit-${vuln.id.slice(-6)}`,
      vulnFindingId: vuln.id,
      phase: 'ACTION',
      title,
      instruction:
        `Read finding ${vuln.id} (${vuln.label}). Load the matching tradecraft skill, then attempt a controlled PoC against ${vuln.target}. ` +
        `EVERY command is Tier-2: the operator confirms each one. Record a PoC finding with the exact command and output evidence.`,
      specialist: 'wraith',
      mitreAttackIds: ['T1190'],
      dependsOn: ['vuln-research'],
      acceptanceCriteria: [
        `PoC finding recorded for ${vuln.label}${cve ? ` (${cve})` : ''} with exact command + output evidence`,
        'No persistence or out-of-scope action present',
      ],
      state: 'pending',
      maxSpecialistRuns: 2,
      runsConsumed: 0,
    });
  }

  if (injected.length > 0) {
    for (const o of engagement.objectives) {
      if (o.phase === 'REPORT' && !o.dependsOn.includes(injected[0].id)) {
        o.dependsOn = [...o.dependsOn, ...injected.map((i) => i.id)];
      }
    }
  }
  return injected;
}
