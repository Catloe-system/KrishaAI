/**
 * Red Team Plane — HITL interrupt flow (Red Team Phase 0).
 *
 * Port of Decepticon's HITL interrupt() semantics (blueprint §8 L3):
 * Tier 1/2 confirmations pause the specialist, surface the exact command
 * to the operator (voice, dashboard, HTTP), and resume/redirect/abort from
 * the same point. Tier 3 never reaches this layer (refused in roeGate).
 *
 * Two authorities ship: InlineApprovalAuthority (tests, scripted flows)
 * and QueuedApprovalAuthority (server-backed: approvals queue up and are
 * answered over HTTP; the Phase 2 voice flow will resolve the same queue).
 */

import type { ApprovalAuthority, ApprovalOutcome, ApprovalRequest, ApprovalDecision, GateDecision } from '../types';
import { rtId } from '../types';

export const APPROVAL_TIMEOUT_MS = 15 * 60 * 1000; // fail-closed: deny after 15 min

export interface HitlResolution {
  outcome: ApprovalOutcome;
  /** Category to mark confirmed on approve (Tier-1 once-per-engagement). */
  category?: string;
}

/**
 * Turn a `confirm` GateDecision into an operator interrupt.
 * Returns the outcome; deny hands a redirect note back to the specialist,
 * abort unwinds the whole engagement.
 */
export async function runHITL(
  gate: GateDecision,
  request: {
    engagementId: string;
    objectiveId: string;
    command: string;
    authority: ApprovalAuthority;
    overrides?: Partial<ApprovalRequest>;
  }
): Promise<HitlResolution> {
  const approvalRequest: ApprovalRequest = {
    id: rtId('apr'),
    engagementId: request.engagementId,
    objectiveId: request.objectiveId,
    tier: gate.tier,
    command: request.command,
    reasons: gate.reasons,
    createdAt: new Date().toISOString(),
    ...request.overrides,
  };
  const outcome = await request.authority.request(approvalRequest);
  return { outcome, category: gate.category };
}

// ---------------------------------------------------------------------------
// Inline authority — deterministic answers (tests / scripted demos)
// ---------------------------------------------------------------------------

export class InlineApprovalAuthority implements ApprovalAuthority {
  private queue: ApprovalDecision[] = [];
  public requests: ApprovalRequest[] = [];

  constructor(...preprogrammed: ApprovalDecision[]) {
    this.queue = [...preprogrammed];
  }

  request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    this.requests.push(req);
    const decision = this.queue.length > 0 ? this.queue.shift()! : 'approve';
    return Promise.resolve({ decision });
  }
}

/** Always approves — ONLY for tests that assert the dangerous path was reached. */
export class AutoApproveAuthority implements ApprovalAuthority {
  public count = 0;
  request(): Promise<ApprovalOutcome> {
    this.count++;
    return Promise.resolve({ decision: 'approve' });
  }
}

// ---------------------------------------------------------------------------
// Queued authority — server-backed manual approval
// ---------------------------------------------------------------------------

interface QueueEntry {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
}

export class QueuedApprovalAuthority implements ApprovalAuthority {
  private entries = new Map<string, QueueEntry>();

  request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // Fail-closed: an unanswered interrupt denies the action.
        this.entries.delete(req.id);
        resolve({ decision: 'deny', note: 'approval timeout (15 min) — denied fail-closed' });
      }, APPROVAL_TIMEOUT_MS);
      this.entries.set(req.id, { request: req, resolve, timer });
    });
  }

  /** Answer a pending approval (HTTP handler / voice flow). */
  resolve(id: string, decision: ApprovalDecision, note?: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.entries.delete(id);
    entry.resolve({ decision, note });
    return true;
  }

  pending(): ApprovalRequest[] {
    return Array.from(this.entries.values()).map((e) => e.request);
  }

  /** Reject everything still queued (used when an engagement aborts). */
  drain(decision: ApprovalDecision = 'deny'): void {
    for (const [, entry] of this.entries) {
      clearTimeout(entry.timer);
      entry.resolve({ decision });
    }
    this.entries.clear();
  }
}
