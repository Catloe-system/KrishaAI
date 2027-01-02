/**
 * Red Team Plane — facade (Red Team Phase 0).
 *
 * createRedTeamPlane() assembles the whole plane on top of Krisha's
 * existing primitives:
 *
 *   - a DEDICATED ToolRegistry (THE WALL: companion tools are not merely
 *     filtered out — they were never registered here; structurally
 *     unreachable from any specialist)
 *   - EngagementStore (state on disk, one dir per engagement)
 *   - RoE gate + HITL tiers (code-enforced, fail-closed)
 *   - SpecialistRunner (fresh Gemini session per objective, L5 re-injection)
 *   - Orchestrator (OPPLAN sequencing + independent acceptance verification)
 *
 * Dependencies (model client, executor, approval authority) are REQUIRED,
 * not defaulted: a plane without a brain or hands does not exist. Tests
 * inject mocks; the server injects the real WSL2 bridge + Gemini client.
 *
 * See docs: krisha-redteam-blueprint.md (repo root) — §4 architecture,
 * §8 guardrails, §11 roadmap.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import type {
  ApprovalAuthority,
  Engagement,
  ExecutorBridge,
  Finding,
  RedTeamEventSink,
  RedTeamModelClient,
  RoEAuthorization,
  RunRecord,
} from './types';
import { REDTEAM_VERSION } from './types';
import { JsonEngagementStore, defaultStoreRoot, type EngagementStore } from './store/engagementStore';
import { ToolRegistry } from '../toolRegistry';
import { buildRedTeamTools } from './tools/redteamTools';
import { FallbackModelClient } from './specialists/modelClient';
import { seedSkills } from './skills/seedSkills';
import { SpecialistRunner } from './specialists/runner';
import { ModelAcceptanceVerifier, RedTeamOrchestrator, type AcceptanceVerifier } from './orchestration/orchestrator';
import { createLabEngagementDraft, createAuthorizedEngagementDraft, type PlannerInput } from './orchestration/planner';
import { validateApprovalReadiness } from './guardrails/roeGate';
import { QueuedApprovalAuthority } from './guardrails/hitl';
import { buildReportMarkdown, buildMemoryDigest, type MemoryDigest } from './reporting';
import { DeceptionPlane, MockHoneypotRuntime } from './deception/registry';
import { scanFindings, detect, verify, confirmedVulnFinding } from './vulnresearch/pipeline';
import { expandAfterExploit, expandAfterVulnResearch } from './orchestration/expansion';

export interface RedTeamPlaneConfig {
  storeRoot?: string;
  /** REQUIRED: how specialists reach the LLM (GeminiRedTeamClient in prod). */
  client: RedTeamModelClient;
  /**
   * Reliability repair R6: optional fallback model. When the primary errors
   * or returns empty turns repeatedly, specialist turns are served by this
   * client instead of stalling the objective. Never used silently — a
   * REDTEAM_MODEL_DEGRADED event is emitted on every fallback switch.
   */
  fallbackClient?: RedTeamModelClient;
  /** REQUIRED: where commands run (WslSandboxExecutor in prod, MockExecutor in tests). */
  executor: ExecutorBridge;
  /** Approval authority (defaults to QueuedApprovalAuthority — server/manual). */
  authority?: ApprovalAuthority;
  /** Independent acceptance verification (defaults to model-backed). */
  verifier?: AcceptanceVerifier;
  /** Optional event sink for streaming/audit. */
  eventSink?: RedTeamEventSink;
}

export interface RedTeamPlane {
  readonly store: EngagementStore;
  /** The red-team tool registry — holds ONLY rt_* tools. */
  readonly registry: ToolRegistry;
  readonly executor: ExecutorBridge;
  /** Standing honeypot/canary infrastructure (own store, THE WALL mirrored). */
  readonly deception: DeceptionPlane;
  readonly version: string;

  createLabEngagement(input: PlannerInput): Promise<Engagement>;
  createAuthorizedEngagement(input: PlannerInput & { authorization: RoEAuthorization }): Promise<Engagement>;
  getEngagement(id: string): Promise<Engagement | null>;
  listEngagements(): Promise<Engagement[]>;

  /** Operator approval gate — the ONLY transition into executor-unlocked states. */
  approve(id: string, decision: 'approve' | 'abort', method?: 'voice' | 'ui' | 'api'): Promise<{ engagement: Engagement | null; problems: string[] }>;

  start(id: string): Promise<{ ran: boolean; status: Engagement['status']; reason: string }>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<{ ran: boolean; status: Engagement['status']; reason: string }>;
  abort(id: string): Promise<Engagement | null>;

  /**
   * Emergency stop (wired to Ctrl+Alt+X / POST /api/safety/stop/activate):
   * pause every ACTIVE engagement, drain pending HITL approvals (fail-closed
   * deny), and killAll any in-flight sandbox commands. Returns the summary.
   */
  emergencyStop(): Promise<{ pausedEngagements: string[]; killedCommands: number; drainedApprovals: boolean }>;

