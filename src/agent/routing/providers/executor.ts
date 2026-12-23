/**
 * Provider-neutral execution seam over the existing Phase 17 decision layer.
 *
 * Uses ModelRegistry profiles, ProviderRegistry (capability + health + TTL
 * availability), ModelRouter's fallback ladder, and the existing passive
 * PerformanceTelemetry. It makes NO safety decisions and gives every candidate
 * model the same bounded 2-attempt / 500 ms transient backoff as the original
 * Gemini waterfall, so existing behavior is preserved exactly.
 */
import type { ModelRegistry } from '../modelProfiles';
import type { ModelRouter } from '../router';
import type { PerformanceTelemetry } from '../telemetry';
import type { TaskRequirements } from '../requirements';
import { ProviderRegistry } from './registry';
import {
  isTransientProviderError,
  type NormalizedModelRequest,
  type ProviderAdapter,
} from './types';

const DEFAULT_ATTEMPTS_PER_MODEL = 2;
const DEFAULT_TRANSIENT_BACKOFF_MS = 500;
const DEFAULT_UNAVAILABLE_TTL_MS = 60_000;
const MAX_EXECUTION_MODELS = 16;

export interface ProviderFallbackOptions {
  /** Preferred model order (e.g. the existing Gemini waterfall). */
  orderedModels: string[];
  providers: ProviderRegistry;
  registry?: ModelRegistry;
  router?: ModelRouter;
  requirements?: TaskRequirements;
  telemetry?: PerformanceTelemetry;
  request: NormalizedModelRequest;
  /** Optional per-call adapter overrides (e.g. an injected client for tests). */
  adapterOverrides?: Record<string, ProviderAdapter>;
  attemptsPerModel?: number;
  transientBackoffMs?: number;
  /** Transient failures mark the model unavailable for this TTL (0 disables). */
  unavailableTtlMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface ProviderFallbackResult {
  text: string;
  usedModel: string;
  provider: string;
  attempts: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Preserve preferred order, then append compatible router alternatives for future providers. */
export function buildExecutionOrder(
  orderedModels: string[],
  router?: ModelRouter,
  requirements: TaskRequirements = {}
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const model of orderedModels) {
    if (model && !seen.has(model)) {
      out.push(model);
      seen.add(model);
    }
  }
  if (router && out.length > 0) {
    for (const model of router.fallbackLadder(out[out.length - 1], requirements)) {
      if (out.length >= MAX_EXECUTION_MODELS) break;
      if (!seen.has(model)) {
        out.push(model);
        seen.add(model);
      }
    }
  }
  return out;
}

export async function runWithProviderFallback(
  opts: ProviderFallbackOptions
): Promise<ProviderFallbackResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const attemptsPerModel = opts.attemptsPerModel ?? DEFAULT_ATTEMPTS_PER_MODEL;
  const backoffMs = opts.transientBackoffMs ?? DEFAULT_TRANSIENT_BACKOFF_MS;
  const unavailableTtlMs = opts.unavailableTtlMs ?? DEFAULT_UNAVAILABLE_TTL_MS;
  const requirements = opts.requirements ?? {};
  const models = buildExecutionOrder(opts.orderedModels, opts.router, requirements);
  const primaryModel = models[0];
  let totalAttempts = 0;
  let lastError: any = null;

  for (const model of models) {
    const via = model === primaryModel ? 'primary' : 'fallback';
    const resolution = opts.providers.resolve(model, requirements, now(), opts.adapterOverrides);
    // Resolution skips are not executed model calls — do not inflate telemetry.
    if (resolution.ok === false) {
      continue;
    }
    const adapter = opts.adapterOverrides?.[resolution.profile.provider] ?? resolution.adapter;

    for (let attempt = 0; attempt < attemptsPerModel; attempt++) {
      const callStart = now();
      totalAttempts++;
      try {
        const response = await adapter.generate(model, opts.request);
        if (response.text) {
          opts.registry?.clearUnavailable(model);
          opts.telemetry?.recordModelCall({
            at: now(),
            model,
            latencyMs: now() - callStart,
            ok: true,
            via,
          });
          return {
            text: response.text,
            usedModel: model,
            provider: resolution.profile.provider,
            attempts: totalAttempts,
          };
        }
        opts.telemetry?.recordModelCall({
          at: now(),
          model,
          latencyMs: now() - callStart,
          ok: false,
          via,
          errorKind: 'empty_response',
        });
      } catch (err: any) {
        lastError = err;
        const transient = isTransientProviderError(err);
        opts.telemetry?.recordModelCall({
          at: now(),
          model,
          latencyMs: now() - callStart,
          ok: false,
          via,
          errorKind: transient ? 'transient' : 'error',
        });
        if (transient && attempt === 0) {
          await sleep(backoffMs);
          continue;
        }
        if (transient && unavailableTtlMs > 0) {
          opts.registry?.markUnavailable(model, unavailableTtlMs, now());
        }
        break;
      }
    }
  }

  throw lastError || new Error('All configured models unavailable');
}
