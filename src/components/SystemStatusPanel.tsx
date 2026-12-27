import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Cpu,
  ShieldCheck,
  RefreshCw,
  Brain,
  Plug,
  Mic,
  AlertTriangle,
  CheckCircle2,
  Clock,
} from 'lucide-react';

interface ConnectorEntry {
  id: string;
  label: string;
  status: string;
  implemented: boolean;
  authenticated: boolean;
  costModel: string;
  recoveryHint: string;
}

interface IntelligenceStatusPayload {
  ok: boolean;
  sampledAt: number;
  runtime: {
    pid: number;
    uptimeMs: number;
    config: {
      ownerTimezone: string;
      additionalSpendingLimitInr: number;
      autonomyMode: string;
      disciplineMode: string;
      resourceProfile: string;
      voiceProvider: string;
      voiceProviderDegraded: boolean;
      cloudWorkerEnabled: boolean;
      shutdownAfterRun: boolean;
      warnings: string[];
    };
    resources: {
      cpuModel: string;
      logicalCores: number;
      totalRamBytes: number;
      freeRamBytes: number;
      usedRamPercent: number;
      gpuMemoryNote: string;
      processRssBytes: number;
      activeProfile: string;
      concurrencyBudget: {
        maxConcurrentLocalModels: number;
      };
    };
  };
  routing: {
    counters: {
      routes: number;
      modelCalls: number;
      modelCallFailures: number;
      cacheHits: number;
      cacheMisses: number;
      fallbacks: number;
      escalations: number;
    };
    modelCalls: { avgLatencyMs: number; maxLatencyMs: number };
  };
  learning: {
    episodeCount: number;
    conceptCount: number;
    skillCount: number;
    revisionCount: number;
    strategyCount: number;
  };
  voiceBridge: {
    enabled: boolean;
    reachable: boolean;
    baseUrl: string;
    reason?: string;
    error?: string;
  };
  connectors: {
    additionalSpendingLimitInr: number;
    connectors: ConnectorEntry[];
  };
  safety: {
    stop: { active?: boolean; kind?: string; reason?: string };
    auditDegraded: boolean;
  };
  security: {
    activeIncidents: number;
    archivedIncidents: number;
    processMonitor?: { health?: string } | null;
    malwareEngine?: { state?: string; running?: boolean } | null;
  };
  autonomy: {
    reminderSchedulerRunning: boolean;
    initiation?: { pendingCount?: number; missionCount?: number; ruleCount?: number } | null;
  };
}

function fmtGb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function fmtMb(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'available_local':
    case 'configured':
      return 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300';
    case 'disabled':
      return 'bg-slate-800/70 border-slate-700 text-slate-400';
    case 'unauthenticated':
    case 'unavailable':
      return 'bg-amber-950/50 border-amber-500/40 text-amber-300';
    default:
      return 'bg-slate-900/80 border-slate-800 text-slate-500';
  }
}

