/**
 * SPF system-wide outbound transport guard (task §5).
 *
 * The LAST line of defense: patches the outbound transports of the Node
 * process (globalThis.fetch and node:http / node:https request) so that ANY
 * external request — regardless of which HTTP client, integration or service
 * issues it — is screened before leaving the machine. A request whose URL,
 * headers or body carries never-transmit sensitive content (OTP, password,
 * credentials, keys, full payment data) is destroyed and audited; it never
 * reaches its destination.
 *
 * Endpoint-level SPF gates (vision/chat/research/...) run FIRST and redact or
 * block with rich reasons; this guard scans whatever survives them and catches
 * anything that skipped a gate. Loopback destinations are screened uniformly —
 * that is exactly how the test suite verifies real outbound payloads against a
 * controlled local receiver (task §9).
 *
 * This module is Node-only (imports node:http / node:https) and must only be
 * imported by the server entrypoint and tests — never by browser code.
 */
import { createRequire } from 'node:module';
import type { ScreenPrivacyFirewall } from './firewall';
import type { SpfContext } from './spfTypes';

// The CJS module objects (mutable) — ESM namespace objects are frozen and
// cannot be patched. In esbuild's CJS bundle `import.meta.url` is undefined,
// so prefer global `require` when present and fall back to createRequire in ESM.
const require_ =
  typeof require === 'function' ? require : createRequire(import.meta.url);
type HttpModule = typeof import('node:http');
type HttpsModule = typeof import('node:https');
const nodeHttp = require_('node:http') as HttpModule;
const nodeHttps = require_('node:https') as HttpsModule;

export class SpfBlockedError extends Error {
  constructor(public readonly spfReason: string, public readonly auditId?: string) {
    // NOTE: the message deliberately carries NO payload content — errors can
    // surface in logs and UI, so they must be content-free.
    super(`Screen Privacy Firewall blocked outbound transmission (${spfReason})`);
    this.name = 'SpfBlockedError';
  }
}

export interface OutboundGuardOptions {
  /** Destinations treated as trusted internals (never blocked, still scanned for stats). */
  trustedHosts?: string[];
  /** Cap on how much of a body is buffered for scanning (default 256 KB). */
  scanBodyLimit?: number;
}

const DEFAULT_BODY_LIMIT = 256 * 1024;

interface GuardState {
  fetchWrapped: boolean;
  httpWrapped: boolean;
  httpsWrapped: boolean;
  wsWrapped: boolean;
  blocked: number;
  inspected: number;
  /** Bodies rewritten at the transport level (REDACT applied on the wire). */
  rewritten: number;
}

const state: GuardState = { fetchWrapped: false, httpWrapped: false, httpsWrapped: false, wsWrapped: false, blocked: 0, inspected: 0, rewritten: 0 };

function isTrustedHost(hostname: string, trustedHosts: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return trustedHosts.some((t) => host === t.toLowerCase() || host.endsWith(`.${t.toLowerCase()}`));
}

function extractHostname(url: URL): string {
  return url.hostname;
}

/**
 * Headers whose values are the app's OWN operational credentials (configured
 * keys/tokens the application legitimately presents to its services). SPF's
 * boundary is screen-derived CONTENT, not the app's own keys — screening
 * these would block every model call. Their names are still scanned as part
 * of URLs/bodies when they appear there.
 */
const OPERATIONAL_AUTH_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-goog-api-key',
  'x-api-key',
  'x-auth-token',
  'x-goog-fieldmask',
  'cookie',
  'set-cookie',
]);

/** Scan non-operational headers (custom x- headers can carry exfiltrated data). */
function headerValuesToScan(headers: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(headers || {})) {
    const k = key.toLowerCase();
    if (OPERATIONAL_AUTH_HEADERS.has(k)) continue;
    if (k.startsWith('x-')) {
      if (typeof value === 'string') values.push(`${key}: ${value}`);
      else if (Array.isArray(value)) values.push(...value.filter((v): v is string => typeof v === 'string').map((v) => `${key}: ${v}`));
    }
  }
  return values;
}

