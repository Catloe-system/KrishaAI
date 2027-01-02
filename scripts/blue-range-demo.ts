/**
 * scripts/blue-range-demo.ts - LIVE Blue Cell capability demo (Phase B1).
 *
 * The blue mirror of scripts/virtual-range.ts: run the REAL virtual-range
 * FTP target (vsftpd 2.3.4 with the real backdoor behavior), capture its
 * stdout into a log file (exactly how capture_process.py wraps a real
 * service), attach the Blue monitor (LocalTailSensor + seed range rules +
 * B0 engine + store), then EXPLOIT the backdoor by hand and watch blue
 * detect it live with cited evidence + MTTD.
 *
 * This proves the purple loop's first half end-to-end, on this machine,
 * with no mocks in the sensor path: the detection input is the target's
 * real stdout, tailed through the same tail contract the lab SSH sensor
 * uses (byte-offset cursors, complete lines, reported gaps).
 *
 * Run: npx tsx scripts/blue-range-demo.ts   (exit 0 = detected)
 */

import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

import {
  BlueEventHub,
  BlueEventStore,
  BlueMonitor,
  LocalTailSensor,
  loadRulesFile,
  resolveBlueRoot,
} from '../src/agent/blueteam';

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-blue-demo-'));
const LOG_FILE = path.join(WORK, 'vsftpd.log');
const TARGETS = path.resolve('scripts/virtual-range-targets/ftp_target.py');

async function main(): Promise<void> {
  console.log('Krisha - BLUE CELL live capability demo (virtual range)');
  console.log('========================================================');
  console.log(`work dir: ${WORK}`);
  console.log(`log file: ${LOG_FILE}\n`);

  // 1. Start the real target with stdout -> log file (the tap).
  fs.writeFileSync(LOG_FILE, '', 'utf8');
  let child: ChildProcess;
  try {
    child = spawn('python3', [TARGETS], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    console.log(`cannot start python3: ${(error as Error).message}`);
    process.exit(2);
  }
  child.stdout!.on('data', (chunk: Buffer) => fs.appendFileSync(LOG_FILE, chunk.toString('utf8')));
  child.stderr!.on('data', (chunk: Buffer) => fs.appendFileSync(LOG_FILE, `[stderr] ${chunk.toString('utf8')}`));
  const targetDied = new Promise<void>((resolve) => child.on('exit', () => resolve()));

  // 2. Attach blue: sensor over the tapped log + seed range rules.
  const blueRoot = resolveBlueRoot(path.join(WORK, 'redteam'), 'live-demo');
  const store = new BlueEventStore({ root: blueRoot, retentionMs: 0, maxEvents: 100_000 });
  const hub = new BlueEventHub();
  const rules = loadRulesFile('src/agent/blueteam/rules/seed/range-rules.jsonl');
  const sensor = new LocalTailSensor({ id: 'local:vsftpd.log', path: LOG_FILE, target: 'range-host' });
  const monitor = new BlueMonitor({
    label: 'live-demo', root: blueRoot, rules, sensors: [sensor], store, hub, intervalMs: 400,
  });
  monitor.start();

  // 3. Exploit: the real CVE behavior - USER with a smiley arms :6200.
  // Wait for the target to actually listen first (no startup race).
  const listenAt = Date.now();
  for (;;) {
    const up = await new Promise<boolean>((resolve) => {
      const probe = net.connect(2121, '127.0.0.1', () => { probe.destroy(); resolve(true); });
      probe.on('error', () => resolve(false));
    });
    if (up) break;
    if (Date.now() - listenAt > 8000) {
      console.log('target never came up on :2121 - aborting demo');
      monitor.stop();
      child.kill('SIGKILL');
      process.exit(2);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const exploitAt = Date.now();
  await new Promise<void>((resolve) => {
    const sock = net.connect(2121, '127.0.0.1', () => {
      sock.write('USER root:)\r\n');
      setTimeout(() => { sock.destroy(); resolve(); }, 700);
    });
    sock.on('error', (err) => { console.log(`exploit socket error: ${err.message}`); resolve(); });
  });

  // 4. Wait for blue to detect (poll loop, up to 15 s).
  const deadline = Date.now() + 15_000;
  let incident = null as null | { id: string; ruleId: string | null; eventSeqs: number[]; openedAt: number; level: string; summary: string };
  while (Date.now() < deadline) {
    incident = monitor.incidentStore().list().find((i) => i.ruleId === 'range-vsftpd-backdoor-arm') ?? null;
    if (incident) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  monitor.stop();
  child.kill('SIGKILL');

  if (!incident) {
    console.log('\nDEMO FAILED - blue did not detect the backdoor arm within 15 s.');
    console.log(`events seen: ${store.stats().count}`);
    for (const e of store.list({ limit: 20 }).events) console.log(`  [${e.seq}] ${e.raw.slice(0, 120)}`);
    process.exit(1);
  }

  const mttdMs = incident.openedAt - exploitAt;
  const armEvent = store.get(incident.eventSeqs[incident.eventSeqs.length - 1]);
  console.log('\n---------------- BLUE CELL DETECTED ----------------');
  console.log(`incident:   ${incident.id} (${incident.level})`);
  console.log(`rule:       ${incident.ruleId}`);
  console.log(`evidence:   event seq ${incident.eventSeqs.join(', ')}`);
  console.log(`raw line:   ${armEvent?.raw?.slice(0, 120) ?? '(n/a)'}`);
  console.log(`MTTD:       ${mttdMs} ms (exploit -> detection)`);
  console.log(`events:     ${store.stats().count} tailed from the real target stdout`);
  console.log('-----------------------------------------------------');
  console.log('\nPurple loop first half: PROVEN. The attack was observed, cited,');
  console.log('and timestamped - coverage verdicts on red findings arrive in B3.\n');
  process.exit(0);
}

void main();
