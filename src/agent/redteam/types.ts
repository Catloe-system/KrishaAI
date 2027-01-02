/**
 * Red Team Plane — types (Red Team Phase 0).
 *
 * Krisha's red-team module: engagement state, Rules of Engagement, objective
 * tree, findings and run records. Ported patterns from the Decepticon
 * architecture (OPPLAN, EngagementContext, HITL tiers, fresh-context
 * specialists, state-on-disk) — rebuilt natively in TypeScript on Krisha's
 * existing ToolRegistry / agent conventions.
 *
 * This file has ZERO runtime dependencies beyond Node builtins. Every other
 * module in src/agent/redteam/ imports from here.
 *
 * SAFETY INVARIANT (see blueprint §2): the RoE allowlist is enforced in
 * CODE (roeGate.ts) before any command reaches an executor. Prompts are
 * advisory; allowlists are law.
 */

// ---------------------------------------------------------------------------
// Engagement
// ---------------------------------------------------------------------------

export const REDTEAM_VERSION = '0.1.0-phase0';

export type EngagementStatus =
  | 'draft'      // created, RoE/OPPLAN not finalized
  | 'planned'    // RoE + OPPLAN drafted, awaiting operator approval
  | 'approved'   // operator approved; executor unlocked
  | 'active'     // orchestrator running
  | 'paused'     // interrupted (HITL denial, watchdog, manual pause)
  | 'complete'   // all objectives terminal and acceptance verified
  | 'aborted';   // operator aborted

/** Kill-chain phase an objective belongs to (Decepticon OPPLAN naming). */
export type ObjectivePhase = 'INITIAL_ACCESS' | 'PERSISTENCE' | 'ACTION' | 'POST_EXPLOIT' | 'LATERAL_MOVEMENT' | 'REPORT';

export type ObjectiveState = 'pending' | 'in_progress' | 'blocked' | 'complete' | 'failed';

/**
 * Specialist roster. v1 core: oracle/scout/wraith/scribe (blueprint §7.3).
 * Phase 3 groundwork adds four dormant specialists — defined, skilled and
 * orchestrable in mock tests, activated only when real engagements need them.
 */
export type SpecialistRole =
  | 'oracle' | 'scout' | 'wraith' | 'scribe'
  | 'shade'      // post-exploit (privilege escalation, credential access)
  | 'centurion'  // active directory operator
  | 'stratus'    // cloud IAM hunter
  | 'cipher';    // reverse engineer

// ---------------------------------------------------------------------------
// Rules of Engagement
// ---------------------------------------------------------------------------

/**
 * Written authorization for non-lab targets. Required — in code — before the
 * executor will run ANY command against a target outside the default lab
 * CIDR class. Mirrors Decepticon's "operator-approved target + RoE" gate.
 */
export interface RoEAuthorization {
  /** Contract / engagement reference id. */
  reference: string;
  /** Path to the signed scope document. */
  scopeDocument: string;
  /** sha256 of the scope document, recorded for tamper evidence. */
  scopeSha256?: string;
  approvedAt: string;
}

export interface RoE {
  /**
   * Target allowlist: IPv4 CIDRs, single IPs, or explicit hostnames.
   * Enforced by roeGate.ts BEFORE command execution. Fail-closed: a command
   * whose targets cannot all be matched here is refused (Tier 3).
   */
  targets: string[];
  /**
   * How far the plan may grow on its own after an evidenced exploit.
   * UNSET means `none`: the plan the operator approved is the plan that
   * runs. Lab drafts default to `full`; the demo draft and non-lab
   * engagements default to `none` unless the operator opts in.
   *   none   - no chaining
   *   survey - inject a post-exploit survey of the foothold
   *   full   - survey, then lateral movement to other approved hosts
   *            (still suppressed by `no-lateral-movement` or a one-host RoE)
   */
  chaining?: 'none' | 'survey' | 'full';
  /** Restriction tags; each maps to hard-blocked command patterns. */
  restrictions: RoERestriction[];
  /** Free-form human restrictions surfaced in every specialist prompt. */
  restrictionsNotes: string[];
  successCriteria: string[];
  /**
   * Attacker-side endpoints (payload callback host / listener bind address).
   * The ONLY addresses a payload may ever call back to. They pass the scope
   * check like targets do — so a reverse shell pointing anywhere else
   * (a real LAN host, a public IP) is refused in code. Optional; without it,
   * only `targets` may serve as callback addresses.
   */
  callbackHosts?: string[];
  /** Lab engagements (default) never require authorization documents. */
  lab: boolean;
  /** MUST be present when lab === false, or the gate refuses everything. */
  authorization?: RoEAuthorization;
  operatorConsent?: {
    approvedAt: string;
    method: 'voice' | 'ui' | 'api';
  };
}

