/**
 * Red Team Plane — orchestrator (Red Team Phase 0).
 *
 * Port of Decepticon's orchestrator + OPPLAN sequencing (blueprint §7.1):
 * pick the next dependency-ready objective, spawn ONE specialist with a
 * fresh context, INDEPENDENTLY verify acceptance criteria from the
 * findings store (never the specialist's word alone), then transition
 * objective state. Failed dependencies propagate as `blocked`.
 *
 * Decepticon pattern kept intact: the orchestrator never trusts the
 * specialist's self-report — completion is adjudicated from evidence.
 */

import type {
  ApprovalAuthority,
  Engagement,
  ExecutorBridge,
  Finding,
  Objective,
  RedTeamModelClient,
} from '../types';
import type { EngagementStore } from '../store/engagementStore';
import { SpecialistRunner } from '../specialists/runner';
import {
  blockedByFailures,
  engagementTerminal,
  readyObjectives,
  blockObjective,
  completeObjective,
  failObjective,
  startObjective,
} from './opplan';
import { validateApprovalReadiness } from '../guardrails/roeGate';

export interface AcceptanceVerifier {
  verify(engagement: Engagement, objective: Objective, findings: Finding[]): Promise<{ met: boolean; evidence: string }>;
}

/**
 * Model-backed acceptance verification. Constrained JSON call over the
 * objective's acceptance criteria + the recorded findings.
 */
export class ModelAcceptanceVerifier implements AcceptanceVerifier {
  constructor(private client: RedTeamModelClient) {}

  async verify(engagement: Engagement, objective: Objective, findings: Finding[]): Promise<{ met: boolean; evidence: string }> {
    const relevant = findings.filter((f) => f.createdBy === objective.specialist || f.kind === 'note');
    const prompt = [
      `You are the acceptance verifier for red-team objective "${objective.id}".`,
      `Acceptance criteria:`,
      ...objective.acceptanceCriteria.map((c) => `- ${c}`),
      ``,
      `Recorded findings (JSON):`,
      JSON.stringify(relevant.map((f) => ({ kind: f.kind, label: f.label, detail: f.detail.slice(0, 1500) })), null, 1),
      ``,
      `Decide whether EVERY criterion is evidenced by the findings.`,
      `Respond ONLY with JSON: {"met": <true|false>, "evidence": "<one sentence citing which findings satisfy which criteria>"}`,
    ].join('\n');

    const turn = await this.client.call({
      systemInstruction: 'You are a strict, skeptical acceptance verifier for an authorized red-team engagement. You never accept self-reports — only recorded evidence counts.',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      tools: [],
    });

    const text = turn.text ?? '';
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return { met: false, evidence: 'verifier response was not parseable JSON — failing closed' };
    try {
      const parsed = JSON.parse(match[0]) as { met?: unknown; evidence?: unknown };
      return {
        met: parsed.met === true,
        evidence: String(parsed.evidence ?? '').slice(0, 1000) || '(no evidence sentence provided)',
      };
    } catch {
      return { met: false, evidence: 'verifier JSON was malformed — failing closed' };
    }
  }
}

export interface OrchestratorDeps {
  store: EngagementStore;
  runner: SpecialistRunner;
  verifier: AcceptanceVerifier;
  authority: ApprovalAuthority;
  executor: ExecutorBridge;
  emit?: (name: string, payload?: unknown) => void;
  /**
   * Dynamic objective injection (Decepticon `objective_expand` port): after
   * an objective completes, the hook may return NEW objectives to append to
   * the plan (e.g. exploit objectives for confirmed vulns). Injected
   * objectives are validated + deduped; a throwing hook never breaks the run.
   */
  expansionHook?: (engagement: Engagement, completed: Objective) => Promise<Objective[]>;
}

export interface AdvanceOutcome {
  ran: boolean;
  status: Engagement['status'];
  reason: string;
}

/** Safety cap for runEngagement's advance loop. */
const MAX_ADVANCES = 40;

export class RedTeamOrchestrator {
  constructor(private deps: OrchestratorDeps) {}

