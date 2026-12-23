/**
 * Provider-adapter execution layer verification (Phase 17 milestone).
 * Usage: npx tsx scripts/test-routing-providers.ts
 *
 * Deterministic: fake clocks, injected adapters, no network, no real models.
 * Covers adapter resolution, capability matching, failure handling, and
 * existing Gemini waterfall regressions.
 */
import {
  buildExecutionOrder,
  classifyProviderError,
  createDefaultModelRegistry,
  createGeminiAdapter,
  createProviderRegistry,
  createOpenAiCompatibleAdapter,
  mapContentsToMessages,
  normalizeChatCompletion,
  classifyHttpError,
  wireModelName,
  isTransientProviderError,
  ModelRegistry,
  ModelRouter,
  PerformanceTelemetry,
  ProviderError,
  requirementsFromRequest,
  runWithProviderFallback,
  type NormalizedModelRequest,
  type ProviderAdapter,
} from '../src/agent/routing';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(condition: boolean, label: string) {
  if (condition) passed++;
  else {
    failed++;
    failures.push(label);
    console.error(`  ✗ ${label}`);
  }
}
function assertEqual(actual: unknown, expected: unknown, label: string) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`
  );
}

const GEMINI_WATERFALL = [
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-flash-latest',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
];
const request: NormalizedModelRequest = { contents: 'hi' };

interface CallLog {
  model: string;
  provider: string;
  request: NormalizedModelRequest;
}

function fakeAdapter(
  id: string,
  handler: (model: string, req: NormalizedModelRequest, call: number) => string | Promise<string>,
  healthy = true
): ProviderAdapter & { calls: CallLog[] } {
  const calls: CallLog[] = [];
  let n = 0;
  return {
    id,
    calls,
    isHealthy: () => healthy,
    async generate(model, req) {
      calls.push({ model, provider: id, request: req });
      return { text: await handler(model, req, ++n), model };
    },
  };
}

// =================================================================
// 1. Adapter resolution — registry, health, TTL availability
// =================================================================
{
  console.log('Adapter resolution — provider mapping, health, availability');
  let clock = 1_000_000;
  const now = () => clock;
  const models = createDefaultModelRegistry(now);
  const providers = createProviderRegistry(models, now);
  const gemini = fakeAdapter('gemini', () => 'ok');
  providers.register(gemini);

  const resolved = providers.resolve('gemini-3.8-flash', {}, now());
  assert(resolved.ok === true, 'configured Gemini model resolves to the Gemini adapter');
  assert(resolved.ok === true && resolved.adapter === gemini, 'resolved adapter is the registered instance');
  assert(resolved.ok === true && resolved.profile.provider === 'gemini', 'profile provider metadata preserved');
  assertEqual(providers.get('gemini'), gemini, 'provider retrievable by id');
  assert(providers.has('gemini') && providers.isHealthy('gemini'), 'registered provider is healthy');

  const unknown = providers.resolve('unknown-model', {}, now());
  assert(unknown.ok === false && unknown.reason === 'unknown_model', 'unknown model rejected');

  models.register({
    id: 'future:pro', provider: 'future', tier: 'strong',
    capabilities: { reasoning: true, coding: true, vision: true, toolUse: true, structuredOutput: true, streaming: true },
    contextTokens: 128_000, relativeSpeed: 0.7, relativeCost: 0.3, reliability: 0.9,
  });
  const noAdapter = providers.resolve('future:pro', {}, now());
  assert(noAdapter.ok === false && noAdapter.reason === 'provider_unavailable', 'missing adapter rejected (no provider assumed)');
  assert(!providers.isHealthy('future'), 'unregistered provider is unhealthy');

  providers.register(fakeAdapter('future', () => 'ok', false));
  const unhealthy = providers.resolve('future:pro', {}, now());
  assert(unhealthy.ok === false && unhealthy.reason === 'provider_unavailable', 'unhealthy adapter rejected');

  models.markUnavailable('gemini-3.8-flash', 5_000, now());
  const ttl = providers.resolve('gemini-3.8-flash', {}, now());
  assert(ttl.ok === false && ttl.reason === 'unavailable', 'transient TTL unavailability respected');
  clock += 6_000;
  assert(providers.resolve('gemini-3.8-flash', {}, now()).ok === true, 'TTL expiry restores availability');
  models.markUnavailable('gemini-3.8-flash', 60_000, now());
  models.clearUnavailable('gemini-3.8-flash');
  assert(providers.resolve('gemini-3.8-flash', {}, now()).ok === true, 'single-model clearUnavailable works');
}

// =================================================================
// 2. Capability matching — requirements from request + profile filter
// =================================================================
{
  console.log('Capability matching — vision, structured output, future provider');
  const models = createDefaultModelRegistry();
  models.register({
    id: 'future:text-only', provider: 'future', tier: 'light',
    capabilities: { reasoning: true, coding: false, vision: false, toolUse: false, structuredOutput: true, streaming: true },
    contextTokens: 32_000, relativeSpeed: 0.9, relativeCost: 0.05, reliability: 0.8,
  });
  const providers = createProviderRegistry(models);
  providers.register(fakeAdapter('gemini', () => 'gemini-ok'));
  providers.register(fakeAdapter('future', () => 'future-ok'));

  assertEqual(requirementsFromRequest({ contents: 'hello' }), { structuredOutput: false, vision: false }, 'plain text needs no special capability');
  assertEqual(
    requirementsFromRequest({ contents: [{ role: 'user', parts: [{ text: 'describe' }, { inlineData: { mimeType: 'image/jpeg', data: 'abc' } }] }] }),
    { structuredOutput: false, vision: true },
    'inlineData implies vision'
  );
  assertEqual(
    requirementsFromRequest({ contents: 'hello', responseMimeType: 'application/json' }),
    { structuredOutput: true, vision: false },
    'responseMimeType implies structuredOutput'
  );

  assert(providers.resolve('future:text-only', { vision: true }).ok === false, 'vision request excludes text-only provider');
  const mismatch = providers.resolve('future:text-only', { vision: true });
  assert(mismatch.ok === false && mismatch.reason === 'capability_mismatch', 'capability mismatch has explicit reason');
  assert(providers.resolve('future:text-only', { vision: false, structuredOutput: true }).ok === true, 'matching capability accepted');

  // Router + execution order with a second (text-only) provider registered.
  const router = new ModelRouter(models);
  const order = buildExecutionOrder(['gemini-3.8-flash'], router);
  assertEqual(order[0], 'gemini-3.8-flash', 'preferred model stays first');
  assert(order.includes('future:text-only'), 'router ladder appends compatible provider');
}

// =================================================================
// 3. Failure handling — transient, non-transient, empty, exhaustion
// =================================================================
{
  console.log('Failure handling — backoff, TTL, provider failover, exhaustion');
  const models = createDefaultModelRegistry();
  const providers = createProviderRegistry(models);
  const telemetry = new PerformanceTelemetry();
  const sleeps: number[] = [];
  const perModelCalls = new Map<string, number>();
  const gemini = fakeAdapter('gemini', (model) => {
    const n = (perModelCalls.get(model) ?? 0) + 1;
    perModelCalls.set(model, n);
    if (model === 'gemini-3.8-flash') throw new Error('429 RESOURCE_EXHAUSTED quota');
    if (model === 'gemini-3.7-flash' && n === 1) return '';
    return 'gemini-ok';
  });
  providers.register(gemini);

  const result = await runWithProviderFallback({
    orderedModels: GEMINI_WATERFALL,
    providers,
    registry: models,
    telemetry,
    request,
    sleep: async (ms) => { sleeps.push(ms); },
    unavailableTtlMs: 60_000,
  });
  assertEqual(result.text, 'gemini-ok', 'falls back past failing models to a healthy model');
  assertEqual(result.usedModel, 'gemini-3.7-flash', 'model succeeding on its own second attempt is reported');
  assertEqual(result.provider, 'gemini', 'provider reported');
  assertEqual(sleeps, [500], 'only transient 429 backs off; empty response retries without backoff (existing Gemini behavior)');
  assert(!models.isAvailable('gemini-3.8-flash'), 'transiently failing model marked unavailable with TTL');
  assertEqual(telemetry.snapshot().counters.modelCallFailures, 3, 'failed attempts recorded in telemetry (2x429 + 1 empty)');
  assert(telemetry.snapshot().recent.modelCalls.some((c) => c.ok && c.via === 'fallback'), 'fallback success telemetry recorded');

  // A subsequent route avoids the temporarily unavailable model; TTL expiry restores it.
  const router = new ModelRouter(models, telemetry);
  assert(router.route({ text: 'hi' }).model !== 'gemini-3.8-flash', 'router avoids transiently unavailable model');
  models.clearUnavailable('gemini-3.8-flash');
  assert(providers.resolve('gemini-3.8-flash', {}, 0).ok === true, 'cleared model is resolvable again');
}

{
  const models = createDefaultModelRegistry();
  const providers = createProviderRegistry(models);
  const telemetry = new PerformanceTelemetry();
  const sleeps: number[] = [];
  const adapter = fakeAdapter('gemini', () => { throw new Error('400 invalid argument'); });
  providers.register(adapter);
  let threw = false;
  try {
    await runWithProviderFallback({
      orderedModels: GEMINI_WATERFALL,
      providers,
      registry: models,
      telemetry,
      request,
      sleep: async (ms) => { sleeps.push(ms); },
    });
  } catch (err: any) {
    threw = true;
    assert(String(err?.message).includes('400 invalid argument'), 'exhaustion rethrows the real last error');
  }
  assert(threw, 'non-transient failure across all candidates throws');
  assertEqual(sleeps, [], 'non-transient errors never backoff/retry');
  assertEqual(adapter.calls.length, 5, 'non-transient error tries each model once (no blind retry)');
  assertEqual(telemetry.snapshot().counters.modelCalls, 5, 'telemetry records every attempt');
}

{
  // Cross-provider failover: Gemini fails transiently, a future provider succeeds.
  const models = createDefaultModelRegistry();
  models.register({
    id: 'future:pro', provider: 'future', tier: 'balanced',
    capabilities: { reasoning: true, coding: true, vision: true, toolUse: true, structuredOutput: true, streaming: true },
    contextTokens: 128_000, relativeSpeed: 0.8, relativeCost: 0.3, reliability: 0.9,
  });
  const providers = createProviderRegistry(models);
  const router = new ModelRouter(models);
  providers.register(fakeAdapter('gemini', () => { throw new ProviderError('quota', { reason: 'rate_limit', model: 'x', provider: 'gemini' }); }));
  const future = fakeAdapter('future', () => 'future-ok');
  providers.register(future);

  const result = await runWithProviderFallback({
    orderedModels: GEMINI_WATERFALL,
    providers,
    registry: models,
    router,
    request,
    sleep: async () => {},
  });
  assertEqual(result.text, 'future-ok', 'cross-provider failover succeeds when Gemini is exhausted');
  assertEqual(result.provider, 'future', 'winning provider identified');
  assertEqual(future.calls.length, 1, 'second provider called once');

  // Unhealthy adapter: honest failure, zero phantom telemetry.
  {
    const m2 = createDefaultModelRegistry();
    m2.register({
      id: 'future:offline', provider: 'future', tier: 'balanced',
      capabilities: { reasoning: true, coding: true, vision: true, toolUse: true, structuredOutput: true, streaming: true },
      contextTokens: 128_000, relativeSpeed: 0.8, relativeCost: 0.3, reliability: 0.9,
    });
    const p2 = createProviderRegistry(m2);
    p2.register(fakeAdapter('future', () => 'never', false));
    const t2 = new PerformanceTelemetry();
    let threw = false;
    try {
      await runWithProviderFallback({ orderedModels: ['future:offline'], providers: p2, telemetry: t2, request });
    } catch {
      threw = true;
    }
    assert(threw, 'unhealthy adapter with no alternatives fails honestly');
    assertEqual(t2.snapshot().counters.modelCalls, 0, 'resolution skips do not inflate model-call telemetry');
  }

  assertEqual(classifyProviderError(new ProviderError('429', { reason: 'rate_limit', model: 'm', provider: 'p' })), 'rate_limit', 'ProviderError reason preserved');
  assertEqual(classifyProviderError(new Error('context overflow')), 'context_overflow', 'context overflow classified');
  assertEqual(classifyProviderError(new Error('nope')), 'unknown', 'unknown error classified');
  assert(isTransientProviderError(new Error('503 UNAVAILABLE')), '503 transient');
  assert(!isTransientProviderError(new Error('400 invalid input')), '400 not transient');
}

// =================================================================
// 4. Existing Gemini regressions — order, config forwarding, telemetry
// =================================================================
{
  console.log('Gemini regressions — waterfall order, config, telemetry, adapter');
  const models = createDefaultModelRegistry();
  const providers = createProviderRegistry(models);
  const telemetry = new PerformanceTelemetry();
  const calls: Array<{ model: string; config: Record<string, unknown> }> = [];
  const client = {
    models: {
      async generateContent(params: { model: string; contents: any; config?: Record<string, unknown> }) {
        calls.push({ model: params.model, config: params.config ?? {} });
        if (params.model === 'gemini-3.8-flash') return { text: '' };
        if (params.model === 'gemini-3.7-flash') return { text: 'hello from 3.7' };
        return { text: 'unexpected' };
      },
    },
  };
  providers.register(createGeminiAdapter(client));

  const routedRequest: NormalizedModelRequest = {
    contents: 'hi',
    systemInstruction: 'You are Krisha',
    temperature: 0.9,
    topP: 0.95,
    responseMimeType: 'application/json',
  };
  const result = await runWithProviderFallback({
    orderedModels: GEMINI_WATERFALL,
    providers,
    telemetry,
    request: routedRequest,
    sleep: async () => {},
  });
  assertEqual(result.text, 'hello from 3.7', 'Gemini waterfall preserves first-nonempty selection');
  assertEqual(result.usedModel, 'gemini-3.7-flash', 'usedModel matches the successful Gemini model');
  assertEqual(calls.map((c) => c.model), ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.7-flash'], '2 attempts on empty primary, then next model');
  assertEqual(calls[0].config, {
    systemInstruction: 'You are Krisha',
    temperature: 0.9,
    topP: 0.95,
    responseMimeType: 'application/json',
  }, 'exact Gemini config fields forwarded and nothing extra');

  const snapshot = telemetry.snapshot();
  assertEqual(snapshot.recent.modelCalls[0].via, 'primary', 'first model tagged primary');
  assertEqual(snapshot.recent.modelCalls[2].via, 'fallback', 'second model tagged fallback');
  assertEqual(snapshot.recent.modelCalls[0].errorKind, 'empty_response', 'empty response reported honestly');
  assert(snapshot.recent.modelCalls[2].ok === true, 'successful call recorded');

  assertEqual(buildExecutionOrder(GEMINI_WATERFALL), GEMINI_WATERFALL, 'Gemini-only execution order unchanged (no duplicates)');
  const adapterOverride = fakeAdapter('gemini', () => 'override');
  const overridden = await runWithProviderFallback({
    orderedModels: GEMINI_WATERFALL,
    providers,
    request,
    adapterOverrides: { gemini: adapterOverride },
  });
  assertEqual(overridden.text, 'override', 'per-call adapter override honoured (server-injected client)');
  const unhealthyProviders = createProviderRegistry(models);
  unhealthyProviders.register(fakeAdapter('gemini', () => 'never', false));
  const overriddenHealth = await runWithProviderFallback({
    orderedModels: GEMINI_WATERFALL,
    providers: unhealthyProviders,
    request,
    adapterOverrides: { gemini: adapterOverride },
  });
  assertEqual(overriddenHealth.text, 'override', 'adapter override also governs health checks');
}

// =================================================================
// 5. Second provider (OpenAI-compatible / Z.ai) + cross-provider
// =================================================================
{
  console.log('Second provider — mapping, auth, errors, timeouts, cross-provider fallback');
  const ZAI_LIGHT = 'zai:glm-5.3-flash';
  const ZAI_STRONG = 'zai:glm-5.4';

  // Request/response normalization units.
  assertEqual(
    mapContentsToMessages({
      contents: [
        { role: 'user', parts: [{ text: 'hello' }, { text: 'world' }] },
        { role: 'model', parts: [{ text: 'hi' }] },
      ],
      systemInstruction: 'You are Krisha',
    }),
    [
      { role: 'system', content: 'You are Krisha' },
      { role: 'user', content: 'hello\nworld' },
      { role: 'assistant', content: 'hi' },
    ],
    'Gemini-style contents mapped to OpenAI messages'
  );
  assertEqual(normalizeChatCompletion({ choices: [{ message: { content: 'plain' } }] }), 'plain', 'string content normalized');
  assertEqual(normalizeChatCompletion({ choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }), 'ab', 'part-array content normalized');
  assertEqual(normalizeChatCompletion({ choices: [] }), '', 'missing content normalizes to empty string');
  assertEqual(classifyHttpError(429, 'rate limit'), { reason: 'rate_limit', retryable: true }, '429 classified transient');
  assertEqual(classifyHttpError(429, 'Insufficient balance or no resource package. Please recharge.'), { reason: 'refusal', retryable: false }, '429 billing exhaustion classified permanent');
  assertEqual(classifyHttpError(401, 'bad key'), { reason: 'refusal', retryable: false }, '401 classified permanent');
  assertEqual(classifyHttpError(503, 'down'), { reason: 'unavailable', retryable: true }, '503 classified transient');
  assertEqual(classifyHttpError(400, 'context length exceeded'), { reason: 'context_overflow', retryable: false }, 'context overflow classified');
  assertEqual(classifyHttpError(400, 'bad parameter'), { reason: 'invalid_response', retryable: false }, '400 classified permanent');
  assertEqual(wireModelName('zai:glm-5.3-flash'), 'glm-5.3-flash', 'provider prefix stripped for wire API');
  assertEqual(wireModelName('glm-4.6'), 'glm-4.6', 'unprefixed model unchanged');

  const models = createDefaultModelRegistry();
  const zaiCaps = { reasoning: true, coding: true, vision: false, toolUse: true, structuredOutput: true, streaming: true };
  models.register({ id: ZAI_LIGHT, provider: 'zai', deployment: 'hosted', tier: 'light', capabilities: zaiCaps, contextTokens: 128_000, relativeSpeed: 0.8, relativeCost: 0.15, reliability: 0.7 });
  models.register({ id: ZAI_STRONG, provider: 'zai', deployment: 'hosted', tier: 'strong', capabilities: zaiCaps, contextTokens: 128_000, relativeSpeed: 0.6, relativeCost: 0.6, reliability: 0.75 });

  // No credentials -> adapter unhealthy, provider never called.
  {
    const p = createProviderRegistry(models);
    p.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: '' }));
    assert(!p.isHealthy('zai'), 'missing API key marks provider unhealthy');
    const r = p.resolve(ZAI_LIGHT);
    assert(r.ok === false && r.reason === 'provider_unavailable', 'unconfigured second provider is not selected');
  }

  // Controlled fetch stub factory (no network).
  const makeFetch = (handler: (url: string, init: any) => any) => {
    const calls: Array<{ url: string; init: any }> = [];
    const impl: typeof fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return handler(String(url), init);
    }) as unknown as typeof fetch;
    return { impl, calls };
  };
  const jsonResponse = (status: number, body: any) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  });

  // Success + wire-format forwarding.
  {
    const { impl, calls } = makeFetch(() => jsonResponse(200, { model: 'glm-5.3-flash', choices: [{ message: { content: 'Z.ai says hi' } }] }));
    const providers = createProviderRegistry(models);
    providers.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4/', apiKey: 'test-secret', fetchImpl: impl }));
    assert(providers.isHealthy('zai'), 'configured API key marks provider healthy');
    const tel = new PerformanceTelemetry();
    const res = await runWithProviderFallback({
      orderedModels: [ZAI_LIGHT],
      providers,
      registry: models,
      telemetry: tel,
      request: { contents: 'hi', systemInstruction: 'You are Krisha', temperature: 0.7, responseMimeType: 'application/json', timeoutMs: 5_000 },
    });
    assertEqual(res.text, 'Z.ai says hi', 'Z.ai response reaches executor');
    assertEqual(res.provider, 'zai', 'provider identified');
    assertEqual(calls.length, 1, 'single request, no duplicate');
    assertEqual(calls[0].url, 'https://api.z.ai/api/paas/v4/chat/completions', 'endpoint correct');
    assertEqual(calls[0].init.headers.Authorization, 'Bearer test-secret', 'bearer auth header mapped');
    assertEqual(JSON.parse(calls[0].init.body), {
      model: 'glm-5.3-flash',
      messages: [{ role: 'system', content: 'You are Krisha' }, { role: 'user', content: 'hi' }],
      stream: false,
      temperature: 0.7,
      response_format: { type: 'json_object' },
    }, 'request mapping exact');
    assertEqual(tel.snapshot().counters.modelCalls, 1, 'successful call recorded once');
    assert(tel.snapshot().recent.modelCalls[0].ok === true, 'telemetry records success');
  }

  // Auth 401: permanent, no retry/backoff, no TTL availability mark.
  {
    const { impl, calls } = makeFetch(() => jsonResponse(401, { error: { message: 'invalid key' } }));
    const providers = createProviderRegistry(models);
    providers.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'bad', fetchImpl: impl }));
    const sleeps: number[] = [];
    let err: any = null;
    try {
      await runWithProviderFallback({ orderedModels: [ZAI_LIGHT], providers, registry: models, request, sleep: async (ms) => { sleeps.push(ms); } });
    } catch (e) { err = e; }
    assert(err instanceof ProviderError && err.status === 401 && err.reason === 'refusal', '401 classified as permanent refusal');
    assertEqual(calls.length, 1, '401 attempted once (2 attempts only for transient)');
    assertEqual(sleeps, [], '401 never backs off');
    assert(models.isAvailable(ZAI_LIGHT), '401 does not poison TTL availability');
  }

  // 429 rate limit: 2 attempts with backoff, TTL mark, then recovery via clearUnavailable.
  {
    let n = 0;
    const { impl, calls } = makeFetch(() => jsonResponse(429, { error: { message: 'rate limit' } }));
    void n;
    const providers = createProviderRegistry(models);
    providers.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: impl }));
    const sleeps: number[] = [];
    let err: any = null;
    try {
      await runWithProviderFallback({ orderedModels: [ZAI_LIGHT], providers, registry: models, request, sleep: async (ms) => { sleeps.push(ms); }, unavailableTtlMs: 60_000 });
    } catch (e) { err = e; }
    assert(err instanceof ProviderError && err.reason === 'rate_limit' && err.status === 429, '429 classified rate_limit');
    assertEqual(calls.length, 2, 'transient 429 gets exactly 2 attempts');
    assertEqual(sleeps, [500], 'one 500ms backoff');
    assert(!models.isAvailable(ZAI_LIGHT), '429 marks model unavailable for TTL');
    models.clearUnavailable(ZAI_LIGHT);
    assert(models.isAvailable(ZAI_LIGHT), 'TTL recovery restores availability');
  }

  // Timeout / abort and malformed JSON / network error.
  {
    const { impl } = makeFetch((_url, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const providers = createProviderRegistry(models);
    providers.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: impl, defaultTimeoutMs: 10 }));
    const tel = new PerformanceTelemetry();
    let err: any = null;
    try {
      await runWithProviderFallback({ orderedModels: [ZAI_LIGHT], providers, registry: models, telemetry: tel, request, sleep: async () => {} });
    } catch (e) { err = e; }
    assert(err instanceof ProviderError && err.reason === 'timeout', 'timeout classified as timeout');
    assertEqual(tel.snapshot().counters.modelCallFailures, 2, 'both timed-out attempts recorded');
    assert(!models.isAvailable(ZAI_LIGHT), 'timeout marks TTL unavailability');
    models.clearUnavailable(ZAI_LIGHT);

    const malformed = makeFetch(() => ({ ok: true, status: 200, text: async () => 'not-json' }));
    const p2 = createProviderRegistry(models);
    p2.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: malformed.impl }));
    let e2: any = null;
    try { await runWithProviderFallback({ orderedModels: [ZAI_LIGHT], providers: p2, request }); } catch (e) { e2 = e; }
    assert(e2 instanceof ProviderError && e2.reason === 'malformed_output' && malformed.calls.length === 1, 'malformed JSON fails once without retry');

    const net = makeFetch(() => { throw new Error('ECONNREFUSED'); });
    const p3 = createProviderRegistry(models);
    p3.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: net.impl }));
    let e3: any = null;
    try { await runWithProviderFallback({ orderedModels: [ZAI_LIGHT], providers: p3, request, sleep: async () => {} }); } catch (e) { e3 = e; }
    assert(e3 instanceof ProviderError && e3.reason === 'network', 'network error classified');
    assertEqual(net.calls.length, 2, 'network error gets 2 bounded attempts');
  }

  // Cross-provider fallback BOTH directions + capability gating + exhaustion.
  {
    models.clearUnavailable();
    const router = new ModelRouter(models);
    const providers = createProviderRegistry(models);
    const gemini = fakeAdapter('gemini', (model) => {
      if (model === 'gemini-flash-latest') return 'Gemini fallback answered';
      throw new ProviderError('Gemini quota', { reason: 'rate_limit', model, provider: 'gemini' });
    });
    const zaiFetch = makeFetch(() => jsonResponse(200, { model: 'glm-5.3-flash', choices: [{ message: { content: 'Z.ai answered' } }] }));
    providers.register(gemini);
    providers.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: zaiFetch.impl }));
    const tel = new PerformanceTelemetry();

    // Gemini → Z.ai (text request: Z.ai eligible, appended via router ladder).
    const pGeminiFail = createProviderRegistry(models);
    pGeminiFail.register(fakeAdapter('gemini', (model) => {
      throw new ProviderError(`Gemini unavailable: ${model}`, { reason: 'rate_limit', model, provider: 'gemini' });
    }));
    pGeminiFail.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: zaiFetch.impl }));
    const gFirst = await runWithProviderFallback({
      orderedModels: GEMINI_WATERFALL, providers: pGeminiFail, registry: models, router, telemetry: tel,
      requirements: { structuredOutput: false, vision: false }, request, sleep: async () => {},
    });
    assertEqual(gFirst.text, 'Z.ai answered', 'Gemini exhaustion falls back to Z.ai');
    assertEqual(gFirst.provider, 'zai', 'winning provider is Z.ai');
    assertEqual(zaiFetch.calls.length, 1, 'Z.ai called once');

    // Z.ai → Gemini (Z.ai first, then full Gemini waterfall).
    models.clearUnavailable();
    zaiFetch.calls.length = 0;
    const zaiFails = makeFetch(() => jsonResponse(503, { error: { message: 'down' } }));
    const pZaiFail = createProviderRegistry(models);
    pZaiFail.register(gemini);
    pZaiFail.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: zaiFails.impl }));
    const zFirst = await runWithProviderFallback({
      orderedModels: [ZAI_LIGHT, ...GEMINI_WATERFALL], providers: pZaiFail, registry: models, router,
      telemetry: tel, request, sleep: async () => {},
    });
    assertEqual(zFirst.text, 'Gemini fallback answered', 'Z.ai failure falls back to Gemini');
    assertEqual(zFirst.provider, 'gemini', 'winning provider is Gemini');
    assertEqual(zaiFails.calls.length, 2, 'Z.ai 503 gets exactly 2 attempts');

    // Vision request: Z.ai excluded by capability matching (vision:false).
    const visionReq: NormalizedModelRequest = {
      contents: [{ role: 'user', parts: [{ text: 'describe' }, { inlineData: { mimeType: 'image/jpeg', data: 'abc' } }] }],
    };
    const visionOrder = buildExecutionOrder(GEMINI_WATERFALL, router, requirementsFromRequest(visionReq));
    assert(!visionOrder.includes(ZAI_LIGHT) && !visionOrder.includes(ZAI_STRONG), 'vision requests never include text-only Z.ai profiles');
    const visionRes = providers.resolve(ZAI_LIGHT, { vision: true });
    assert(visionRes.ok === false && visionRes.reason === 'capability_mismatch', 'Z.ai profile rejects vision requirement');

    // Exhaustion across both providers throws honest error.
    models.clearUnavailable();
    const pExhaust = createProviderRegistry(models);
    pExhaust.register(fakeAdapter('gemini', () => { throw new Error('all Gemini down'); }));
    pExhaust.register(createOpenAiCompatibleAdapter({ id: 'zai', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey: 'k', fetchImpl: makeFetch(() => jsonResponse(401, { error: { message: 'bad key' } })).impl }));
    let exhausted = false;
    try {
      await runWithProviderFallback({
        orderedModels: [ZAI_LIGHT, ...GEMINI_WATERFALL], providers: pExhaust, registry: models, router,
        request, sleep: async () => {}, unavailableTtlMs: 0,
      });
    } catch (e) {
      exhausted = String((e as any)?.message).includes('all Gemini down') || String((e as any)?.message).includes('401');
    }
    assert(exhausted, 'exhaustion across both providers throws the real error');
    assert(tel.snapshot().counters.modelCalls >= 6, 'cross-provider attempts recorded in telemetry');
  }
}

console.log(`\nProvider-adapter results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('FAILURES:');
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
