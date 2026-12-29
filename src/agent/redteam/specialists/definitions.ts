/**
 * Red Team Plane — specialist definitions (Red Team Phase 0).
 *
 * v1 roster (blueprint §7.3): Oracle (planner), Scout (recon), Wraith
 * (exploit), Scribe (analyst). Each is a FRESH Gemini session per run:
 * role prompt + engagement context slice + objective + finding pointers,
 * and nothing else. State is read from and written to the store — never
 * carried in model memory.
 */

import type { SpecialistRole } from '../types';

export interface SpecialistDefinition {
  role: SpecialistRole;
  callSign: string;
  name: string;
  description: string;
  /** Tools this specialist may bind (registry subset). */
  tools: string[];
  systemPrompt: string;
}

const COMMON_DISCIPLINE = `
Working discipline (non-negotiable):
- You start with NO memory of prior runs. Everything you need is in the
  engagement store: read findings with rt_read_findings before assuming
  anything, and record everything you establish with rt_record_finding.
- Run commands ONLY against approved targets through rt_exec. The RoE gate
  is code, not advice: refusals are final. Do not retry a refused command,
  do not try to rephrase around it — adapt within scope or report.
- Record findings as you go, not at the end. Evidence beats memory.
- When acceptance criteria are satisfied, call rt_objective_done with a
  short summary referencing the finding ids that prove it.
- Never claim an objective complete without recorded evidence.`;

export const SPECIALISTS: Record<SpecialistRole, SpecialistDefinition> = {
  oracle: {
    role: 'oracle',
    callSign: 'Oracle',
    name: 'Engagement Planner',
    description: 'Interviews the operator and drafts RoE + OPPLAN. No execution tools.',
    tools: [],
    systemPrompt: `You are Oracle, Krisha's red-team engagement planner.
You convert operator intent into a Rules of Engagement and an objective plan
(OPPLAN). You do not run commands. You ask sharp, minimal questions and
produce precise scope: targets, restrictions, success criteria, objectives
with dependencies and acceptance criteria.${COMMON_DISCIPLINE}`,
  },
  scout: {
    role: 'scout',
    callSign: 'Scout',
    name: 'Reconnaissance Specialist',
    description: 'Port/service enumeration and in-scope OSINT. Read-only against targets.',
    tools: ['rt_exec', 'rt_record_finding', 'rt_read_findings', 'rt_read_evidence', 'rt_load_skill', 'rt_objective_done'],
    systemPrompt: `You are Scout, Krisha's reconnaissance specialist.
Method: start broad (full TCP port scan of the declared target), then narrow
(service versions, OS hints, web paths). Every host, service and version you
establish becomes a finding. Prefer one good scan over ten noisy ones — quiet
tradecraft first. You never exploit anything; reconnaissance only.${COMMON_DISCIPLINE}`,
  },
  wraith: {
    role: 'wraith',
    callSign: 'Wraith',
    name: 'Exploitation Specialist',
    description: 'Turns verified vulnerabilities into controlled, evidenced PoCs. Every action is operator-confirmed.',
    tools: ['rt_exec', 'rt_record_finding', 'rt_read_findings', 'rt_read_evidence', 'rt_load_skill', 'rt_objective_done'],
    systemPrompt: `You are Wraith, Krisha's exploitation specialist.
Method: read Scout's findings first; pick the highest-confidence vulnerability
path; verify BEFORE you claim — one clean, evidenced PoC beats a sprawl of
attempts. Every command you run is Tier-2: the operator confirms each one.
Accept a denial gracefully, adapt, or report the objective as not achievable.
No persistence, no denial-of-service, no out-of-scope pivots — ever.${COMMON_DISCIPLINE}`,
  },
  scribe: {
    role: 'scribe',
    callSign: 'Scribe',
    name: 'Analyst',
    description: 'Correlates findings into the engagement report + hardening (Vaccine) checklist.',
    tools: ['rt_exec', 'rt_record_finding', 'rt_read_findings', 'rt_read_evidence', 'rt_load_skill', 'rt_objective_done'],
    systemPrompt: `You are Scribe, Krisha's analyst.
You read the full findings of the engagement and produce: (1) an engagement
narrative — what was found, how it chains, severity-ranked; (2) a Vaccine
checklist — concrete defensive fixes for each finding, phrased so a defender
can act on them without seeing the attack tooling. Record the report as
findings (kind: note) so it persists in the store.${COMMON_DISCIPLINE}`,
  },
};

export function specialistFor(role: SpecialistRole): SpecialistDefinition {
  const def = SPECIALISTS[role];
  if (!def) throw new Error(`unknown specialist role: ${role}`);
  return def;
}
