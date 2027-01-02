/**
 * scripts/phase-blue-1.check.ts - Blue Team Plane, Phase B1: senses.
 *
 *   B1.1  tail contract (local): incremental lines, partial line held until
 *         completed, cursor advances only over PROCESSED bytes
 *   B1.2  truncation reported (gap), re-read from 0
 *   B1.3  replacement reported (gap, file identity change) - POSIX guard
 *   B1.4  oversized line reported and skipped (per-line cap)
 *   B1.5  invalid UTF-8 reported, line still delivered (replacement chars)
 *   B1.6  monitor end-to-end: seed burst rule fires an incident with cited
 *         seqs; hub fan-out (event/fire/gap); monitor RESTART resumes from
 *         persisted cursors with zero duplicate events
 *   B1.7  missing source -> source_missing gap, monitor keeps running
 *   B1.8  ssh sensor: fake-runner stat/read parsing, identity-change gap,
 *         non-lab host REFUSED at construction (allowlist, in code)
 *   B1.9  router: /api/blue status + events + incidents + SSE stream over
 *         a real express listener
 *   B1.10 wall: state + incidents live under the blue root, outside the
 *         engagements tree
 *
 * Run: npx tsx scripts/phase-blue-1.check.ts   (exit 0 = green)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  BlueEventHub,
  BlueEventStore,
  BlueIncidentStore,
  BlueMonitor,
  LocalTailSensor,
  SshTailSensor,
  loadRulesFile,
  resolveBlueRoot,
  type BlueRule,
} from '../src/agent/blueteam';
import { createBlueTeamRouter, stopBlueMonitor } from '../src/server/blueTeamRouter';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    failures.push(`${name}: ${(error as Error).message}`);
    console.log(`  FAIL ${name}: ${(error as Error).message}`);
  }
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-blue-1-'));
}

async function main(): Promise<void> {
  console.log('\nBlue Team Plane - Phase B1 (senses: tail sensors + monitor)\n');
  const root = tmpDir();
  const rules = loadRulesFile('src/agent/blueteam/rules/seed/range-rules.jsonl');
  const burstRule: BlueRule | undefined = rules.find((r) => r.id === 'range-ssh-auth-failure-burst');
  assert.ok(burstRule, 'seed burst rule present');

  // ---------------------------------------------------------------- B1.1
  await test('B1.1 local tail: incremental writes, partial line held, exact cursor', async () => {
    const file = path.join(root, 'auth.log');
    fs.writeFileSync(file, 'sshd: line one\nsshd: partial-no-newline', 'utf8');
    const sensor = new LocalTailSensor({ id: 'local:auth.log', path: file, target: '192.168.56.10' });

    let r = await sensor.poll();
    assert.deepStrictEqual(r.lines.map((l) => l.raw), ['sshd: line one'], 'complete line only');
    assert.strictEqual(r.cursor?.offset, Buffer.byteLength('sshd: line one\n'), 'cursor at line end');

    r = await sensor.poll();
    assert.strictEqual(r.lines.length, 0, 'partial line is NOT emitted');
    assert.strictEqual(r.cursor?.offset, Buffer.byteLength('sshd: line one\n'), 'cursor unmoved');

    fs.appendFileSync(file, ' (completed)\nsshd: line two\n');
    r = await sensor.poll();
    assert.deepStrictEqual(r.lines.map((l) => l.raw), ['sshd: partial-no-newline (completed)', 'sshd: line two']);
    assert.strictEqual(r.gaps.length, 0);
    assert.strictEqual(r.cursor?.offset, fs.statSync(file).size, 'cursor at EOF');

    r = await sensor.poll();
    assert.strictEqual(r.lines.length, 0, 'quiet file -> nothing');
  });

  // ---------------------------------------------------------------- B1.2
  await test('B1.2 truncation -> reported gap, re-read from 0', async () => {
    const file = path.join(root, 'trunc.log');
    fs.writeFileSync(file, 'aaa\nbbb\n', 'utf8');
    const sensor = new LocalTailSensor({ id: 'local:trunc.log', path: file, target: 't' });
    await sensor.poll();
    // Copytruncate-style rotation: file shrinks BELOW the cursor (a
    // same-inode rewrite at >= cursor size is undetectable by any size-only
    // contract - documented limitation, same honesty as AutoBot's reader).
    fs.writeFileSync(file, 'small\n', 'utf8');
    const r = await sensor.poll();
    assert.ok(r.gaps.some((g) => g.kind === 'source_truncated'), `gaps: ${JSON.stringify(r.gaps)}`);
    assert.deepStrictEqual(r.lines.map((l) => l.raw), ['small'], 're-read after truncation');
    assert.strictEqual(r.cursor?.offset, Buffer.byteLength('small\n'));
  });

  // ---------------------------------------------------------------- B1.3
  await test('B1.3 replacement -> reported gap, re-read from 0', async () => {
    if (process.platform === 'win32') {
      console.log('       (skipped on win32: dev/inode replacement detection is best-effort there - documented)');
      return;
    }
    const file = path.join(root, 'repl.log');
    fs.writeFileSync(file, 'old generation\n', 'utf8');
    const sensor = new LocalTailSensor({ id: 'local:repl.log', path: file, target: 't' });
    await sensor.poll();
    const before = sensor.core.getCursor()!.fileId;
    // Replace the file (rename over -> new inode on POSIX).
    const fresh = path.join(root, 'repl.log.new');
    fs.writeFileSync(fresh, 'new generation\n', 'utf8');
    fs.renameSync(fresh, file);
    const r = await sensor.poll();
    assert.ok(r.gaps.some((g) => g.kind === 'source_replaced'), `gaps: ${JSON.stringify(r.gaps)}`);
    assert.notStrictEqual(sensor.core.getCursor()!.fileId, before, 'identity updated');
    assert.deepStrictEqual(r.lines.map((l) => l.raw), ['new generation']);
  });

  // ---------------------------------------------------------------- B1.4
  await test('B1.4 oversized line -> reported gap, skipped, later lines kept', async () => {
    const file = path.join(root, 'huge.log');
    fs.writeFileSync(file, `x`.repeat(200) + '\n', 'utf8');
    const sensor = new LocalTailSensor({ id: 'local:huge.log', path: file, target: 't', maxLineBytes: 64 });
    const r = await sensor.poll();
    assert.ok(r.gaps.some((g) => g.kind === 'oversized_line'), `gaps: ${JSON.stringify(r.gaps)}`);
    assert.deepStrictEqual(r.lines, [], 'oversized line skipped');
    fs.appendFileSync(file, 'after-huge\n');
    const r2 = await sensor.poll();
    assert.deepStrictEqual(r2.lines.map((l) => l.raw), ['after-huge'], 'tail continues honestly');
  });

  // ---------------------------------------------------------------- B1.5
  await test('B1.5 invalid UTF-8 -> reported gap, line still delivered', async () => {
    const file = path.join(root, 'bin.log');
    fs.writeFileSync(file, Buffer.from([0xff, 0xfe]) + Buffer.from('contaminated but visible\n', 'utf8'));
    const sensor = new LocalTailSensor({ id: 'local:bin.log', path: file, target: 't' });
    const r = await sensor.poll();
    assert.ok(r.gaps.some((g) => g.kind === 'invalid_encoding'), `gaps: ${JSON.stringify(r.gaps)}`);
    assert.strictEqual(r.lines.length, 1, 'line delivered with replacement chars');
    assert.ok(r.lines[0].raw.includes('contaminated but visible'));
  });

  // ---------------------------------------------------------------- B1.6
  await test('B1.6 monitor end-to-end: burst fires incident; restart resumes without dupes', async () => {
    const blueRoot = resolveBlueRoot(path.join(root, 'redteam'), 'check-b1');
    const store = new BlueEventStore({ root: blueRoot, retentionMs: 0, maxEvents: 100_000 });
    const hub = new BlueEventHub();
    const seen: string[] = [];
    hub.subscribe((e) => seen.push(e.type));

    const file = path.join(root, 'monitor-auth.log');
    fs.writeFileSync(file, 'noise\n', 'utf8');
    const sensor = new LocalTailSensor({ id: 'local:monitor-auth.log', path: file, target: '192.168.56.10' });

    const monitor = new BlueMonitor({
      label: 'check-b1', root: blueRoot, rules: [burstRule!], sensors: [sensor], store, hub, intervalMs: 60_000,
    });
    monitor.start();
    assert.ok(monitor.isRunning());

    // 4 failures (below the burst threshold of 5)...
    fs.appendFileSync(file, ['Failed password for root', 'Failed password for root', 'Failed password for admin', 'Failed password for root'].map((l) => l + '\n').join(''));
    let summary = await monitor.pollOnce();
    assert.strictEqual(summary.incidents, 0, 'no fire below threshold');
    // ...5th for root crosses the line (admin only has 1).
    fs.appendFileSync(file, 'Failed password for root\n');
    summary = await monitor.pollOnce();
    assert.strictEqual(summary.incidents, 1, 'burst fires');
    const incidents = monitor.incidentStore().list();
    assert.strictEqual(incidents.length, 1);
    assert.strictEqual(incidents[0].ruleId, 'range-ssh-auth-failure-burst');
    assert.strictEqual(incidents[0].eventSeqs.length, 5, 'five cited seqs');
    assert.deepStrictEqual(incidents[0].eventSeqs, [...incidents[0].eventSeqs].sort((a, b) => a - b), 'ascending citations');
    assert.ok(seen.includes('fire') && seen.includes('event'), `hub saw: ${[...new Set(seen)].join(',')}`);

    const status = monitor.status();
    assert.strictEqual(status.rules, 1);
    assert.ok(status.sensors[0].healthy);
    assert.strictEqual(status.sensors[0].eventsEmitted, 6, 'noise + 4 failures + 5th (admin line counted too)');
    monitor.stop();

    // RESTART: fresh monitor instance over the same blue root.
    const store2 = new BlueEventStore({ root: blueRoot, retentionMs: 0, maxEvents: 100_000 });
    const hub2 = new BlueEventHub();
    const sensor2 = new LocalTailSensor({ id: 'local:monitor-auth.log', path: file, target: '192.168.56.10' });
    const monitor2 = new BlueMonitor({
      label: 'check-b1', root: blueRoot, rules: [burstRule!], sensors: [sensor2], store: store2, hub: hub2, intervalMs: 60_000,
    });
    const beforeCount = store2.stats().count;
    assert.ok(beforeCount >= 6, `state restored: ${beforeCount} events`);
    // Nothing new on disk -> a poll emits NOTHING (cursor resumed, no dupes).
    const quiet = await monitor2.pollOnce();
    assert.strictEqual(quiet.events, 0, 'no duplicate events after restart');
    assert.strictEqual(monitor2.incidentStore().count(), 1, 'incidents survive restart');

    // New line AFTER restart is picked up from the right offset.
    fs.appendFileSync(file, 'post-restart line\n');
    const after = await monitor2.pollOnce();
    assert.strictEqual(after.events, 1, 'exactly the new line');
    const page = store2.list({ afterSeq: beforeCount, limit: 10 });
    assert.deepStrictEqual(page.events.map((e) => e.raw), ['post-restart line']);
    monitor2.stop();
  });

  // ---------------------------------------------------------------- B1.7
  await test('B1.7 missing source -> gap, monitor keeps running, recovers on return', async () => {
    const file = path.join(root, 'vanish.log');
    fs.writeFileSync(file, 'here\n', 'utf8');
    const sensor = new LocalTailSensor({ id: 'local:vanish.log', path: file, target: 't' });
    const store = new BlueEventStore({ root: path.join(root, 'v'), retentionMs: 0, maxEvents: 1000 });
    const hub = new BlueEventHub();
    const gaps: string[] = [];
    hub.subscribe((e) => { if (e.type === 'gap') gaps.push(e.detail); });
    const monitor = new BlueMonitor({
      label: 'v', root: path.join(root, 'v'), rules: [], sensors: [sensor], store, hub, intervalMs: 60_000,
    });
    await monitor.pollOnce();
    fs.unlinkSync(file);
    let s = await monitor.pollOnce();
    assert.ok(gaps.some((g) => g.includes('source_missing')), `gaps: ${gaps.join(' | ')}`);
    assert.strictEqual(s.events, 1, 'gap is also an audit event');
    fs.writeFileSync(file, 'back\n', 'utf8');
    s = await monitor.pollOnce();
    assert.strictEqual(s.incidents, 0);
    assert.strictEqual(monitor.status().sensors[0].healthy, true, 'recovered');
    monitor.stop();
  });

  // ---------------------------------------------------------------- B1.8
  await test('B1.8 ssh sensor: fake runner parses stat/read; identity change -> gap; non-lab host refused', async () => {
    assert.throws(
      () => new SshTailSensor({ id: 's', host: '8.8.8.8', path: '/var/log/x.log' }),
      /refuses non-lab host/,
      'allowlist enforced in code',
    );
    assert.throws(
      () => new SshTailSensor({ id: 's', host: '192.168.56.30', path: '/var/log/x.log', allowlistTargets: ['10.0.0.0/8'] }),
      /refuses non-lab host/,
      'custom scope honored',
    );

    let generation = 0;
    let contents = 'first\nsecond\n';
    const runner = async (command: string) => {
      if (command.startsWith('stat -c')) {
        return { code: 0, stdout: Buffer.from(generation === 0 ? '64768:4242:14\n' : '64768:9999:14\n') };
      }
      if (command.startsWith('tail -c')) {
        const m = /tail -c \+(\d+)/.exec(command);
        const start = m ? Number(m[1]) - 1 : 0;
        return { code: 0, stdout: Buffer.from(contents.slice(start)) };
      }
      return { code: 1, stdout: Buffer.from(''), error: 'unexpected command' };
    };
    const sensor = new SshTailSensor({
      id: 'ssh:auth.log', host: '192.168.56.30', path: '/var/log/auth.log', runner,
    });
    let r = await sensor.poll();
    assert.deepStrictEqual(r.lines.map((l) => l.raw), ['first', 'second']);
    assert.ok(r.cursor!.fileId.includes('4242'));

    // "Replacement" on the remote: new inode reported by stat.
    generation = 1;
    contents = 'replaced\n';
    r = await sensor.poll();
    assert.ok(r.gaps.some((g) => g.kind === 'source_replaced'), `gaps: ${JSON.stringify(r.gaps)}`);
    assert.deepStrictEqual(r.lines.map((l) => l.raw), ['replaced']);
  });

  // ---------------------------------------------------------------- B1.9
  await test('B1.9 router: status, events, incidents, SSE stream', async () => {
    process.env.BLUE_LABEL = 'router-check';
    const prevLogDir = process.env.BLUE_LOG_DIR;
    const logDir = path.join(root, 'routelogs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'app.log'), 'warmup\n', 'utf8');
    process.env.BLUE_LOG_DIR = logDir;

    const { default: express } = await import('express');
    const app = express();
    app.use('/api/blue', createBlueTeamRouter());
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/api/blue`;

    try {
      const status = await (await fetch(`${base}/status`)).json() as { ok: boolean; sensorsConfigured: number; status: { label: string; running: boolean; rules: number } };
      assert.ok(status.ok && status.sensorsConfigured === 1, `one sensor auto-configured (${status.sensorsConfigured})`);
      assert.strictEqual(status.status.label, 'router-check');
      assert.ok(status.status.running && status.status.rules > 0);

      // Generate a detectable line, poll, then read it over HTTP.
      fs.appendFileSync(path.join(logDir, 'app.log'), 'Failed password for root from 9.9.9.9\n');
      // (monitor polls every 5s; force a manual kick via a fresh event read loop)
      await new Promise((r) => setTimeout(r, 5600));
      const events = await (await fetch(`${base}/events?limit=10`)).json() as { events: { raw: string }[] };
      assert.ok(events.events.some((e) => e.raw.includes('Failed password')), 'event readable over HTTP');

      const sseChunks: string[] = [];
      await new Promise<void>((resolve) => {
        fetch(`${base}/stream`).then(async (res) => {
          const reader = res.body!.getReader();
          const { value } = await reader.read();
          sseChunks.push(Buffer.from(value).toString('utf8'));
          reader.cancel().catch(() => {});
          resolve();
        }).catch(resolve);
      });
      assert.ok(sseChunks.join('').startsWith('retry:'), 'SSE stream opens with retry hint');
    } finally {
      server.close();
      stopBlueMonitor();
      if (prevLogDir === undefined) delete process.env.BLUE_LOG_DIR; else process.env.BLUE_LOG_DIR = prevLogDir;
      delete process.env.BLUE_LABEL;
    }
  });

  // ---------------------------------------------------------------- B1.10
  await test('B1.10 wall: monitor state + incidents live under blue root, outside engagements', async () => {
    const blueRoot = resolveBlueRoot(path.join(root, 'redteam2'), 'wall-b1');
    const store = new BlueIncidentStore({ root: blueRoot, label: 'wall-b1' });
    store.open({ ruleId: 'r', eventSeqs: [1], level: 'high', summary: 'x' });
    assert.ok(fs.existsSync(path.join(blueRoot, 'incidents.json')));
    assert.ok(!blueRoot.includes(`${path.sep}engagements${path.sep}`), 'outside engagement workspaces');
    assert.throws(
      () => store.open({ ruleId: 'r', eventSeqs: [], level: 'high', summary: 'no citation' }),
      /requires cited event seqs/,
      'no citation, no incident - by contract',
    );
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Phase B1 verified: tail contract (complete lines, byte cursors,');
  console.log('reported gaps) over local + ssh transports, always-on monitor with');
  console.log('persisted cursors (restart resumes, no dupes), immediate incidents');
  console.log('with mandatory citations, hub fan-out, read-only /api/blue surface.\n');
  process.exit(0);
}

void main();
