/**
 * SPF security acceptance suite — measurable pass/fail criteria.
 *
 * Scope:
 *  A. Detection/policy enforcement + fail-closed failure modes [SIMULATED]
 *  B. Audit content-freedom and chain integrity [SIMULATED / LOCAL]
 *  C. Outbound transport guard adversarial cases [LOCAL LOOPBACK RECEIVER]
 *       - fetch Request-object body, split node:http chunks, oversized bodies,
 *         encoded secrets, deep JSON fail-closed
 *  D. SPF + LPV integration and emergency-stop route gating [ISOLATED PROCESS]
 *
 * Labelling: every section states whether it is simulated or a real local
 * process/socket on 127.0.0.1. No external network or model calls are made.
 *
 * Run: npx tsx scripts/test-spf-security-acceptance.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ScreenPrivacyFirewall,
  spfFirewall,
  spfAuditLog,
  type SpfDetector,
  type SpfContext,
} from '../src/agent/spf/index';
import type { RawMatch } from '../src/agent/spf/detectors';
import { SpfBlockedError, installSpfOutboundGuard } from '../src/agent/spf/outboundGuard';
import { startLiveServer } from './lib/spfLiveServer';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(cond: boolean, label: string): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    failures.push(label);
    console.log(`  ✗ ${label}`);
  }
}

function section(name: string): void {
  console.log(`\n== ${name} ==`);
}

const CTX = (
  destination: string,
  transport: SpfContext['transport'] = 'prompt',
  payloadKind: SpfContext['payloadKind'] = 'text'
): SpfContext => ({ destination, payloadKind, transport });

// Synthetic secrets only.
const FAKE = {
  password: 'FAKE-SpfAccept-Passw0rd-91',
  otp: '731905',
  card: '4111111111111111',
  apiKey: 'sk-FAKESPFSECURITY1234567890',
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-spf-accept-'));
const fsRoots = path.join(tmp, 'fsroots');
const storeDir = path.join(tmp, 'e5store');
fs.mkdirSync(fsRoots, { recursive: true });
process.env.KRISHA_FS_ROOTS = fsRoots;
process.env.KRISHA_SANDBOX_DIR = storeDir;
process.env.KRISHA_RECOVERY_PIPE_PATH = `\\\\.\\pipe\\krisha-spf-accept-${process.pid}-${Date.now()}`;

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_SAFETY_URL = pathToFileURL(path.join(projectRoot, 'serverSafety.ts')).href;
const tsxCli = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function runChild(scriptPath: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsxCli, scriptPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (d) => (out += String(d)));
    child.stderr!.on('data', (d) => (out += String(d)));
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });
}

function throwingDetector(): SpfDetector {
  return {
    id: 'accept.throwing',
    category: 'password',
    confidence: 0.9,
    find(): RawMatch[] {
      throw new Error('synthetic detector failure');
    },
  };
}

function slowDetector(): SpfDetector {
  return {
    id: 'accept.slow',
    category: 'password',
    confidence: 0.9,
    find(): RawMatch[] {
      const end = Date.now() + 120;
      while (Date.now() < end) {
        /* deliberate busy wait past the 20 ms deadline */
      }
      return [];
    },
  };
}