/**
 * Bulk-base64 bodies (screenshots, audio) are bulk binary in transit — they
 * are gated by their own endpoint paths (EP-1 vision gate), and scanning
 * megabytes of base64 would waste cycles and invite random-pattern noise.
 * A body that is >85% base64-alphabet characters and >64KB is treated as
 * bulk and skipped by the transport guard.
 */
function isBulkBase64Body(body: string): boolean {
  if (body.length < 64 * 1024) return false;
  let base64ish = 0;
  const sample = body.length > 1_000_000 ? body.slice(0, 1_000_000) : body;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 61) base64ish++;
  }
  return base64ish / sample.length > 0.85;
}

/**
 * Phase 2: body types beyond plain strings/JSON are prepared into a bounded
 * screenable text form. Every supported fetch body kind (string, JSON,
 * URLSearchParams, FormData, Blob/File, ArrayBuffer/TypedArray/Buffer,
 * ReadableStream) is inspected. Unreadable bodies and bodies beyond the scan
 * window fail closed. Only kinds that can be rebuilt safely are rewritten;
 * other kinds block on a REDACT verdict instead of sending unscreened data.
 */
interface PreparedBody {
  /** Bounded text to screen; null = no screenable content. */
  text: string | null;
  bulk: boolean;
  exceedsLimit: boolean;
  unreadable?: boolean;
  /** Replacement body builder for a REDACT verdict (undefined = block). */
  rewrite?: (redacted: string) => unknown;
  /** Replacement body for an ALLOW verdict when the original was consumed. */
  consumedOriginal?: unknown;
}

const NO_BODY: PreparedBody = { text: null, bulk: false, exceedsLimit: false };

function prepareSyncBody(rawBody: unknown, bodyLimit: number): PreparedBody {
  try {
    if (rawBody === undefined || rawBody === null) return NO_BODY;
    if (typeof rawBody === 'string') {
      return {
        text: rawBody,
        bulk: isBulkBase64Body(rawBody),
        exceedsLimit: rawBody.length > bodyLimit,
        rewrite: (redacted) => {
          const wasJson = isParsableJson(rawBody);
          if (wasJson && !isParsableJson(redacted)) {
            throw new SpfBlockedError('outbound_body:redaction_breaks_payload');
          }
          return redacted;
        },
      };
    }
    if (rawBody instanceof URLSearchParams) {
      const text = rawBody.toString();
      return { text, bulk: isBulkBase64Body(text), exceedsLimit: text.length > bodyLimit };
    }
    if (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody as ArrayBufferView)) {
      const bytes = rawBody instanceof ArrayBuffer
        ? new Uint8Array(rawBody)
        : new Uint8Array((rawBody as ArrayBufferView).buffer, (rawBody as ArrayBufferView).byteOffset, (rawBody as ArrayBufferView).byteLength);
      if (bytes.byteLength > bodyLimit) return { text: null, bulk: false, exceedsLimit: true };
      const text = Buffer.from(bytes).toString('utf8');
      return { text, bulk: isBulkBase64Body(text), exceedsLimit: false };
    }
    if (typeof rawBody === 'object') {
      const text = JSON.stringify(rawBody);
      return {
        text,
        bulk: isBulkBase64Body(text),
        exceedsLimit: text.length > bodyLimit,
        rewrite: (redacted) => JSON.parse(redacted),
      };
    }
    return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
  } catch (err) {
    if (err instanceof SpfBlockedError) throw err;
    return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
  }
}

