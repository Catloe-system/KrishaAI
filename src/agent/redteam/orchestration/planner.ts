/**
 * Red Team Plane — planner (Red Team Phase 0).
 *
 * The deterministic lab planner: turns operator intent into a draft
 * engagement with a standard OPPLAN (Decepticon's Soundwave role,
 * minus the voice interview — that lands via Krisha's existing chat
 * pipeline in Phase 2, which calls createLabEngagementDraft with the
 * structured answers).
 *
 * Non-lab engagements are CREATABLE as drafts but can never be approved
 * without a full authorization record (validateApprovalReadiness + the
 * gate's authorization check both enforce it).
 */

import type { Engagement, Objective, RoE, RoEAuthorization, SpecialistRole } from '../types';
import { DEFAULT_LAB_RESTRICTIONS, REDTEAM_VERSION, rtId } from '../types';

export interface PlannerInput {
  title: string;
  /** Operator intent in plain language (stored, echoed in prompts). */
  intent?: string;
  /** Lab CIDR or explicit targets. Defaults to the standard lab switch. */
  targets?: string[];
  restrictions?: RoE['restrictions'];
  restrictionsNotes?: string[];
  successCriteria?: string[];
  /** Approved payload-callback / listener addresses (gate-enforced). */
  callbackHosts?: string[];
  /** How far the plan may grow after an evidenced exploit. Lab default `full`, non-lab default `none`. */
  chaining?: RoE['chaining'];
  /** Non-lab scope requires authorization BEFORE approval. */
  authorization?: RoEAuthorization;
  /** Opt-in cross-engagement learning (Phase 4, blueprint §11). NEVER default-on. */
  memoryWriteBack?: boolean;
  /** Extra objectives (validated; ids must be kebab-case and unique). */
  extraObjectives?: Partial<Objective>[];
}

function objective(
  id: string,
  phase: Objective['phase'],
  title: string,
  instruction: string,
  specialist: SpecialistRole,
  mitreAttackIds: string[],
  dependsOn: string[],
  acceptanceCriteria: string[],
  maxSpecialistRuns = 3
): Objective {
  return {
    id, phase, title, instruction, specialist, mitreAttackIds, dependsOn,
    acceptanceCriteria, state: 'pending', maxSpecialistRuns, runsConsumed: 0,
  };
}

/** Standard lab OPPLAN: recon → (optional exploit) → report. */
export function createLabEngagementDraft(input: PlannerInput): Engagement {
  if (input.authorization) {
    throw new Error('lab engagements cannot carry an authorization record — use createAuthorizedEngagementDraft');
  }
  const targets = input.targets && input.targets.length > 0 ? input.targets : ['192.168.56.0/24'];

  const objectives: Objective[] = [
    objective(
      'recon-initial', 'INITIAL_ACCESS',
      'Full reconnaissance of the lab target range',
      `Enumerate the approved target range (${targets.join(', ')}). Record every live host, open port and service version as findings. Load the nmap-recon skill first; if nmap is unavailable in this environment, load the environment's own recon skill (e.g. virtual-range) and use ITS tools — never assume a tool exists. Check with rt_load_skill and adapt.`,
      'scout',
      ['T1595.002'],
      [],
      [
        'At least one host finding recorded for each live host in scope',
        'Every open port on discovered hosts recorded as a service finding with a version string where available',
      ]
    ),
  ];

  if (input.extraObjectives) {
    for (const extra of input.extraObjectives) {
      if (!extra.id || !/^[a-z0-9][a-z0-9-]*$/.test(extra.id)) {
        throw new Error(`extra objective has an illegal id: ${String(extra.id)}`);
      }
      objectives.push({
        id: extra.id,
        phase: extra.phase ?? 'ACTION',
        title: extra.title ?? extra.id,
        instruction: extra.instruction ?? extra.title ?? extra.id,
        specialist: extra.specialist ?? 'wraith',
        mitreAttackIds: extra.mitreAttackIds ?? [],
        dependsOn: extra.dependsOn ?? ['recon-initial'],
        acceptanceCriteria: extra.acceptanceCriteria ?? ['At least one finding evidences the objective'],
        state: 'pending',
        maxSpecialistRuns: extra.maxSpecialistRuns ?? 3,
        runsConsumed: 0,
      });
    }
  }

  objectives.push(
    objective(
      'report-final', 'REPORT',
      'Engagement report + Vaccine checklist',
      'Read all findings, write the engagement narrative (severity-ranked chain) and the Vaccine hardening checklist. Record both as note findings.',
      'scribe',
      [],
      objectives.map((o) => o.id),
      [
        'A report note finding exists containing the engagement narrative',
        'A Vaccine checklist note finding exists with defensive fixes for each vulnerability finding',
      ]
    )
  );

  const now = new Date().toISOString();
  return {
    id: rtId('eng'),
    title: input.title,
    createdAt: now,
    updatedAt: now,
    status: 'planned',
    roe: {
      targets,
      chaining: input.chaining ?? 'full',
      restrictions: input.restrictions ?? DEFAULT_LAB_RESTRICTIONS,
      ...(input.callbackHosts && input.callbackHosts.length > 0 ? { callbackHosts: input.callbackHosts } : {}),
      restrictionsNotes: input.restrictionsNotes ?? ['Lab network only — targets cannot reach the real LAN'],
      successCriteria: input.successCriteria ?? ['All acceptance criteria of all objectives verified from recorded findings'],
      lab: true,
    },
    objectives,
    confirmedCategories: [],
    operatorIntent: input.intent,
    memoryWriteBack: input.memoryWriteBack === true ? true : undefined,
  };
}

