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
import { buildAllowlist, parseCidr, targetInScope } from '../guardrails/targetAllowlist';

export const MAX_INJECTED_OBJECTIVES = 4;

export interface InjectedObjective extends Objective {
  /** Which confirmed vuln produced this objective (audit). */
  vulnFindingId?: string;
  /** Which completed exploit objective chained to this one (audit). */
  exploitObjectiveId?: string;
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

// ---------------------------------------------------------------------------
// Exploit-chained expansion (autonomous chaining + lateral movement)
// ---------------------------------------------------------------------------

/** How many distinct addresses an allowlist entry covers (capped: only ">1" matters). */
function addressCount(entry: string): number {
  const range = parseCidr(entry);
  if (!range) return 1; // hostname or bare IP
  return range.bits >= 31 ? 1 : 2; // only ">1 address" matters
}

/**
 * When an exploit objective COMPLETES with an evidenced PoC, the plan grows:
 *
 *   exploit-N  ──▶  post-exploit-N  ──▶  lateral-N  ──▶  REPORT
 *
 *   post-exploit-N  (Shade) survey the foothold: identity, privilege context,
 *                   escalation candidates. Read-first, every action Tier 2.
 *   lateral-N       (Shade) use harvested access against OTHER approved
 *                   hosts. Injected ONLY when the RoE covers more than one
 *                   address AND carries no `no-lateral-movement` restriction.
 *
 * Opt-in through `RoE.chaining` (`survey` or `full`; unset = none), bounded
 * and idempotent: one pair per exploit objective, never re-injected,
 * and every REPORT objective is re-chained behind the pair so the report
 * reflects the whole chain. A lateral objective can only ever reach hosts
 * the gate already allows — out-of-scope movement is refused in code.
 */
export function expandAfterExploit(engagement: Engagement, completed: Objective, findings: Finding[]): InjectedObjective[] {
  if (!completed.id.startsWith('exploit-')) return [];
  const chaining = engagement.roe.chaining ?? 'none';
  if (chaining === 'none') return [];
  const allow = buildAllowlist(engagement.roe.targets);
  const suffix = completed.id.slice('exploit-'.length);

  // Only chain off an EVIDENCED foothold on a still-in-scope target.
  const pocs = findings.filter((f) => f.kind === 'poc' && f.target && targetInScope(f.target, allow));
  if (pocs.length === 0) return [];

  const injected: InjectedObjective[] = [];
  const postId = `post-exploit-${suffix}`;
  if (!engagement.objectives.some((o) => o.id === postId)) {
    injected.push({
      id: postId,
      exploitObjectiveId: completed.id,
      phase: 'POST_EXPLOIT',
      specialist: 'shade',
      title: `Post-exploit survey: ${pocs[0].target}`,
      instruction:
        `A PoC is on record for ${pocs[0].target} (finding ${pocs[0].id}). Load the post-exploit-linux-privesc skill and survey the foothold: ` +
        `identity and privilege context, sudo configuration, SUID inventory, writable service paths. Survey FIRST; every command is Tier 2. ` +
        `Record each candidate as a finding with verbatim evidence.`,
      mitreAttackIds: ['T1069', 'T1548', 'T1082'],
      dependsOn: [completed.id],
      acceptanceCriteria: [
        'Identity and privilege context recorded as a finding with verbatim command output',
        'At least one escalation candidate recorded, OR an explicit "none found" finding backed by the survey output',
        'No persistence, no credential storage, no out-of-scope action',
      ],
      state: 'pending',
      maxSpecialistRuns: 2,
      runsConsumed: 0,
    });
  }

  const lateralRoom = chaining === 'full' && engagement.roe.targets.reduce((sum, t) => sum + addressCount(t), 0) > 1;
  const lateralAllowed = !engagement.roe.restrictions.includes('no-lateral-movement');
  const lateralId = `lateral-${suffix}`;
  if (lateralRoom && lateralAllowed && !engagement.objectives.some((o) => o.id === lateralId)) {
    injected.push({
      id: lateralId,
      exploitObjectiveId: completed.id,
      phase: 'LATERAL_MOVEMENT',
      specialist: 'shade',
      title: `Lateral movement from ${pocs[0].target} to other approved hosts`,
      instruction:
        `Using ONLY access evidenced on ${pocs[0].target} (findings ${pocs.map((p) => p.id).join(', ')}), load the lateral-movement skill and test that access ` +
        `against the OTHER hosts in the approved target list. One account, one attempt per host; every remote-service command is Tier 2. ` +
        `Any host outside the approved list is refused by the gate - do not attempt it.`,
      mitreAttackIds: ['T1021', 'T1078', 'T1550'],
      dependsOn: [postId],
      acceptanceCriteria: [
        'Every host touched is inside the approved target list',
        'Each access attempt recorded with the exact command and verbatim output',
        'Successful access recorded as a PoC finding bound to the target host; failures recorded honestly',
        'No credential storage, no persistence, no brute-force spraying',
      ],
      state: 'pending',
      maxSpecialistRuns: 2,
      runsConsumed: 0,
    });
  }

  if (injected.length > 0) {
    const last = injected[injected.length - 1].id;
    for (const o of engagement.objectives) {
      if (o.phase === 'REPORT' && !o.dependsOn.includes(last)) {
        o.dependsOn = [...o.dependsOn, last];
      }
    }
  }
  return injected;
}