export type RoERestriction =
  | 'no-persistence'
  | 'no-dos'
  | 'no-exfil'
  | 'no-social-engineering'
  | 'no-credential-storage'
  | 'no-lateral-movement'
  | 'lab-only';

export const DEFAULT_LAB_RESTRICTIONS: RoERestriction[] = [
  'no-persistence',
  'no-dos',
  'no-exfil',
  'lab-only',
];

/** The default lab network class (VirtualBox host-only, blueprint §9.2). */
export const DEFAULT_LAB_CIDR = '192.168.56.0/24';

// ---------------------------------------------------------------------------
// OPPLAN (objective tree)
// ---------------------------------------------------------------------------

export interface Objective {
  id: string;
  phase: ObjectivePhase;
  title: string;
  /** Plain-language goal handed to the specialist. */
  instruction: string;
  /** MITRE ATT&CK technique ids (T-prefixed) for skill filtering + report. */
  mitreAttackIds: string[];
  /** Objective ids that must be complete before this may start. */
  dependsOn: string[];
  /** Machine-checkable-ish criteria; verified from findings after the run. */
  acceptanceCriteria: string[];
  state: ObjectiveState;
  /** Budget guard: max specialist runs this objective may consume. */
  maxSpecialistRuns: number;
  /** Audit: runs consumed so far. */
  runsConsumed: number;
  /** Which specialist role executes this objective. */
  specialist: SpecialistRole;
  /** Human-readable state note (failure reason, verification summary…). */
  stateNote?: string;
}

export interface Engagement {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: EngagementStatus;
  roe: RoE;
  objectives: Objective[];
  /** Tool categories confirmed once under HITL Tier 1 (per-engagement). */
  confirmedCategories: string[];
  operatorIntent?: string;
  /**
   * Opt-in cross-engagement learning (blueprint §11 Phase 4): when true,
   * the plane may distill this engagement into Krisha's memory module.
   * Findings can be client-sensitive, so this is NEVER default-on.
   */
  memoryWriteBack?: boolean;
}

// ---------------------------------------------------------------------------
// Findings + run records (state lives on disk, never in agent memory)
// ---------------------------------------------------------------------------

export type FindingKind = 'host' | 'service' | 'cred' | 'vuln' | 'poc' | 'payload' | 'note';

/**
 * Vuln-research pipeline metadata (three-track work): findings promoted by
 * the Scanner → Detector → Verifier pipeline carry their stage and the
 * independent evidence channels that justified promotion.
 */
export interface FindingPipeline {
  stage: 'candidate' | 'vulnerable' | 'confirmed' | 'not-vulnerable';
  candidateId?: string;
  cve?: string;
  score?: number;
  channels?: string[];
}

export interface Finding {
  id: string;
  engagementId: string;
  kind: FindingKind;
  /** Short human label ("open port 21/tcp vsftpd 2.3.4"). */
  label: string;
  /** The finding body (JSON-encoded detail). */
  detail: string;
  /** Relative path to raw evidence inside the engagement workspace. */
  evidencePath?: string;
  mitreAttackIds?: string[];
  /** Host/IP this finding is about (binds exploitation objectives to RoE). */
  target?: string;
  /** Vuln-research pipeline state, when this finding flowed through it. */
  pipeline?: FindingPipeline;
  createdAt: string;
  createdBy: SpecialistRole | 'operator' | 'planner' | 'pipeline' | 'deception';
}

export interface RunRecord {
  id: string;
  engagementId: string;
  objectiveId: string;
  specialist: SpecialistRole;
  startedAt: string;
  endedAt: string;
  outcome: 'complete' | 'failed' | 'aborted' | 'budget_exhausted';
  toolCalls: number;
  interrupts: number;
  refusals: number;
  note?: string;
}