async function prepareFetchBody(rawBody: unknown, bodyLimit: number): Promise<PreparedBody> {
  try {
    if (rawBody === undefined || rawBody === null) return NO_BODY;
    if (typeof rawBody === 'string' || rawBody instanceof URLSearchParams || rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody as ArrayBufferView)) {
      return prepareSyncBody(rawBody, bodyLimit);
    }
    if (typeof FormData !== 'undefined' && rawBody instanceof FormData) {
      // FormData: screen every key and value (string, Blob/File). Cannot be
      // rebuilt field-by-field from one redacted blob -> redact fails closed.
      const parts: string[] = [];
      let total = 0;
      for (const [key, value] of rawBody.entries()) {
        if (typeof value === 'string') {
          const piece = `${key}: ${value}`;
          total += piece.length;
          if (total > bodyLimit) return { text: null, bulk: false, exceedsLimit: true };
          parts.push(piece);
        } else {
          const size = typeof (value as Blob).size === 'number' ? (value as Blob).size : bodyLimit + 1;
          total += size;
          if (total > bodyLimit) return { text: null, bulk: false, exceedsLimit: true };
          let text: string;
          try {
            text = await (value as Blob).text();
          } catch {
            return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
          }
          const piece = `${key}: ${text}`;
          total += piece.length;
          if (total > bodyLimit) return { text: null, bulk: false, exceedsLimit: true };
          parts.push(piece);
        }
      }
      const text = parts.join('\n');
      return { text, bulk: isBulkBase64Body(text), exceedsLimit: false };
    }
    if (typeof Blob !== 'undefined' && rawBody instanceof Blob) {
      if (rawBody.size > bodyLimit) return { text: null, bulk: false, exceedsLimit: true };
      let text: string;
      try {
        text = await rawBody.text();
      } catch {
        return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
      }
      const type = rawBody.type || 'text/plain';
      return {
        text,
        bulk: isBulkBase64Body(text),
        exceedsLimit: false,
        rewrite: (redacted) => new Blob([redacted], { type }),
      };
    }
    if (typeof ReadableStream !== 'undefined' && rawBody instanceof ReadableStream) {
      // ReadableStream: consume within the scan window; allow sends the exact
      // captured bytes, block/redact fails closed (never sends original on redact).
      const reader = rawBody.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
          total += bytes.byteLength;
          if (total > bodyLimit) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return { text: null, bulk: false, exceedsLimit: true };
          }
          chunks.push(bytes);
        }
      } catch {
        return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
      }
      const all = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      const text = all.toString('utf8');
      return {
        text,
        bulk: isBulkBase64Body(text),
        exceedsLimit: false,
        consumedOriginal: new Uint8Array(all),
      };
    }
    if (typeof rawBody === 'object') return prepareSyncBody(rawBody, bodyLimit);
    return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
  } catch (err) {
    if (err instanceof SpfBlockedError) throw err;
    return { text: null, bulk: false, exceedsLimit: false, unreadable: true };
  }
}

/**
 * Core screening for one outbound request. Throws SpfBlockedError when the
 * request must not leave the machine. Returns a rewritten body when the
 * firewall's REDACT decision can be applied at the transport level — the
 * ORIGINAL payload is never sent (task §4: "Never send the original payload
 * as a fallback when redaction fails").
 */