export const SystemStatusPanel: React.FC = () => {
  const [data, setData] = useState<IntelligenceStatusPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/intelligence/status', { method: 'GET' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as IntelligenceStatusPayload;
      if (!json.ok) throw new Error('Server reported non-ok status');
      setData(json);
    } catch (err: any) {
      setError(err?.message || 'Unable to reach Krisha server');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-12 text-xs text-slate-400 gap-2">
        <RefreshCw className="w-3.5 h-3.5 animate-spin text-blue-400" />
        <span>Loading live system telemetry…</span>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="p-4 rounded-xl bg-amber-950/30 border border-amber-800/40 text-xs text-amber-200 space-y-2.5">
        <div className="flex items-center gap-2 font-medium">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>Local server unreachable ({error})</span>
        </div>
        <p className="text-[11px] text-amber-200/70 leading-relaxed">
          Start the Krisha server with <code className="text-amber-100">Krisha.bat</code> or{' '}
          <code className="text-amber-100">npm run dev</code> to inspect live runtime state.
        </p>
        <button
          type="button"
          onClick={() => void loadStatus()}
          className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-100 text-[11px] font-medium cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return null;

  const stopActive =
    data.safety.stop?.active === true ||
    data.safety.stop?.kind === 'ACTIVE_CREDENTIALED' ||
    data.safety.stop?.kind === 'ACTIVE_NO_CREDENTIAL';
  const cacheTotal = data.routing.counters.cacheHits + data.routing.counters.cacheMisses;
  const cachePct = cacheTotal > 0 ? Math.round((data.routing.counters.cacheHits / cacheTotal) * 100) : 0;

  return (
    <div className="space-y-4 text-xs">
      {/* Header strip */}
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
          <Clock className="w-3 h-3 text-blue-400" />
          <span>
            PID {data.runtime.pid} · Uptime {Math.floor(data.runtime.uptimeMs / 1000)}s ·{' '}
            {data.runtime.config.ownerTimezone}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={loading}
          className="px-2.5 py-1 rounded-lg bg-blue-950/50 hover:bg-blue-900/50 border border-blue-800/40 text-blue-200 text-[11px] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Policy & Safety Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div className="p-2.5 rounded-xl bg-[#070b16] border border-blue-900/25">
          <div className="text-[10px] text-slate-500 uppercase tracking-wider">Emergency Stop</div>
          <div className={`mt-1 font-medium flex items-center gap-1 ${stopActive ? 'text-red-300' : 'text-emerald-300'}`}>
            {stopActive ? <AlertTriangle className="w-3 h-3" /> : <CheckCircle2 className="w-3 h-3" />}
            <span>{stopActive ? 'ACTIVE' : 'Clear'}</span>
          </div>
        </div>
        <div className="p-2.5 rounded-xl bg-[#070b16] border border-blue-900/25">
          <div className="text-[10px] text-slate-500 uppercase tracking-wider">Profile</div>
          <div className="mt-1 font-medium text-blue-200 uppercase">{data.runtime.config.resourceProfile}</div>
        </div>
        <div className="p-2.5 rounded-xl bg-[#070b16] border border-blue-900/25">
          <div className="text-[10px] text-slate-500 uppercase tracking-wider">Autonomy</div>
          <div className="mt-1 font-medium text-slate-200 capitalize">{data.runtime.config.autonomyMode}</div>
        </div>
        <div className="p-2.5 rounded-xl bg-[#070b16] border border-blue-900/25">
          <div className="text-[10px] text-slate-500 uppercase tracking-wider">Spend Limit</div>
          <div className="mt-1 font-medium text-emerald-300">
            INR {data.runtime.config.additionalSpendingLimitInr}
          </div>
        </div>
      </div>

      {/* Host Resources */}
      <div className="p-3 rounded-xl bg-[#070b16] border border-blue-900/25 space-y-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-blue-200 uppercase tracking-wider">
          <Cpu className="w-3.5 h-3.5 text-blue-400" />
          <span>Host Resources</span>
        </div>
        <div className="text-[11px] text-slate-300">
          {data.runtime.resources.cpuModel} · {data.runtime.resources.logicalCores} logical cores ·
          Node RSS {fmtMb(data.runtime.resources.processRssBytes)}
        </div>
        <div className="space-y-1">
          <div className="flex justify-between text-[10px] text-slate-400">
            <span>
              RAM Used: {fmtGb(data.runtime.resources.totalRamBytes - data.runtime.resources.freeRamBytes)} /{' '}
              {fmtGb(data.runtime.resources.totalRamBytes)}
            </span>
            <span>{data.runtime.resources.usedRamPercent}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                data.runtime.resources.usedRamPercent >= 85 ? 'bg-amber-500' : 'bg-blue-500'
              }`}
              style={{ width: `${Math.min(100, Math.max(0, data.runtime.resources.usedRamPercent))}%` }}
            />
          </div>
        </div>
        <div className="text-[10px] text-slate-500">
          Max concurrent local models: {data.runtime.resources.concurrencyBudget.maxConcurrentLocalModels}.{' '}
          {data.runtime.resources.gpuMemoryNote}
        </div>
      </div>

      {/* Routing & Continuous Learning */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="p-3 rounded-xl bg-[#070b16] border border-blue-900/25 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-blue-200 uppercase tracking-wider">
            <Activity className="w-3.5 h-3.5 text-cyan-400" />
            <span>Model Routing</span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
            <span className="text-slate-500">Routes</span>
            <span className="text-right font-mono">{data.routing.counters.routes}</span>
            <span className="text-slate-500">Model calls</span>
            <span className="text-right font-mono">
              {data.routing.counters.modelCalls} ({data.routing.counters.modelCallFailures} fail)
            </span>
            <span className="text-slate-500">Avg latency</span>
            <span className="text-right font-mono">{Math.round(data.routing.modelCalls.avgLatencyMs)} ms</span>
            <span className="text-slate-500">Cache hit</span>
            <span className="text-right font-mono">{cacheTotal > 0 ? `${cachePct}%` : '—'}</span>
          </div>
        </div>

        <div className="p-3 rounded-xl bg-[#070b16] border border-blue-900/25 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-blue-200 uppercase tracking-wider">
            <Brain className="w-3.5 h-3.5 text-purple-400" />
            <span>Continuous Learning</span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
            <span className="text-slate-500">Episodes</span>
            <span className="text-right font-mono">{data.learning.episodeCount}</span>
            <span className="text-slate-500">Concepts</span>
            <span className="text-right font-mono">{data.learning.conceptCount}</span>
            <span className="text-slate-500">Skills</span>
            <span className="text-right font-mono">{data.learning.skillCount}</span>
            <span className="text-slate-500">Revisions</span>
            <span className="text-right font-mono">{data.learning.revisionCount}</span>
          </div>
        </div>
      </div>

      {/* Voice Bridge & Security */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="p-3 rounded-xl bg-[#070b16] border border-blue-900/25 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-blue-200 uppercase tracking-wider">
            <Mic className="w-3.5 h-3.5 text-pink-400" />
            <span>Voice Runtime</span>
          </div>
          <div className="text-[11px] text-slate-300">
            TTS: <span className="font-mono text-slate-200">{data.runtime.config.voiceProvider}</span>
            {data.runtime.config.voiceProviderDegraded && (
              <span className="ml-1.5 text-amber-400">(degraded)</span>
            )}
          </div>
          <div className="text-[11px] text-slate-400">
            Local Voice Bridge:{' '}
            <span className={data.voiceBridge.reachable ? 'text-emerald-300' : 'text-slate-400'}>
              {data.voiceBridge.enabled
                ? data.voiceBridge.reachable
                  ? 'reachable'
                  : `unreachable (${data.voiceBridge.error || 'offline'})`
                : 'disabled'}
            </span>
          </div>
        </div>

        <div className="p-3 rounded-xl bg-[#070b16] border border-blue-900/25 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-blue-200 uppercase tracking-wider">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            <span>Security & Autonomy</span>
          </div>
          <div className="text-[11px] text-slate-300">
            Audit: <span className={data.safety.auditDegraded ? 'text-amber-300' : 'text-emerald-300'}>
              {data.safety.auditDegraded ? 'degraded' : 'healthy'}
            </span>{' '}
            · Incidents: <span className="font-mono">{data.security.activeIncidents}</span> active
          </div>
          <div className="text-[11px] text-slate-400">
            Reminders scheduler: {data.autonomy.reminderSchedulerRunning ? 'running' : 'stopped'} ·
            Discipline: {data.runtime.config.disciplineMode}
          </div>
        </div>
      </div>

      {/* Connectors */}
      <div className="p-3 rounded-xl bg-[#070b16] border border-blue-900/25 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-blue-200 uppercase tracking-wider">
            <Plug className="w-3.5 h-3.5 text-blue-400" />
            <span>Connectors (Truthful Status)</span>
          </div>
          <span className="text-[10px] text-slate-500">
            {data.connectors.connectors.length} registered
          </span>
        </div>
        <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
          {data.connectors.connectors.map((c) => (
            <div
              key={c.id}
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#050810] border border-slate-800/70"
              title={c.recoveryHint}
            >
              <div className="min-w-0">
                <div className="text-[11px] text-slate-200 truncate">{c.label}</div>
                <div className="text-[10px] text-slate-500 truncate">{c.costModel}</div>
              </div>
              <span
                className={`shrink-0 px-2 py-0.5 rounded-full border text-[10px] font-medium ${statusBadgeClass(
                  c.status
                )}`}
              >
                {c.status}
              </span>
            </div>
          ))}
        </div>
      </div>

      {data.runtime.config.warnings.length > 0 && (
        <div className="p-2.5 rounded-xl bg-amber-950/25 border border-amber-800/40 text-[10px] text-amber-200 space-y-1">
          <div className="font-medium uppercase tracking-wider">Runtime Warnings</div>
          {data.runtime.config.warnings.map((w, i) => (
            <div key={i}>• {w}</div>
          ))}
        </div>
      )}
    </div>
  );
};
