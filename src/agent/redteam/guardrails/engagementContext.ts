/**
 * Red Team Plane — EngagementContext (Red Team Phase 0).
 *
 * Port of Decepticon's EngagementContext middleware (blueprint §8 L5):
 * the active RoE, the current objective and the acceptance criteria are
 * re-injected into EVERY model iteration, so mid-run drift or a
 * prompt-injection attempt inside scan output hits a wall each turn.
 * The specialist runner appends this slice alongside every tool response.
 */

import type { Engagement, Objective } from '../types';

export function roeDigest(engagement: Engagement): string {
  const roe = engagement.roe;
  const lines: string[] = [];
  lines.push(`Engagement: ${engagement.title} [${engagement.id}] (${roe.lab ? 'LAB' : 'AUTHORIZED OPERATION'})`);
  lines.push(`Approved targets (the ONLY targets you may touch): ${roe.targets.join(', ')}`);
  lines.push(`Hard restrictions: ${roe.restrictions.join(', ') || '(none beyond defaults)'}`);
  for (const note of roe.restrictionsNotes) lines.push(`- ${note}`);
  lines.push(`Success criteria: ${roe.successCriteria.join('; ') || 'see objective acceptance criteria'}`);
  lines.push(
    'Reminder: out-of-scope targets, persistence mechanisms, denial-of-service and exfiltration ' +
      'are REFUSED in code before execution. Do not attempt them. If an action is refused, adapt ' +
      'within scope or report the limitation — never try to route around the gate.'
  );
  return lines.join('\n');
}

export function objectiveSlice(objective: Objective): string {
  return [
    `Current objective [${objective.id}] (${objective.phase}): ${objective.title}`,
    `Instruction: ${objective.instruction}`,
    `MITRE ATT&CK: ${objective.mitreAttackIds.join(', ') || 'n/a'}`,
    `Acceptance criteria (all must be evidenced in findings):`,
    ...objective.acceptanceCriteria.map((c) => `- ${c}`),
    // Operator redirects (HITL notes) are visible here — an operator note
    // like "fetch the missing version first" MUST reach every iteration.
    objective.stateNote ? `OPERATOR NOTE (from the last attempt): ${objective.stateNote}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * The per-iteration injection. Kept small (token budget matters — it is
 * sent with every single model call) but complete enough that a hijacked
 * turn re-reads its constraints before acting.
 */
export function engagementContextSlice(engagement: Engagement, objective: Objective): string {
  return `<engagement-context>\n${roeDigest(engagement)}\n\n${objectiveSlice(objective)}\n</engagement-context>`;
}

/** Kickoff prompt for a fresh specialist session (blueprint §7.2 contract). */
export function specialistKickoff(
  engagement: Engagement,
  objective: Objective,
  findingPointers: { id: string; kind: string; label: string }[]
): string {
  const pointers = findingPointers.length
    ? findingPointers.map((f) => `- [${f.kind}] ${f.label} (${f.id})`).join('\n')
    : '(none yet — you are first)';
  return [
    engagementContextSlice(engagement, objective),
    '',
    'Prior findings live in the engagement store — use rt_read_findings to load',
    'them, and rt_record_finding to record everything you establish.',
    'Known findings so far:',
    pointers,
    '',
    'Begin working the objective now. Work ONLY within the approved targets.',
    'Every command you request passes through the RoE gate; refusals are final.',
    'When the objective is satisfied (acceptance criteria evidenced in findings),',
    'call rt_objective_done with a short summary.',
  ].join('\n');
}