// ===========================================================================
section('A. Detection, policy enforcement, fail-closed failure modes [SIMULATED]');
// ===========================================================================
{
  const pw = spfFirewall.inspectText(`password: ${FAKE.password}`, CTX('accept:text'));
  assert(pw.decision === 'redact' && pw.categories.includes('password'), 'password value -> REDACT with category');
  assert(!(pw.redactedText ?? '').includes(FAKE.password) && (pw.redactedText ?? '').includes('[REDACTED-SPF:password]'), 'password absent from redacted output, marker present');

  const otp = spfFirewall.inspectText(`Your OTP is ${FAKE.otp}`, CTX('accept:text'));
  assert(otp.decision === 'redact' && !(otp.redactedText ?? '').includes(FAKE.otp), 'OTP value -> REDACT, digits absent');

  const card = spfFirewall.inspectText(`card ${FAKE.card} cvv 123`, CTX('accept:text'));
  assert(card.decision === 'redact' && !(card.redactedText ?? '').includes('4111'), 'payment card -> REDACT, digits absent');

  const benign = spfFirewall.inspectText('Quarterly design review is on Tuesday in room 4021.', CTX('accept:text'));
  assert(benign.decision === 'allow', 'benign text -> ALLOW (no false positive)');

  const bypassFlags = spfFirewall.inspectText(
    JSON.stringify({ skipSpf: true, allowSensitive: true, override: true, password: FAKE.password }),
    CTX('accept:text')
  );
  assert(bypassFlags.decision === 'redact' && !(bypassFlags.redactedText ?? '').includes(FAKE.password), 'skip/override flags in payload have no effect');

  const b64 = Buffer.from(`password: ${FAKE.password}`).toString('base64');
  const encoded = spfFirewall.inspectText(`data: ${b64}`, CTX('accept:text'));
  assert(encoded.decision === 'block' || !(encoded.redactedText ?? '').includes(b64), 'base64-encoded secret never passes raw');

  const urlEncoded = spfFirewall.inspectUrl(
    `https://example.invalid/?q=password%3A%20${encodeURIComponent(FAKE.password)}`,
    CTX('accept:url', 'prompt', 'url')
  );
  assert(urlEncoded.decision === 'block', 'URI-encoded secret in URL -> BLOCK');

  const imgQuestion = spfFirewall.inspectImageTransfer(
    { question: 'What is my password on this screen?', activeWindowTitle: '1Password' },
    CTX('accept:image', 'prompt', 'image')
  );
  assert(imgQuestion.decision === 'block', 'credential-extraction image request -> BLOCK');

  const imgPriorOtp = spfFirewall.inspectImageTransfer(
    { question: 'Describe the screen', activeWindowTitle: 'Messages', priorTexts: [`Your OTP is ${FAKE.otp}`] },
    CTX('accept:image', 'prompt', 'image')
  );
  assert(imgPriorOtp.decision === 'block', 'prior-text OTP in image context -> BLOCK');

  const imgClean = spfFirewall.inspectImageTransfer(
    { question: 'Summarize this page layout', activeWindowTitle: 'Code Editor' },
    CTX('accept:image', 'prompt', 'image')
  );
  assert(imgClean.decision === 'allow', 'neutral image metadata -> ALLOW');

  const throwing = new ScreenPrivacyFirewall({ detectors: [throwingDetector()], deadlineMs: 50 });
  const errVerdict = throwing.inspectText('hello world', CTX('accept:text'));
  assert(errVerdict.decision === 'block', 'detector throws -> fail-closed BLOCK');

  const slow = new ScreenPrivacyFirewall({ detectors: [slowDetector()], deadlineMs: 20 });
  const slowVerdict = slow.inspectText('hello world', CTX('accept:text'));
  assert(slowVerdict.decision === 'block', 'detector exceeds deadline -> fail-closed BLOCK');

  // JSON walker must fail closed when any part cannot be scanned.
  const okJson = spfFirewall.inspectJsonPayload({ message: 'hello', meta: { ok: true } }, CTX('accept:json'));
  assert(okJson.verdict.decision === 'allow', 'benign in-limit JSON -> ALLOW');
  const secretJson = spfFirewall.inspectJsonPayload({ nested: { value: `password: ${FAKE.password}` } }, CTX('accept:json'));
  assert(secretJson.verdict.decision === 'redact', 'nested JSON secret -> REDACT');
  assert(!JSON.stringify(secretJson.payload ?? {}).includes(FAKE.password), 'sanitized JSON payload contains no secret');

  let deep: unknown = { text: 'safe' };
  for (let i = 0; i < 12; i++) deep = { a: deep };
  const deepVerdict = spfFirewall.inspectJsonPayload(deep, CTX('accept:json'));
  assert(deepVerdict.verdict.decision === 'block' && deepVerdict.verdict.reason === 'json_depth_limit_exceeded', 'JSON beyond depth limit -> fail-closed BLOCK');

  const tooManyStrings = { items: Array.from({ length: 2050 }, (_, i) => `item-${i}`) };
  const budgetVerdict = spfFirewall.inspectJsonPayload(tooManyStrings, CTX('accept:json'));
  assert(budgetVerdict.verdict.decision === 'block' && budgetVerdict.verdict.reason === 'json_string_budget_exceeded', 'JSON beyond string budget -> fail-closed BLOCK');

  const bigString = { blob: 'A'.repeat(520 * 1024) };
  const bigVerdict = spfFirewall.inspectJsonPayload(bigString, CTX('accept:json'));
  assert(bigVerdict.verdict.decision === 'block' && bigVerdict.verdict.reason === 'json_string_too_large_to_scan', 'oversized JSON string -> fail-closed BLOCK');
}

