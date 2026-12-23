/**
 * Central validated runtime configuration & hardware resource profiling.
 *
 * Implements the consolidated Krisha specification's configuration contract
 * without scattering env parsing or leaking credentials. Values are derived
 * strictly from active environment variables and live OS detection — never
 * hard-coded personal schedules, assumed GPU upgrades, or speculative quotas.
 */
import os from 'node:os';
import { validateLoopbackVoiceBridgeUrl } from './voiceBridgeClient';

export type AutonomyMode = 'observer' | 'balanced' | 'autonomous';
export type DisciplineMode = 'disabled' | 'gentle' | 'contextual' | 'authorized_reversible';
export type ResourceProfile = 'eco' | 'balanced' | 'performance';
export type ExecutionProfile = 'interactive' | 'extended_run';
export type VoiceProviderMode = 'gemini_tts' | 'browser_speech';

export interface LocalVoiceBridgeConfig {
  enabled: boolean;
  baseUrl: string;
  loopbackValid: boolean;
  validationError?: string;
}

export interface KrishaRuntimeConfig {
  ownerTimezone: string;
  additionalSpendingLimitInr: number;
  autonomyMode: AutonomyMode;
  disciplineMode: DisciplineMode;
  resourceProfile: ResourceProfile;
  resourceProfileSource: 'env_override' | 'auto_detected';
  executionProfile: ExecutionProfile;
  cloudWorkerEnabled: boolean;
  cloudWorkerConfigured: boolean;
  voiceProvider: VoiceProviderMode;
  voiceProviderDegraded: boolean;
  localVoiceBridge: LocalVoiceBridgeConfig;
  ollamaConfigured: boolean;
  geminiConfigured: boolean;
  googleMapsConfigured: boolean;
  shutdownAfterRun: false;
  warnings: string[];
}

export interface HostResourceSnapshot {
  sampledAt: number;
  platform: NodeJS.Platform;
  arch: string;
  osRelease: string;
  cpuModel: string;
  logicalCores: number;
  totalRamBytes: number;
  freeRamBytes: number;
  usedRamPercent: number;
  /** Dedicated VRAM is not assumed on integrated graphics; reported honestly. */
  gpuMemoryNote: string;
  processRssBytes: number;
  processHeapUsedBytes: number;
  systemUptimeSeconds: number;
  recommendedProfile: ResourceProfile;
  activeProfile: ResourceProfile;
  concurrencyBudget: {
    maxConcurrentLocalModels: number;
    preferLazyModelLoad: boolean;
    throttleAnimationsWhenHidden: boolean;
  };
}

export interface ResolveRuntimeConfigOptions {
  env?: NodeJS.ProcessEnv;
  totalRamBytes?: number;
  freeRamBytes?: number;
  logicalCores?: number;
  osTimezone?: string;
}

const VALID_AUTONOMY: readonly AutonomyMode[] = ['observer', 'balanced', 'autonomous'];
const VALID_DISCIPLINE: readonly DisciplineMode[] = [
  'disabled',
  'gentle',
  'contextual',
  'authorized_reversible',
];
const VALID_RESOURCE: readonly ResourceProfile[] = ['eco', 'balanced', 'performance'];
const VALID_EXECUTION: readonly ExecutionProfile[] = ['interactive', 'extended_run'];

const DEFAULT_VOICE_BRIDGE_URL = 'http://127.0.0.1:8770';
const DEFAULT_TIMEZONE = 'Asia/Kolkata';

function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parseEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  field: string,
  warnings: string[],
): T {
  if (!raw || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase() as T;
  if (allowed.includes(normalized)) return normalized;
  warnings.push(`${field}="${raw.trim().slice(0, 40)}" is invalid; fell back to "${fallback}"`);
  return fallback;
}

function parseBoolean(raw: string | undefined, fallback = false): boolean {
  if (!raw || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return fallback;
}

function parseNonNegativeNumber(
  raw: string | undefined,
  fallback: number,
  field: string,
  warnings: string[],
): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    warnings.push(`${field} must be a non-negative finite number; fell back to ${fallback}`);
    return fallback;
  }
  return Math.floor(parsed * 100) / 100;
}

