/**
 * Minimal OpenAI-compatible Chat Completions adapter (Z.ai / GLM first).
 *
 * Uses global fetch ONLY — so the existing SPF outbound guard (installed in
 * server.ts) screens every URL, header and body before egress. Credentials are
 * read from the caller-supplied options/env and never logged or persisted.
 *
 * Capability gating, provider selection and fallback stay in ModelRegistry /
 * ModelRouter / executor; this adapter only maps one normalized request to the
 * wire format and normalizes the response or error.
 */
import { ProviderError, type NormalizedModelRequest, type NormalizedModelResponse, type ProviderAdapter } from './types';

export interface OpenAiCompatibleOptions {
  /** Matches ModelProfile.provider (e.g. 'zai'). */
  id: string;
  baseUrl: string;
  apiKey: string;
  /** Default per-request deadline when request.timeoutMs is absent. */
  defaultTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 60_000;

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Map Gemini-style contents (string or role/parts array) to OpenAI messages. */
export function mapContentsToMessages(request: NormalizedModelRequest): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (request.systemInstruction) {
    messages.push({ role: 'system', content: request.systemInstruction });
  }
  const contents = request.contents;
  if (typeof contents === 'string') {
    messages.push({ role: 'user', content: contents });
    return messages;
  }
  if (Array.isArray(contents)) {
    for (const item of contents) {
      if (!item || typeof item !== 'object') continue;
      const role = item.role === 'model' || item.role === 'assistant'
        ? 'assistant'
        : item.role === 'system'
        ? 'system'
        : 'user';
      const parts = Array.isArray(item.parts) ? item.parts : [];
      const text = parts
        .map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n');
      if (text) messages.push({ role, content: text });
    }
  }
  return messages;
}

function buildBody(model: string, request: NormalizedModelRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: mapContentsToMessages(request),
    stream: false,
  };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.responseMimeType === 'application/json') body.response_format = { type: 'json_object' };
  return body;
}

/** Normalize choices[0].message.content (string or text parts) to plain text. */
export function normalizeChatCompletion(data: any): string {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

export function classifyHttpError(status: number, message: string): { reason: 'rate_limit' | 'unavailable' | 'refusal' | 'context_overflow' | 'invalid_response'; retryable: boolean } {
  if (status === 429) {
    // Billing exhaustion is permanent until recharged; do not retry or poison TTL.
    if (/insufficient balance|no resource package|recharge|payment required/i.test(message)) {
      return { reason: 'refusal', retryable: false };
    }
    return { reason: 'rate_limit', retryable: true };
  }
  if (status === 401 || status === 403) return { reason: 'refusal', retryable: false };
  if (status >= 500) return { reason: 'unavailable', retryable: true };
  if (status === 400 && /context|token limit|too long|length/i.test(message)) {
    return { reason: 'context_overflow', retryable: false };
  }
  return { reason: 'invalid_response', retryable: false };
}

/** Strip the registry's "<provider>:" prefix before sending to the vendor API. */
export function wireModelName(model: string): string {
  const idx = model.indexOf(':');
  return idx >= 0 ? model.slice(idx + 1) : model;
}

export function createOpenAiCompatibleAdapter(options: OpenAiCompatibleOptions): ProviderAdapter {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    id: options.id,
    isHealthy(): boolean {
      return Boolean(options.apiKey && baseUrl);
    },
    async generate(model: string, request: NormalizedModelRequest): Promise<NormalizedModelResponse> {
      if (!options.apiKey) {
        throw new ProviderError('API key not configured', {
          reason: 'refusal', retryable: false, model, provider: options.id,
        });
      }
      const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onAbort = () => controller.abort();
      if (request.signal) {
        if (request.signal.aborted) controller.abort();
        else request.signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const response = await doFetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify(buildBody(wireModelName(model), request)),
          signal: controller.signal,
        });
        const rawText = await response.text();
        let data: any = null;
        try {
          data = rawText ? JSON.parse(rawText) : null;
        } catch {
          data = null;
        }
        if (!response.ok) {
          const message = String(data?.error?.message || data?.message || rawText || `HTTP ${response.status}`).slice(0, 300);
          const kind = classifyHttpError(response.status, message);
          throw new ProviderError(`${options.id} HTTP ${response.status}: ${message}`, {
            ...kind, status: response.status, model, provider: options.id,
          });
        }
        if (!data || typeof data !== 'object') {
          throw new ProviderError(`${options.id} returned malformed JSON`, {
            reason: 'malformed_output', retryable: false, model, provider: options.id,
          });
        }
        return { text: normalizeChatCompletion(data), model: typeof data.model === 'string' ? data.model : model, raw: data };
      } catch (err: any) {
        if (err instanceof ProviderError) throw err;
        const aborted = controller.signal.aborted;
        if (aborted) {
          throw new ProviderError(`${options.id} request timed out or was cancelled`, {
            reason: 'timeout', retryable: true, model, provider: options.id, cause: err,
          });
        }
        throw new ProviderError(`${options.id} network error: ${String(err?.message || err)}`, {
          reason: 'network', retryable: true, model, provider: options.id, cause: err,
        });
      } finally {
        clearTimeout(timer);
        if (request.signal) request.signal.removeEventListener('abort', onAbort);
      }
    },
  };
}
