/**
 * Provider-neutral model-call contracts (Phase 17 milestone).
 *
 * These types describe ONE normalized generation request/response so the
 * existing ModelRegistry/ModelRouter/requirements/telemetry can select and
 * observe calls without knowing which SDK executes them. Adapters are thin:
 * they never make routing decisions, enforce permissions, or apply SPF — the
 * authoritative server routes and safety gates remain unchanged.
 */
import type { FallbackReason } from '../router';
import type { TaskRequirements } from '../requirements';

export interface NormalizedModelRequest {
  contents: any;
  systemInstruction?: string;
  temperature?: number;
  topP?: number;
  responseMimeType?: string;
  /** Optional cancellation hint for adapters whose transport supports it. */
  signal?: AbortSignal;
  /** Optional per-call deadline hint for adapters whose transport supports it. */
  timeoutMs?: number;
}

export interface NormalizedModelResponse {
  text: string;
  model: string;
  raw?: unknown;
}

/** Minimal structural shape of the existing GoogleGenAI client (no new import). */
export interface GeminiGenerateClient {
  models: {
    generateContent(params: {
      model: string;
      contents: any;
      config?: Record<string, unknown>;
    }): Promise<{ text?: string | null }>;
  };
}

export interface ProviderAdapter {
  /** Matches ModelProfile.provider (e.g. 'gemini'). */
  readonly id: string;
  /** Cheap local health check; absence means "assume healthy, let the call decide". */
  isHealthy?(): boolean;
  generate(model: string, request: NormalizedModelRequest): Promise<NormalizedModelResponse>;
}

/** Provider errors carry a router-compatible reason without hiding the original cause. */
export class ProviderError extends Error {
  readonly reason: FallbackReason;
  readonly retryable: boolean;
  readonly status?: number;
  readonly model: string;
  readonly provider: string;

  constructor(
    message: string,
    opts: {
      reason: FallbackReason;
      retryable?: boolean;
      status?: number;
      model: string;
      provider: string;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = 'ProviderError';
    this.reason = opts.reason;
    this.retryable = opts.retryable ?? (
      opts.reason === 'timeout' ||
      opts.reason === 'rate_limit' ||
      opts.reason === 'unavailable' ||
      opts.reason === 'network'
    );
    this.status = opts.status;
    this.model = opts.model;
    this.provider = opts.provider;
    if (opts.cause !== undefined) (this as Error & { cause?: unknown }).cause = opts.cause;
  }
}

// Exact transient markers from the original server.ts Gemini waterfall.
const GEMINI_TRANSIENT_MARKERS = ['429', 'resource_exhausted', '503', 'unavailable', 'high demand', 'quota'];

/**
 * Preserves the existing Gemini waterfall's transient classification exactly;
 * future adapters can carry structured ProviderError reasons instead.
 */
export function isTransientProviderError(err: unknown): boolean {
  if (err instanceof ProviderError) {
    return err.retryable || err.reason === 'timeout' || err.reason === 'rate_limit' || err.reason === 'unavailable' || err.reason === 'network';
  }
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return GEMINI_TRANSIENT_MARKERS.some((marker) => msg.includes(marker));
}

/** Map an execution error to the router's FallbackReason taxonomy. */
export function classifyProviderError(err: unknown): FallbackReason {
  if (err instanceof ProviderError) return err.reason;
  const msg = String((err as any)?.message || err || '').toLowerCase();
  if (msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('quota')) return 'rate_limit';
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (msg.includes('503') || msg.includes('unavailable') || msg.includes('high demand')) return 'unavailable';
  if (msg.includes('econnrefused') || msg.includes('econnreset') || msg.includes('etimedout') || msg.includes('network error')) return 'network';
  if (msg.includes('context') && msg.includes('overflow')) return 'context_overflow';
  if (msg.includes('refusal') || msg.includes('blocked')) return 'refusal';
  return 'unknown';
}

function containsInlineData(value: unknown, depth = 0): boolean {
  if (depth > 4 || !value) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 20); i++) {
      if (containsInlineData(value[i], depth + 1)) return true;
    }
    return false;
  }
  if (typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if ('inlineData' in obj) return true;
  return containsInlineData(obj.parts, depth + 1) || containsInlineData(obj.contents, depth + 1);
}

/** Derive task requirements from the normalized request for capability matching. */
export function requirementsFromRequest(request: NormalizedModelRequest): TaskRequirements {
  return {
    structuredOutput: Boolean(request.responseMimeType),
    vision: containsInlineData(request.contents),
  };
}