export function recommendResourceProfile(
  totalRamBytes: number,
  freeRamBytes: number,
  logicalCores: number,
): ResourceProfile {
  const totalGb = totalRamBytes / (1024 ** 3);
  const freeGb = freeRamBytes / (1024 ** 3);
  if (totalGb <= 9 || freeGb <= 2.25 || logicalCores <= 4) {
    return 'eco';
  }
  if (totalGb >= 24 && freeGb >= 8 && logicalCores >= 8) {
    return 'performance';
  }
  return 'balanced';
}

export function concurrencyBudgetFor(profile: ResourceProfile): HostResourceSnapshot['concurrencyBudget'] {
  if (profile === 'eco') {
    return {
      maxConcurrentLocalModels: 1,
      preferLazyModelLoad: true,
      throttleAnimationsWhenHidden: true,
    };
  }
  if (profile === 'balanced') {
    return {
      maxConcurrentLocalModels: 1,
      preferLazyModelLoad: true,
      throttleAnimationsWhenHidden: true,
    };
  }
  return {
    maxConcurrentLocalModels: 2,
    preferLazyModelLoad: true,
    throttleAnimationsWhenHidden: true,
  };
}

export function resolveRuntimeConfig(opts: ResolveRuntimeConfigOptions = {}): KrishaRuntimeConfig {
  const env = opts.env ?? process.env;
  const warnings: string[] = [];

  const totalRamBytes = opts.totalRamBytes ?? os.totalmem();
  const freeRamBytes = opts.freeRamBytes ?? os.freemem();
  const logicalCores = opts.logicalCores ?? Math.max(1, os.cpus().length);

  const detectedTz =
    opts.osTimezone ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      } catch {
        return '';
      }
    })();

  const envTz = env.KRISHA_OWNER_TIMEZONE?.trim();
  let ownerTimezone = DEFAULT_TIMEZONE;
  if (envTz) {
    if (isValidTimeZone(envTz)) {
      ownerTimezone = envTz;
    } else {
      warnings.push(`KRISHA_OWNER_TIMEZONE="${envTz.slice(0, 40)}" is invalid; fell back to "${DEFAULT_TIMEZONE}"`);
      ownerTimezone = detectedTz && isValidTimeZone(detectedTz) ? detectedTz : DEFAULT_TIMEZONE;
    }
  } else if (detectedTz && isValidTimeZone(detectedTz)) {
    ownerTimezone = detectedTz;
  }

  const additionalSpendingLimitInr = parseNonNegativeNumber(
    env.KRISHA_ADDITIONAL_SPENDING_LIMIT_INR,
    0,
    'KRISHA_ADDITIONAL_SPENDING_LIMIT_INR',
    warnings,
  );

  const autonomyMode = parseEnum(
    env.KRISHA_AUTONOMY_MODE,
    VALID_AUTONOMY,
    'balanced',
    'KRISHA_AUTONOMY_MODE',
    warnings,
  );
  const disciplineMode = parseEnum(
    env.KRISHA_DISCIPLINE_MODE,
    VALID_DISCIPLINE,
    'disabled',
    'KRISHA_DISCIPLINE_MODE',
    warnings,
  );
  const executionProfile = parseEnum(
    env.KRISHA_EXECUTION_PROFILE,
    VALID_EXECUTION,
    'interactive',
    'KRISHA_EXECUTION_PROFILE',
    warnings,
  );

  const recommended = recommendResourceProfile(totalRamBytes, freeRamBytes, logicalCores);
  const hasResourceOverride = Boolean(env.KRISHA_RESOURCE_PROFILE?.trim());
  const resourceProfile = hasResourceOverride
    ? parseEnum(
        env.KRISHA_RESOURCE_PROFILE,
        VALID_RESOURCE,
        recommended,
        'KRISHA_RESOURCE_PROFILE',
        warnings,
      )
    : recommended;
  const resourceProfileSource: KrishaRuntimeConfig['resourceProfileSource'] =
    hasResourceOverride && resourceProfile === env.KRISHA_RESOURCE_PROFILE?.trim().toLowerCase()
      ? 'env_override'
      : 'auto_detected';

  const cloudWorkerConfigured = Boolean(env.KRISHA_CLOUD_WORKER_URL?.trim());
  const requestedCloud = parseBoolean(env.KRISHA_CLOUD_WORKER_ENABLED, false);
  const cloudWorkerEnabled = requestedCloud && cloudWorkerConfigured;
  if (requestedCloud && !cloudWorkerConfigured) {
    warnings.push('KRISHA_CLOUD_WORKER_ENABLED is true, but KRISHA_CLOUD_WORKER_URL is unset; cloud worker kept disabled');
  }

  const geminiConfigured = Boolean(env.GEMINI_API_KEY?.trim());
  const googleMapsConfigured = Boolean(env.GOOGLE_MAPS_API_KEY?.trim());
  const ollamaConfigured = Boolean(env.KRISHA_LOCAL_MODEL?.trim() || env.OLLAMA_HOST?.trim());

  const bridgeRawUrl = env.KRISHA_VOICE_BRIDGE_URL?.trim() || DEFAULT_VOICE_BRIDGE_URL;
  const bridgeValidation = validateLoopbackVoiceBridgeUrl(bridgeRawUrl);
  const requestedBridge = parseBoolean(env.KRISHA_LOCAL_VOICE_BRIDGE_ENABLED, false);
  const localVoiceBridge: LocalVoiceBridgeConfig =
    bridgeValidation.ok === true
      ? {
          enabled: requestedBridge,
          baseUrl: bridgeValidation.normalizedUrl,
          loopbackValid: true,
        }
      : {
          enabled: false,
          baseUrl: DEFAULT_VOICE_BRIDGE_URL,
          loopbackValid: false,
          validationError: bridgeValidation.error,
        };
  if (requestedBridge && bridgeValidation.ok === false) {
    warnings.push(`KRISHA_LOCAL_VOICE_BRIDGE_ENABLED ignored: ${bridgeValidation.error}`);
  }

  if (parseBoolean(env.KRISHA_SHUTDOWN_AFTER_RUN, false)) {
    warnings.push('KRISHA_SHUTDOWN_AFTER_RUN is ignored by the server; automatic shutdown stays disabled by policy');
  }

  const voiceProvider: VoiceProviderMode = geminiConfigured ? 'gemini_tts' : 'browser_speech';
  const voiceProviderDegraded = !geminiConfigured;

  return {
    ownerTimezone,
    additionalSpendingLimitInr,
    autonomyMode,
    disciplineMode,
    resourceProfile,
    resourceProfileSource,
    executionProfile,
    cloudWorkerEnabled,
    cloudWorkerConfigured,
    voiceProvider,
    voiceProviderDegraded,
    localVoiceBridge,
    ollamaConfigured,
    geminiConfigured,
    googleMapsConfigured,
    // Always false: automatic shutdown is disabled by default and never executed by runtime config.
    shutdownAfterRun: false,
    warnings,
  };
}

