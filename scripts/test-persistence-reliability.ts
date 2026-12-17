/**
 * Regression tests for feature-persistence fixes.
 *
 * Covers:
 *  1. Process monitor keeps trying to recover after exhausting quick retries
 *     (it must not stop permanently until a server restart).
 *  2. Initiation stream reconnects continue past 12 failures and reset the
 *     backoff after a successful connection.
 *  3. Quiet-hours deferral waits until quiet hours end instead of burning the
 *     deferral budget in short steps.
 *  4. Wake-word recognition resumes correctly after a browser auto-restart
 *     (fresh results list at index 0 is processed again).
 *
 * Usage: npx tsx scripts/test-persistence-reliability.ts
 */
import { ProcessMonitor } from '../src/agent/processmonitor/processMonitor';
import type { MonitorTransport } from '../src/agent/processmonitor/monitorTypes';
import { InitiationClient, msUntilQuietHoursEnd } from '../src/utils/initiationClient';
import { WakeWordManager, setSpeechRecognitionFactoryForTests } from '../src/utils/wakeWordListener';
import type { InitiationRecord } from '../src/agent/initiation/contracts';

let passed = 0;
let failed = 0;
function assert(cond: unknown, label: string): asserts cond {
  if (cond) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred: () => boolean, timeoutMs = 2000, step = 10): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(step);
  }
  return pred();
}

// ------------------------------------------------------------ 1. process monitor
{
  console.log('\n1. Process monitor recovers after retry budget is exhausted');
  class ScriptedTransport implements MonitorTransport {
    lineCb: ((line: string) => void) | null = null;
    closeCb: ((hadError: boolean) => void) | null = null;
    constructor(private readonly ready: boolean) {}
    onLine(cb: (line: string) => void): void {
      this.lineCb = cb;
      setTimeout(() => {
        if (this.ready) cb('KPM_READY create=1 delete=1');
        else this.closeCb?.(true);
      }, 5);
    }
    onClose(cb: (hadError: boolean) => void): void {
      this.closeCb = cb;
    }
    kill(): void {
      this.closeCb?.(false);
    }
    write(): void {}
  }

  let attempts = 0;
  const statuses: string[] = [];
  const mon = new ProcessMonitor({
    transportFactory: () => {
      attempts++;
      return new ScriptedTransport(attempts >= 4); // fail 3 times, then recover
    },
    snapshotFn: async () => [],
    retryBackoffMs: [5, 5],
    retryBudgetCooldownMs: 40,
    bootTimeoutMs: 100,
  });
  await mon.start();
  const sawFailed = await waitUntil(() => mon.status().health === 'FAILED', 1000, 2);
  statuses.push(mon.status().health);
  assert(sawFailed, 'health reports FAILED honestly when the fast retry budget is spent');
  assert(
    mon.status().healthReason?.includes('retry budget exhausted') === true,
    'FAILED reason records the exhausted budget'
  );
  assert(
    mon.status().healthReason?.includes('next recovery attempt') === true,
    'FAILED reason says a slow recovery attempt is still scheduled'
  );
  const recovered = await waitUntil(() => mon.status().health === 'ACTIVE', 2000, 5);
  assert(recovered, 'monitor recovers to ACTIVE after the cooldown retry succeeds');
  assert(attempts >= 4, `worker was tried again after FAILED (attempts=${attempts})`);
  mon.stop();
  assert(mon.status().health === 'STOPPED', 'stop() still cancels recovery cleanly');
}

// ------------------------------------------------------------ 2. initiation reconnect
{
  console.log('\n2. Initiation stream retries continue past 12 failures');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realEventSource = (globalThis as any).EventSource;
  type Timer = { id: number; fn: () => void; delay: number; cleared: boolean };
  let nextId = 1;
  const timers: Timer[] = [];
  (globalThis as any).setTimeout = ((fn: () => void, delay: number) => {
    const t: Timer = { id: nextId++, fn, delay, cleared: false };
    timers.push(t);
    return t.id;
  }) as any;
  (globalThis as any).clearTimeout = ((id: number) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  }) as any;

  class FakeEventSource {
    static instances: FakeEventSource[] = [];
    listeners = new Map<string, Array<() => void>>();
    onerror: (() => void) | null = null;
    closed = false;
    constructor(public url: string) {
      FakeEventSource.instances.push(this);
    }
    addEventListener(type: string, cb: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    emit(type: string) {
      for (const cb of this.listeners.get(type) ?? []) cb();
    }
    close() {
      this.closed = true;
    }
  }
  (globalThis as any).EventSource = FakeEventSource;

  const nextTimer = (): Timer => {
    const t = timers.find((x) => !x.cleared)!;
    assert(!!t, 'a reconnect timer is scheduled');
    t.cleared = true;
    return t;
  };

  try {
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
      executeTask: async () => ({ success: true, summary: '' }),
      deliver: () => {},
      notify: () => {},
      ack: async () => {},
      streamUrl: '/api/initiation/stream',
    });
    client.start();

    let lastDelay = 0;
    for (let i = 0; i < 16; i++) {
      const current = FakeEventSource.instances[FakeEventSource.instances.length - 1];
      current.onerror?.();
      const timer = nextTimer();
      lastDelay = timer.delay;
      assert(timer.delay <= 60_000, `retry ${i + 1}: delay bounded (${timer.delay} ms)`);
      timer.fn(); // reconnect creates the next EventSource
    }
    assert(FakeEventSource.instances.length >= 17, 'still reconnecting after 16 failures (past old cap of 12)');
    const diag = client.getDiagnostics();
    assert(
      !diag.lastError || !diag.lastError.includes('could not be re-established'),
      'diagnostics does not claim the stream gave up permanently'
    );
    assert(lastDelay === 60_000, `backoff caps at 60s (got ${lastDelay} ms)`);

    // A successful connection resets the backoff.
    FakeEventSource.instances[FakeEventSource.instances.length - 1].emit('ready');
    assert(client.getDiagnostics().connected === true, 'connected after ready');
    FakeEventSource.instances[FakeEventSource.instances.length - 1].onerror?.();
    const afterReset = nextTimer();
    assert(afterReset.delay === 3000, `backoff reset after ready (got ${afterReset.delay} ms)`);
    client.stop();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    (globalThis as any).EventSource = realEventSource;
  }
}

