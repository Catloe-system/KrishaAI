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

// Module-scoped so the emergency-stop hook below can reach the plane even
// though it is constructed lazily inside the router factory.
let plane: RedTeamPlane | null = null;
const authority = new QueuedApprovalAuthority();
const executor = new WslSandboxExecutor();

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
