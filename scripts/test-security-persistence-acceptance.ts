/**
 * Security + persistence acceptance suite.
 *
 * Verifies every mechanism that can stop, pause, block, or interrupt a
 * feature, while preserving all security gates:
 *   A. SafetyGate / EmergencyStop / SafetyTools / audit ring
 *   B. ProcessMonitor recovery without duplicate workers
 *   C. Server emergency stop, enforcement, recovery, audit chain, restart
 *   D. Server session permission revocation never silently restored
 *   E. Initiation client duplicate-session / duplicate-execution guards
 *   F. Graceful shutdown sequence
 *
 * Deterministic mocks plus an isolated protected store in os.tmpdir().
 * Real desktop, real microphone, real WhatsApp sends and a live app restart
 * are NOT exercised here (marked UNVERIFIED in the report).
 *
 * Run: npx tsx scripts/test-security-persistence-acceptance.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function assert(cond: unknown, label: string): asserts cond {
  if (cond) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`  FAIL ${label}`);
  }
}
function section(name: string): void {
  console.log(`\n== ${name} ==`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred: () => boolean, timeoutMs = 3000, step = 10): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(step);
  }
  return pred();
}

// ---------------------------------------------------------------- isolated store
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-sec-persist-'));
const fsRoots = path.join(tmp, 'fsroots');
const storeDir = path.join(tmp, 'e5store');
fs.mkdirSync(fsRoots, { recursive: true });
process.env.KRISHA_FS_ROOTS = fsRoots;
process.env.KRISHA_SANDBOX_DIR = storeDir;
process.env.KRISHA_RECOVERY_PIPE_PATH = `\\\\.\\pipe\\krisha-sec-persist-${process.pid}`;

const safetyMod = await import('../src/agent/safety');
const { SafetyGate, ScopedPermissionManager, SafetyAuditLog, EmergencyStop, createSafetyTools } = safetyMod;
const { PermissionManager } = await import('../src/agent/permissions');
const { ToolRegistry } = await import('../src/agent/toolRegistry');
const { AgentEventBus } = await import('../src/agent/events');
const { ProcessMonitor } = await import('../src/agent/processmonitor/processMonitor');
const { InitiationClient } = await import('../src/utils/initiationClient');
const { installGracefulShutdown } = await import('../src/server/runtimeShutdown');
const serverSafety = await import('../serverSafety');
const {
  serverPermissions,
  stopKind,
  stopSnapshot,
  activateStop,
  setCredential,
  recoverStop,
  enforce,
  verifyAuditChain,
  getStorageInfo,
} = serverSafety;

// =================================================================== A
section('A. SafetyGate, emergency stop, model tool boundary, audit ring');
{
  const bus = new AgentEventBus();
  const registry = new ToolRegistry(bus);
  const permissions = new PermissionManager();
  const scoped = new ScopedPermissionManager();
  const audit = new SafetyAuditLog();
  const emergencyStop = new EmergencyStop(audit);
  const gate = new SafetyGate({ permissions, scoped, emergencyStop, audit });
  registry.setSafetyGate(gate);
  registry.registerAll(createSafetyTools({ gate, scoped, audit, emergencyStop }));

  let sideEffects = 0;
  registry.register({
    name: 'test.write',
    description: 'side-effecting test tool',
    category: 'test',
    riskLevel: 'medium',
    cost: 'free',
    reliability: 1,
    capabilities: ['test.write'],
    permissions: ['filesystem.write'],
    inputSchema: {},
    timeoutMs: 1000,
    execute: async () => {
      sideEffects++;
      return { success: true, output: {} };
    },
  } as any);
  registry.register({
    name: 'filesystem.read',
    description: 'read tool',
    category: 'test',
    riskLevel: 'low',
    cost: 'free',
    reliability: 1,
    capabilities: ['filesystem.read'],
    permissions: ['filesystem.read'],
    inputSchema: {},
    timeoutMs: 1000,
    execute: async () => ({ success: true, output: { ok: true } }),
  } as any);
  const ctx = { taskId: 't1', stepId: 's1', signal: new AbortController().signal, memory: {}, permissions };

  // Stop precedence: side effect with missing permission reports emergency stop.
  emergencyStop.activate('acceptance halt');
  const blocked = await registry.execute('test.write', {}, ctx);
  assert(!blocked.success && sideEffects === 0, 'A1: side-effecting tool blocked during emergency stop (never executes)');
  assert(
    String(blocked.error ?? '').toLowerCase().includes('emergency stop') &&
      String(blocked.error ?? '').includes('acceptance halt'),
    'A2: blocked action reports the emergency stop and its reason'
  );
  const read = await registry.execute('filesystem.read', {}, ctx);
  assert(read.success, 'A3: read-only work remains available during emergency stop');

  // Model-callable deactivation must be refused; stop stays active.
  const deact = await registry.execute('safety.emergency_stop', { activate: false }, ctx);
  assert(!deact.success, 'A4: model cannot deactivate the emergency stop');
  assert(emergencyStop.isActive(), 'A5: emergency stop remains active after model deactivation attempt');

  const status = await registry.execute('safety.status', {}, ctx);
  assert(status.success && (status.output as any).emergencyStop.active === true, 'A6: safety.status reports ACTIVE');

  // Audit ring records the blocked decision with the actual reason.
  const blockedEntry = audit.recent(20).find((e) => e.kind === 'blocked' && e.tool === 'test.write');
  assert(!!blockedEntry && (blockedEntry.reason ?? '').includes('emergency stop'), 'A7: audit ring records stop-blocked action with reason');

  // Operator/test-harness deactivation restores normal gated operation.
  emergencyStop.deactivate();
  permissions.grant('filesystem.write');
  const allowed = await registry.execute('test.write', {}, ctx);
  assert(allowed.success && sideEffects === 1, 'A8: after deactivation, permission-checked action runs');

  // Tool deactivation when inactive is still refused (no model recovery path).
  const deactInactive = await registry.execute('safety.emergency_stop', { activate: false }, ctx);
  assert(!deactInactive.success, 'A9: model deactivation is refused even when stop is inactive');

  // Revoked scoped permission overrides session grant.
  scoped.revoke('filesystem.write');
  const revoked = await registry.execute('test.write', {}, ctx);
  assert(!revoked.success && !sideEffectsChanged(sideEffects), 'A10: revoked permission blocks action');
  const revEntry = audit.recent(5).find((e) => e.kind === 'blocked' && e.tool === 'test.write');
  assert((revEntry?.reason ?? '').includes('revoked'), 'A11: revoked denial reports the revocation reason');

  // Unknown permission fails closed.
  registry.register({
    name: 'test.unknownperm',
    description: 'unknown perm',
    category: 'test',
    riskLevel: 'low',
    cost: 'free',
    reliability: 1,
    capabilities: ['test.unknownperm'],
    permissions: ['not.a.permission'],
    inputSchema: {},
    timeoutMs: 1000,
    execute: async () => ({ success: true, output: {} }),
  } as any);
  const unknown = await registry.execute('test.unknownperm', {}, ctx);
  assert(!unknown.success && String(unknown.error).includes('unknown permission'), 'A12: unknown permission id fails closed');
}
function sideEffectsChanged(current: number): boolean {
  return current !== 1;
}

// =================================================================== B
section('B. ProcessMonitor recovers without duplicate workers');
{
  class TrackingTransport {
    lineCb: ((line: string) => void) | null = null;
    closeCb: ((hadError: boolean) => void) | null = null;
    live = true;
    hb: ReturnType<typeof setInterval> | null = null;
    constructor(private readonly heartbeat: boolean) {}
    onLine(cb: (line: string) => void): void {
      this.lineCb = cb;
      setTimeout(() => {
        if (!this.live) return;
        this.lineCb?.('KPM_READY create=1 delete=1');
        if (this.heartbeat) {
          this.hb = setInterval(() => {
            if (this.live) this.lineCb?.('KPM_HEARTBEAT');
          }, 30);
          this.hb.unref?.();
        }
      }, 5);
    }
    onClose(cb: (hadError: boolean) => void): void {
      this.closeCb = cb;
    }
    kill(): void {
      this.live = false;
      if (this.hb) clearInterval(this.hb);
      this.closeCb?.(false);
    }
    write(): void {}
    crash(): void {
      this.live = false;
      if (this.hb) clearInterval(this.hb);
      this.closeCb?.(true);
    }
  }

  // B1: stale heartbeat re-arms exactly one worker.
  {
    let spawns = 0;
    let active = 0;
    let maxConcurrent = 0;
    const transports: TrackingTransport[] = [];
    const mon = new ProcessMonitor({
      transportFactory: () => {
        spawns++;
        active++;
        if (active > maxConcurrent) maxConcurrent = active;
        const t = new TrackingTransport(spawns > 1); // first worker never heartbeats
        const origKill = t.kill.bind(t);
        t.kill = () => {
          if (t.live) active--;
          origKill();
        };
        transports.push(t);
        return t;
      },
      snapshotFn: async () => [],
      heartbeatTimeoutMs: 120,
      retryBackoffMs: [20],
    });
    await mon.start();
    const recovered = await waitUntil(() => spawns >= 2 && mon.status().health === 'ACTIVE', 2500, 5);
    assert(recovered, 'B1: stale heartbeat triggers recovery to ACTIVE');
    await sleep(250);
    assert(spawns === 2, `B2: exactly one replacement worker armed (spawns=${spawns})`);
    assert(maxConcurrent === 1, `B3: never two live workers at once (max concurrent=${maxConcurrent})`);
    assert(mon.status().workerRestarts === 1, 'B4: restart counter incremented once');
    mon.stop();
  }

  // B5: start() supersedes a pending cooldown retry timer.
  {
    let allowGood = false;
    let spawns = 0;
    const audits: Array<{ kind: string }> = [];
    const mon = new ProcessMonitor({
      transportFactory: () => {
        spawns++;
        const t = new TrackingTransport(true);
        if (!allowGood) {
          // Fail during boot (close before READY).
          setTimeout(() => {
            if (t.live) {
              t.live = false;
              t.closeCb?.(true);
            }
          }, 1);
        }
        return t;
      },
      snapshotFn: async () => [],
      bootTimeoutMs: 60,
      retryBackoffMs: [5],
      retryBudgetCooldownMs: 300,
      audit: (e) => audits.push(e),
    });
    await mon.start();
    const failedState = await waitUntil(() => mon.status().health === 'FAILED', 2000, 5);
    assert(failedState, 'B5: fast retry budget exhaustion reports FAILED honestly');
    const beforeRestart = spawns;
    allowGood = true;
    await mon.start();
    const restarted = await waitUntil(() => mon.status().health === 'ACTIVE', 1500, 5);
    assert(restarted, 'B6: manual start recovers to ACTIVE');
    const spawnsAtStart = spawns;
    await sleep(450); // past the old cooldown retry timer
    assert(spawns === spawnsAtStart, `B7: old recovery timer did not arm a duplicate worker (spawns ${spawnsAtStart} -> ${spawns})`);
    assert(spawns === beforeRestart + 1, `B8: exactly one worker from the restart (${beforeRestart} -> ${spawns})`);
    mon.stop();
    mon.stop();
    assert(audits.filter((a) => a.kind === 'process_monitor_stopped').length === 1, 'B9: double stop emits one stopped audit');
    assert(mon.status().health === 'STOPPED', 'B10: stop cancels monitoring cleanly');
  }
}

// =================================================================== C
section('C. Server emergency stop, enforcement, recovery, audit, restart');
function runMiddleware(mw: ReturnType<typeof enforce>, routePath = '/api/fs/create') {
  let nexted = false;
  const res: any = {
    statusCode: 0,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
  const req: any = { path: routePath, headers: {}, body: {} };
  mw(req, res, () => {
    nexted = true;
  });
  return { res, nexted };
}
const probePath = path.resolve('scripts/security-persistence-probe.ts');
const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
function runProbe(): any {
  const raw = execFileSync(process.execPath, [tsxCli, probePath], {
    env: {
      ...process.env,
      KRISHA_FS_ROOTS: fsRoots,
      KRISHA_SANDBOX_DIR: storeDir,
      KRISHA_RECOVERY_PIPE_PATH: `\\\\.\\pipe\\krisha-sec-persist-probe-${process.pid}-${Date.now()}`,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = raw.trim().split('\n').filter(Boolean).pop() || '{}';
  return JSON.parse(line);
}
{
  assert(stopKind() === 'INACTIVE', 'C1: first boot is INACTIVE');
  assert(getStorageInfo().protection === 'full', 'C2: protected store is outside model roots (full)');
  const permitted = runMiddleware(enforce({ permission: 'filesystem.write', stopBlock: true }));
  assert(permitted.nexted, 'C3: side-effecting route allowed while stop INACTIVE and permission present');
  const denied = runMiddleware(enforce({ permission: 'terminal.execution', stopBlock: false }));
  assert(!denied.nexted && denied.res.statusCode === 403 && denied.res.body.error === 'permission_denied: terminal.execution', 'C4: missing permission refused with structured reason');

  activateStop('acceptance stop', 'test');
  assert(stopKind() === 'ACTIVE_NO_CREDENTIAL', 'C5: activation persists ACTIVE_NO_CREDENTIAL');
  const blocked = runMiddleware(enforce({ permission: 'filesystem.write', stopBlock: true }));
  assert(!blocked.nexted && blocked.res.statusCode === 423 && blocked.res.body.error === 'emergency_stop_active', 'C6: stop blocks protected route immediately with 423 and reason');
  let refusedNoCred = false;
  try {
    recoverStop('AnyCred123!', 'test');
  } catch (err) {
    refusedNoCred = String((err as Error).message).includes('no recovery credential');
  }
  assert(refusedNoCred && stopKind() === 'ACTIVE_NO_CREDENTIAL', 'C7: credential-less stop refuses recovery and stays active');

  // Restart probe: active stop survives a fresh process.
  const whileActive = runProbe();
  assert(whileActive.stopKind === 'ACTIVE_NO_CREDENTIAL', 'C8: emergency stop survives a server restart (fresh process still ACTIVE)');
  assert(whileActive.audit.ok === true, 'C9: audit chain verifies in the fresh process');

  setCredential('SecCred123!', 'test');
  assert(stopKind() === 'ACTIVE_CREDENTIALED', 'C10: operator credential arms authorized recovery');
  const whileCred = runProbe();
  assert(whileCred.stopKind === 'ACTIVE_CREDENTIALED', 'C11: credentialed stop kind survives restart');
  let wrongRefused = false;
  try {
    recoverStop('WrongCred999!', 'test');
  } catch {
    wrongRefused = true;
  }
  assert(wrongRefused && stopKind() === 'ACTIVE_CREDENTIALED', 'C12: wrong credential does not lift the stop');
  const blockedAfterWrong = runMiddleware(enforce({ permission: 'filesystem.write', stopBlock: true }));
  assert(!blockedAfterWrong.nexted && blockedAfterWrong.res.statusCode === 423, 'C13: stop still blocks actions after wrong credential');
  await sleep(1100);
  recoverStop('SecCred123!', 'test');
  assert(stopKind() === 'INACTIVE', 'C14: correct operator credential lifts the stop');
  const afterRecover = runMiddleware(enforce({ permission: 'filesystem.write', stopBlock: true }));
  assert(afterRecover.nexted, 'C15: protected route works again after authorized recovery');
  const afterProbe = runProbe();
  assert(afterProbe.stopKind === 'INACTIVE', 'C16: recovered state persists across restart');

  // Audit chain intact + tamper-evident.
  const chain = verifyAuditChain();
  assert(chain.ok === true && chain.entries > 5, `C17: audit chain verifies (${chain.entries} entries)`);
  const auditFile = path.join(storeDir, 'audit', 'server-audit.jsonl');
  const original = fs.readFileSync(auditFile, 'utf8');
  const tampered = original.replace('"kind":"emergency_stop"', '"kind":"emergency_stop_tampered"');
  assert(tampered !== original, 'C18: audit file contains a record to tamper with (test precondition)');
  fs.writeFileSync(auditFile, tampered, 'utf8');
  const broken = verifyAuditChain();
  assert(broken.ok === false && broken.firstBrokenLine !== null, 'C19: tampered audit record is detected (chain not ok, broken line reported)');
  fs.writeFileSync(auditFile, original, 'utf8');
  assert(verifyAuditChain().ok === true, 'C20: restored audit chain verifies again');
}

// =================================================================== D
section('D. Revoked permissions are never silently restored');
{
  assert(serverPermissions.isGranted('screen.observation') === false, 'D1: screen.observation starts not granted on server');
  assert(serverPermissions.grantSession('screen.observation') === true, 'D2: initial grant accepted');
  assert(serverPermissions.isGranted('screen.observation') === true, 'D3: grant visible');
  serverPermissions.revokeSession('screen.observation');
  assert(serverPermissions.isGranted('screen.observation') === false, 'D4: revocation takes effect immediately');
  assert(serverPermissions.grantSession('screen.observation') === false, 'D5: automatic grant of revoked permission is refused');
  assert(serverPermissions.isGranted('screen.observation') === false, 'D6: revoked permission stays revoked after automatic grant attempt');
  const scopedAfterRevoke = serverPermissions.checkScoped('screen.observation');
  assert(scopedAfterRevoke.status === 'denied', 'D7: no scoped grant can satisfy a revoked permission');
  const deniedRoute = runMiddleware(enforce({ permission: 'screen.observation', stopBlock: true }));
  assert(!deniedRoute.nexted && deniedRoute.res.statusCode === 403, 'D8: protected route denies revoked permission');
  const persisted = runProbe();
  assert(persisted.revoked.includes('screen.observation') && persisted.screenGranted === false, 'D9: revocation persists across server restart');
  assert(persisted.audit.ok === true, 'D10: audit chain remains valid after revocation persistence');
  assert(serverPermissions.grantSession('screen.observation', { explicit: true }) === true, 'D11: explicit operator grant may restore');
  assert(serverPermissions.isGranted('screen.observation') === true, 'D12: explicit grant restored the permission');
  const probeAfterExplicit = runProbe();
  assert(!probeAfterExplicit.revoked.includes('screen.observation'), 'D13: explicit restoration clears the persisted revocation');

  // Bridge helper: server says stillRevoked -> local permission is revoked, not pretended.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url.includes('/api/permissions/session')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const grant: string[] = body.grant ?? [];
      const stillRevoked = body.explicit === true ? [] : grant.filter((p) => p === 'mouse.control');
      return new Response(JSON.stringify({ success: true, granted: grant.filter((p) => !stillRevoked.includes(p)), stillRevoked }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    const bridge = await import('../src/agent/bridge');
    const perms = new PermissionManager();
    perms.grant('mouse.control');
    perms.grant('screen.observation');
    await bridge.mirrorGrantedInteractivePermissions(perms);
    assert(perms.isGranted('mouse.control') === false, 'D14: server-revoked mouse.control is revoked locally by the auto mirror');
    assert(perms.isGranted('screen.observation') === true, 'D15: non-revoked screen.observation stays granted');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// =================================================================== E
section('E. Initiation client duplicate session / duplicate execution guards');
{
  const realEventSource = (globalThis as any).EventSource;
  const realSetTimeout = globalThis.setTimeout;
  class FakeEventSource {
    static instances: FakeEventSource[] = [];
    closed = false;
    listeners = new Map<string, Array<() => void>>();
    onerror: (() => void) | null = null;
    constructor(public url: string) {
      FakeEventSource.instances.push(this);
    }
    addEventListener(type: string, cb: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    close() {
      this.closed = true;
    }
  }
  (globalThis as any).EventSource = FakeEventSource;
  try {
    let executed = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const acks: unknown[] = [];
    const client = new InitiationClient({
      getSettings: () => ({
        enabled: true,
        autoExecute: true,
        quietHoursEnabled: false,
        quietStartHour: 23,
        quietEndHour: 8,
        respectUserActivity: false,
      }),
      isUserActive: () => false,
      isSpeaking: () => false,
      executeTask: async () => {
        executed++;
        await gate;
        return { success: true, summary: 'done' };
      },
      deliver: () => {},
      notify: () => {},
      ack: async (a) => {
        acks.push(a);
      },
    });
    client.start();
    client.start();
    assert(FakeEventSource.instances.length === 1, 'E1: start() twice opens one stream (no duplicate session)');
    client.stop();
    assert(FakeEventSource.instances[0].closed === true, 'E2: stop() closes the stream');
    client.start();
    assert(FakeEventSource.instances.length === 2, 'E3: restart after stop opens exactly one new stream');
    client.stop();

    const rec = {
      id: 'init_dup_test',
      source: 'scheduler',
      kind: 'morning_briefing',
      action: 'execute_task',
      title: 'Task',
      message: 'Do it',
      taskPrompt: 'Do it',
      createdAt: Date.now(),
      status: 'pending',
      attempts: 0,
    } as any;
    const p1 = client.handleRecord(rec);
    const p2 = client.handleRecord(rec);
    await sleep(20);
    assert(executed === 1, 'E4: concurrent duplicate record executes once (in-flight guard)');
    release();
    await Promise.all([p1, p2]);
    assert(acks.length === 1, 'E5: duplicate record is acknowledged once');
  } finally {
    (globalThis as any).EventSource = realEventSource;
    globalThis.setTimeout = realSetTimeout;
  }
}

// =================================================================== F
section('F. Graceful shutdown sequence');
{
  const logs: string[] = [];
  const exits: number[] = [];
  let stops = 0;
  installGracefulShutdown({
    onStop: () => {
      stops++;
      throw new Error('teardown failure must not prevent exit');
    },
    log: (m) => logs.push(m),
    exit: (c) => exits.push(c),
  });
  try {
    process.emit('SIGINT');
    process.emit('SIGINT');
    assert(stops === 1, 'F1: shutdown teardown runs exactly once');
    assert(exits.length === 1 && exits[0] === 0, 'F2: intentional shutdown exits once with code 0 even if teardown throws');
    assert(logs.some((l) => l.includes('SIGINT') && l.includes('gracefully')), 'F3: shutdown logs the signal and mode');
  } finally {
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
  }
}

// ---------------------------------------------------------------- summary
console.log(`\nSecurity persistence acceptance: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('Failures:');
  for (const f of failures) console.log('  ✗ ' + f);
}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* tmp cleanup best-effort */
}
process.exit(failed > 0 ? 1 : 0);
