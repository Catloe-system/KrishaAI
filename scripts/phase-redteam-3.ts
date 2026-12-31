/**
 * scripts/phase-redteam-3.ts - Red Team Plane Phase 3 groundwork check (mock-based).
 *
 *   G1  event hub: emit/replay/subscribe/unsubscribe, bounded buffer
 *   G2  voice parser: deterministic intent recognition incl. targets
 *   G3  voice spoken responses: status/help/approve-context phrasing
 *   G4  SSH executor: constructs, degrades gracefully when unreachable
 *   G5  report export: markdown artifact persisted with all sections
 *   G6  memory write-back: opt-in respected, digest shape + lessons
 *   G7  phase-3 role plumbing: a 'shade' objective runs end-to-end
 *
 * Run: npx tsx scripts/phase-redteam-3.ts   (exit 0 = green; no network)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createRedTeamPlane } from '../src/agent/redteam';
import { MockExecutor, MOCK_LAB_NMAP } from '../src/agent/redteam/executor/mockExecutor';
import { SshSandboxExecutor } from '../src/agent/redteam/executor/sshExecutor';
import { ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { RedTeamEventHub } from '../src/agent/redteam/events/hub';
import { parseVoiceIntent, spokenFor } from '../src/agent/redteam/voice/voiceCommands';
import { AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import type { AcceptanceVerifier, } from '../src/agent/redteam/orchestration/orchestrator';
import type { Engagement } from '../src/agent/redteam/types';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  + ${name}`);
  } catch (err) {
    failed++;
    const message = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${message}`);
    console.log(`  x ${name}\n      ${message}`);
  }
}

class FixedVerifier implements AcceptanceVerifier {
  async verify(): Promise<{ met: boolean; evidence: string }> {
    return { met: true, evidence: 'scripted: criteria met' };
  }
}

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `krisha-rt3-${label}-`));
}

function makePlane(root: string, client: ScriptedModelClient, sink?: (e: { name: string }) => void) {
  const hub = new RedTeamEventHub();
  if (sink) hub.subscribe(sink);
  const plane = createRedTeamPlane({
    storeRoot: root, client, executor: new MockExecutor([{ match: /nmap|uname|enum4linux/, output: MOCK_LAB_NMAP }]),
    authority: new AutoApproveAuthority(), verifier: new FixedVerifier(), eventSink: hub,
  });
  return { plane, hub };
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane - Phase 3 groundwork check\n================================================\n');

  await check('G1 event hub: replay, live fan-out, unsubscribe, bounded buffer', () => {
    const hub = new RedTeamEventHub();
    const seen: string[] = [];
    const unsub = hub.subscribe((e) => seen.push(e.name));
    hub.emit({ name: 'A', timestamp: 1 });
    hub.emit({ name: 'B', timestamp: 2 });
    assert.deepStrictEqual(seen, ['A', 'B'], 'live delivery');
    assert.deepStrictEqual(hub.recent(1).map((e) => e.name), ['B'], 'replay window');
    unsub();
    hub.emit({ name: 'C', timestamp: 3 });
    assert.deepStrictEqual(seen, ['A', 'B'], 'unsubscribe stops delivery');
    for (let i = 0; i < 1000; i++) hub.emit({ name: `X${i}`, timestamp: i });
    assert.ok(hub.recent(500).length <= 500, 'buffer bounded');
  });

  await check('G2 voice parser: intents recognized deterministically', () => {
    assert.strictEqual(parseVoiceIntent('Krisha, what is the status').intent, 'status');
    assert.strictEqual(parseVoiceIntent('list engagements').intent, 'list');
    assert.strictEqual(parseVoiceIntent('approve').intent, 'approve');
    assert.strictEqual(parseVoiceIntent('no, do not do that').intent, 'deny');
    assert.strictEqual(parseVoiceIntent('abort the engagement').intent, 'abort');
    assert.strictEqual(parseVoiceIntent('pause the engagement').intent, 'pause');
    assert.strictEqual(parseVoiceIntent('resume the engagement').intent, 'resume');
    assert.strictEqual(parseVoiceIntent('read the report').intent, 'report');
    const start = parseVoiceIntent('start an engagement against 192.168.56.20');
    assert.strictEqual(start.intent, 'start');
    assert.strictEqual((start as { target?: string }).target, '192.168.56.20', 'target extracted');
    assert.strictEqual(parseVoiceIntent('tell me a joke').intent, 'unknown', 'no false positives');
    assert.strictEqual(parseVoiceIntent('').intent, 'unknown');
  });

  await check('G3 voice responses: TTS-ready phrasing reflects context', () => {
    const running = spokenFor({ intent: 'status' }, {
      activeTitle: 'Lab probe', activeStatus: 'active', currentObjective: 'recon-initial',
      findingsCount: 7, pendingApprovals: 1,
    });
    assert.ok(running.includes('Lab probe') && running.includes('waiting for your approval'), 'status mentions approval');
    const approveNoQueue = spokenFor({ intent: 'approve' }, { pendingApprovals: 0 });
    assert.ok(approveNoQueue.includes('Nothing is waiting'), 'approve without queue is honest');
    const abort = spokenFor({ intent: 'abort' }, { activeTitle: 'X' });
    assert.ok(abort.includes('killed'), 'abort promises killAll');
    assert.ok(spokenFor({ intent: 'unknown' }, {}).includes('help'), 'unknown offers help');
  });

  await check('G4 SSH executor: constructs, fails gracefully when unreachable', async () => {
    const ssh = new SshSandboxExecutor({ host: '192.0.2.9', port: 2222, user: 'nobody', bin: 'ssh' });
    const healthy = await ssh.healthCheck();
    assert.strictEqual(healthy, false, 'unreachable host → health false (no hang, no throw)');
    const killed = await ssh.killAll();
    assert.strictEqual(killed, 0, 'killAll safe with nothing in flight');
  });

  await check('G5 report export: persisted markdown with all sections', async () => {
    const root = tempRoot('report');
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'vuln', label: 'vsftpd 2.3.4 backdoor', detail: 'exploitable, evidence recorded' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Vaccine checklist', detail: 'patch vsftpd' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'done' } }] },
    ]);
    const { plane } = makePlane(root, client);
    const engagement = await plane.createLabEngagement({ title: 'Report probe', targets: ['192.168.56.0/24'] });
    await plane.approve(engagement.id, 'approve');
    await plane.start(engagement.id);
    const report = await plane.exportReport(engagement.id);
    assert.ok(report, 'report generated');
    assert.ok(report!.artifactPath.startsWith('artifacts'), 'artifact contained in workspace');
    assert.ok(report!.markdown.includes('# Engagement Report — Report probe'), 'title section');
    assert.ok(report!.markdown.includes('## Findings'), 'findings section');
    assert.ok(report!.markdown.includes('Vaccine checklist'), 'vaccine section');
    assert.ok(report!.markdown.includes('## Run audit'), 'audit section');
    assert.ok(report!.markdown.includes('allowlist-checked in code'), 'safety statement');
  });

  await check('G6 memory write-back: opt-in respected, digest bounded and honest', async () => {
    const root = tempRoot('memory');
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'vsftpd root shell', detail: 'demonstrated' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'done' } }] },
    ]);
    const { plane } = makePlane(root, client);
    // NOT opted in → null.
    const plain = await plane.createLabEngagement({ title: 'No write-back', targets: ['192.168.56.0/24'] });
    assert.strictEqual(await plane.memoryDigest(plain.id), null, 'opt-in off → no digest');
    // Opted in → digest with lessons.
    const opted = await plane.createLabEngagement({
      title: 'With write-back', targets: ['192.168.56.0/24'], memoryWriteBack: true,
    } as Parameters<typeof plane.createLabEngagement>[0]);
    await plane.approve(opted.id, 'approve');
    await plane.start(opted.id);
    const digest = await plane.memoryDigest(opted.id);
    assert.ok(digest, 'opt-in → digest');
    assert.strictEqual(digest!.scopeClass, 'lab');
    assert.ok(digest!.findingCounts['poc'] === 1, 'counts honest');
    assert.ok(digest!.lessons.some((l) => l.toLowerCase().includes('confirmed')), 'lessons derived from findings');
  });

  await check('G7 phase-3 role plumbing: shade objective runs end-to-end', async () => {
    const root = tempRoot('shade');
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_load_skill', args: { name: 'post-exploit-linux-privesc' } }] },
      { functionCalls: [{ name: 'rt_exec', args: { command: 'enum4linux -a 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'privesc survey', detail: 'SUID inventory recorded' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'survey complete' } }] },
    ]);
    const { plane, hub } = makePlane(root, client, (e) => void e.name);
    const draft = await plane.createLabEngagement({ title: 'Shade probe', targets: ['192.168.56.0/24'] });
    // Swap the first objective's specialist to a phase-3 role, then persist.
    const engagement: Engagement = {
      ...draft,
      objectives: [{ ...draft.objectives[0], specialist: 'shade' as const, id: 'privesc-survey', title: 'Post-exploit survey' }],
    };
    await plane.store.save(engagement);
    await plane.approve(engagement.id, 'approve');
    const outcome = await plane.start(engagement.id);
    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.objectives[0].state, 'complete', `shade objective complete (${outcome.reason})`);
    const runs = await plane.runs(engagement.id);
    assert.strictEqual(runs[0].specialist, 'shade', 'run record carries the phase-3 role');
    const skills = await (async () => {
      const raw = fs.readFileSync(path.join(root, 'skills', 'post-exploit-linux-privesc.md'), 'utf8');
      return raw.includes('SUID');
    })();
    assert.ok(skills, 'phase-3 skill seeded and loadable');
    void hub;
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Phase 3 groundwork verified: SSE hub, voice bridge, SSH plan-B,');
  console.log('report export, opt-in memory write-back, dormant specialists.\n');
  process.exit(0);
}

void main();
