/**
 * RedTeamModal.tsx - Red Team Plane dashboard (Red Team Phase 2).
 *
 * The engagement console: engagement list + creation, objective tree with
 * live state, findings feed, run history, RoE approval, and the HITL
 * interrupt queue (approve/deny/abort with a note). Polls every 3s while
 * open - no SSE dependency, works against the current /api/redteam router.
 *
 * Backend contract: src/server/redteamRouter.ts (mounted at /api/redteam,
 * behind operatorAuthMiddleware + the default-deny redteam.engagement
 * permission). All side-effecting calls return 403 with a permission error
 * until the operator grants redteam.engagement - the UI surfaces that
 * honestly instead of hiding it.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BluePanel } from './BluePanel';
import { motion, AnimatePresence } from 'motion/react';
import {
  X, Shield, ShieldAlert, Play, Pause, Square, Check, Ban, RefreshCw,
  ChevronRight, AlertTriangle, FileText, Activity, Loader2,
} from 'lucide-react';

// ---------------------------------------------------------------- types (mirror of the plane)

interface Objective {
  id: string;
  phase: string;
  title: string;
  instruction: string;
  mitreAttackIds: string[];
  state: 'pending' | 'in_progress' | 'blocked' | 'complete' | 'failed';
  stateNote?: string;
  runsConsumed: number;
  maxSpecialistRuns: number;
}

interface Engagement {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  roe: { targets: string[]; lab: boolean; restrictions: string[] };
  objectives: Objective[];
}

interface Finding {
  id: string;
  kind: string;
  label: string;
  detail: string;
  createdAt: string;
  createdBy: string;
}

interface RunRecord {
  id: string;
  objectiveId: string;
  specialist: string;
  outcome: string;
  toolCalls: number;
  interrupts: number;
  refusals: number;
}

interface ApprovalRequest {
  id: string;
  engagementId: string;
  objectiveId: string;
  tier: number;
  command: string;
  reasons: string[];
  createdAt: string;
}

interface Health {
  ok: boolean;
  version?: string;
  sandboxUp?: boolean;
  error?: string;
  note?: string;
}

const STATE_STYLES: Record<Objective['state'], string> = {
  pending: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
  in_progress: 'bg-blue-500/15 text-blue-300 border-blue-500/30 animate-pulse',
  complete: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  failed: 'bg-red-500/15 text-red-300 border-red-500/30',
  blocked: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/redteam${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export interface RedTeamModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const RedTeamModal: React.FC<RedTeamModalProps> = ({ isOpen, onClose }) => {
  const [health, setHealth] = useState<Health | null>(null);
  const [engagements, setEngagements] = useState<Engagement[]>([]);
  const [selected, setSelected] = useState<Engagement | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newTargets, setNewTargets] = useState('192.168.56.0/24');
  const [note, setNote] = useState('');
  const [liveEvents, setLiveEvents] = useState<{ name: string; at: number }[]>([]);
  const pollRef = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [h, e, a] = await Promise.all([
        api<Health>('/health').catch(() => ({ ok: false, error: 'unavailable' })),
        api<{ engagements: Engagement[] }>('/engagements'),
        api<{ approvals: ApprovalRequest[] }>('/approvals/pending'),
      ]);
      setHealth(h);
      setEngagements(e.engagements);
      setApprovals(a.approvals);
      setError(null);
      const current = e.engagements.find((x) => x.id === selected?.id) ?? e.engagements[0] ?? null;
      if (current) {
        setSelected(current);
        const [f, r] = await Promise.all([
          api<{ findings: Finding[] }>(`/findings?id=${current.id}`),
          api<{ runs: RunRecord[] }>(`/runs?id=${current.id}`),
        ]);
        setFindings(f.findings);
        setRuns(r.runs);
      } else {
        setSelected(null);
        setFindings([]);
        setRuns([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [selected?.id]);

  useEffect(() => {
    if (!isOpen) return;
    void refresh();
    pollRef.current = window.setInterval(() => void refresh(), 3000);
    // Live event stream (SSE) — instant updates; polling stays as fallback
    // and silently takes over if the stream fails (auth/proxy issues).
    const source = new EventSource('/api/redteam/stream');
    source.onmessage = (msg) => {
      try {
        const e = JSON.parse(msg.data) as { name?: string };
        setLiveEvents((prev) => [...prev.slice(-7), { name: String(e.name ?? 'event'), at: Date.now() }]);
      } catch {
        // malformed frame — ignore, polling keeps us honest
      }
    };
    source.onerror = () => {
      source.close(); // polling continues
    };
    return () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      source.close();
    };
  }, [isOpen, refresh]);

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const createEngagement = () =>
    act(async () => {
      const targets = newTargets.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
      const result = await api<{ engagement: Engagement }>('/engagement/create', {
        method: 'POST',
        body: JSON.stringify({ title: newTitle || 'Lab engagement', targets }),
      });
      setNewTitle('');
      setSelected(result.engagement);
    });

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        onClick={onClose}
        className="absolute inset-0 bg-[#020409]/85 backdrop-blur-md"
      />
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 14 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96, y: 14 }}
        transition={{ duration: 0.24, ease: 'easeOut' }}
        className="relative w-full max-w-5xl bg-[#060a17] border border-red-900/40 rounded-3xl shadow-[0_0_60px_rgba(0,0,0,0.85)] flex flex-col max-h-[90vh] z-10 text-slate-200 overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-red-900/30 bg-[#080d1e]/90 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-red-500/20 border border-red-400/30 flex items-center justify-center text-red-400">
              <Shield className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold tracking-wider uppercase text-red-100">Red Team Console</h2>
                <span className={`text-[10px] uppercase font-bold tracking-widest px-2 py-0.5 rounded-full border ${
                  health?.sandboxUp
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                }`}>
                  {health?.sandboxUp ? 'sandbox up' : 'sandbox down'}
                </span>
              </div>
              <p className="text-xs text-red-300/60 mt-0.5">
                {health?.version ?? 'plane unavailable'} - authorized lab targets only, RoE enforced in code
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void refresh()} title="Refresh"
              className="p-2 text-slate-400 hover:text-red-200 hover:bg-red-950/50 rounded-xl transition-colors cursor-pointer">
              <RefreshCw className={`w-5 h-5 ${busy ? 'animate-spin' : ''}`} />
            </button>
            <button type="button" onClick={onClose}
              className="p-2 text-slate-400 hover:text-red-200 hover:bg-red-950/50 rounded-xl transition-colors cursor-pointer">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 px-6 py-2 bg-red-950/40 border-b border-red-900/40 text-red-300 text-xs">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Live event ticker (SSE) */}
        {liveEvents.length > 0 && (          <div className="flex items-center gap-2 px-6 py-1.5 border-b border-red-900/30 bg-[#04060f] overflow-x-auto">
            <span className="flex items-center gap-1 text-[10px] uppercase tracking-widest text-emerald-400 font-bold shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" /> live
            </span>
            {liveEvents.slice(-6).map((e, i) => (
              <span key={`${e.at}-${i}`} className="text-[10px] text-slate-400 whitespace-nowrap">
                {e.name.replace('REDTEAM_', '').replace(/_/g, ' ').toLowerCase()}
              </span>
            ))}
          </div>
        )}

        {/* Blue Team Plane - detection panel (B1) */}
        <div className="px-6 pt-4">
          <BluePanel />
        </div>

        {/* HITL interrupt queue */}
        {approvals.length > 0 && (
          <div className="border-b border-red-900/30 bg-red-950/20 px-6 py-3 space-y-2">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-widest text-red-300 font-bold">
              <ShieldAlert className="w-3.5 h-3.5" /> Operator decision required ({approvals.length})
            </div>
            {approvals.map((apr) => (
              <div key={apr.id} className="rounded-xl border border-red-900/40 bg-[#0a0f22] p-3">
                <div className="text-[10px] uppercase tracking-wider text-red-400/80 mb-1">
                  Tier {apr.tier} - engagement {apr.engagementId} / {apr.objectiveId}
                </div>
                <code className="block text-[11px] text-slate-200 bg-black/40 rounded-lg px-2 py-1.5 overflow-x-auto whitespace-pre">
                  {apr.command}
                </code>
                <div className="text-[10px] text-slate-400 mt-1">{apr.reasons.join(' - ')}</div>
                <div className="flex items-center gap-2 mt-2">
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="optional note (redirect guidance)"
                    className="flex-1 bg-black/30 border border-red-900/40 rounded-lg px-2 py-1 text-xs text-slate-200 placeholder:text-slate-500 outline-none focus:border-red-500/50"
                  />
                  <button type="button" onClick={() => void act(() => api('/approval/decision', { method: 'POST', body: JSON.stringify({ id: apr.id, decision: 'approve', note }) }))}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-xs font-medium cursor-pointer">
                    <Check className="w-3.5 h-3.5" /> Approve
                  </button>
                  <button type="button" onClick={() => void act(() => api('/approval/decision', { method: 'POST', body: JSON.stringify({ id: apr.id, decision: 'deny', note }) }))}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600/25 hover:bg-amber-600/40 text-amber-200 border border-amber-500/40 text-xs font-medium cursor-pointer">
                    <Ban className="w-3.5 h-3.5" /> Deny
                  </button>
                  <button type="button" onClick={() => void act(() => api('/approval/decision', { method: 'POST', body: JSON.stringify({ id: apr.id, decision: 'abort', note }) }))}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-600/25 hover:bg-red-600/40 text-red-200 border border-red-500/40 text-xs font-medium cursor-pointer">
                    <Square className="w-3.5 h-3.5" /> Abort
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Body: engagement list + detail */}
        <div className="flex-1 overflow-hidden flex flex-col md:flex-row">
          {/* Left: list + create */}
          <div className="md:w-72 shrink-0 border-b md:border-b-0 md:border-r border-red-900/30 overflow-y-auto p-4 space-y-3">
            <div className="text-[10px] uppercase tracking-widest text-red-300/70 font-bold flex items-center gap-1.5">
              <Activity className="w-3 h-3" /> Engagements
            </div>
            {engagements.length === 0 && (
              <p className="text-xs text-slate-500">No engagements yet. Create one against the lab switch.</p>
            )}
            {engagements.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => setSelected(e)}
                className={`w-full text-left rounded-xl border p-2.5 transition-colors cursor-pointer ${
                  selected?.id === e.id
                    ? 'border-red-500/50 bg-red-950/30'
                    : 'border-slate-800 hover:border-red-900/50 bg-[#080d1e]'
                }`}
              >
                <div className="text-xs font-medium text-slate-200 truncate">{e.title}</div>
                <div className="flex items-center gap-1.5 mt-1">
                  <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-800 text-slate-300">{e.status}</span>
                  <span className="text-[10px] text-slate-500">{e.roe.lab ? 'lab' : 'authorized'}</span>
                </div>
              </button>
            ))}

            <div className="pt-2 border-t border-slate-800 space-y-2">
              <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">New lab engagement</div>
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="title"
                className="w-full bg-black/30 border border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-200 placeholder:text-slate-600 outline-none focus:border-red-500/50"
              />
              <input
                value={newTargets}
                onChange={(e) => setNewTargets(e.target.value)}
                placeholder="targets (CIDR/IP)"
                className="w-full bg-black/30 border border-slate-800 rounded-lg px-2 py-1.5 text-xs text-slate-200 placeholder:text-slate-600 outline-none focus:border-red-500/50"
              />
              <button
                type="button"
                onClick={() => void createEngagement()}
                disabled={busy || !newTitle}
                className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-600/20 hover:bg-red-600/35 text-red-200 border border-red-500/40 text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Shield className="w-3.5 h-3.5" /> Draft engagement
              </button>
              <p className="text-[10px] text-slate-500 leading-relaxed">
                Side-effecting actions need the <span className="text-slate-300">redteam.engagement</span> permission
                (default-deny). Grant it in operator permissions first.
              </p>
            </div>
          </div>

          {/* Right: detail */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {!selected && <p className="text-xs text-slate-500">Select an engagement to see its OPPLAN.</p>}
            {selected && (
              <>
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-sm font-semibold text-slate-100">{selected.title}</div>
                    <div className="text-[11px] text-slate-500">
                      targets: {selected.roe.targets.join(', ')} - status: {selected.status}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {selected.status === 'planned' && (
                      <button type="button" onClick={() => void act(() => api('/engagement/approve', { method: 'POST', body: JSON.stringify({ id: selected.id, decision: 'approve' }) }))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-xs cursor-pointer">
                        <Check className="w-3.5 h-3.5" /> Approve RoE
                      </button>
                    )}
                    {(selected.status === 'planned' || selected.status === 'draft') && (
                      <button type="button" onClick={() => void act(() => api('/engagement/approve', { method: 'POST', body: JSON.stringify({ id: selected.id, decision: 'abort' }) }))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-700/40 hover:bg-slate-700/60 text-slate-300 border border-slate-600/40 text-xs cursor-pointer">
                        <Ban className="w-3.5 h-3.5" /> Discard
                      </button>
                    )}
                    {selected.status === 'approved' && (
                      <button type="button" onClick={() => void act(() => api('/engagement/start', { method: 'POST', body: JSON.stringify({ id: selected.id }) }))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600/25 hover:bg-blue-600/40 text-blue-200 border border-blue-500/40 text-xs cursor-pointer">
                        <Play className="w-3.5 h-3.5" /> Start
                      </button>
                    )}
                    {selected.status === 'active' && (
                      <button type="button" onClick={() => void act(() => api('/engagement/pause', { method: 'POST', body: JSON.stringify({ id: selected.id }) }))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600/25 hover:bg-amber-600/40 text-amber-200 border border-amber-500/40 text-xs cursor-pointer">
                        <Pause className="w-3.5 h-3.5" /> Pause
                      </button>
                    )}
                    {selected.status === 'paused' && (
                      <button type="button" onClick={() => void act(() => api('/engagement/resume', { method: 'POST', body: JSON.stringify({ id: selected.id }) }))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600/25 hover:bg-blue-600/40 text-blue-200 border border-blue-500/40 text-xs cursor-pointer">
                        <Play className="w-3.5 h-3.5" /> Resume
                      </button>
                    )}
                    {(selected.status === 'active' || selected.status === 'paused' || selected.status === 'approved') && (
                      <button type="button" onClick={() => void act(() => api('/engagement/abort', { method: 'POST', body: JSON.stringify({ id: selected.id }) }))}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-600/25 hover:bg-red-600/40 text-red-200 border border-red-500/40 text-xs cursor-pointer">
                        <Square className="w-3.5 h-3.5" /> Abort
                      </button>
                    )}
                  </div>
                </div>

                {/* Objective tree */}
                <div className="space-y-2">
                  <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">OPPLAN</div>
                  {selected.objectives.map((o) => (
                    <div key={o.id} className="rounded-xl border border-slate-800 bg-[#080d1e] p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs text-slate-200">
                          <ChevronRight className="w-3.5 h-3.5 text-slate-600" />
                          <span className="font-medium">{o.title}</span>
                          <span className="text-[10px] text-slate-500">{o.phase}</span>
                        </div>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-md border ${STATE_STYLES[o.state]}`}>
                          {o.state}
                        </span>
                      </div>
                      {o.stateNote && <div className="text-[10px] text-slate-500 mt-1 ml-5">{o.stateNote}</div>}
                      <div className="text-[10px] text-slate-600 mt-1 ml-5">
                        runs {o.runsConsumed}/{o.maxSpecialistRuns}
                        {o.mitreAttackIds.length > 0 && ` - ATT&CK ${o.mitreAttackIds.join(', ')}`}
                      </div>
                    </div>
                  ))}
                </div>

                {/* Findings */}
                <div className="space-y-2">
                  <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold flex items-center gap-1.5">
                    <FileText className="w-3 h-3" /> Findings ({findings.length})
                  </div>
                  {findings.length === 0 && <p className="text-xs text-slate-500">Nothing recorded yet.</p>}
                  {findings.slice().reverse().map((f) => (
                    <div key={f.id} className="rounded-xl border border-slate-800 bg-[#080d1e] p-2.5">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-800 text-slate-300">{f.kind}</span>
                        <span className="text-xs text-slate-200">{f.label}</span>
                        <span className="text-[10px] text-slate-600 ml-auto">{f.createdBy}</span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1 line-clamp-3">{f.detail}</p>
                    </div>
                  ))}
                </div>

                {/* Runs */}
                {runs.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold flex items-center gap-1.5">
                      <Loader2 className="w-3 h-3" /> Specialist runs ({runs.length})
                    </div>
                    {runs.map((r) => (
                      <div key={r.id} className="text-[11px] text-slate-400 flex items-center gap-2">
                        <span className="text-slate-300">{r.specialist}</span>
                        <span className="text-slate-600">on {r.objectiveId}</span>
                        <span className={`px-1.5 py-0.5 rounded-md ${r.outcome === 'complete' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'}`}>
                          {r.outcome}
                        </span>
                        <span className="text-slate-600">{r.toolCalls} cmds - {r.interrupts} interrupts - {r.refusals} refusals</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </motion.div>
    </div>
  );
};