export function sampleHostResources(config?: KrishaRuntimeConfig): HostResourceSnapshot {
  const cpus = os.cpus();
  const logicalCores = Math.max(1, cpus.length);
  const cpuModel = cpus[0]?.model?.trim() || 'Unknown CPU';
  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();
  const usedRamPercent =
    totalRamBytes > 0 ? Math.round(((totalRamBytes - freeRamBytes) / totalRamBytes) * 1000) / 10 : 0;
  const mem = process.memoryUsage();
  const recommendedProfile = recommendResourceProfile(totalRamBytes, freeRamBytes, logicalCores);
  const activeProfile = config?.resourceProfile ?? recommendedProfile;

  return {
    sampledAt: Date.now(),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel,
    logicalCores,
    totalRamBytes,
    freeRamBytes,
    usedRamPercent,
    gpuMemoryNote: 'Dedicated VRAM not probed via Node os module; do not assume dedicated VRAM on integrated graphics.',
    processRssBytes: mem.rss,
    processHeapUsedBytes: mem.heapUsed,
    systemUptimeSeconds: Math.round(os.uptime()),
    recommendedProfile,
    activeProfile,
    concurrencyBudget: concurrencyBudgetFor(activeProfile),
  };
}

/** Secret-free view safe to return over loopback HTTP status endpoints. */
export function redactRuntimeConfigSummary(config: KrishaRuntimeConfig): KrishaRuntimeConfig {
  return {
    ...config,
    localVoiceBridge: { ...config.localVoiceBridge },
    warnings: [...config.warnings],
  };
}