  findings(id: string): Promise<Finding[]>;
  runs(id: string): Promise<RunRecord[]>;

  /** Build + persist the engagement report (markdown artifact). */
  exportReport(id: string): Promise<{ artifactPath: string; markdown: string } | null>;
  /**
   * Opt-in cross-engagement learning: build the memory digest for Krisha's
   * memory module. Returns null unless the engagement was created with
   * memoryWriteBack: true (findings can be client-sensitive).
   */
  memoryDigest(id: string): Promise<MemoryDigest | null>;
}

export function createRedTeamPlane(config: RedTeamPlaneConfig): RedTeamPlane {
  const root = config.storeRoot ?? defaultStoreRoot();
  const store = new JsonEngagementStore(root);
  const skillsDir = path.join(root, 'skills');
  seedSkills(skillsDir);

  const executor = config.executor;
  const authority: ApprovalAuthority = config.authority ?? new QueuedApprovalAuthority();
  const emit = config.eventSink
    ? (name: string, payload?: unknown) => config.eventSink!.emit({ name, payload, timestamp: Date.now() })
    : undefined;

  // THE WALL (blueprint §8 L1): a dedicated registry. Companion tools are
  // not filtered out of a shared registry — they were never in this one.
  const registry = new ToolRegistry();
  registry.registerAll(
    buildRedTeamTools({
      store,
      executor,
      authority,
      skillsDir,
      // Detached defaults: these tools refuse to operate outside a live
      // specialist run. The runner re-binds per engagement/objective.
      engagement: () => { throw new Error('no live engagement — red-team tools execute only through SpecialistRunner'); },
      objective: () => { throw new Error('no live objective — red-team tools execute only through SpecialistRunner'); },
      counters: { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false },
      emit,
    })
  );

  const effectiveClient = config.fallbackClient
    ? new FallbackModelClient(config.client, config.fallbackClient, {
        onDegraded: (err) => emit?.('REDTEAM_MODEL_DEGRADED', { engagementId: undefined, error: String(err.message ?? err) }),
      })
    : config.client;
  const runner = new SpecialistRunner({ store, client: effectiveClient, executor, authority, skillsDir, emit });
  const verifier = config.verifier ?? new ModelAcceptanceVerifier(config.client);

  // Deception plane: standing honeypot infrastructure in its OWN store
  // (root/deception) — outside every engagement workspace, structurally
  // unreachable from specialists (they only receive their engagement dir).
  const deception = new DeceptionPlane({ root: path.join(root, 'deception'), runtime: new MockHoneypotRuntime() });

  // Plan expansion (three-track work): after a vuln-research objective
  // completes, run the Scanner→Detector→Verifier pipeline over the findings,
  // persist CONFIRMED vulns, and inject RoE-checked exploit objectives.
  const expansionHook = async (engagement: Engagement, completed: import('./types').Objective) => {
    // Chaining (offense work): a COMPLETED exploit with an evidenced PoC
    // grows the plan — post-exploit survey, then lateral movement to other
    // approved hosts (only when the RoE has room and permits it).
    if (completed.id.startsWith('exploit-')) {
      const findings = await store.listFindings(engagement.id);
      const injected = expandAfterExploit(engagement, completed, findings);
      emit?.('REDTEAM_OFFENSE_EXPANDED', {
        engagementId: engagement.id,
        after: completed.id,
        injected: injected.map((o) => o.id),
      });
      return injected;
    }
    if (!completed.id.startsWith('vuln-research')) return [];
    const findings = await store.listFindings(engagement.id);
    const verifications = verify(detect(scanFindings(findings), findings), findings);
    for (const v of verifications) {
      if (v.verdict === 'confirmed') {
        await store.addFinding(engagement.id, confirmedVulnFinding(engagement.id, v, 'pipeline'));
      }
    }
    const refreshed = await store.listFindings(engagement.id);
    const injected = expandAfterVulnResearch(engagement, refreshed);
    emit?.('REDTEAM_VULNRESEARCH_EXPANDED', {
      engagementId: engagement.id,
      candidates: scanFindings(findings).length,
      confirmed: verifications.filter((v) => v.verdict === 'confirmed').length,
      injected: injected.length,
    });
    return injected;
  };

  const orchestrator = new RedTeamOrchestrator({ store, runner, verifier, authority, executor, emit, expansionHook });

  return {
    store,
    registry,
    executor,
    deception,
    version: REDTEAM_VERSION,

    async createLabEngagement(input) {
      const draft = createLabEngagementDraft(input);
      return store.create(draft);
    },

    async createAuthorizedEngagement(input) {
      const draft = createAuthorizedEngagementDraft(input);
      return store.create(draft);
    },

    getEngagement: (id) => store.get(id),
    listEngagements: () => store.list(),

    async approve(id, decision, method = 'api') {
      const engagement = await store.get(id);
      if (!engagement) return { engagement: null, problems: ['engagement not found'] };
      if (decision === 'abort') {
        engagement.status = 'aborted';
        engagement.roe.operatorConsent = undefined;
        await store.save(engagement);
        emit?.('REDTEAM_ENGAGEMENT_ABORTED', { engagementId: id, reason: 'operator declined at approval' });
        return { engagement, problems: [] };
      }
      const readiness = validateApprovalReadiness(engagement);
      if (!readiness.ready) return { engagement, problems: readiness.problems };

      // Authorization hardening (Phase 2, blueprint §2 + §12): a non-lab
      // engagement must have its scope document ON DISK at approval time —
      // the sha256 of the document is recorded into the RoE so later
      // sessions can detect a swapped/stale authorization.
      if (!engagement.roe.lab && engagement.roe.authorization) {
        const auth = engagement.roe.authorization;
        let sha256: string | undefined;
        try {
          const content = fs.readFileSync(auth.scopeDocument, 'utf8');
          sha256 = createHash('sha256').update(content).digest('hex');
        } catch {
          return {
            engagement,
            problems: [`scope document not readable on disk: ${auth.scopeDocument} — non-lab approval refused`],
          };
        }
        auth.scopeSha256 = sha256;
        auth.approvedAt = new Date().toISOString();
      }

      engagement.status = 'approved';
      engagement.roe.operatorConsent = { approvedAt: new Date().toISOString(), method };
      await store.save(engagement);
      emit?.('REDTEAM_ENGAGEMENT_APPROVED', { engagementId: id, method });
      return { engagement, problems: [] };
    },

    start: (id) => orchestrator.runEngagement(id),
    pause: (id) => orchestrator.pause(id),
    resume: async (id) => {
      await orchestrator.resume(id);
      return orchestrator.runEngagement(id);
    },
    abort: (id) => orchestrator.abort(id),

    emergencyStop: async () => {
      // 0. Synchronously abort every active specialist controller before any
      //    async disk I/O so no new model turn or tool call can race ahead.
      orchestrator.cancelAll();
      // 1. Pause every ACTIVE engagement (orchestrator stops dispatching;
      //    in-flight specialist turns wind down at their next gate check).
      const engagements = await store.list();
      const paused: string[] = [];
      for (const e of engagements) {
        if (e.status === 'active') {
          await orchestrator.pause(e.id);
          paused.push(e.id);
        }
      }
      // 2. Drain pending HITL interrupts — fail-closed deny. Only queued
      //    authorities can drain; inline authorities are test-only.
      const maybeQueue = authority as unknown as { drain?: (decision?: 'approve' | 'deny' | 'abort') => void };
      let drained = false;
      if (typeof maybeQueue.drain === 'function') {
        maybeQueue.drain('deny');
        drained = true;
      }
      // 3. Kill every in-flight sandbox command (executor-tracked children).
      const killed = executor.killAll ? await executor.killAll() : 0;
      emit?.('REDTEAM_EMERGENCY_STOP', { pausedEngagements: paused, killedCommands: killed, drainedApprovals: drained });
      return { pausedEngagements: paused, killedCommands: killed, drainedApprovals: drained };
    },

    findings: (id) => store.listFindings(id),
    runs: (id) => store.listRuns(id),

    async exportReport(id) {
      const engagement = await store.get(id);
      if (!engagement) return null;
      const [findings, runs] = await Promise.all([store.listFindings(id), store.listRuns(id)]);
      const markdown = buildReportMarkdown(engagement, findings, runs);
      const artifactPath = await store.saveArtifact(id, 'report.md', markdown);
      emit?.('REDTEAM_REPORT_EXPORTED', { engagementId: id, artifactPath });
      return { artifactPath, markdown };
    },

    async memoryDigest(id) {
      const engagement = await store.get(id);
      if (!engagement) return null;
      if (engagement.memoryWriteBack !== true) return null; // opt-in only
      const [findings, runs] = await Promise.all([store.listFindings(id), store.listRuns(id)]);
      return buildMemoryDigest(engagement, findings, runs);
    },
  };
}

export { REDTEAM_VERSION };
export { JsonEngagementStore, defaultStoreRoot } from './store/engagementStore';
export { MockExecutor } from './executor/mockExecutor';
export { WslSandboxExecutor } from './executor/sandboxExecutor';
export { FallbackModelClient, GeminiRedTeamClient, ScriptedModelClient } from './specialists/modelClient';
export { QueuedApprovalAuthority, InlineApprovalAuthority, AutoApproveAuthority } from './guardrails/hitl';
export { evaluateCommand, validateApprovalReadiness } from './guardrails/roeGate';
export { ModelAcceptanceVerifier, RedTeamOrchestrator } from './orchestration/orchestrator';
export { createLabEngagementDraft } from './orchestration/planner';
export { DeceptionPlane, MockHoneypotRuntime, classifyEvent } from './deception/registry';
export { recognizeDeception } from './deception/analyze';
export { scanFindings, detect, verify, confirmedVulnFinding } from './vulnresearch/pipeline';
export { expandAfterExploit, expandAfterVulnResearch } from './orchestration/expansion';
export { createReValidationDraft } from './orchestration/revalidation';
