/**
 * Focused tests for the Phase 1 critical trust fixes:
 *   S-1 computer-vision SPF screening (complete prompt + window title + response)
 *   S-2 local-only request guard integration (Host / Origin / Fetch Metadata)
 *   S-3 deny-by-default server permission baseline + explicit operator grants
 *   S-8 WebSocket SPF transport type alignment
 *
 * Isolation: temp sandbox store/fs roots and an isolated spawned server on its
 * own loopback port. No real user store or external network is used.
 *
 * Run: npx tsx scripts/test-trust-fixes.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startLiveServer } from './lib/spfLiveServer';
import { localOnlyGuard } from '../src/server/localOnlyGuard';
import { spfFirewall } from '../src/agent/spf/index';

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

// ---------------------------------------------------------------------------
// Isolated E5 environment BEFORE importing serverSafety
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-trust-fixes-'));
const fsRoots = path.join(tmp, 'fsroots');
const storeDir = path.join(tmp, 'e5store');
fs.mkdirSync(fsRoots, { recursive: true });
process.env.KRISHA_FS_ROOTS = fsRoots;
process.env.KRISHA_SANDBOX_DIR = storeDir;
process.env.KRISHA_RECOVERY_PIPE_PATH = `\\\\.\\pipe\\krisha-trust-fixes-${process.pid}-${Date.now()}`;

const safety = await import('../serverSafety');

// ===========================================================================
section('S-8. SPF WebSocket transport type + strict policy');
// ===========================================================================
{
  const ctx = { destination: 'ws://example.invalid', payloadKind: 'text' as const, transport: 'websocket' as const };
  const benign = spfFirewall.inspectText('Quarterly design review is on Tuesday in room 4021.', ctx);
  assert(benign.decision === 'allow', 'websocket: benign text is allowed');
  const uncertain = spfFirewall.inspectText('CONFIDENTIAL — internal use only, do not share', ctx);
  assert(uncertain.decision === 'block', 'websocket: uncertain content keeps strict (fail-closed) policy');
  const secret = spfFirewall.inspectText('password: Hunter2secret99!', ctx);
  assert(secret.decision !== 'allow', 'websocket: sensitive content is never allowed raw');
  assert(secret.decision === 'redact' && !!secret.redactedText && !secret.redactedText.includes('Hunter2secret99!'), 'websocket: confident secret is redacted at the transport');
}

// ===========================================================================
section('S-2. localOnlyGuard middleware (Host / Origin / Fetch Metadata)');
// ===========================================================================
{
  const mw = localOnlyGuard(3000);
  const run = (headers: Record<string, string>) => {
    let nexted = false;
    let statusCode = 0;
    let body: any = null;
    const req = { headers, path: '/api/health' } as any;
    const res = {
      status(code: number) { statusCode = code; return this; },
      json(payload: any) { body = payload; return this; },
    } as any;
    mw(req, res, () => { nexted = true; });
    return { nexted, statusCode, body };
  };

  assert(run({ host: 'evil.example' }).statusCode === 403, 'rejects DNS-rebinding Host (evil.example)');
  assert(run({ host: '127.0.0.1:3000' }).nexted === true, 'accepts Host 127.0.0.1:3000');
  assert(run({ host: 'localhost:3000' }).nexted === true, 'accepts Host localhost:3000');
  assert(run({ host: '[::1]:3000' }).nexted === true, 'accepts Host [::1]:3000');
  assert(run({ host: '127.0.0.1:3000', origin: 'http://evil.example' }).body?.reason === 'bad_origin', 'rejects cross-site Origin');
  assert(run({ host: '127.0.0.1:3000', origin: 'null' }).body?.reason === 'null_origin', 'rejects null Origin');
  assert(run({ host: '127.0.0.1:3000', 'sec-fetch-site': 'cross-site' }).body?.reason === 'cross_site', 'rejects cross-site Fetch Metadata');
  assert(run({ host: '127.0.0.1:3000', 'sec-fetch-site': 'same-site' }).body?.reason === 'cross_site', 'rejects same-site Fetch Metadata');
  assert(run({ host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:3000' }).nexted === true, 'accepts same-origin browser request');
  assert(run({ host: '127.0.0.1:3000' }).nexted === true, 'accepts Origin-less local tooling request');
}

// ===========================================================================
section('S-3. Server permission baseline + explicit operator grant');
// ===========================================================================
{
  const perms = safety.serverPermissions;
  for (const denied of ['filesystem.write', 'browser.interaction', 'application.launch', 'vault.manage', 'vault.retrieve']) {
    assert(perms.isGranted(denied) === false, `baseline denies ${denied}`);
  }
  assert(perms.isGranted('filesystem.read') === true, 'read-only baseline still allows filesystem.read');

  const enforceMock = (permission: string) => {
    let nexted = false;
    let statusCode = 0;
    const mw = safety.enforce({ permission, stopBlock: true });
    const req = { path: '/test', headers: {}, body: {} } as any;
    const res = {
      status(code: number) { statusCode = code; return this; },
      json() { return this; },
    } as any;
    mw(req, res, () => { nexted = true; });
    return { nexted, statusCode };
  };

  assert(enforceMock('filesystem.write').statusCode === 403, 'filesystem.write route denied at baseline');
  assert(enforceMock('application.launch').statusCode === 403, 'application.launch route denied at baseline');
  assert(enforceMock('vault.manage').statusCode === 403, 'vault.manage route denied at baseline');
  assert(enforceMock('browser.interaction').statusCode === 403, 'browser.interaction route denied at baseline');
  assert(perms.grantSession('filesystem.write', { explicit: true }) === true, 'explicit operator grant accepted');
  assert(enforceMock('filesystem.write').nexted === true, 'route passes after explicit operator grant');
  perms.revokeSession('filesystem.write');
  assert(enforceMock('filesystem.write').statusCode === 403, 'revocation removes the grant immediately');
}

// ===========================================================================
section('Live server: S-1 route screening, S-2 middleware, S-3 explicit grants');
// ===========================================================================
const LIVE_PORT = Number(process.env.TRUST_FIXES_PORT) || 3113;
const started = await startLiveServer({ prefix: 'trust-fixes-e5-', port: LIVE_PORT });
if (started.status !== 'ok') {
  assert(false, `isolated live server failed to start: ${started.status} ${'reason' in started ? started.reason : ''}`);
} else {
  const { baseUrl, stop } = started.server;
  const liveFsRoots = path.join(path.dirname(started.server.storeDir), 'fsroots');
  try {
    const post = async (route: string, body: unknown) => {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => null)) as any };
    };

    // S-2 live integration: raw HTTP with a forged Host / cross-site Origin.
    const rawStatus = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${baseUrl}/api/health`,
          { method: 'GET', headers },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        req.on('error', reject);
        req.end();
      });
    assert((await rawStatus({ Host: 'evil.example' })) === 403, 'live: forged Host rejected with 403');
    assert((await rawStatus({ Host: `127.0.0.1:${LIVE_PORT}`, Origin: 'http://evil.example' })) === 403, 'live: cross-site Origin rejected with 403');
    assert((await rawStatus({ Host: `127.0.0.1:${LIVE_PORT}`, 'Sec-Fetch-Site': 'cross-site' })) === 403, 'live: cross-site Fetch Metadata rejected with 403');
    assert((await rawStatus({ Host: `127.0.0.1:${LIVE_PORT}`, 'Sec-Fetch-Site': 'same-origin' })) === 200, 'live: legitimate same-origin request accepted');

    // S-3 live integration: deny-by-default, explicit-only endpoint, no vault.retrieve bypass.
    const fsBefore = await post('/api/fs/create', { path: path.join(liveFsRoots, 'probe.txt'), type: 'file', content: 'x' });
    assert(fsBefore.status === 403 && String(fsBefore.data?.error ?? '').includes('filesystem.write'), 'live: fs write denied without explicit grant');
    const implicit = await post('/api/permissions/session', { grant: ['filesystem.write'] });
    assert(implicit.status === 400 && String(implicit.data?.error ?? '').includes('explicit_operator_grant_required'), 'live: privileged session grant requires explicit:true');
    const noRetrieve = await post('/api/permissions/session', { grant: ['vault.retrieve'], explicit: true });
    assert(noRetrieve.status === 400, 'live: vault.retrieve is not session-grantable');
    const explicitFs = await post('/api/permissions/session', { grant: ['filesystem.write'], explicit: true });
    assert(explicitFs.data?.success === true && explicitFs.data?.granted?.includes('filesystem.write'), 'live: explicit filesystem.write grant accepted');
    const fsAfter = await post('/api/fs/create', { path: path.join(liveFsRoots, 'probe.txt'), type: 'file', content: 'x' });
    assert(fsAfter.data?.success === true, 'live: fs write works after explicit operator grant');

    // S-1 live integration: screen.observation grant, then blocked metadata transfers.
    await post('/api/permissions/session', { grant: ['screen.observation'] });
    const img = 'A'.repeat(300);
    const titleBlock = await post('/api/computer/vision', { prompt: 'Describe this screen', image: img, activeWindowTitle: '1Password' });
    assert(titleBlock.data?.spfBlocked === true && String(titleBlock.data?.reason ?? '').startsWith('spf_blocked'), 'live: active window title is screened and blocks');

    const lateSecret = `${'x'.repeat(600)} password: Hunter2secret99!`;
    const directVerdict = spfFirewall.inspectImageTransfer(
      { question: lateSecret },
      { destination: 'gemini:vision-analyze', payloadKind: 'image', transport: 'prompt' }
    );
    assert(directVerdict.decision === 'block', 'precondition: a secret after character 500 is detectable by SPF');
    const promptBlock = await post('/api/computer/vision', { prompt: lateSecret, image: img });
    assert(promptBlock.data?.spfBlocked === true && String(promptBlock.data?.reason ?? '').startsWith('spf_blocked'), 'live: complete prompt (not only first 500 chars) is screened');

    // S-1 response screening contract: the route screens the model response with
    // the SPF text gate and fails closed on block/crash.
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    const visionStart = serverSrc.indexOf('app.post("/api/computer/vision"');
    const visionEnd = serverSrc.indexOf('app.post(', visionStart + 10);
    const visionSlice = serverSrc.slice(visionStart, visionEnd);
    assert(visionSlice.includes('question: prompt') && !visionSlice.includes('prompt.slice(0, 500)'), 'source: computer vision passes the complete prompt');
    assert(visionSlice.includes('activeWindowTitle') && visionSlice.includes('windowTitle'), 'source: computer vision passes the active window title');
    assert(visionSlice.includes('gemini:vision-analyze:response') && visionSlice.includes('responseVerdict.decision === "block"') && visionSlice.includes('spf_blocked:response_screening_failed'), 'source: model response is screened and fails closed');
  } finally {
    await stop();
  }
}

console.log(`\n== TRUST FIXES RESULTS: ${passed} passed, ${failed} failed ==`);
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* temp cleanup best effort */
}
if (failed > 0) {
  console.log('Failures:');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
process.exit(0);