// ------------------------------------------------------------ 3. quiet-hours deferral
{
  console.log('\n3. Quiet-hours deferral spans the whole quiet window');
  const night = new Date(2026, 2, 10, 23, 30, 0).getTime();
  const morning = new Date(2026, 2, 11, 7, 30, 0).getTime();
  const midday = new Date(2026, 2, 10, 12, 0, 0).getTime();
  assert(msUntilQuietHoursEnd(night, 23, 8) === 8.5 * 3600 * 1000, '23:30 -> 08:00 is 8.5 hours');
  assert(msUntilQuietHoursEnd(morning, 23, 8) === 0.5 * 3600 * 1000, '07:30 -> 08:00 is 0.5 hours');
  assert(msUntilQuietHoursEnd(midday, 23, 8) === 0, 'noon has no quiet-hours delay');

  const deferred: Array<{ id: string; delayMs: number }> = [];
  const acks: unknown[] = [];
  const client = new InitiationClient({
    getSettings: () => ({
      enabled: true,
      autoExecute: true,
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 8,
      respectUserActivity: false,
    }),
    isUserActive: () => false,
    isSpeaking: () => false,
    executeTask: async () => ({ success: true, summary: '' }),
    deliver: () => {},
    notify: () => {},
    ack: async (a) => {
      acks.push(a);
    },
    defer: async (id, delayMs) => {
      deferred.push({ id, delayMs });
      return true;
    },
    now: () => night,
  });
  const rec: InitiationRecord = {
    id: 'init_quiet_test',
    source: 'scheduler',
    kind: 'morning_briefing',
    action: 'suggest',
    title: 'Briefing',
    message: 'Morning briefing',
    createdAt: night,
    status: 'pending',
    attempts: 0,
  };
  await client.handleRecord(rec);
  assert(deferred.length === 1, 'quiet-hours record is deferred once');
  assert(deferred[0].delayMs >= 8.5 * 3600 * 1000, `deferral reaches past quiet-hours end (${Math.round(deferred[0].delayMs / 60000)} min)`);
  assert(acks.length === 0, 'deferred record is not acknowledged as skipped');
  client.stop();
}

// ------------------------------------------------------------ 4. wake-word auto-restart
{
  console.log('\n4. Wake-word works again after browser recognition auto-restart');
  class SessionRecognition {
    running = false;
    startCalls = 0;
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onstart: (() => void) | null = null;
    onresult: ((e: any) => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    onend: (() => void) | null = null;
    results: Array<{ isFinal: boolean; text: string }> = [];
    start() {
      if (this.running) throw new Error('already started');
      this.running = true;
      this.startCalls++;
      this.results = []; // each real SpeechRecognition session starts fresh at index 0
      this.onstart?.();
    }
    stop() {
      this.running = false;
      this.onend?.();
    }
    say(text: string) {
      this.results.push({ isFinal: true, text });
      const idx = this.results.length - 1;
      this.emit(idx);
    }
    emit(idx: number) {
      const results = this.results.map((r) => ({ isFinal: r.isFinal, 0: { transcript: r.text }, length: 1 }));
      this.onresult?.({ resultIndex: idx, results });
    }
    endSession() {
      this.running = false;
      this.onend?.();
    }
  }
  const rec = new SessionRecognition();
  setSpeechRecognitionFactoryForTests(() => rec);
  const now = { t: 10_000_000 };
  const mgr = new WakeWordManager({ now: () => now.t });
  const wakes: string[] = [];
  try {
    mgr.startListening((res) => wakes.push(res.fullTranscript), () => {}, () => {}, 'en');
    rec.say('Krisha');
    assert(wakes.length === 1, 'first wake word works');

    // Browser ends the recognition session on its own; manager restarts it.
    rec.endSession();
    await sleep(650);
    assert(rec.startCalls >= 2, 'recognition session restarted automatically');
    now.t += 10_000;
    rec.say('Krisha');
    assert(wakes.length === 2, 'wake word works again after auto-restart (fresh result index 0)');
  } finally {
    mgr.stopListening();
    setSpeechRecognitionFactoryForTests(null);
  }
}

console.log(`\nPersistence reliability tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
