/**
 * Provider resolution over the existing ModelRegistry and capability map.
 *
 * Resolution is deterministic and readonly: a model is eligible only when its
 * profile exists, satisfies the task's requirements, is not in transient
 * unavailability TTL, and has a healthy adapter for its `provider` field.
 * No provider is assumed configured unless an adapter was registered.
 */
import type { ModelProfile, ModelRegistry } from '../modelProfiles';
import { satisfiesRequirements, type TaskRequirements } from '../requirements';
import type { ProviderAdapter } from './types';

export type ProviderResolution =
  | { ok: true; adapter: ProviderAdapter; profile: ModelProfile }
  | {
      ok: false;
      reason: 'unknown_model' | 'capability_mismatch' | 'unavailable' | 'provider_unavailable';
      detail: string;
    };

export class ProviderRegistry {
  private adapters = new Map<string, ProviderAdapter>();

  constructor(private models: ModelRegistry, private now: () => number = Date.now) {}

  register(adapter: ProviderAdapter): void {
    if (!adapter?.id) throw new Error('Provider adapter must have an id');
    this.adapters.set(adapter.id, adapter);
  }

  get(provider: string): ProviderAdapter | undefined {
    return this.adapters.get(provider);
  }

  has(provider: string): boolean {
    return this.adapters.has(provider);
  }

  isHealthy(provider: string): boolean {
    const adapter = this.adapters.get(provider);
    if (!adapter) return false;
    return adapter.isHealthy ? adapter.isHealthy() : true;
  }

  list(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  resolve(
    modelId: string,
    requirements: TaskRequirements = {},
    at = this.now(),
    overrides?: Record<string, ProviderAdapter>
  ): ProviderResolution {
    const profile = this.models.get(modelId);
    if (!profile) {
      return { ok: false, reason: 'unknown_model', detail: `No model profile for "${modelId}"` };
    }
    if (!satisfiesRequirements(profile, requirements)) {
      return { ok: false, reason: 'capability_mismatch', detail: `Model "${modelId}" does not satisfy the requested capabilities` };
    }
    if (!this.models.isAvailable(modelId, at)) {
      return { ok: false, reason: 'unavailable', detail: `Model "${modelId}" is temporarily unavailable` };
    }
    const adapter = overrides?.[profile.provider] ?? this.adapters.get(profile.provider);
    if (!adapter) {
      return { ok: false, reason: 'provider_unavailable', detail: `No adapter registered for provider "${profile.provider}"` };
    }
    if (adapter.isHealthy && !adapter.isHealthy()) {
      return { ok: false, reason: 'provider_unavailable', detail: `Provider "${profile.provider}" is unhealthy` };
    }
    return { ok: true, adapter, profile };
  }
}

export function createProviderRegistry(models: ModelRegistry, now: () => number = Date.now): ProviderRegistry {
  return new ProviderRegistry(models, now);
}