// ---------------------------------------------------------------------------
// Gate + HITL
// ---------------------------------------------------------------------------

/** Decepticon-style action tiers (blueprint §8). */
export type HitlTier = 0 | 1 | 2 | 3;

export interface GateDecision {
  /** allow = execute (maybe after operator confirmation); refuse = Tier 3, never reaches executor. */
  decision: 'allow' | 'confirm' | 'refuse';
  tier: HitlTier;
  /** Machine-readable reasons (audit trail). */
  reasons: string[];
  /** Targets parsed out of the command (IPs/hostnames) that drove the verdict. */
  targetsFound: string[];
  /** The category used for Tier-1 once-per-engagement tracking. */
  category?: string;
}

export interface ApprovalRequest {
  id: string;
  engagementId: string;
  objectiveId: string;
  tier: HitlTier;
  command: string;
  reasons: string[];
  createdAt: string;
}

export type ApprovalDecision = 'approve' | 'deny' | 'abort';

export interface ApprovalOutcome {
  decision: ApprovalDecision;
  /** Operator note (redirect guidance handed back to the specialist). */
  note?: string;
}

/** Pluggable human-in-the-loop authority. Voice flow lands here in Phase 2. */
export interface ApprovalAuthority {
  request(req: ApprovalRequest): Promise<ApprovalOutcome>;
}

// ---------------------------------------------------------------------------
// Model client (fresh-context specialist sessions)
// ---------------------------------------------------------------------------

/** Minimal function-calling spec, provider-agnostic. */
export interface FunctionSpec {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, { type: 'string' | 'number' | 'boolean' | 'array' | 'object'; description?: string }>;
    required?: string[];
  };
}

/** One model turn: either tool calls or final text. */
export interface ModelTurn {
  text?: string;
  functionCalls?: { name: string; args: Record<string, unknown> }[];
}

export interface ModelCallRequest {
  systemInstruction: string;
  contents: unknown[];
  tools: FunctionSpec[];
  temperature?: number;
}

/**
 * The only seam through which specialists reach the LLM. Mockable for phase
 * tests; the Gemini implementation adds the same model waterfall the main
 * server uses.
 */
export interface RedTeamModelClient {
  call(req: ModelCallRequest): Promise<ModelTurn>;
}

// ---------------------------------------------------------------------------
// Executor bridge
// ---------------------------------------------------------------------------

export interface ExecRequest {
  /** The command line to run inside the sandbox. */
  command: string;
  /** Declared primary target (structured; cross-checked against the raw command). */
  target?: string;
  /** Wall-clock timeout ms (default 120_000). */
  timeoutMs?: number;
  /** Max captured output chars before watchdog kill (default 5_000_000). */
  maxOutputChars?: number;
  /** Evidence tag — output offload is filed under this name. */
  evidenceTag?: string;
}

export interface ExecOutcome {
  ok: boolean;
  exitCode: number | null;
  output: string;
  truncated: boolean;
  killedByWatchdog: boolean;
  timedOut: boolean;
  /** Where raw output was offloaded (relative to engagement workspace). */
  evidencePath?: string;
  durationMs: number;
  error?: string;
}

export interface ExecutorBridge {
  readonly name: string;
  /** True when the executor can actually run commands right now. */
  healthCheck(): Promise<boolean>;
  run(req: ExecRequest): Promise<ExecOutcome>;
  /**
   * Emergency stop: kill every in-flight command immediately.
   * Returns the number of commands killed. Optional — executors that cannot
   * track in-flight children may omit it (the plane degrades to pause-only).
   */
  killAll?(): Promise<number>;
}

// ---------------------------------------------------------------------------
// Events (decoupled from AgentEventBus; the server adapter maps names)
// ---------------------------------------------------------------------------

export interface RedTeamEvent {
  name: string;
  payload?: unknown;
  timestamp: number;
}

export interface RedTeamEventSink {
  emit(event: RedTeamEvent): void;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

let idCounter = 0;
/** Collision-resistant-enough ids for a single-machine engagement store. */
export function rtId(prefix: string): string {
  idCounter = (idCounter + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${rand}${idCounter.toString(36)}`;
}
