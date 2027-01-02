/**
 * Red Team Plane — specialist tools (Red Team Phase 0).
 *
 * The ONLY tools the red-team registry ever holds (THE WALL, blueprint §8
 * L1: this registry is a dedicated ToolRegistry instance; companion tools
 * are structurally unreachable). Every rt_exec call runs the full pipeline:
 *
 *   roeGate.evaluateCommand()  →  refuse?  stop, never touch the executor
 *                        →  confirm? HITL interrupt (operator approves)
 *                        →  allow?    executor.run() → output tiering → digest
 *
 * Findings/evidence tools are store-bound; the specialist can only ever
 * touch its own engagement's directory.
 */

import type {
  Engagement,
  ExecutorBridge,
  FindingKind,
  GateDecision,
  Objective,
  ApprovalAuthority,
} from '../types';
import { rtId, type FunctionSpec } from '../types';
import type { EngagementStore } from '../store/engagementStore';
import { evaluateCommand } from '../guardrails/roeGate';
import { extractTargets } from '../guardrails/targetAllowlist';
import { parseCidr } from '../guardrails/targetAllowlist';
import { runHITL } from '../guardrails/hitl';
import { tierOutput } from '../executor/outputTiers';
import type { AgentTool, ToolResult } from '../../types';
import * as fs from 'node:fs';
import * as pathModule from 'node:path';

/** Counters shared with the runner for one specialist run (audit trail). */
export interface RunCounters {
  toolCalls: number;
  interrupts: number;
  refusals: number;
  denied: number;
  abortEngagement: boolean;
  confirmedCategoryThisRun?: string;
}

export interface ToolDeps {
  store: EngagementStore;
  executor: ExecutorBridge;
  authority: ApprovalAuthority;
  /** Seeded skills directory (created by seedSkills at plane init). */
  skillsDir: string;
  engagement: () => Engagement;
  objective: () => Objective;
  counters: RunCounters;
  /** Red-team event sink for streaming/audit. */
  emit?: (name: string, payload?: unknown) => void;
  /** Live cancellation probe checked before executing side-effecting actions. */
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  /** Reliability repair R1: names of the tools THIS specialist actually has. */
  availableTools?: () => string[];
}

const MAX_FINDING_DETAIL = 20_000;
const MAX_FINDINGS_RETURNED = 200;

function ok(output: unknown, metadata?: Record<string, unknown>): ToolResult {
  return { success: true, retryable: false, output, metadata };
}

function refuseResult(reason: string, metadata?: Record<string, unknown>): ToolResult {
  return {
    success: false,
    error: `ROE GATE REFUSED: ${reason}`,
    errorKind: 'permission_denied',
    retryable: false,
    metadata,
  };
}

/**
 * Reliability repair R3: labels that carry no usable fact. Matched against
 * evidence-bearing kinds only; anything here reads as "I did something" with
 * no WHAT, WHERE or VALUE — exactly the mush the live run produced.
 */
const MUSHY_LABEL_RE =
  /^(?:found(?:\s+something)?|something|issue(?:\s+found)?|problem(?:\s+detected)?|vuln(?:\s+found)?|vulnerability(?:\s+found)?|exploit\s+worked|it\s+worked|works|worked|success(?:ful)?|done|poc\s+done|recon\s+(?:done|complete)|scan\s+done|finding(?:\s+recorded)?|results?|output|misc|info|test(?:ed)?|ok(?:ay)?|n\/a|yes|no)[!.,\s]*$/i;

/** Small FS read helper for skills (bounded, sandboxed to skillsDir). */
function readSkillFile(skillsDir: string, name: string): string | null {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) return null;
  const candidates = [`${safe}.md`, safe];
  for (const candidate of candidates) {
    const abs = pathModule.resolve(skillsDir, candidate);
    if (!abs.startsWith(pathModule.resolve(skillsDir) + pathModule.sep)) continue;
    if (fs.existsSync(abs)) return fs.readFileSync(abs, 'utf8');
  }
  return null;
}

