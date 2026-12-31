/**
 * Red Team Plane — HTTP surface (Red Team Phase 0).
 *
 * Mounted at /api/redteam in server.ts AFTER the ENFORCED_ROUTES
 * middleware (line ~758) — every side-effecting route below is also in the
 * ENFORCED_ROUTES table (permission: redteam.engagement, denied by
 * default, stop-blocked, rate-limited). Ids travel in the body so the
 * enforcement table can exact-match req.path (Krisha's containment-route
 * pattern); reads stay GET with query ids and ride the operator baseline.
 *
 *   POST /api/redteam/engagement/create   { title, intent?, targets?, extraObjectives? }
 *   POST /api/redteam/engagement/approve  { id, decision: approve|abort }
 *   POST /api/redteam/engagement/start    { id }
 *   POST /api/redteam/engagement/pause    { id }
 *   POST /api/redteam/engagement/resume   { id }
 *   POST /api/redteam/engagement/abort    { id }
 *   POST /api/redteam/approval/decision   { id, decision: approve|deny|abort, note? }
 *   GET  /api/redteam/engagements
 *   GET  /api/redteam/engagement?id=...
 *   GET  /api/redteam/findings?id=...
 *   GET  /api/redteam/runs?id=...
 *   GET  /api/redteam/approvals/pending
 *   GET  /api/redteam/health
 *
 * Non-lab engagements are not creatable over HTTP in v1 — they require an
 * authorization record and are assembled in code (planner.ts) for now.
 */

import { Router, type Request, type Response } from 'express';
import { createRedTeamPlane, type RedTeamPlane } from '../agent/redteam';
import { GeminiRedTeamClient } from '../agent/redteam/specialists/modelClient';
import { WslSandboxExecutor } from '../agent/redteam/executor/sandboxExecutor';
import { QueuedApprovalAuthority } from '../agent/redteam/guardrails/hitl';
import { defaultStoreRoot } from '../agent/redteam/store/engagementStore';
import { RedTeamEventHub } from '../agent/redteam/events/hub';
import { parseVoiceIntent, spokenFor, type VoiceContext } from '../agent/redteam/voice/voiceCommands';
import { createLabEngagementDraft } from '../agent/redteam/orchestration/planner';
import { createReValidationDraft } from '../agent/redteam/orchestration/revalidation';

// Module-scoped so the emergency-stop hook below can reach the plane even
// though it is constructed lazily inside the router factory.
let plane: RedTeamPlane | null = null;
const authority = new QueuedApprovalAuthority();
const executor = new WslSandboxExecutor();
/** Live event fan-out for the dashboard SSE stream. */
const hub = new RedTeamEventHub();