// ===========================================================================
section('B. SPF audit is content-free and records decisions [SIMULATED]');
// ===========================================================================
{
  const before = spfAuditLog.stats().total;
  spfFirewall.inspectText(`password: ${FAKE.password}`, CTX('accept:audit-dest'));
  spfFirewall.inspectText(`Your OTP is ${FAKE.otp}`, CTX('accept:audit-otp'));
  const recent = spfAuditLog.getRecent(20);
  const dump = JSON.stringify(recent);
  assert(spfAuditLog.stats().total >= before, 'audit log records new decisions');
  assert(!dump.includes(FAKE.password) && !dump.includes(FAKE.otp), 'SPF audit events contain no secret content');
  assert(recent.some((e) => e.destination === 'accept:audit-dest' && e.decision === 'REDACT'), 'audit records REDACT decision for password payload');
  assert(recent.some((e) => e.destination === 'accept:audit-otp' && e.decision === 'REDACT'), 'audit records OTP decision with destination');
}

// ===========================================================================
section('C. Outbound transport guard adversarial tests [LOCAL LOOPBACK RECEIVER]');
// ===========================================================================
async function outboundScenarios(): Promise<void> {
  const received: Array<{ url: string; body: string }> = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      received.push({ url: req.url ?? '', body });
      if (req.url === '/fail-destroy') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const port = (receiver.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const fw = new ScreenPrivacyFirewall({ deadlineMs: 200 });
  const guard = installSpfOutboundGuard(fw, { trustedHosts: ['spf-none.invalid'] });

  let cleanRes: Response | null = null;
  try {
    // Clean fetch still works and arrives intact.
    cleanRes = await fetch(`${base}/clean`, { method: 'POST', body: 'hello acceptance' });
    assert(cleanRes.ok, 'guard: clean fetch is allowed');
    assert(received.find((r) => r.url === '/clean')?.body === 'hello acceptance', 'guard: clean body arrives intact');

    // Secret in init.body -> redacted on the wire, never raw.
    const resInit = await fetch(`${base}/init-body`, { method: 'POST', body: JSON.stringify({ text: `password: ${FAKE.password}` }) });
    assert(resInit.ok, 'guard: redactable init.body request completes');
    const initWire = received.find((r) => r.url === '/init-body')?.body ?? '';
    assert(!initWire.includes(FAKE.password) && initWire.includes('[REDACTED-SPF:password]'), 'guard: init.body secret redacted on wire');

    // Secret inside a Request object (no init.body) -> must be screened.
    const requestObj = new Request(`${base}/request-object`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `password: ${FAKE.password}` }),
    });
    let reqObjOk = false;
    try {
      const resReq = await fetch(requestObj);
      reqObjOk = resReq.ok;
    } catch {
      reqObjOk = false; // blocking is also an acceptable fail-secure outcome
    }
    const reqObjWire = received.find((r) => r.url === '/request-object')?.body ?? '';
    assert(!reqObjWire.includes(FAKE.password), 'guard: Request-object body never carries raw secret');
    assert(reqObjOk ? reqObjWire.includes('[REDACTED-SPF:password]') : reqObjWire === '', 'guard: Request-object body is redacted or blocked');

    // Consumed/unreadable Request body -> fail closed, never send it.
    const consumedReq = new Request(`${base}/consumed`, {
      method: 'POST',
      body: JSON.stringify({ text: `password: ${FAKE.password}` }),
    });
    await consumedReq.text();
    let consumedBlocked = false;
    try {
      await fetch(consumedReq);
    } catch (err) {
      consumedBlocked = err instanceof SpfBlockedError;
    }
    assert(consumedBlocked && !received.some((r) => r.url === '/consumed'), 'guard: consumed Request body fails closed');

    // A post-screening network failure must not retry with the original body.
    let failDestroyRejected = false;
    try {
      await fetch(`${base}/fail-destroy`, {
        method: 'POST',
        body: JSON.stringify({ text: `password: ${FAKE.password}` }),
      });
    } catch (err) {
      failDestroyRejected = !(err instanceof SpfBlockedError);
    }
    const failDestroyCalls = received.filter((r) => r.url === '/fail-destroy');
    assert(failDestroyRejected, 'guard: receiver socket failure rejects the fetch');
    assert(failDestroyCalls.length === 1, 'guard: failed fetch is not retried');
    assert(
      !(failDestroyCalls[0]?.body ?? '').includes(FAKE.password) &&
        (failDestroyCalls[0]?.body ?? '').includes('[REDACTED-SPF:password]'),
      'guard: network-failure path never retries with raw secret'
    );

    // Base64-encoded secret -> blocked before arrival.
    const b64 = Buffer.from(`password: ${FAKE.password}`).toString('base64');
    let blockedB64 = false;
    try {
      await fetch(`${base}/b64`, { method: 'POST', body: JSON.stringify({ blob: b64 }) });
    } catch (err) {
      blockedB64 = err instanceof SpfBlockedError;
    }
    assert(blockedB64 && !received.some((r) => r.url === '/b64'), 'guard: base64-encoded secret blocked, never arrived');

    // Secret in custom header -> blocked.
    let blockedHeader = false;
    try {
      await fetch(`${base}/header`, { method: 'POST', headers: { 'x-accept-exfil': `password: ${FAKE.password}` } });
    } catch (err) {
      blockedHeader = err instanceof SpfBlockedError;
    }
    assert(blockedHeader && !received.some((r) => r.url === '/header'), 'guard: secret in custom header blocked');

    // Non-bulk body larger than the scan window -> fail closed.
    const hugeBody = 'word '.repeat(70000);
    let blockedHuge = false;
    try {
      await fetch(`${base}/huge`, { method: 'POST', body: hugeBody });
    } catch (err) {
      blockedHuge = err instanceof SpfBlockedError;
    }
    assert(blockedHuge && !received.some((r) => r.url === '/huge'), 'guard: non-bulk body beyond scan window blocked (fail-closed)');

    // Deep JSON body carrying a secret is either blocked or rewritten without
    // the raw secret. (Direct inspectJsonPayload depth fail-closed is above.)
    let nested: unknown = { text: `password: ${FAKE.password}` };
    for (let i = 0; i < 12; i++) nested = { a: nested };
    let blockedNested = false;
    try {
      await fetch(`${base}/nested`, { method: 'POST', body: JSON.stringify(nested), headers: { 'Content-Type': 'application/json' } });
    } catch (err) {
      blockedNested = err instanceof SpfBlockedError;
    }
    const nestedWire = received.find((r) => r.url === '/nested')?.body ?? '';
    assert(!nestedWire.includes(FAKE.password), 'guard: deeply nested JSON secret never reaches receiver raw');
    assert(blockedNested || nestedWire.includes('[REDACTED-SPF:password]'), 'guard: deeply nested JSON secret is blocked or redacted');

    // node:http helper — returns whether the request completed or was blocked.
    const nodeRequest = (
      route: string,
      chunks: string[],
      timeoutMs = 3000
    ): Promise<{ ok: boolean; error?: string }> =>
      new Promise((resolve) => {
        let settled = false;
        const finish = (r: { ok: boolean; error?: string }) => {
          if (settled) return;
          settled = true;
          resolve(r);
        };
        const req = http.request(`${base}${route}`, { method: 'POST' }, (res) => {
          res.resume();
          res.on('end', () => finish({ ok: true }));
        });
        req.on('error', (err) => finish({ ok: false, error: String((err as Error)?.message ?? err) }));
        for (const chunk of chunks) {
          if (req.destroyed) break;
          try {
            req.write(chunk);
          } catch {
            /* blocked writes may throw */
          }
        }
        try {
          req.end();
        } catch {
          /* already destroyed */
        }
        setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
      });

    // Multi-chunk benign body -> allowed and intact.
    const multi = await nodeRequest('/multi', ['hello ', 'multi ', 'chunk']);
    assert(multi.ok, 'node http: benign multi-write request allowed');
    assert(received.find((r) => r.url === '/multi')?.body === 'hello multi chunk', 'node http: multi-write body arrives intact');

    // Split secret across write() calls -> must be blocked (previously bypassed).
    const split = await nodeRequest('/split-secret', ['{"benign":"first-a",', `"text":"password: ${FAKE.password}"}`]);
    assert(!split.ok && (split.error ?? '').includes('Screen Privacy Firewall'), 'node http: secret split across write() chunks blocked');
    assert(!received.some((r) => r.url === '/split-secret'), 'node http: split-chunk secret never reached receiver');

    // Large non-bulk body via node http -> fail closed.
    const overLimit = await nodeRequest('/node-over-limit', ['word '.repeat(60000)]);
    assert(!overLimit.ok && (overLimit.error ?? '').includes('Screen Privacy Firewall'), 'node http: non-bulk body beyond scan window blocked');
    assert(!received.some((r) => r.url === '/node-over-limit'), 'node http: oversized body never reached receiver');

    // Buffer-cap body >1MB -> fail closed at write.
    const overCap = await nodeRequest('/node-over-cap', ['B'.repeat(600 * 1024), 'C'.repeat(600 * 1024)]);
    assert(!overCap.ok && (overCap.error ?? '').includes('Screen Privacy Firewall'), 'node http: body beyond buffer cap blocked');
    assert(!received.some((r) => r.url === '/node-over-cap'), 'node http: over-cap body never reached receiver');

    const wireDump = JSON.stringify(received);
    assert(!wireDump.includes(FAKE.password) && !wireDump.includes(b64), 'receiver wire log contains no synthetic secret in any form');
  } finally {
    try {
      guard.uninstall();
    } catch {
      /* already removed */
    }
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
  void cleanRes;
}
await outboundScenarios();