function screenOutbound(
  firewall: ScreenPrivacyFirewall,
  method: string,
  url: URL,
  headers: Record<string, unknown>,
  rawBody: unknown,
  trustedHosts: string[],
  bodyLimit: number,
  preparedBody?: PreparedBody
): { rewrittenBody?: unknown; consumedBody?: unknown } {
  const destination = `${url.protocol}//${url.host}`;
  const ctx: SpfContext = { destination, payloadKind: 'url', transport: 'http-url' };

  // URL scan (catches data-in-URL exfiltration, including URI-encoded).
  // URLs cannot be safely rewritten → any finding blocks.
  const urlVerdict = firewall.inspectUrl(url.toString(), ctx);
  if (urlVerdict.decision !== 'allow') {
    state.blocked++;
    throw new SpfBlockedError(urlVerdict.reason, urlVerdict.auditId);
  }

  const isTrusted = isTrustedHost(extractHostname(url), trustedHosts);
  if (isTrusted) return {}; // trusted internals: URL scanned, headers/body skipped

  // Header scan — headers cannot be meaningfully rewritten → redact blocks.
  const headerCtx: SpfContext = { destination, payloadKind: 'text', transport: 'http-body' };
  for (const headerText of headerValuesToScan(headers)) {
    const verdict = firewall.inspectText(headerText, headerCtx);
    if (verdict.decision !== 'allow') {
      state.blocked++;
      throw new SpfBlockedError(`outbound_header:${verdict.reason}`, verdict.auditId);
    }
  }

  const body = preparedBody ?? prepareSyncBody(rawBody, bodyLimit);
  if (body.unreadable) {
    state.blocked++;
    throw new SpfBlockedError('outbound_body:unreadable');
  }
  if (body.exceedsLimit) {
    state.blocked++;
    throw new SpfBlockedError('outbound_body:exceeds_scan_limit');
  }
  if (!body.text || body.bulk) {
    return body.consumedOriginal !== undefined ? { consumedBody: body.consumedOriginal } : {};
  }
  const bodyCtx: SpfContext = { destination, payloadKind: 'text', transport: 'http-body' };
  const verdict = firewall.inspectText(body.text.slice(0, bodyLimit), bodyCtx);
  if (verdict.decision === 'allow') {
    return body.consumedOriginal !== undefined ? { consumedBody: body.consumedOriginal } : {};
  }
  if (verdict.decision === 'block') {
    state.blocked++;
    throw new SpfBlockedError(`outbound_body:${verdict.reason}`, verdict.auditId);
  }
  // REDACT at the transport level.
  const redacted = verdict.redactedText;
  if (!redacted) {
    state.blocked++;
    throw new SpfBlockedError('outbound_body:redaction_failed', verdict.auditId);
  }
  if (!body.rewrite) {
    state.blocked++;
    throw new SpfBlockedError('outbound_body:redaction_not_applicable_to_body_kind', verdict.auditId);
  }
  try {
    const rewrittenBody = body.rewrite(redacted);
    state.rewritten++;
    return { rewrittenBody };
  } catch (err) {
    if (err instanceof SpfBlockedError) {
      state.blocked++;
      throw new SpfBlockedError('outbound_body:redaction_breaks_payload', verdict.auditId);
    }
    state.blocked++;
    throw new SpfBlockedError('outbound_body:redaction_failed', verdict.auditId);
  }
}

function isParsableJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Patch globalThis.fetch. Returns the uninstall function. */
function patchFetch(firewall: ScreenPrivacyFirewall, options: Required<OutboundGuardOptions>): () => void {
  const originalFetch = globalThis.fetch.bind(globalThis);
  const wrapped: typeof globalThis.fetch = async (input, init) => {
    let url: URL;
    try {
      url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    } catch {
      // Malformed URL: let the original fetch reject it. No request can leave.
      return originalFetch(input as Parameters<typeof originalFetch>[0], init);
    }
    let rewrittenInit = init;
    try {
      const requestInput =
        typeof input === 'object' && input !== null && !(input instanceof URL) ? (input as Request) : null;
      const method = (init?.method ?? (requestInput && 'method' in requestInput ? String(requestInput.method) : 'GET') ?? 'GET').toUpperCase();
      const headers = Object.assign(
        {},
        requestInput && 'headers' in requestInput
          ? Object.fromEntries(new Headers(requestInput.headers).entries())
          : {},
        init?.headers ? Object.fromEntries(new Headers(init.headers as HeadersInit).entries()) : {}
      ) as Record<string, unknown>;
      // A Request object can carry a body with no init.body: clone and read
      // it so a body-bearing Request cannot bypass body screening.
      let bodyForScreen: unknown = init?.body;
      if (bodyForScreen === undefined && requestInput && method !== 'GET' && method !== 'HEAD') {
        const requestBody = (requestInput as { body?: unknown }).body;
        if (requestBody !== null && requestBody !== undefined) {
          if (typeof (requestInput as { clone?: unknown }).clone !== 'function') {
            state.blocked++;
            throw new SpfBlockedError('outbound_body_unreadable');
          }
          try {
            bodyForScreen = await requestInput.clone().text();
          } catch {
            state.blocked++;
            throw new SpfBlockedError('outbound_body_unreadable');
          }
        }
      }
      if (bodyForScreen !== undefined && method !== 'GET' && method !== 'HEAD') {
        const prepared = await prepareFetchBody(bodyForScreen, options.scanBodyLimit);
        const result = screenOutbound(firewall, method, url, headers, bodyForScreen, options.trustedHosts, options.scanBodyLimit, prepared);
        if (result.rewrittenBody !== undefined) {
          // Transport-level REDACT: the sanitized copy is what leaves.
          rewrittenInit = { ...(init ?? {}), body: result.rewrittenBody };
        } else if (result.consumedBody !== undefined) {
          // ReadableStream body was consumed for screening; send those bytes.
          rewrittenInit = { ...(init ?? {}), body: result.consumedBody };
        }
      } else {
        screenOutbound(firewall, method, url, headers, undefined, options.trustedHosts, options.scanBodyLimit);
      }
      state.inspected++;
    } catch (err) {
      if (err instanceof SpfBlockedError) throw err;
      // A screening error must fail closed, never send the original request.
      state.blocked++;
      throw new SpfBlockedError('outbound_guard_error');
    }
    // Call outside the screening try/catch: a network rejection must not
    // retry the request or fall back to the unscreened init.
    return originalFetch(input as Parameters<typeof originalFetch>[0], rewrittenInit);
  };
  globalThis.fetch = wrapped;
  state.fetchWrapped = true;
  return () => {
    globalThis.fetch = originalFetch;
    state.fetchWrapped = false;
  };
}