  /** Process the next ready objective (or terminal transition). One pass. */
  async advance(engagementId: string): Promise<AdvanceOutcome> {
    const engagement = await this.deps.store.get(engagementId);
    if (!engagement) return { ran: false, status: 'aborted', reason: 'engagement not found' };

    if (engagement.status === 'paused') {
      return { ran: false, status: 'paused', reason: 'engagement is paused — resume first' };
    }
    if (engagement.status !== 'active' && engagement.status !== 'approved') {
      return { ran: false, status: engagement.status, reason: `engagement is ${engagement.status}` };
    }

    // approved → active on first advance (executor officially unlocked).
    if (engagement.status === 'approved') {
      const readiness = validateApprovalReadiness(engagement);
      if (!readiness.ready) {
        engagement.status = 'draft';
        await this.deps.store.save(engagement);
        return { ran: false, status: 'draft', reason: `approval invalidated: ${readiness.problems.join('; ')}` };
      }
      engagement.status = 'active';
      await this.deps.store.save(engagement);
    }

    // Blocked propagation from upstream failures.
    const toBlock = blockedByFailures(engagement.objectives);
    for (const obj of toBlock) {
      const updated = blockObjective(obj, 'upstream dependency failed');
      const index = engagement.objectives.findIndex((o) => o.id === obj.id);
      engagement.objectives[index] = updated;
      this.deps.emit?.('REDTEAM_OBJECTIVE_BLOCKED', { engagementId, objectiveId: obj.id });
    }
    if (toBlock.length > 0) await this.deps.store.save(engagement);

    // Un-block recovery (found in live testing): a dependency that failed
    // earlier may have been re-run and completed — blocked objectives whose
    // deps are all complete now return to pending instead of rotting.
    const byIdNow = new Map(engagement.objectives.map((o) => [o.id, o]));
    let unblocked = false;
    for (const o of engagement.objectives) {
      if (o.state === 'blocked' && o.dependsOn.length > 0 && o.dependsOn.every((d) => byIdNow.get(d)?.state === 'complete')) {
        const index = engagement.objectives.findIndex((x) => x.id === o.id);
        engagement.objectives[index] = { ...o, state: 'pending', stateNote: `${o.stateNote ?? ''} (unblocked: dependencies recovered)`.trim() };
        unblocked = true;
        this.deps.emit?.('REDTEAM_OBJECTIVE_UNBLOCKED', { engagementId, objectiveId: o.id });
      }
    }
    if (unblocked) await this.deps.store.save(engagement);

    const ready = readyObjectives(engagement.objectives);
    if (ready.length === 0) {
      const terminal = engagementTerminal(engagement);
      if (terminal !== 'active') {
        engagement.status = terminal === 'complete' ? 'complete' : 'paused';
        await this.deps.store.save(engagement);
        return { ran: false, status: engagement.status, reason: `no ready objectives — terminal: ${terminal}` };
      }
      return { ran: false, status: engagement.status, reason: 'no ready objectives' };
    }

    const objective = ready[0];
    return this.runObjective(engagement, objective);
  }

