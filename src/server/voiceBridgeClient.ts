/**
 * Optional local HTTP client for the standalone sibling Krix-Voice-Bridge service.
 *
 * Hard independence boundary:
 *   - Communicates exclusively over documented local HTTP endpoints:
 *       GET  /health
 *       GET  /voices
 *       POST /convert  (multipart form-data: `file`, optional `voice`)
 *   - Enforces strict loopback-only URL validation (127.0.0.1 / localhost / [::1])
 *     with no embedded credentials, so audio never leaves the local machine.
 *   - Never imports from, modifies, or references files inside Krix-Voice-Bridge.
 *   - Always degrades gracefully to original audio when disabled, offline, or failing.
 */

export const DEFAULT_VOICE_BRIDGE_URL = 'http://127.0.0.1:8770';
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_CONVERT_TIMEOUT_MS = 20_000;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export type LoopbackValidation =
  | { ok: true; normalizedUrl: string }
  | { ok: false; error: string };

export interface VoiceBridgeHealth {
  reachable: boolean;
  baseUrl: string;
  checkedAt: number;
  status?: string;
  version?: string;
  device?: string;
  outputSampleRate?: number;
  outputFormat?: string;
  fallbackToOriginal?: boolean;
  defaultVoice?: string | null;
  rvcBackend?: Record<string, unknown> | null;
  latencyMs?: number;
  error?: string;
}

export interface VoiceBridgeVoiceList {
  ok: boolean;
  defaultVoice: string | null;
  voices: { name: string; description?: string; f0Method?: string }[];
  error?: string;
}

export interface VoiceBridgeConvertResult {
  audio: Buffer;
  mimeType: string;
  converted: boolean;
  fallback: boolean;
  voice?: string;
  engine?: string;
  sampleRate?: number;
  reason?: string;
}

export function validateLoopbackVoiceBridgeUrl(raw: string): LoopbackValidation {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, error: 'Voice bridge URL is empty' };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'Voice bridge URL is not a valid URL' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: 'Voice bridge URL must use http:// on loopback' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Voice bridge URL must not contain embedded credentials' };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: `Voice bridge host "${parsed.hostname}" is not loopback` };
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'Voice bridge port is invalid' };
  }
  return { ok: true, normalizedUrl: `${parsed.protocol}//${parsed.host}` };
}