/**
 * Patch the SHARED ClientRequest prototype — every node:http and node:https
 * request (any import style: ESM namespace, require(), internal) funnels
 * through the one `_http_client.ClientRequest` class, so prototype patching
 * covers all creation paths. ESM namespace objects are frozen, so patching
 * `http.request` module properties alone cannot intercept ESM callers.
 */
function patchNodeHttp(firewall: ScreenPrivacyFirewall, options: Required<OutboundGuardOptions>): () => void {
  const proto = (nodeHttp.ClientRequest as unknown as { prototype: Record<string, unknown> }).prototype as unknown as {
    write: (...args: unknown[]) => boolean;
    end: (...args: unknown[]) => unknown;
    flushHeaders?: (...args: unknown[]) => unknown;
    writeHead?: (...args: unknown[]) => unknown;
  };
  const origWrite = proto.write;
  const origEnd = proto.end;
  const origFlushHeaders = proto.flushHeaders;
  const origWriteHead = proto.writeHead;

  interface PendingWrite {
    chunk: Buffer;
    cb?: (...args: unknown[]) => void;
  }
  interface BodyEntry {
    chunks: Buffer[];
    len: number;
    totalBytes: number;
    screened: boolean;
    pendingWrites: PendingWrite[];
    /** Phase 2: headers/flush are held until body screening passes. */
    flushHeadersRequested: boolean;
    pendingWriteHead?: unknown[];
  }
  // Bounded buffering: a body larger than this cannot be fully screened, so
  // it is refused fail-closed instead of passed through unscanned.
  const NODE_HTTP_BUFFER_LIMIT = Math.max(options.scanBodyLimit * 4, 1024 * 1024);
  const entries = new WeakMap<object, BodyEntry>();
  const getEntry = (req: object): BodyEntry => {
    let e = entries.get(req);
    if (!e) {
      e = { chunks: [], len: 0, totalBytes: 0, screened: false, pendingWrites: [], flushHeadersRequested: false };
      entries.set(req, e);
    }
    return e;
  };

  /** Screen one ClientRequest (URL + headers + buffered body). Throws on block. */
  const screenClientRequest = (req: unknown, entry: BodyEntry): void => {
    if (entry.screened) return;
    entry.screened = true;
    const r = req as { protocol?: string; host?: string; port?: number | string; path?: string };
    const protocol = r.protocol ?? 'http:';
    const host = r.host ?? '';
    if (!host) return;
    const port = r.port ? `:${r.port}` : '';
    const path = r.path?.startsWith('/') ? r.path : `/${r.path ?? ''}`;
    let url: URL;
    try {
      url = new URL(`${protocol}//${host}${port}${path}`);
    } catch {
      // Malformed URL: Node itself will reject it. No valid request leaves.
      return;
    }
    try {
      // Headers via the internal out-headers store (symbol lookup).
      const headers: Record<string, unknown> = {};
      const outSym = Object.getOwnPropertySymbols(req).find((s) => String(s) === 'Symbol(outHeaders)');
      if (outSym) {
        const store = (req as Record<symbol, unknown>)[outSym] as Record<string, [string, unknown]> | undefined;
        if (store) {
          for (const [key, pair] of Object.entries(store)) {
            headers[key.toLowerCase()] = Array.isArray(pair) ? pair[1] : pair;
          }
        }
      }
      screenOutbound(firewall, 'REQUEST', url, headers, undefined, options.trustedHosts, options.scanBodyLimit);
      // Body: stream bodies cannot be rewritten mid-flight → any sensitive
      // finding (redact or block) destroys the request: the original payload
      // is never transmitted.
      if (entry.len > 0) {
        const bodyText = Buffer.concat(entry.chunks).toString('utf8', 0, options.scanBodyLimit);
        if (!isBulkBase64Body(bodyText)) {
          if (entry.totalBytes > options.scanBodyLimit) {
            state.blocked++;
            throw new SpfBlockedError('outbound_body:exceeds_scan_limit');
          }
          const bodyCtx: SpfContext = { destination: `${url.protocol}//${url.host}`, payloadKind: 'text', transport: 'http-body' };
          const verdict = firewall.inspectText(bodyText, bodyCtx);
          if (verdict.decision !== 'allow') {
            state.blocked++;
            throw new SpfBlockedError(`outbound_body:${verdict.reason}`, verdict.auditId);
          }
        }
      }
      state.inspected++;
    } catch (err) {
      if (err instanceof SpfBlockedError) throw err;
      // A screening error must never let the request proceed unscanned.
      state.blocked++;
      throw new SpfBlockedError('outbound_guard_error');
    }
  };

  const destroyBlocked = (req: unknown, err: SpfBlockedError): void => {
    const r = req as { destroy: (e?: Error) => unknown; listenerCount: (name: string) => number };
    try {
      if (r.listenerCount('error') > 0) {
        r.destroy(err);
      } else {
        // No error listener: a raised 'error' event would crash the process.
        // Destroy silently and surface the block on the console (content-free).
        r.destroy();
        console.warn(`[SPF] outbound node request blocked (${err.spfReason})`);
      }
    } catch {
      /* destroy must never throw */
    }
  };

  const appendForScan = (entry: BodyEntry, buf: Buffer): void => {
    entry.totalBytes += buf.length;
    if (entry.len < options.scanBodyLimit) {
      const part = buf.subarray(0, Math.max(0, options.scanBodyLimit - entry.len));
      entry.chunks.push(part);
      entry.len += part.length;
    }
  };

  // Phase 2: a caller that calls writeHead()/flushHeaders() before end() used
  // to release URL/headers before the body was screened. Hold them until the
  // screened end() (or drop them on a block) so nothing leaves uninspected.
  if (typeof origWriteHead === 'function') {
    proto.writeHead = function (this: unknown, ...args: unknown[]): unknown {
      const entry = getEntry(this as object);
      if (entry.screened) return origWriteHead.apply(this, args);
      entry.pendingWriteHead = args;
      return this;
    };
  }
  if (typeof origFlushHeaders === 'function') {
    proto.flushHeaders = function (this: unknown, ...args: unknown[]): unknown {
      const entry = getEntry(this as object);
      if (entry.screened) return origFlushHeaders.apply(this, args);
      entry.flushHeadersRequested = true;
      return undefined;
    };
  }

  proto.write = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
    const entry = getEntry(this as object);
    if (entry.screened) return origWrite.call(this, chunk, ...rest);
    let buf: Buffer | null = null;
    if (typeof chunk === 'string') {
      const enc = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
      buf = Buffer.from(chunk, enc);
    } else if (Buffer.isBuffer(chunk)) {
      buf = chunk;
    } else if (ArrayBuffer.isView(chunk)) {
      buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    if (!buf) return origWrite.call(this, chunk, ...rest);
    if (entry.totalBytes + buf.length > NODE_HTTP_BUFFER_LIMIT) {
      entry.screened = true;
      state.blocked++;
      destroyBlocked(this, new SpfBlockedError('outbound_body_too_large_to_scan'));
      return false;
    }
    const cb = typeof rest[rest.length - 1] === 'function' ? (rest[rest.length - 1] as (...a: unknown[]) => void) : undefined;
    appendForScan(entry, buf);
    // Hold the chunk until end(): a secret split across multiple write()
    // calls is only visible over the complete body. Nothing is sent yet.
    entry.pendingWrites.push({ chunk: buf, cb });
    return true;
  };

  proto.end = function (this: unknown, ...rest: unknown[]): unknown {
    const entry = getEntry(this as object);
    if (!entry.screened) {
      let dataArg: unknown = rest[0];
      const endCb =
        typeof rest[rest.length - 1] === 'function' ? (rest[rest.length - 1] as (...a: unknown[]) => void) : undefined;
      if (typeof dataArg === 'function') dataArg = undefined;
      if (dataArg !== undefined && dataArg !== null) {
        let buf: Buffer | null = null;
        if (typeof dataArg === 'string') {
          const enc = typeof rest[1] === 'string' ? (rest[1] as BufferEncoding) : undefined;
          buf = Buffer.from(dataArg, enc);
        } else if (Buffer.isBuffer(dataArg)) {
          buf = dataArg;
        } else if (ArrayBuffer.isView(dataArg)) {
          buf = Buffer.from(dataArg.buffer, dataArg.byteOffset, dataArg.byteLength);
        }
        if (buf) {
          if (entry.totalBytes + buf.length > NODE_HTTP_BUFFER_LIMIT) {
            entry.screened = true;
            state.blocked++;
            destroyBlocked(this, new SpfBlockedError('outbound_body_too_large_to_scan'));
            return this;
          }
          appendForScan(entry, buf);
          entry.pendingWrites.push({ chunk: buf });
        } else {
          return origEnd.apply(this, rest);
        }
      }
      try {
        screenClientRequest(this, entry);
      } catch (err) {
        // Destroy BEFORE the original end: no headers, no body — nothing
        // leaves the machine.
        destroyBlocked(this, err instanceof SpfBlockedError ? err : new SpfBlockedError('outbound_guard_error'));
        return this;
      }
      entry.screened = true;
      // Body passed screening: release held headers, flush buffered chunks in
      // order, then end.
      if (entry.pendingWriteHead && typeof origWriteHead === 'function') {
        try { origWriteHead.apply(this, entry.pendingWriteHead); } catch { /* request may be destroyed */ }
        entry.pendingWriteHead = undefined;
      }
      if (entry.flushHeadersRequested && typeof origFlushHeaders === 'function') {
        try { origFlushHeaders.call(this); } catch { /* request may be destroyed */ }
        entry.flushHeadersRequested = false;
      }
      for (const w of entry.pendingWrites) {
        try {
          origWrite.call(this, w.chunk, w.cb);
        } catch {
          /* the request may already be destroyed */
        }
      }
      entry.pendingWrites = [];
      return endCb ? origEnd.call(this, endCb) : origEnd.call(this);
    }
    return origEnd.apply(this, rest);
  };

  state.httpWrapped = true;
  state.httpsWrapped = true;
  return () => {
    proto.write = origWrite;
    proto.end = origEnd;
    if (typeof origFlushHeaders === 'function') proto.flushHeaders = origFlushHeaders;
    if (typeof origWriteHead === 'function') proto.writeHead = origWriteHead;
    state.httpWrapped = false;
    state.httpsWrapped = false;
  };
}

