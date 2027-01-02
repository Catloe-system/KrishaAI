/**
 * Blue Team Plane - HTTP surface (Phase B1).
 *
 * Mounted at /api/blue in server.ts. READ-ONLY, all GET - same operator
 * baseline as the red plane's read routes (no ENFORCED_ROUTES entries
 * needed: blue has no side effects to gate, by construction).
 *
 *   GET /api/blue/status      monitor + sensors + store + incidents summary
 *   GET /api/blue/events      ?after=&limit=&source=&target=&kind=
 *   GET /api/blue/incidents   ?limit=
 *   GET /api/blue/stream      SSE: replay recent hub events, then live
 *
 * Configuration is env-driven (mirrors AutoBot's BLUE_* envs):
 *   BLUE_LABEL      engagement label (default 'lab')
 *   BLUE_LOG_DIR    local directory of *.log files to tail (dev/range mode)
 *   BLUE_RULES_FILE optional extra rules file (seed rules always load)
 *   BLUE_WATCH_INTERVAL_SECONDS poll interval (default 5)
 * With no BLUE_LOG_DIR the plane still serves events/incidents - sensors
 * for the real lab (SshTailSensor against Metasploitable) are assembled in
 * code exactly like the red executor.
 */

import { Router, type Request, type Response } from 'express';
import * as fs from 'node:fs';

import {
  BlueEventHub,
  BlueEventStore,
  BlueMonitor,
  loadRulesFile,
  resolveBlueRoot,
  LocalTailSensor,
  type PollableSensor,
} from '../agent/blueteam';
import { defaultStoreRoot } from '../agent/redteam/store/engagementStore';

// Module-scoped: the monitor outlives individual requests (always-on).
let monitor: BlueMonitor | null = null;
const hub = new BlueEventHub();

function sensorIdFor(file: string): string {
  return `local:${file.split(/[\\/]/).pop() ?? file}`;
}

function ensureMonitor(): BlueMonitor {
  if (monitor) return monitor;

  const label = (process.env.BLUE_LABEL ?? 'lab').replace(/[^A-Za-z0-9._-]/g, '') || 'lab';
  const root = resolveBlueRoot(defaultStoreRoot(), label);
  const store = new BlueEventStore({ root });

  // Rules: the seeds always load; BLUE_RULES_FILE adds more.
  const rules = [
    ...loadRulesFile('src/agent/blueteam/rules/seed/range-rules.jsonl'),
    ...loadRulesFile('src/agent/blueteam/rules/seed/web-rules.jsonl'),
  ];
  const extra = process.env.BLUE_RULES_FILE?.trim();
  if (extra) rules.push(...loadRulesFile(extra));

  const sensors: PollableSensor[] = [];
  const logDir = process.env.BLUE_LOG_DIR?.trim();
  if (logDir) {
    // Dev/range mode: tail every *.log in the directory, target = the range host.
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(logDir).filter((f) => f.endsWith('.log'));
    } catch {
      entries = [];
    }
    for (const file of entries) {
      sensors.push(new LocalTailSensor({
        id: sensorIdFor(file),
        path: `${logDir.replace(/[\\/]+$/, '')}/${file}`,
        target: process.env.BLUE_TARGET ?? 'range-host',
      }));
    }
  }

  monitor = new BlueMonitor({
    label,
    root,
    rules,
    sensors,
    store,
    hub,
    intervalMs: Number(process.env.BLUE_WATCH_INTERVAL_SECONDS ?? 5) * 1000,
  });
  monitor.start();
  return monitor;
}

export function createBlueTeamRouter(): Router {
  const router = Router();

  router.get('/status', (_req: Request, res: Response) => {
    const m = ensureMonitor();
    res.json({ ok: true, status: m.status(), sensorsConfigured: m.status().sensors.length });
  });

  router.get('/events', (req: Request, res: Response) => {
    const m = ensureMonitor();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 50)));
    const result = m.eventStore().list({
      afterSeq: req.query.after !== undefined ? Number(req.query.after) : undefined,
      limit,
      source: req.query.source as string | undefined,
      target: req.query.target as string | undefined,
      kind: req.query.kind as string | undefined,
    });
    res.json({ ok: true, ...result });
  });

  router.get('/incidents', (req: Request, res: Response) => {
    const m = ensureMonitor();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100)));
    res.json({ ok: true, incidents: m.incidentStore().list(limit) });
  });

  // ------------------------------------------------------------------ SSE
  // Same shape as the red stream: replay recent, then live. Heartbeat keeps
  // proxies from closing an idle connection.
  router.get('/stream', (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    for (const event of hub.recent(100)) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    const unsubscribe = hub.subscribe((event) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        unsubscribe();
      }
    });
    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 20_000);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return router;
}

/** Test/ops hook: stop the module-scoped monitor. */
export function stopBlueMonitor(): void {
  monitor?.stop();
  monitor = null;
}