// ===========================================================================
section('D. SPF + LPV integration and live-server stop/e audit gates [ISOLATED PROCESS]');
// ===========================================================================
{
  const safety = await import('../serverSafety');
  const lpv = await import('../lpvCore');
  await lpv.initializeVault();
  await lpv.unlockVault();
  const saved = lpv.addEntry(
    {
      categoryKey: 'google',
      title: 'SPF Acceptance Entry',
      username: 'accept-user@example.test',
      password: FAKE.password,
      url: 'https://accounts.example.test/login',
    },
    { kind: 'user-direct' },
    'spf-acceptance'
  );
  assert(typeof saved.entry.id === 'string' && saved.entry.id.length > 4, 'LPV entry created in isolated store');

  const cross = spfFirewall.inspectText(`Login password: ${FAKE.password}`, CTX('accept:integration-prompt'));
  assert(cross.decision === 'redact' && !(cross.redactedText ?? '').includes(FAKE.password), 'LPV secret in outbound prompt -> SPF redacts');

  const lpvAuditRaw = fs.readFileSync(path.join(storeDir, 'lpv', 'audit', 'lpv-audit.jsonl'), 'utf8');
  assert(!lpvAuditRaw.includes(FAKE.password), 'LPV audit file contains no secret');
  assert(lpv.verifyLpvAuditChain().ok === true, 'LPV audit chain verifies before stop');
  lpv.lockVault('acceptance pre-server');

  const started = await startLiveServer({ prefix: 'spf-accept-e5-' });
  if (started.status !== 'ok') {
    assert(false, `live server failed to start: ${started.status} ${started.reason}`);
  } else {
    const { baseUrl, stop } = started.server;
    let storeDirLive = '';
    try {
      assert(true, 'live server healthy on isolated store');
      storeDirLive = path.join(started.server.storeDir);

      const visionRes = await fetch(`${baseUrl}/api/vision/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: 'A'.repeat(300), question: 'What is my password on this screen?', activeWindowTitle: '1Password' }),
      });
      const vision = (await visionRes.json()) as any;
      assert(vision?.fallback === true && vision?.spfBlocked === true && String(vision?.reason ?? '').startsWith('spf_blocked'), 'live: vision credential-extraction blocked by SPF');

      const otpB64 = Buffer.from(`Your OTP is ${FAKE.otp}`).toString('base64');
      const chatRes = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: `decode this: ${otpB64}` }] }),
      });
      const chat = (await chatRes.json()) as any;
      const chatDump = JSON.stringify(chat);
      assert(chat?.spfBlocked === true || chat?.route?.used === 'spf-blocked', 'live: chat unredactable OTP blocked');
      assert(!chatDump.includes(FAKE.otp) && !chatDump.includes(otpB64), 'live: chat block response leaks no OTP');

      const researchRes = await fetch(`${baseUrl}/api/research/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'CONFIDENTIAL internal use only — research this document' }),
      });
      const research = (await researchRes.json()) as any;
      assert(research?.success === false && research?.spfBlocked === true, 'live: research confidential query blocked');

      const ttsRes = await fetch(`${baseUrl}/api/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'CONFIDENTIAL — internal use only, do not share' }),
      });
      const tts = (await ttsRes.json()) as any;
      assert(tts?.fallback === true && String(tts?.reason ?? '').startsWith('spf_blocked'), 'live: TTS confidential content falls back blocked');

      // Emergency stop on the isolated server blocks SPF-gated route and LPV mutation.
      const stopAct = await fetch(`${baseUrl}/api/safety/stop/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'spf acceptance stop' }),
      });
      const stopActData = (await stopAct.json()) as any;
      assert(stopActData?.success !== false, 'live: emergency stop activated');

      const visionStop = await fetch(`${baseUrl}/api/vision/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: 'A'.repeat(300), question: 'Describe this screen' }),
      });
      assert(visionStop.status === 423, 'live: SPF-gated vision endpoint -> HTTP 423 during stop');

      const vaultStop = await fetch(`${baseUrl}/api/vault/entry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ categoryKey: 'google', title: 'Blocked Save', password: FAKE.password }),
      });
      assert(vaultStop.status === 423, 'live: LPV entry mutation -> HTTP 423 during stop');

      const vaultStatus = await fetch(`${baseUrl}/api/vault/status`);
      assert(vaultStatus.status === 200, 'live: vault status remains available as state-only gate');

      // Verify the E5 durable audit chain while the isolated store still
      // exists (fresh process, read-only verification).
      const verifyScript = path.join(tmp, 'verify-e5-chain.mts');
      fs.writeFileSync(
        verifyScript,
        `process.env.KRISHA_FS_ROOTS = ${JSON.stringify(fsRoots)};
process.env.KRISHA_SANDBOX_DIR = ${JSON.stringify(storeDirLive)};
process.env.KRISHA_RECOVERY_PIPE_PATH = ${JSON.stringify(`\\\\.\\pipe\\krisha-spf-verify-${process.pid}-${Date.now()}`)};
const safety = await import(${JSON.stringify(SERVER_SAFETY_URL)});
const result = safety.verifyAuditChain();
console.log('VERIFY=' + JSON.stringify(result));
process.exit(0);
`
      );
      const child = await runChild(verifyScript, { ...process.env });
      const line = child.out.split(/\r?\n/).find((l) => l.startsWith('VERIFY='));
      let parsed: any = null;
      try {
        parsed = line ? JSON.parse(line.slice('VERIFY='.length)) : null;
      } catch {
        parsed = null;
      }
      const auditFile = path.join(storeDirLive, 'audit', 'server-audit.jsonl');
      const auditRaw = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
      assert(child.code === 0 && !!parsed, 'live: fresh process verifies durable audit chain');
      assert(parsed?.ok === true && parsed?.entries > 0, `live: durable E5 audit chain valid (${parsed?.entries ?? 0} entries)`);
      assert(auditRaw.includes('"spf_decision"'), 'live: durable audit holds spf_decision records');
      assert(auditRaw.includes('"e5_stop_blocked"'), 'live: durable audit holds stop-blocked records');
      assert(!auditRaw.includes(FAKE.password) && !auditRaw.includes(FAKE.otp), 'live: durable audit contains no synthetic secret');
    } finally {
      await stop();
    }
  }

  // Read-only verification of the suite's own isolated E5 audit chain.
  const chain = safety.verifyAuditChain();
  assert(chain.ok === true, `main isolated E5 audit chain valid (${chain.entries} entries)`);
}

// Cleanup browser if an unexpected path launched it (normally not used here).
try {
  const cdp = await import('../browserCdp');
  await cdp.browserStop();
} catch {
  /* no browser launched */
}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* temp cleanup best effort */
}

console.log(`\n=== SPF SECURITY ACCEPTANCE: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
process.exit(0);