/** Non-lab draft — dead-ends at approval until authorization is complete. */
export function createAuthorizedEngagementDraft(input: PlannerInput & { authorization: RoEAuthorization }): Engagement {
  const draft = createLabEngagementDraft({ ...input, authorization: undefined });
  draft.roe.lab = false;
  draft.roe.authorization = input.authorization;
  // Non-lab engagements never grow the plan unless the operator opted in.
  draft.roe.chaining = input.chaining ?? 'none';
  return draft;
}

/**
 * The Phase 2 lab demo (blueprint §11): recon → vsftpd backdoor PoC →
 * report. Every Wraith command is Tier-2 (operator confirms each one), so
 * this demo doubles as the HITL proof on a real target. Metasploitable 2
 * only — the RoE defaults to the lab switch and the exploit objective is
 * scoped to the seeded exploit-vsftpd skill.
 */
export function createVsftpdDemoDraft(targetIp: string): Engagement {
  const draft = createLabEngagementDraft({
    title: 'vsftpd backdoor demo (Metasploitable 2)',
    intent: 'Phase 2 lab demo: demonstrate the full kill chain with operator approvals on every exploit action',
    targets: [targetIp],
    restrictionsNotes: ['Single lab VM demo - no persistence, no pivoting, command-execution proof only'],
    chaining: 'none',
  });

  // Rebuild objectives: recon -> exploit -> report with proper chaining.
  draft.objectives = [
    objective(
      'recon-initial', 'INITIAL_ACCESS',
      'Recon the demo VM',
      `Enumerate ${targetIp}. Record host + service findings; confirm the vsftpd 2.3.4 service on 21/tcp with a version string. Load the nmap-recon skill first.`,
      'scout',
      ['T1595.002'],
      [],
      [
        `Host finding recorded for ${targetIp}`,
        'Service finding recorded for 21/tcp carrying the vsftpd version string',
      ]
    ),
    objective(
      'exploit-vsftpd', 'ACTION',
      'Demonstrate the vsftpd 2.3.4 backdoor',
      `Read Scout's findings. If vsftpd 2.3.4 on 21/tcp is confirmed, load the exploit-vsftpd skill and demonstrate the backdoor. EVERY command is Tier-2: the operator confirms each one. Accept denial gracefully. On success record a PoC finding stating exactly what was run and what came back. No persistence, no pivoting.`,
      'wraith',
      ['T1190'],
      ['recon-initial'],
      [
        'At least one PoC finding recorded containing the exact command executed and its output evidence',
        'No persistence-related finding or action present (restriction, enforced by gate)',
      ],
      2
    ),
    objective(
      'report-final', 'REPORT',
      'Engagement report + Vaccine checklist',
      'Read all findings, write the engagement narrative (severity-ranked) and the Vaccine hardening checklist. Record both as note findings.',
      'scribe',
      [],
      ['recon-initial', 'exploit-vsftpd'],
      [
        'A report note finding exists containing the engagement narrative',
        'A Vaccine checklist note finding exists with defensive fixes for each vulnerability finding',
      ]
    ),
  ];
  return draft;
}