  private async runObjective(engagement: Engagement, objective: Objective): Promise<AdvanceOutcome> {
    const engagementId = engagement.id;
    const index = engagement.objectives.findIndex((o) => o.id === objective.id);

    // Budget guard (blueprint §12 runaway defense).
    if (objective.runsConsumed >= objective.maxSpecialistRuns) {
      engagement.objectives[index] = failObjective(objective, `run budget exhausted (${objective.maxSpecialistRuns})`);
      await this.deps.store.save(engagement);
      return { ran: false, status: engagement.status, reason: `objective ${objective.id} out of budget` };
    }

    engagement.objectives[index] = startObjective(objective);
    engagement.objectives[index].runsConsumed++;
    await this.deps.store.save(engagement);

    const result = await this.deps.runner.run(engagement, engagement.objectives[index]);

    // Operator abort unwinds the whole engagement.
    if (result.abortEngagement) {
      engagement.objectives[index] = { ...engagement.objectives[index], state: 'pending', stateNote: 'operator aborted mid-run' };
      engagement.status = 'aborted';
      await this.deps.store.save(engagement);
      this.deps.emit?.('REDTEAM_ENGAGEMENT_ABORTED', { engagementId, objectiveId: objective.id });
      return { ran: true, status: 'aborted', reason: 'operator aborted the engagement' };
    }

    // Independent acceptance verification — evidence, not self-report.
    let verified = false;
    let evidence = '';
    if (result.objectiveDone) {
      const findings = await this.deps.store.listFindings(engagementId);
      const verdict = await this.deps.verifier.verify(engagement, engagement.objectives[index], findings);
      verified = verdict.met;
      evidence = verdict.evidence;
    }

    const fresh = engagement.objectives[index];
    if (verified) {
      engagement.objectives[index] = completeObjective(fresh, evidence);
      this.deps.emit?.('REDTEAM_OBJECTIVE_COMPLETE', { engagementId, objectiveId: objective.id, evidence });
      // Plan expansion: the plan she starts with is not the plan she
      // finishes with. Throwing hooks are contained; novel ids only.
      if (this.deps.expansionHook) {
        try {
          const injected = await this.deps.expansionHook(engagement, engagement.objectives[index]);
          if (injected.length > 0) {
            const ids = new Set(engagement.objectives.map((o) => o.id));
            const novel = injected.filter((o) => !ids.has(o.id));
            if (novel.length > 0) {
              engagement.objectives.push(...novel);
              this.deps.emit?.('REDTEAM_PLAN_EXPANDED', { engagementId, after: objective.id, injected: novel.map((o) => o.id) });
            }
          }
        } catch (err) {
          this.deps.emit?.('REDTEAM_PLAN_EXPANSION_FAILED', { engagementId, objectiveId: objective.id, error: String(err) });
        }
      }
    } else if (fresh.runsConsumed >= fresh.maxSpecialistRuns) {
      engagement.objectives[index] = failObjective(fresh, evidence || 'acceptance not verified and budget exhausted');
      this.deps.emit?.('REDTEAM_OBJECTIVE_FAILED', { engagementId, objectiveId: objective.id, reason: evidence });
    } else {
      // Budget remains: objective returns to pending, retried on next advance.
      engagement.objectives[index] = {
        ...fresh, state: 'pending',
        stateNote: `attempt ${fresh.runsConsumed} did not verify — ${evidence || 'objective_done not called'}`,
      };
      this.deps.emit?.('REDTEAM_OBJECTIVE_RETRY', { engagementId, objectiveId: objective.id, attempt: fresh.runsConsumed });
    }

    await this.deps.store.save(engagement);
    return { ran: true, status: engagement.status, reason: evidence || result.finalText.slice(0, 200) };
  }

  /**
   * Run the engagement to its next resting point: a terminal state, a
   * pause, or no ready objectives. Bounded by MAX_ADVANCES.
   *
   * Crash recovery (found in live testing): objectives left 'in_progress'
   * by an interrupted process are re-pended on the next run — state lives
   * on disk precisely so that a dead run doesn't strand the plan.
   */
  async runEngagement(engagementId: string): Promise<AdvanceOutcome> {
    const stale = await this.deps.store.get(engagementId);
    if (stale) {
      let recovered = false;
      for (const o of stale.objectives) {
        if (o.state === 'in_progress') {
          const i = stale.objectives.findIndex((x) => x.id === o.id);
          stale.objectives[i] = { ...o, state: 'pending', stateNote: `${o.stateNote ?? ''} (recovered after interruption)`.trim() };
          recovered = true;
        }
      }
      if (recovered) await this.deps.store.save(stale);
    }

    let last: AdvanceOutcome = { ran: false, status: 'active', reason: 'no advances made' };
    for (let i = 0; i < MAX_ADVANCES; i++) {
      last = await this.advance(engagementId);
      if (!last.ran) break; // paused / terminal / nothing ready
      const engagement = await this.deps.store.get(engagementId);
      if (!engagement || engagement.status !== 'active') break;
    }
    return last;
  }

  async pause(engagementId: string): Promise<void> {
    const engagement = await this.deps.store.get(engagementId);
    if (engagement && engagement.status === 'active') {
      engagement.status = 'paused';
      await this.deps.store.save(engagement);
    }
  }

  async resume(engagementId: string): Promise<void> {
    const engagement = await this.deps.store.get(engagementId);
    if (engagement && engagement.status === 'paused') {
      engagement.status = 'active';
      await this.deps.store.save(engagement);
    }
  }

  async abort(engagementId: string): Promise<Engagement | null> {
    const engagement = await this.deps.store.get(engagementId);
    if (engagement) {
      engagement.status = 'aborted';
      await this.deps.store.save(engagement);
      this.deps.emit?.('REDTEAM_ENGAGEMENT_ABORTED', { engagementId, reason: 'operator abort' });
    }
    return engagement;
  }
}