export function createRedTeamRouter(): Router {
  const router = Router();

  // The plane is lazy: a missing GEMINI_API_KEY must not crash server
  // startup for every other feature. Red-team routes report the failure.
  function getPlane(): RedTeamPlane {
    if (!plane) {
      const client = new GeminiRedTeamClient(); // throws without GEMINI_API_KEY
      plane = createRedTeamPlane({
        storeRoot: defaultStoreRoot(),
        client,
        executor,
        authority,
        eventSink: hub,
      });
    }
    return plane;
  }

  router.get('/health', async (_req: Request, res: Response) => {
    try {
      const p = getPlane();
      const sandboxUp = await executor.healthCheck();
      res.json({
        ok: sandboxUp,
        version: p.version,
        sandbox: executor.name,
        sandboxUp,
        note: sandboxUp ? undefined : 'WSL2 Kali sandbox unreachable — Phase 1 setup needed (krisha-redteam-blueprint §13)',
      });
    } catch (err) {
      res.status(503).json({ ok: false, error: String((err as Error).message ?? err) });
    }
  });

  router.post('/engagement/create', async (req: Request, res: Response) => {
    try {
      const { title, intent, targets, extraObjectives } = req.body ?? {};
      if (!title || typeof title !== 'string') {
        return res.status(400).json({ error: 'title (string) is required' });
      }
      const badTargets = Array.isArray(targets) && targets.some((t: unknown) => typeof t !== 'string');
      if (badTargets) return res.status(400).json({ error: 'targets must be strings (CIDR/IP/hostname)' });
      const engagement = await getPlane().createLabEngagement({
        title,
        intent: typeof intent === 'string' ? intent : undefined,
        targets: Array.isArray(targets) ? targets : undefined,
        extraObjectives: Array.isArray(extraObjectives) ? extraObjectives : undefined,
      });
      res.status(201).json({ engagement });
    } catch (err) {
      res.status(400).json({ error: String((err as Error).message ?? err) });
    }
  });

  router.post('/engagement/approve', async (req: Request, res: Response) => {
    const { id, decision } = req.body ?? {};
    if (typeof id !== 'string') return res.status(400).json({ error: 'id is required' });
    if (decision !== 'approve' && decision !== 'abort') {
      return res.status(400).json({ error: 'decision must be "approve" or "abort"' });
    }
    const result = await getPlane().approve(id, decision, 'ui');
    if (!result.engagement) return res.status(404).json({ error: 'engagement not found' });
    if (result.problems.length > 0) {
      return res.status(409).json({ error: 'approval refused', problems: result.problems, engagement: result.engagement });
    }
    res.json({ engagement: result.engagement });
  });

  router.post('/engagement/start', async (req: Request, res: Response) => {
    const { id } = req.body ?? {};
    if (typeof id !== 'string') return res.status(400).json({ error: 'id is required' });
    try {
      const outcome = await getPlane().start(id);
      res.json(outcome);
    } catch (err) {
      res.status(500).json({ error: String((err as Error).message ?? err) });
    }
  });

  router.post('/engagement/pause', async (req: Request, res: Response) => {
    const { id } = req.body ?? {};
    await getPlane().pause(id);
    res.json({ engagement: await getPlane().getEngagement(id) });
  });

  router.post('/engagement/resume', async (req: Request, res: Response) => {
    const { id } = req.body ?? {};
    if (typeof id !== 'string') return res.status(400).json({ error: 'id is required' });
    res.json(await getPlane().resume(id));
  });

  router.post('/engagement/abort', async (req: Request, res: Response) => {
    const { id } = req.body ?? {};
    if (typeof id !== 'string') return res.status(400).json({ error: 'id is required' });
    const engagement = await getPlane().abort(id);
    if (!engagement) return res.status(404).json({ error: 'engagement not found' });
    res.json({ engagement });
  });

  router.get('/engagements', async (_req: Request, res: Response) => {
    res.json({ engagements: await getPlane().listEngagements() });
  });

  router.get('/engagement', async (req: Request, res: Response) => {
    const engagement = await getPlane().getEngagement(String(req.query.id ?? ''));
    if (!engagement) return res.status(404).json({ error: 'engagement not found' });
    res.json({ engagement });
  });

  router.get('/findings', async (req: Request, res: Response) => {
    res.json({ findings: await getPlane().findings(String(req.query.id ?? '')) });
  });

  router.get('/runs', async (req: Request, res: Response) => {
    res.json({ runs: await getPlane().runs(String(req.query.id ?? '')) });
  });

  router.get('/approvals/pending', (_req: Request, res: Response) => {
    res.json({ approvals: authority.pending() });
  });

  router.post('/approval/decision', async (req: Request, res: Response) => {
    const { id, decision, note } = req.body ?? {};
    if (typeof id !== 'string') return res.status(400).json({ error: 'id is required' });
    if (!['approve', 'deny', 'abort'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be approve|deny|abort' });
    }
    const resolved = authority.resolve(id, decision, typeof note === 'string' ? note : undefined);
    if (!resolved) return res.status(404).json({ error: 'no such pending approval' });
    res.json({ resolved: true, decision });
  });

  // ------------------------------------------------------------------ SSE
  // Live event stream (blueprint §10): replay recent history, then stream
  // live. Heartbeats keep proxies from closing the connection.
  router.get('/stream', (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    for (const e of hub.recent(30)) {
      res.write(`data: ${JSON.stringify(e)}\n\n`);
    }
    const unsubscribe = hub.subscribe((e) => {
      try {
        res.write(`data: ${JSON.stringify(e)}\n\n`);
      } catch {
        // client gone — the close handler cleans up
      }
    });
    const heartbeat = setInterval(() => {
      try {
        res.write(': hb\n\n');
      } catch {
        // ignore
      }
    }, 15_000);
    req.on('close', () => {
      unsubscribe();
      clearInterval(heartbeat);
    });
  });

  // ---------------------------------------------------------------- voice
  // Voice bridge (blueprint §10): Krisha's chat/TTS pipeline routes
  // matching utterances here and speaks `spoken` back. Deterministic
  // parser, no LLM in the loop for control commands. Voice approve
  // resolves ALREADY-QUEUED HITL interrupts or a planned RoE — it can
  // never originate an action.
  router.post('/voice', async (req: Request, res: Response) => {
    try {
      const intent = parseVoiceIntent(String(req.body?.utterance ?? ''));
      const p = getPlane();
      const engagements = await p.listEngagements();
      const active =
        engagements.find((e) => e.status === 'active') ??
        engagements.find((e) => e.status === 'paused') ??
        engagements.find((e) => e.status === 'planned') ??
        engagements.find((e) => e.status === 'approved') ??
        null;
      const approvals = authority.pending();
      const findings = active ? await p.findings(active.id) : [];
      const ctx: VoiceContext = {
        activeTitle: active?.title,
        activeStatus: active?.status,
        currentObjective: active?.objectives.find((o) => o.state === 'in_progress')?.title,
        findingsCount: findings.length,
        pendingApprovals: approvals.length,
        engagementCount: engagements.length,
      };

      let extra = '';
      if (intent.intent === 'approve') {
        if (approvals.length > 0) {
          authority.resolve(approvals[0].id, 'approve', 'voice');
        } else if (active?.status === 'planned') {
          const approved = await p.approve(active.id, 'approve', 'voice');
          if (approved.problems.length > 0) {
            extra = ` But approval failed: ${approved.problems.join('; ')}`;
          }
        }
      } else if (intent.intent === 'deny') {
        if (approvals.length > 0) authority.resolve(approvals[0].id, 'deny', 'voice');
      } else if (intent.intent === 'pause') {
        if (active?.status === 'active') await p.pause(active.id);
      } else if (intent.intent === 'resume') {
        if (active?.status === 'paused') await p.resume(active.id);
      } else if (intent.intent === 'abort') {
        // Voice abort = the full emergency path: pause + drain + killAll.
        await p.emergencyStop();
      } else if (intent.intent === 'start') {
        const target = intent.target ?? '192.168.56.0/24';
        const draft = createLabEngagementDraft({
          title: `Voice engagement vs ${target}`,
          intent: 'Created by operator voice command',
          targets: [target],
        });
        await p.store.create(draft);
        extra = ` Draft ${draft.id} is on the dashboard — approve the RoE to unlock the executor.`;
      }

      const spoken = spokenFor(intent, ctx) + extra;
      res.json({ handled: intent.intent !== 'unknown', intent: intent.intent, spoken });
    } catch (err) {
      res.status(500).json({ error: String((err as Error).message ?? err) });
    }
  });

  // ---------------------------------------------------------------- report
  // Engagement report as a persisted markdown artifact (reporting.ts).
  router.get('/report', async (req: Request, res: Response) => {
    const report = await getPlane().exportReport(String(req.query.id ?? ''));
    if (!report) return res.status(404).json({ error: 'engagement not found' });
    res.json(report);
  });

  // ------------------------------------------------------------- write-back
  // Cross-engagement learning digest (opt-in per engagement). Returns the
  // MemoryDigest for the CALLER to hand to Krisha's MemoryService — the
  // plane never writes companion memory itself (THE WALL, one-directional).
  router.post('/write-back', async (req: Request, res: Response) => {
    const digest = await getPlane().memoryDigest(String(req.body?.id ?? ''));
    if (!digest) {
      return res.status(409).json({
        error: 'write-back requires the engagement to be created with memoryWriteBack: true',
      });
    }
    res.json({ digest });
  });

  // ------------------------------------------------------- deception plane
  // Standing honeypot/canary infrastructure (three-track work). Manageable
  // by the OPERATOR only — never a specialist capability.
  router.get('/deception/assets', (_req: Request, res: Response) => {
    res.json({ assets: getPlane().deception.listAssets() });
  });

  router.get('/deception/events', (_req: Request, res: Response) => {
    const d = getPlane().deception;
    res.json({ events: d.listEvents(), suspicious: d.suspicious() });
  });

  router.post('/deception/assets', async (req: Request, res: Response) => {
    const { name, kind, host, port, bait } = req.body ?? {};
    if (!name || !kind || !host || !bait) {
      return res.status(400).json({ error: 'name, kind, host and bait are required' });
    }
    try {
      const honeypotKind = String(kind) as 'ssh' | 'http-admin' | 'smb-share' | 'canary-file' | 'canary-token';
      const asset = await getPlane().deception.deploy({
        name: String(name), kind: honeypotKind, host: String(host),
        port: typeof port === 'number' ? port : undefined, bait: String(bait),
      });
      res.status(201).json({ asset });
    } catch (err) {
      res.status(400).json({ error: String((err as Error).message ?? err) });
    }
  });

  // Re-validation loop (three-track work, track 3): build the follow-up
  // engagement that re-attempts every previous PoC to verify fixes hold.
  router.post('/engagement/revalidate', async (req: Request, res: Response) => {
    const id = String(req.body?.id ?? '');
    const previous = await getPlane().getEngagement(id);
    if (!previous) return res.status(404).json({ error: 'engagement not found' });
    const findings = await getPlane().findings(id);
    const revalidation = createReValidationDraft(previous, findings);
    if (!revalidation) {
      return res.status(409).json({ error: 'no PoC/vuln findings in this engagement to re-validate' });
    }
    const created = await getPlane().store.create(revalidation.draft);
    res.status(201).json({ engagement: created, reValidatedFindings: revalidation.reValidatedFindings });
  });

  return router;
}

/**
 * Emergency-stop hook — called by server.ts the moment the operator arms
 * the safety stop (POST /api/safety/stop/activate; tray Ctrl+Alt+X).
 * Pauses every ACTIVE engagement, drains pending HITL approvals (deny),
 * kills all in-flight sandbox commands. Returns null when the red-team
 * plane was never constructed (no engagements could exist).
 */
export async function redteamEmergencyStop(): Promise<{
  engaged: boolean;
  pausedEngagements: string[];
  killedCommands: number;
  drainedApprovals: boolean;
} | null> {
  if (!plane) return null;
  const summary = await plane.emergencyStop();
  return { engaged: true, ...summary };
}
