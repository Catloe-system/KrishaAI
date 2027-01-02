/**
 * BluePanel.tsx - Blue Team Plane dashboard panel (Phase B1).
 *
 * Self-contained: polls /api/blue/status + incidents, subscribes to the
 * /api/blue/stream SSE for the live ticker. Mirrors RedTeamModal's honest
 * style - if the plane is unconfigured or unreachable it says so instead
 * of pretending. Read-only: this panel has no buttons that change state,
 * because blue has no side effects (by construction).
 */
import React, { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Radio, ShieldCheck } from 'lucide-react';

interface SensorStatus {
  id: string;
  target: string;
  healthy: boolean;
  lastPollAt: number | null;
  lastError: string | null;
  cursorOffset: number | null;
  eventsEmitted: number;
  gapsReported: number;
}

interface BlueStatus {
  status: {
    label: string;
    running: boolean;
    intervalMs: number;
    sensors: SensorStatus[];
    events: { count: number; oldestSeq: number | null; newestSeq: number | null; totalEvicted: number };
    incidents: number;
    rules: number;
  };
  sensorsConfigured: number;
}

interface BlueIncident {
  id: string;
  ruleId: string | null;
  eventSeqs: number[];
  openedAt: number;
  level: string;
  summary: string;
}

interface TickerItem {
  kind: 'event' | 'fire' | 'gap';
  text: string;
  at: number;
}

const LEVEL_STYLES: Record<string, string> = {
  critical: 'bg-red-500/15 text-red-300 border-red-500/30',
  high: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
  medium: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  low: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  unknown: 'bg-white/5 text-zinc-400 border-white/10',
};

export function BluePanel(): React.ReactElement {
  const [status, setStatus] = useState<BlueStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [incidents, setIncidents] = useState<BlueIncident[]>([]);
  const [ticker, setTicker] = useState<TickerItem[]>([]);
  const esRef = useRef<EventSource | null>(null);

  useEffect(() => {
    let cancelled = false;

    const poll = async (): Promise<void> => {
      try {
        const [sRes, iRes] = await Promise.all([
          fetch('/api/blue/status'),
          fetch('/api/blue/incidents?limit=20'),
        ]);
        if (cancelled) return;
        if (!sRes.ok || !iRes.ok) throw new Error(`HTTP ${sRes.status}`);
        const sJson = await sRes.json() as BlueStatus;
        const iJson = await iRes.json() as { incidents: BlueIncident[] };
        setStatus(sJson);
        setIncidents(iJson.incidents);
        setError(null);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    };
    void poll();
    const timer = setInterval(poll, 3000);

    const source = new EventSource('/api/blue/stream');
    esRef.current = source;
    source.onmessage = (msg) => {
      try {
        const e = JSON.parse(msg.data) as { type: string; event?: { seq: number; raw: string; source: string }; fire?: { ruleId: string }; incident?: { id: string }; detail?: string };
        let item: TickerItem;
        if (e.type === 'fire' && e.fire) item = { kind: 'fire', text: `${e.incident?.id ?? ''} ${e.fire.ruleId}`, at: Date.now() };
        else if (e.type === 'gap') item = { kind: 'gap', text: e.detail ?? 'gap', at: Date.now() };
        else item = { kind: 'event', text: `[${e.event?.seq}] ${e.event?.raw?.slice(0, 120) ?? ''}`, at: Date.now() };
        setTicker((prev) => [item, ...prev].slice(0, 30));
      } catch {
        // ignore malformed frames
      }
    };

    return () => {
      cancelled = true;
      clearInterval(timer);
      source.close();
    };
  }, []);

  const st = status?.status;
  const allHealthy = st !== undefined && st.sensors.length > 0 && st.sensors.every((s) => s.healthy);

  return (
    <div className="rounded-xl border border-white/10 bg-black/20 p-4 mt-4">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-sky-400" />
          <span className="text-sm font-semibold text-zinc-200">Blue Cell — Detection</span>
          <span className="text-xs text-zinc-500">label: {st?.label ?? '—'}</span>
        </div>
        <div className="flex items-center gap-3 text-xs text-zinc-400">
          <span className="flex items-center gap-1">
            <Activity className="w-3 h-3" />
            {st ? `${st.events.count} events` : '—'}
          </span>
          <span>{st ? `${st.incidents} incidents` : '—'}</span>
          <span
            className={`px-2 py-0.5 rounded-full border ${
              error ? 'border-red-500/30 text-red-300'
                : allHealthy ? 'border-emerald-500/30 text-emerald-300'
                : 'border-white/10 text-zinc-400'
            }`}
          >
            {error ? 'unreachable' : st === undefined ? 'connecting…' : st.sensors.length === 0 ? 'no sensors' : allHealthy ? 'watching' : 'degraded'}
          </span>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 text-xs text-red-300 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2 mb-3">
          <AlertTriangle className="w-3 h-3" /> /api/blue unreachable: {error}
        </div>
      )}

      {st && st.sensors.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-3">
          {st.sensors.map((s) => (
            <span key={s.id} className="text-xs px-2 py-1 rounded-lg border border-white/10 bg-white/5 text-zinc-300">
              {s.id} → {s.target}{' '}
              <span className={s.healthy ? 'text-emerald-400' : 'text-red-400'}>
                {s.healthy ? '●' : '○'} {s.cursorOffset !== null ? `@${s.cursorOffset}` : '—'}
              </span>
              {s.lastError && <span className="text-red-400"> {s.lastError.slice(0, 60)}</span>}
            </span>
          ))}
        </div>
      )}

      {incidents.length > 0 && (
        <div className="mb-3">
          <div className="text-xs uppercase tracking-wide text-zinc-500 mb-1">Incidents</div>
          <div className="space-y-1 max-h-32 overflow-y-auto">
            {incidents.slice().reverse().map((inc) => (
              <div key={inc.id} className={`text-xs px-2 py-1 rounded-lg border ${LEVEL_STYLES[inc.level] ?? LEVEL_STYLES.unknown}`}>
                <span className="font-mono">{inc.id}</span> · {inc.ruleId ?? 'sentry'} · seq {inc.eventSeqs.join(',')}
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <div className="text-xs uppercase tracking-wide text-zinc-500 mb-1 flex items-center gap-1">
          <Radio className="w-3 h-3" /> Live
        </div>
        <div className="font-mono text-xs text-zinc-400 max-h-28 overflow-y-auto space-y-0.5">
          {ticker.length === 0 ? (
            <div className="text-zinc-600">waiting for events…</div>
          ) : (
            ticker.map((t, i) => (
              <div key={`${t.at}-${i}`} className={t.kind === 'fire' ? 'text-orange-300' : t.kind === 'gap' ? 'text-red-300' : ''}>
                {t.kind === 'fire' ? '🔥 ' : t.kind === 'gap' ? '⚠ ' : ''}{t.text}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
