/**
 * Executable verification for the consolidated master-spec foundation slice:
 *   1. SPF 'websocket' transport fail-closed decision policy
 *   2. Central runtime config validation, eco profiling & zero-secret leakage
 *   3. Krix-Voice-Bridge loopback-only HTTP client (against an ephemeral local stub)
 *   4. Connector registry honest status invariants & zero-cost policy
 *
 * Strictly non-destructive: uses synthetic env maps and an ephemeral 127.0.0.1:0
 * HTTP stub server. Does NOT modify sibling repositories or touch user data.
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { spfFirewall } from '../src/agent/spf';
import {
  resolveRuntimeConfig,
  recommendResourceProfile,
  sampleHostResources,
  redactRuntimeConfigSummary,
} from '../src/server/runtimeConfig';
import {
  validateLoopbackVoiceBridgeUrl,
  probeVoiceBridge,
  listBridgeVoices,
  convertAudioWithBridge,
} from '../src/server/voiceBridgeClient';
import { buildConnectorStatusSnapshot } from '../src/agent/connectors/connectorRegistry';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`FAIL  ${name}: ${err?.message || err}`);
    failed++;
  }
}

async function run() {
  // 1. SPF websocket transport fail-closed
  await check('SPF websocket transport allows clean text', () => {
    const v = spfFirewall.inspectText('Hello Krisha, status check', {
      destination: 'wss://example.local',
      payloadKind: 'text',
      transport: 'websocket',
    });
    assert.equal(v.decision, 'allow');
  });

  await check('SPF websocket transport never transmits raw secret / OTP', () => {
    const v = spfFirewall.inspectText('Your OTP is 482910 for bank login', {
      destination: 'wss://example.local',
      payloadKind: 'text',
      transport: 'websocket',
    });
    assert.ok(v.decision === 'redact' || v.decision === 'block', `unexpected decision: ${v.decision}`);
    if (v.decision === 'redact') {
      assert.ok(!v.redactedText?.includes('482910'), 'OTP leaked in redacted text');
    }
  });

  // 2. Runtime config validation & zero secret leakage
  await check('runtimeConfig defaults to INR 0, disabled bridge, shutdownAfterRun=false', () => {
    const cfg = resolveRuntimeConfig({
      env: {},
      totalRamBytes: 8 * 1024 ** 3,
      freeRamBytes: 1.6 * 1024 ** 3,
      logicalCores: 4,
      osTimezone: 'Asia/Kolkata',
    });
    assert.equal(cfg.ownerTimezone, 'Asia/Kolkata');
    assert.equal(cfg.additionalSpendingLimitInr, 0);
    assert.equal(cfg.autonomyMode, 'balanced');
    assert.equal(cfg.disciplineMode, 'disabled');
    assert.equal(cfg.resourceProfile, 'eco');
    assert.equal(cfg.resourceProfileSource, 'auto_detected');
    assert.equal(cfg.localVoiceBridge.enabled, false);
    assert.equal(cfg.cloudWorkerEnabled, false);
    assert.equal(cfg.voiceProvider, 'browser_speech');
    assert.equal(cfg.voiceProviderDegraded, true);
    assert.equal(cfg.shutdownAfterRun, false);
  });

  await check('runtimeConfig coerces invalid enums/budget/shutdown and never leaks keys', () => {
    const fakeGemini = 'FAKE_GEMINI_SENTINEL_1234567890';
    const fakeMaps = 'FAKE_MAPS_SENTINEL_0987654321';
    const cfg = resolveRuntimeConfig({
      env: {
        GEMINI_API_KEY: fakeGemini,
        GOOGLE_MAPS_API_KEY: fakeMaps,
        KRISHA_OWNER_TIMEZONE: 'Not/A_Zone',
        KRISHA_ADDITIONAL_SPENDING_LIMIT_INR: '-50',
        KRISHA_AUTONOMY_MODE: 'godmode',
        KRISHA_DISCIPLINE_MODE: 'lockout',
        KRISHA_RESOURCE_PROFILE: 'ultra_rtx',
        KRISHA_CLOUD_WORKER_ENABLED: 'true',
        KRISHA_SHUTDOWN_AFTER_RUN: 'true',
        KRISHA_LOCAL_VOICE_BRIDGE_ENABLED: 'true',
        KRISHA_VOICE_BRIDGE_URL: 'https://evil.example.com:8770',
      },
      totalRamBytes: 8 * 1024 ** 3,
      freeRamBytes: 3 * 1024 ** 3,
      logicalCores: 4,
      osTimezone: 'Asia/Kolkata',
    });
    assert.equal(cfg.additionalSpendingLimitInr, 0);
    assert.equal(cfg.autonomyMode, 'balanced');
    assert.equal(cfg.disciplineMode, 'disabled');
    assert.equal(cfg.resourceProfile, 'eco');
    assert.equal(cfg.cloudWorkerEnabled, false);
    assert.equal(cfg.shutdownAfterRun, false);
    assert.equal(cfg.localVoiceBridge.enabled, false);
    assert.equal(cfg.localVoiceBridge.loopbackValid, false);
    assert.equal(cfg.geminiConfigured, true);
    assert.equal(cfg.googleMapsConfigured, true);
    assert.ok(cfg.warnings.length >= 6);
    const serialized = JSON.stringify(redactRuntimeConfigSummary(cfg));
    assert.ok(!serialized.includes(fakeGemini), 'GEMINI_API_KEY leaked');
    assert.ok(!serialized.includes(fakeMaps), 'GOOGLE_MAPS_API_KEY leaked');
  });

  await check('resource profile detection distinguishes eco / balanced / performance', () => {
    assert.equal(recommendResourceProfile(8 * 1024 ** 3, 2 * 1024 ** 3, 4), 'eco');
    assert.equal(recommendResourceProfile(16 * 1024 ** 3, 6 * 1024 ** 3, 6), 'balanced');
    assert.equal(recommendResourceProfile(32 * 1024 ** 3, 16 * 1024 ** 3, 12), 'performance');
    const sample = sampleHostResources();
    assert.ok(sample.totalRamBytes > 0);
    assert.ok(sample.logicalCores >= 1);
    assert.ok(sample.gpuMemoryNote.toLowerCase().includes('dedicated vram'));
  });

  // 3. Krix-Voice-Bridge loopback guard + ephemeral HTTP stub
  await check('voiceBridgeClient rejects non-loopback, https, and credentialed URLs', () => {
    assert.equal(validateLoopbackVoiceBridgeUrl('http://127.0.0.1:8770').ok, true);
    assert.equal(validateLoopbackVoiceBridgeUrl('http://localhost:8770/').ok, true);
    assert.equal(validateLoopbackVoiceBridgeUrl('http://[::1]:8770').ok, true);
    assert.equal(validateLoopbackVoiceBridgeUrl('https://127.0.0.1:8770').ok, false);
    assert.equal(validateLoopbackVoiceBridgeUrl('http://192.168.1.5:8770').ok, false);
    assert.equal(validateLoopbackVoiceBridgeUrl('http://user:pass@127.0.0.1:8770').ok, false);
    assert.equal(validateLoopbackVoiceBridgeUrl('not-a-url').ok, false);
  });

  const stubInputWav = Buffer.from('RIFF_STUB_INPUT_AUDIO');
  const stubConvertedWav = Buffer.from('RIFF_STUB_CONVERTED_AUDIO');
  let returnError = false;

  const stub = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        version: '0.1.0-test',
        device: 'cpu',
        output_sample_rate: 24000,
        output_format: 'wav',
        fallback_to_original: true,
        default_voice: 'stub_voice',
        rvc_backend: { available: true },
      }));
      return;
    }
    if (req.method === 'GET' && req.url === '/voices') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        default: 'stub_voice',
        voices: [{ name: 'stub_voice', description: 'Synthetic test voice', f0_method: 'rmvpe' }],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/convert') {
      req.resume();
      req.on('end', () => {
        if (returnError) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'simulated failure' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'X-Voice': 'stub_voice',
          'X-Engine': 'rvc-stub',
          'X-Fallback': 'false',
          'X-Sample-Rate': '24000',
        });
        res.end(stubConvertedWav);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const addr = stub.address();
  assert.ok(addr && typeof addr === 'object');
  const stubUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await check('voiceBridgeClient probes /health, lists /voices, converts /convert', async () => {
      const health = await probeVoiceBridge(stubUrl);
      assert.equal(health.reachable, true);
      assert.equal(health.device, 'cpu');
      assert.equal(health.defaultVoice, 'stub_voice');

      const voices = await listBridgeVoices(stubUrl);
      assert.equal(voices.ok, true);
      assert.equal(voices.voices.length, 1);
      assert.equal(voices.voices[0].name, 'stub_voice');

      const conv = await convertAudioWithBridge(stubInputWav, { baseUrl: stubUrl, voice: 'stub_voice' });
      assert.equal(conv.converted, true);
      assert.equal(conv.fallback, false);
      assert.equal(conv.voice, 'stub_voice');
      assert.equal(conv.engine, 'rvc-stub');
      assert.equal(conv.sampleRate, 24000);
      assert.deepEqual(conv.audio, stubConvertedWav);
    });

    await check('voiceBridgeClient preserves original audio on 502 error and empty input', async () => {
      returnError = true;
      const convFail = await convertAudioWithBridge(stubInputWav, { baseUrl: stubUrl });
      assert.equal(convFail.converted, false);
      assert.equal(convFail.fallback, true);
      assert.equal(convFail.reason, 'bridge_http_502');
      assert.deepEqual(convFail.audio, stubInputWav);

      const empty = await convertAudioWithBridge(Buffer.alloc(0), { baseUrl: stubUrl });
      assert.equal(empty.fallback, true);
      assert.equal(empty.reason, 'empty_audio');
    });
  } finally {
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }

  await check('voiceBridgeClient falls back cleanly when bridge is stopped', async () => {
    const health = await probeVoiceBridge(stubUrl, { timeoutMs: 500 });
    assert.equal(health.reachable, false);
    const conv = await convertAudioWithBridge(stubInputWav, { baseUrl: stubUrl, timeoutMs: 500 });
    assert.equal(conv.converted, false);
    assert.equal(conv.fallback, true);
    assert.deepEqual(conv.audio, stubInputWav);
  });

  // 4. Connector registry honest status invariants
  await check('connectorRegistry never fakes unauthenticated/unimplemented connectors', () => {
    const snap = buildConnectorStatusSnapshot({
      geminiConfigured: false,
      googleMapsConfigured: false,
      ollamaConfigured: false,
      localVoiceBridgeEnabled: false,
      additionalSpendingLimitInr: 0,
      cloudWorkerEnabled: false,
    });
    const byId = new Map(snap.connectors.map((c) => [c.id, c]));
    assert.equal(byId.get('gemini_ai')?.status, 'unauthenticated');
    assert.equal(byId.get('google_maps')?.status, 'unauthenticated');
    assert.equal(byId.get('krix_voice_bridge')?.status, 'disabled');
    assert.equal(byId.get('ollama_local')?.status, 'disabled');
    assert.equal(byId.get('gmail')?.implemented, false);
    assert.equal(byId.get('gmail')?.authenticated, false);
    assert.equal(byId.get('gmail')?.status, 'not_implemented');
    assert.equal(byId.get('github')?.status, 'not_implemented');
    assert.equal(byId.get('google_calendar')?.status, 'not_implemented');
    assert.equal(byId.get('google_drive')?.status, 'not_implemented');
    assert.equal(byId.get('google_sheets')?.status, 'not_implemented');
    assert.equal(byId.get('youtube_studio')?.status, 'not_implemented');
    assert.equal(byId.get('vidiq')?.status, 'not_implemented');
    assert.equal(byId.get('cloud_worker')?.status, 'disabled');
    assert.equal(snap.additionalSpendingLimitInr, 0);
  });

  console.log(`\nMASTER_SPEC_FOUNDATION: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