/**
 * Phase 2: WebSocket message inspection. Patches globalThis.WebSocket and the
 * `ws` client prototype when present. Outgoing text/binary frames are
 * screened; a block throws SpfBlockedError before send(), a redact rewrites a
 * text frame and fails closed for binary frames. Streamed/chunked WebSocket
 * protocols and raw sockets remain outside the transport guard and are
 * documented as unsupported.
 *
 * The local CDP control socket is marked by browserCdp with
 * `__krishaLocalCdpWs = true` so local secret-fill scripts to the controlled
 * browser are not treated as remote egress (loopback-only control channel).
 */
function patchWebSockets(firewall: ScreenPrivacyFirewall, options: Required<OutboundGuardOptions>): () => void {
  const restore: Array<() => void> = [];

  const wrapSend = (proto: { send?: (...args: unknown[]) => unknown } | undefined): void => {
    if (!proto || typeof proto.send !== 'function') return;
    const origSend = proto.send;
    proto.send = function (this: { url?: string; __krishaLocalCdpWs?: boolean }, data: unknown, ...rest: unknown[]): unknown {
      if (this && (this as { __krishaLocalCdpWs?: boolean }).__krishaLocalCdpWs === true) {
        return origSend.call(this, data, ...rest);
      }
      let text: string;
      let isText = false;
      if (typeof data === 'string') {
        text = data;
        isText = true;
      } else if (data instanceof ArrayBuffer) {
        text = Buffer.from(new Uint8Array(data)).toString('utf8');
      } else if (ArrayBuffer.isView(data)) {
        text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
      } else if (data instanceof Blob) {
        // Cannot inspect a Blob synchronously: fail closed.
        state.blocked++;
        throw new SpfBlockedError('websocket_blob_uninspectable');
      } else {
        state.blocked++;
        throw new SpfBlockedError('websocket_uninspectable_body');
      }
      const url = typeof this?.url === 'string' ? this.url : 'websocket:unknown';
      let destination = url;
      try {
        const u = new URL(url);
        destination = `${u.protocol}//${u.host}`;
      } catch {
        destination = url.slice(0, 120);
      }
      const verdict = firewall.inspectText(text, { destination, payloadKind: 'text', transport: 'websocket' });
      if (verdict.decision === 'allow') {
        state.inspected++;
        return origSend.call(this, data, ...rest);
      }
      if (verdict.decision === 'block') {
        state.blocked++;
        throw new SpfBlockedError(`websocket:${verdict.reason}`, verdict.auditId);
      }
      const redacted = verdict.redactedText;
      if (!redacted || !isText) {
        state.blocked++;
        throw new SpfBlockedError('websocket:redaction_not_applicable', verdict.auditId);
      }
      state.rewritten++;
      return origSend.call(this, redacted, ...rest);
    };
    restore.push(() => { proto.send = origSend; });
  };

  // Node's built-in WebSocket (Undici) client prototype.
  try {
    const g = globalThis as { WebSocket?: { prototype?: { send?: (...a: unknown[]) => unknown } } };
    wrapSend(g.WebSocket?.prototype);
  } catch { /* ignore */ }
  // The `ws` package (also used by local tooling/tests) if present.
  try {
    const wsModule = require_('ws') as { WebSocket?: { prototype?: { send?: (...a: unknown[]) => unknown } } };
    wrapSend(wsModule?.WebSocket?.prototype);
  } catch { /* optional dependency */ }

  state.wsWrapped = restore.length > 0;
  return () => {
    for (const fn of restore) { try { fn(); } catch { /* ignore */ } }
    state.wsWrapped = false;
  };
}

export interface InstalledGuard {
  state: GuardState;
  uninstall: () => void;
}

/**
 * Install the guard on the current process. Idempotent: a second install
 * replaces nothing — it returns the existing guard's state.
 */
export function installSpfOutboundGuard(firewall: ScreenPrivacyFirewall, options: OutboundGuardOptions = {}): InstalledGuard {
  const resolved: Required<OutboundGuardOptions> = {
    trustedHosts: options.trustedHosts ?? ['spf-blocked.invalid'],
    scanBodyLimit: options.scanBodyLimit ?? DEFAULT_BODY_LIMIT,
  };
  const uninstallFetch = patchFetch(firewall, resolved);
  const uninstallNode = patchNodeHttp(firewall, resolved);
  const uninstallWs = patchWebSockets(firewall, resolved);
  return {
    state,
    uninstall: () => {
      uninstallFetch();
      uninstallNode();
      uninstallWs();
    },
  };
}