function makeAbortSignal(timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

export async function probeVoiceBridge(
  baseUrl: string = DEFAULT_VOICE_BRIDGE_URL,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<VoiceBridgeHealth> {
  const checkedAt = Date.now();
  const valid = validateLoopbackVoiceBridgeUrl(baseUrl);
  if (valid.ok === false) {
    return { reachable: false, baseUrl: DEFAULT_VOICE_BRIDGE_URL, checkedAt, error: valid.error };
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const { signal, cleanup } = makeAbortSignal(opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const start = Date.now();
  try {
    const res = await doFetch(`${valid.normalizedUrl}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      return {
        reachable: false,
        baseUrl: valid.normalizedUrl,
        checkedAt,
        latencyMs,
        error: `HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    return {
      reachable: body.status === 'ok',
      baseUrl: valid.normalizedUrl,
      checkedAt,
      status: typeof body.status === 'string' ? body.status : undefined,
      version: typeof body.version === 'string' ? body.version : undefined,
      device: typeof body.device === 'string' ? body.device : undefined,
      outputSampleRate: typeof body.output_sample_rate === 'number' ? body.output_sample_rate : undefined,
      outputFormat: typeof body.output_format === 'string' ? body.output_format : undefined,
      fallbackToOriginal: typeof body.fallback_to_original === 'boolean' ? body.fallback_to_original : undefined,
      defaultVoice: typeof body.default_voice === 'string' ? body.default_voice : null,
      rvcBackend:
        body.rvc_backend && typeof body.rvc_backend === 'object'
          ? (body.rvc_backend as Record<string, unknown>)
          : null,
      latencyMs,
    };
  } catch (err: any) {
    return {
      reachable: false,
      baseUrl: valid.normalizedUrl,
      checkedAt,
      latencyMs: Date.now() - start,
      error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || 'unreachable').slice(0, 120),
    };
  } finally {
    cleanup();
  }
}

export async function listBridgeVoices(
  baseUrl: string = DEFAULT_VOICE_BRIDGE_URL,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<VoiceBridgeVoiceList> {
  const valid = validateLoopbackVoiceBridgeUrl(baseUrl);
  if (valid.ok === false) {
    return { ok: false, defaultVoice: null, voices: [], error: valid.error };
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const { signal, cleanup } = makeAbortSignal(opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  try {
    const res = await doFetch(`${valid.normalizedUrl}/voices`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) {
      return { ok: false, defaultVoice: null, voices: [], error: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      default?: string | null;
      voices?: Array<Record<string, unknown>>;
    };
    const voices = Array.isArray(body.voices)
      ? body.voices
          .filter((v) => v && typeof v.name === 'string')
          .map((v) => ({
            name: String(v.name),
            description: typeof v.description === 'string' ? v.description : undefined,
            f0Method: typeof v.f0_method === 'string' ? v.f0_method : undefined,
          }))
      : [];
    return {
      ok: true,
      defaultVoice: typeof body.default === 'string' ? body.default : null,
      voices,
    };
  } catch (err: any) {
    return {
      ok: false,
      defaultVoice: null,
      voices: [],
      error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || 'unreachable').slice(0, 120),
    };
  } finally {
    cleanup();
  }
}

export async function convertAudioWithBridge(
  audioBuffer: Buffer,
  opts: {
    baseUrl?: string;
    voice?: string;
    mimeType?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<VoiceBridgeConvertResult> {
  const fallbackMime = opts.mimeType || 'audio/wav';
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    return {
      audio: Buffer.alloc(0),
      mimeType: fallbackMime,
      converted: false,
      fallback: true,
      reason: 'empty_audio',
    };
  }
  if (audioBuffer.length > MAX_AUDIO_BYTES) {
    return {
      audio: audioBuffer,
      mimeType: fallbackMime,
      converted: false,
      fallback: true,
      reason: 'audio_exceeds_limit',
    };
  }
  const valid = validateLoopbackVoiceBridgeUrl(opts.baseUrl ?? DEFAULT_VOICE_BRIDGE_URL);
  if (valid.ok === false) {
    return {
      audio: audioBuffer,
      mimeType: fallbackMime,
      converted: false,
      fallback: true,
      reason: valid.error,
    };
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const { signal, cleanup } = makeAbortSignal(opts.timeoutMs ?? DEFAULT_CONVERT_TIMEOUT_MS);
  try {
    const form = new FormData();
    const bytes = new Uint8Array(audioBuffer.buffer, audioBuffer.byteOffset, audioBuffer.byteLength);
    const copied = new Uint8Array(bytes.byteLength);
    copied.set(bytes);
    form.append('file', new Blob([copied], { type: fallbackMime }), 'tts.wav');
    if (opts.voice && opts.voice.trim().length > 0) {
      form.append('voice', opts.voice.trim());
    }
    const res = await doFetch(`${valid.normalizedUrl}/convert`, {
      method: 'POST',
      body: form,
      signal,
    });
    if (!res.ok) {
      return {
        audio: audioBuffer,
        mimeType: fallbackMime,
        converted: false,
        fallback: true,
        reason: `bridge_http_${res.status}`,
      };
    }
    const outBytes = Buffer.from(await res.arrayBuffer());
    if (outBytes.length === 0) {
      return {
        audio: audioBuffer,
        mimeType: fallbackMime,
        converted: false,
        fallback: true,
        reason: 'bridge_empty_response',
      };
    }
    const headerFallback = res.headers.get('x-fallback') === 'true';
    const srRaw = res.headers.get('x-sample-rate');
    const sampleRate = srRaw ? Number(srRaw) : undefined;
    return {
      audio: outBytes,
      mimeType: res.headers.get('content-type')?.split(';')[0]?.trim() || fallbackMime,
      converted: !headerFallback,
      fallback: headerFallback,
      voice: res.headers.get('x-voice') || undefined,
      engine: res.headers.get('x-engine') || undefined,
      sampleRate: Number.isFinite(sampleRate) ? sampleRate : undefined,
      reason: res.headers.get('x-fallback-reason') || undefined,
    };
  } catch (err: any) {
    return {
      audio: audioBuffer,
      mimeType: fallbackMime,
      converted: false,
      fallback: true,
      reason: err?.name === 'AbortError' ? 'bridge_timeout' : String(err?.message || 'bridge_unreachable').slice(0, 120),
    };
  } finally {
    cleanup();
  }
}