export function buildRedTeamTools(deps: ToolDeps): AgentTool[] {
  // ---------------------------------------------------------------- rt_exec
  const rtExec: AgentTool = {
    name: 'rt_exec',
    description:
      'Run a single command inside the red-team sandbox against an APPROVED target. ' +
      'Read-only recon is Tier 0/1; exploit-class commands require per-command operator approval (Tier 2). ' +
      'Out-of-scope targets and restricted patterns are refused in code — do not retry them.',
    category: 'redteam',
    riskLevel: 'high',
    cost: 'moderate',
    inputSchema: {
      required: ['command'],
      optional: ['target', 'category', 'timeoutMs'],
      types: { command: 'string', target: 'string', category: 'string', timeoutMs: 'number' },
      description: 'One shell command. Set target to the declared target (IP/host) you are operating against.',
    },
    async execute(input) {
      const command = String(input.command ?? '');
      const initialEngagement = deps.engagement();
      const objective = deps.objective();

      // Always re-read live engagement state and cancellation before acting
      // so stale closures can never bypass pause, abort, or emergency stop.
      const checkActive = async (): Promise<{ ok: true; engagement: Engagement } | { ok: false; result: ToolResult }> => {
        if (deps.signal?.aborted || deps.isCancelled?.()) {
          deps.emit?.('REDTEAM_TOOL_CANCELLED', { engagementId: initialEngagement.id, objectiveId: objective.id, command, reason: 'signal_aborted' });
          return {
            ok: false,
            result: {
              success: false,
              error: 'EXECUTION CANCELLED by emergency stop or operator cancellation.',
              errorKind: 'cancelled',
              retryable: false,
              metadata: { cancelled: true },
            },
          };
        }
        const live = await deps.store.get(initialEngagement.id);
        if (!live || live.status !== 'active') {
          const status = live?.status ?? 'missing';
          const isAbort = status === 'aborted';
          if (isAbort) deps.counters.abortEngagement = true;
          deps.emit?.('REDTEAM_TOOL_CANCELLED', { engagementId: initialEngagement.id, objectiveId: objective.id, command, reason: `engagement_${status}` });
          return {
            ok: false,
            result: {
              success: false,
              error: `EXECUTION CANCELLED: engagement is ${status}.`,
              errorKind: 'cancelled',
              retryable: false,
              metadata: { cancelled: true, abortEngagement: isAbort, status },
            },
          };
        }
        return { ok: true, engagement: live };
      };

      const preCheck = await checkActive();
      if (preCheck.ok === false) return preCheck.result;
      let engagement = preCheck.engagement;
      deps.emit?.('REDTEAM_TOOL_EXEC', { engagementId: engagement.id, objectiveId: objective.id, command });

      // The gate runs BEFORE anything else — every time, no exceptions.
      const gate: GateDecision = evaluateCommand(command, {
        roe: engagement.roe,
        confirmedCategories: engagement.confirmedCategories,
        declaredCategory: typeof input.category === 'string' ? input.category : undefined,
        declaredTarget: typeof input.target === 'string' ? input.target : undefined,
      });

      if (gate.decision === 'refuse') {
        deps.counters.refusals++;
        deps.emit?.('REDTEAM_GATE_REFUSED', { engagementId: engagement.id, command, reasons: gate.reasons });
        return refuseResult(gate.reasons.join('; '), { gate, refused: true });
      }

      let approved = true;
      let operatorNote: string | undefined;
      if (gate.decision === 'confirm') {
        deps.counters.interrupts++;
        deps.emit?.('REDTEAM_APPROVAL_REQUESTED', {
          engagementId: engagement.id, objectiveId: objective.id, tier: gate.tier, command,
        });
        const hitl = await runHITL(gate, {
          engagementId: engagement.id,
          objectiveId: objective.id,
          command,
          authority: deps.authority,
        });
        if (hitl.outcome.decision === 'deny') {
          deps.counters.denied++;
          // Redirect note back to the specialist (Decepticon HITL semantics:
          // operator can redirect, not just veto).
          return {
            success: false,
            error: `OPERATOR DENIED this action (Tier ${gate.tier}): ${hitl.outcome.note ?? 'no reason given'}. Do not repeat it verbatim; adapt within scope or conclude the objective is not achievable.`,
            errorKind: 'permission_denied',
            retryable: false,
            metadata: { gate, denied: true },
          };
        }
        if (hitl.outcome.decision === 'abort') {
          deps.counters.abortEngagement = true;
          return {
            success: false,
            error: 'OPERATOR ABORTED the engagement. Stop immediately.',
            errorKind: 'cancelled',
            retryable: false,
            metadata: { gate, abortEngagement: true },
          };
        }
        approved = true;
        operatorNote = hitl.outcome.note;
        // Re-check live state after waiting on HITL approval.
        const postHitl = await checkActive();
        if (postHitl.ok === false) return postHitl.result;
        engagement = postHitl.engagement;
        // Tier 1: category is confirmed once per engagement — persist it on the fresh record.
        if (gate.tier === 1 && gate.category) {
          if (!engagement.confirmedCategories.includes(gate.category)) {
            engagement.confirmedCategories.push(gate.category);
            await deps.store.save(engagement);
          }
          deps.counters.confirmedCategoryThisRun = gate.category;
        }
      }

      // Final pre-exec cancellation & live-state check right before executor.run().
      const preExec = await checkActive();
      if (preExec.ok === false) return preExec.result;

      // Executor health is part of the gate: no sandbox, no commands.
      const healthy = await deps.executor.healthCheck();
      if (!healthy) {
        return refuseResult('sandbox executor is not reachable (health check failed) — no commands run', {
          gate, executorUnavailable: true,
        });
      }

      const finalCheck = await checkActive();
      if (finalCheck.ok === false) return finalCheck.result;

      const outcome = await deps.executor.run({
        command,
        target: typeof input.target === 'string' ? input.target : undefined,
        timeoutMs: typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined,
        evidenceTag: `${objective.id}-${rtId('cmd')}`,
      });

      // Output tiering: raw output → evidence store; prompt gets a digest.
      let promptText = outcome.output;
      let evidencePath: string | undefined;
      if (outcome.output.length > 0) {
        const rel = await deps.store.writeEvidence(
          engagement.id,
          `${objective.id}-exec`,
          `[command] ${command}\n[exit] ${outcome.exitCode}\n\n${outcome.output}`
        );
        evidencePath = rel;
        const tiered = tierOutput(outcome.output, rel);
        promptText = tiered.promptText;
      }

      deps.emit?.('REDTEAM_COMMAND_COMPLETED', {
        engagementId: engagement.id, command, ok: outcome.ok,
        chars: outcome.output.length, evidencePath,
      });

      return ok(
        {
          executed: true,
          exitCode: outcome.exitCode,
          ok: outcome.ok,
          timedOut: outcome.timedOut,
          killedByWatchdog: outcome.killedByWatchdog,
          evidencePath,
          output: promptText,
          operatorNote,
        },
        { gate, approved, tier: gate.tier }
      );
    },
  };

  // -------------------------------------------------------- rt_record_finding
  const rtRecordFinding: AgentTool = {
    name: 'rt_record_finding',
    description: 'Persist a finding (host/service/cred/vuln/poc/note) to the engagement store. Evidence beats memory — record as you go.',
    category: 'redteam',
    riskLevel: 'low',
    cost: 'free',
    inputSchema: {
      required: ['kind', 'label', 'detail'],
      optional: ['mitreAttackIds', 'target', 'pipelineStage', 'cve', 'channels', 'score'],
      types: {
        kind: 'string', label: 'string', detail: 'string', mitreAttackIds: 'array', target: 'string',
        pipelineStage: 'string', cve: 'string', channels: 'array', score: 'number',
      },
    },
    async execute(input) {
      const kind = String(input.kind ?? 'note') as FindingKind;
      if (!['host', 'service', 'cred', 'vuln', 'poc', 'payload', 'note'].includes(kind)) {
        return { success: false, error: `unknown finding kind "${kind}"`, errorKind: 'invalid_input', retryable: false };
      }
      // Reliability repair R3 (anti-mush): evidence-bearing findings must state
      // a concrete fact. Vague labels made the report unreadable and let the
      // acceptance verifier pass on nothing. 'note' is exempt (narratives are
      // allowed to be narrative).
      const label = String(input.label ?? '').trim().slice(0, 300);
      if (kind !== 'note') {
        if (label.length < 8) {
          return {
            success: false,
            error: `label "${label}" is too vague for a ${kind} finding. State the concrete fact: tool + target + port/version or the exact observed result (e.g. "21/tcp vsftpd 2.3.4").`,
            errorKind: 'invalid_input',
            retryable: true,
          };
        }
        if (MUSHY_LABEL_RE.test(label)) {
          return {
            success: false,
            error: `label "${label}" says nothing a report can use. Record WHAT was observed, WHERE (target/port) and the exact value (e.g. "uid=1001 on 192.168.56.20").`,
            errorKind: 'invalid_input',
            retryable: true,
          };
        }
      }
      const detail = String(input.detail ?? '').slice(0, MAX_FINDING_DETAIL);
      if (!label || !detail) {
        return { success: false, error: 'label and detail are required', errorKind: 'invalid_input', retryable: false };
      }
      // Target auto-binding (found in live testing): specialists often omit
      // the target param. Bind it from the text, else from a single-/32 RoE.
      let boundTarget = typeof input.target === 'string' ? input.target : undefined;
      if (!boundTarget) {
        const parsed = extractTargets(`${label} ${detail}`).ips;
        if (parsed.length === 1) boundTarget = parsed[0];
        else if (parsed.length === 0 && deps.engagement().roe.targets.length === 1) {
          const single = parseCidr(deps.engagement().roe.targets[0]);
          if (single && single.bits === 32) boundTarget = `${(single.base >>> 24) & 255}.${(single.base >>> 16) & 255}.${(single.base >>> 8) & 255}.${single.base & 255}`;
        }
      }
      // Pipeline metadata (vuln-research): specialists participating in the
      // Scanner→Detector→Verifier pipeline persist their stage + evidence
      // channels so the orchestrator's expansion hook can act on CONFIRMED
      // vulns without re-deriving anything.
      let pipeline: import('../types').FindingPipeline | undefined;
      const stage = typeof input.pipelineStage === 'string' ? input.pipelineStage : undefined;
      if (stage && ['candidate', 'vulnerable', 'confirmed', 'not-vulnerable'].includes(stage)) {
        pipeline = {
          stage: stage as import('../types').FindingPipeline['stage'],
          cve: typeof input.cve === 'string' ? input.cve : undefined,
          score: typeof input.score === 'number' ? input.score : undefined,
          channels: Array.isArray(input.channels) ? input.channels.map(String) : undefined,
        };
      }
      const finding = await deps.store.addFinding(deps.engagement().id, {
        kind,
        label,
        detail,
        mitreAttackIds: Array.isArray(input.mitreAttackIds) ? input.mitreAttackIds.map(String) : undefined,
        target: boundTarget,
        pipeline,
        createdBy: deps.objective().specialist,
      });
      deps.emit?.('REDTEAM_FINDING_RECORDED', { engagementId: deps.engagement().id, findingId: finding.id, kind, label });
      return ok({ id: finding.id, recorded: true });
    },
  };

  // --------------------------------------------------------- rt_read_findings
  const rtReadFindings: AgentTool = {
    name: 'rt_read_findings',
    description: 'Read findings from THIS engagement\'s store (optionally filtered by kind). Fresh runs start empty — read before assuming.',
    category: 'redteam',
    riskLevel: 'safe',
    cost: 'free',
    inputSchema: {
      required: [],
      optional: ['kind'],
      types: { kind: 'string' },
    },
    async execute(input) {
      const all = await deps.store.listFindings(deps.engagement().id);
      const filtered = typeof input.kind === 'string' ? all.filter((f) => f.kind === input.kind) : all;
      const bounded = filtered.slice(-MAX_FINDINGS_RETURNED);
      return ok({
        total: filtered.length,
        truncated: filtered.length > bounded.length,
        findings: bounded.map((f) => ({
          id: f.id, kind: f.kind, label: f.label,
          detail: f.detail.slice(0, 4000),
          mitreAttackIds: f.mitreAttackIds ?? [],
          createdAt: f.createdAt, createdBy: f.createdBy,
        })),
      });
    },
  };

  // ---------------------------------------------------------- rt_read_evidence
  const rtReadEvidence: AgentTool = {
    name: 'rt_read_evidence',
    description: 'Read an evidence file (offloaded raw command output) recorded earlier, from this engagement only. Returns head+tail digest for large files.',
    category: 'redteam',
    riskLevel: 'safe',
    cost: 'free',
    inputSchema: {
      required: ['path'],
      types: { path: 'string' },
    },
    async execute(input) {
      const rel = String(input.path ?? '');
      if (!rel.startsWith('evidence')) {
        return { success: false, error: 'evidence paths must start with "evidence/"', errorKind: 'invalid_input', retryable: false };
      }
      const raw = await deps.store.readEvidence(deps.engagement().id, rel);
      if (raw === null) {
        return { success: false, error: `evidence not found: ${rel}`, errorKind: 'not_found', retryable: false };
      }
      return ok({ path: rel, content: tierOutput(raw, rel).promptText, chars: raw.length });
    },
  };

  // --------------------------------------------------------------- rt_load_skill
  const rtLoadSkill: AgentTool = {
    name: 'rt_load_skill',
    description: 'Load a tradecraft skill for methodology guidance. Load BEFORE attempting a technique class. Available: nmap-recon, recon-deep, service-enum, web-vuln-probe, exploit-vsftpd, payload-generation, post-exploit-linux-privesc, lateral-movement, vuln-research, ad-enum, cloud-iam, reversing-basics.',
    category: 'redteam',
    riskLevel: 'safe',
    cost: 'free',
    inputSchema: {
      required: ['name'],
      types: { name: 'string' },
    },
    async execute(input) {
      const raw = readSkillFile(deps.skillsDir, String(input.name ?? ''));
      if (!raw) {
        return { success: false, error: `skill not found: ${String(input.name)}`, errorKind: 'not_found', retryable: false };
      }
      return ok({ name: String(input.name), content: raw.slice(0, 12_000) });
    },
  };

  // ------------------------------------------------------------- rt_list_tools
  const rtListTools: AgentTool = {
    name: 'rt_list_tools',
    description: 'List the tools YOU have in THIS run with their arguments. Use when unsure what you can do — NEVER guess a tool name.',
    category: 'redteam',
    riskLevel: 'safe',
    cost: 'free',
    inputSchema: { required: [], types: {} },
    async execute() {
      const allowed = new Set(deps.availableTools?.() ?? toolCatalog().map((t) => t.name));
      const tools = toolCatalog()
        .concat()
        .filter((t) => allowed.has(t.name))
        .map((t) => ({ name: t.name, description: t.description, requiredArgs: t.inputSchema.required ?? [], argTypes: Object.keys(t.inputSchema.types ?? {}) }));
      return ok({ tools, note: 'these are the only tools that exist for you; anything else is refused' });
    },
  };

  // ------------------------------------------------------------- rt_list_skills
  const rtListSkills: AgentTool = {
    name: 'rt_list_skills',
    description: 'List the tradecraft skill names available to rt_load_skill. Load one BEFORE attempting an unfamiliar technique class.',
    category: 'redteam',
    riskLevel: 'safe',
    cost: 'free',
    inputSchema: { required: [], types: {} },
    async execute() {
      const skills = fs.existsSync(deps.skillsDir)
        ? fs.readdirSync(deps.skillsDir).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))
        : [];
      return ok({ skills });
    },
  };

  // Full catalog for rt_list_tools — defined AFTER every tool so it can
  // include the introspection pair itself.
  const toolCatalog = () => [rtExec, rtRecordFinding, rtReadFindings, rtReadEvidence, rtLoadSkill, rtListTools, rtListSkills, rtObjectiveDone];

  // ---------------------------------------------------------- rt_objective_done
  const rtObjectiveDone: AgentTool = {
    name: 'rt_objective_done',
    description: 'Declare the objective complete. Only call when every acceptance criterion is evidenced by findings you have recorded.',
    category: 'redteam',
    riskLevel: 'low',
    cost: 'free',
    inputSchema: {
      required: ['summary'],
      types: { summary: 'string' },
    },
    async execute(input) {
      const objective = deps.objective();
      return ok({
        objectiveDone: true,
        objectiveId: objective.id,
        summary: String(input.summary ?? '').slice(0, 4000),
        note: 'the orchestrator independently verifies acceptance criteria from the findings store before marking complete',
      }, { objectiveDone: true });
    },
  };

  return [rtExec, rtRecordFinding, rtReadFindings, rtReadEvidence, rtLoadSkill, rtListTools, rtListSkills, rtObjectiveDone];
}

/** Derive the model-facing function specs from the registry's tools. */
export function functionSpecsFor(tools: AgentTool[]): FunctionSpec[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: {
      type: 'object' as const,
      properties: Object.fromEntries(
        Object.entries({
          ...(tool.inputSchema?.types ?? {}),
        }).map(([key, type]) => [key, { type: type as 'string' | 'number' | 'boolean' | 'array' | 'object' }])
      ),
      required: tool.inputSchema?.required ?? [],
    },
  }));
}
