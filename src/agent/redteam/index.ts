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
import { seedSkills } from './skills/seedSkills';
import { SpecialistRunner } from './specialists/runner';
import { ModelAcceptanceVerifier, RedTeamOrchestrator, type AcceptanceVerifier } from './orchestration/orchestrator';
import { createLabEngagementDraft, createAuthorizedEngagementDraft, type PlannerInput } from './orchestration/planner';
import { validateApprovalReadiness } from './guardrails/roeGate';
import { QueuedApprovalAuthority } from './guardrails/hitl';

export interface RedTeamPlaneConfig {
  storeRoot?: string;
  /** REQUIRED: how specialists reach the LLM (GeminiRedTeamClient in prod). */
  client: RedTeamModelClient;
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

  const runner = new SpecialistRunner({ store, client: config.client, executor, authority, skillsDir, emit });
  const verifier = config.verifier ?? new ModelAcceptanceVerifier(config.client);
  const orchestrator = new RedTeamOrchestrator({ store, runner, verifier, authority, executor, emit });

  return {
    store,
    registry,
    executor,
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
  };
}

export { REDTEAM_VERSION };
export { JsonEngagementStore, defaultStoreRoot } from './store/engagementStore';
export { MockExecutor } from './executor/mockExecutor';
export { WslSandboxExecutor } from './executor/sandboxExecutor';
export { GeminiRedTeamClient, ScriptedModelClient } from './specialists/modelClient';
export { QueuedApprovalAuthority, InlineApprovalAuthority, AutoApproveAuthority } from './guardrails/hitl';
export { evaluateCommand, validateApprovalReadiness } from './guardrails/roeGate';
export { ModelAcceptanceVerifier, RedTeamOrchestrator } from './orchestration/orchestrator';
export { createLabEngagementDraft } from './orchestration/planner';
