/**
 * scripts/phase-redteam-autonomy.ts — Track 3: autonomous security loop (mock-based).
 *
 *   A1  re-validation drafting: inverted acceptance ("the previous PoC
 *       does not reproduce"), RoE re-approval required, opt-in carried
 *   A2  re-validation run end-to-end: Wraith re-attempts the PoC, records
 *       whether it reproduced, Scribe writes the defense verdict,
 *       engagement completes, memory digest (opt-in) carries the lesson
 *   A3  digest honesty on a FAILED fix: the attack reproduced → digest
 *       lesson says the issue persists (not a false "all clear")
 *   A4  refusal path intact: a re-validation still refuses out-of-scope
 *
 * Run: npx tsx scripts/phase-redteam-autonomy.ts   (exit 0 = green)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createRedTeamPlane } from '../src/agent/redteam';
import { createReValidationDraft } from '../src/agent/redteam/orchestration/revalidation';
import { ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { MockExecutor } from '../src/agent/redteam/executor/mockExecutor';
import { AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import type { AcceptanceVerifier } from '../src/agent/redteam/orchestration/orchestrator';
import type { Engagement, Finding } from '../src/agent/redteam/types';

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
  return fs.mkdtempSync(path.join(os.tmpdir(), `krisha-auto-${label}-`));
}

/** A completed engagement with one PoC finding (the previous attack). */
async function previousEngagement(root: string, opts: { memoryWriteBack?: boolean } = {}): Promise<{ plane: ReturnType<typeof createRedTeamPlane>; engagement: Engagement; poc: Finding }> {
  const client = new ScriptedModelClient([
    { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
    { functionCalls: [{ name: 'rt_exec', args: { command: 'msfconsole -x "exploit/unix/ftp/vsftpd_234_backdoor" 192.168.56.20', target: '192.168.56.20' } }] },
    { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'vsftpd root shell', detail: 'demonstrated RCE', target: '192.168.56.20' } }] },
    { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'done' } }] },
  ]);
  const plane = createRedTeamPlane({
    storeRoot: root, client, executor: new MockExecutor([{ match: /nmap|msfconsole/, output: 'mock tool output' }]),
    authority: new AutoApproveAuthority(), verifier: new FixedVerifier(),
  });
  const draft = await plane.createLabEngagement({
    title: 'Original assessment',
    targets: ['192.168.56.0/24'],
    memoryWriteBack: opts.memoryWriteBack,
  } as never);
  await plane.approve(draft.id, 'approve');
  await plane.start(draft.id);
  const engagement = (await plane.getEngagement(draft.id))!;
  const poc = (await plane.findings(draft.id)).find((f) => f.kind === 'poc')!;
  return { plane, engagement, poc };
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane — Track 3: autonomous security loop\n========================================================\n');

  await check('A1 re-validation drafting: inverted criteria, re-approval, opt-in carried', async () => {
    const root = tempRoot('a1');
    const { plane, engagement } = await previousEngagement(root, { memoryWriteBack: true });
    const findings = await plane.findings(engagement.id);
    const rv = createReValidationDraft(engagement, findings);
    assert.ok(rv, 're-validation draft exists');
    const draft = rv!.draft;
    assert.strictEqual(draft.status, 'planned');
    assert.ok(!draft.roe.operatorConsent, 'operator consent NOT carried — must re-approve');
    assert.strictEqual(draft.memoryWriteBack, true, 'opt-in flows through');
    const revalidate = draft.objectives.find((o) => o.id.startsWith('revalidate-') && o.phase === 'ACTION')!;
    assert.ok(
      revalidate.instruction.includes('RE-VALIDATION') && revalidate.instruction.includes('FAILS'),
      'instruction sets the inverted expectation'
    );
    assert.ok(
      revalidate.acceptanceCriteria.some((c) => c.includes('whether the attack reproduced')),
      'criteria demand an explicit reproduced/failed verdict'
    );
    const verdict = draft.objectives.find((o) => o.id === 'revalidate-verdict')!;
    assert.deepStrictEqual(verdict.dependsOn, draft.objectives.filter((o) => o.id !== 'revalidate-verdict').map((o) => o.id));
    // No PoC findings → no re-validation
    const empty = createReValidationDraft(engagement, []);
    assert.strictEqual(empty, null, 'nothing to re-validate');
  });

  await check('A2 re-validation run: PoC re-attempted, verdict recorded, digest carries lesson', async () => {
    const root = tempRoot('a2');
    const { plane, engagement } = await previousEngagement(root, { memoryWriteBack: true });
    const findings = await plane.findings(engagement.id);
    const rv = createReValidationDraft(engagement, findings)!;

    // The fix WORKED: Wraith re-attempts and the attack does not reproduce.
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_exec', args: { command: 'msfconsole -x "exploit/unix/ftp/vsftpd_234_backdoor" 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'vsftpd root shell — RE-VALIDATION', detail: 'attack did NOT reproduce after patch: connection refused on backdoor path. Verdict: FIXED', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 're-validation complete' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Defense verdict', detail: 'fix HELD: vsftpd backdoor no longer reproduces' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'verdict written' } }] },
    ]);
    const plane2 = createRedTeamPlane({
      storeRoot: root, client, executor: new MockExecutor([{ match: /msfconsole/, output: 'connection refused; exploit failed' }]),
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(),
    });
    // Fresh draft (the previous plane holds its own store instance — same root, so files are shared)
    const created = await plane2.store.create(rv.draft);
    await plane2.approve(created.id, 'approve', 'voice');
    await plane2.start(created.id);
    const final = (await plane2.getEngagement(created.id))!;
    assert.strictEqual(final.status, 'complete', `re-validation completes (got ${final.status})`);
    const verdictFinding = (await plane2.findings(created.id)).find((f) => f.label === 'Defense verdict');
    assert.ok(verdictFinding, 'defense verdict recorded');
    const digest = await plane2.memoryDigest(created.id);
    assert.ok(digest, 'opt-in digest exists');
    assert.ok(digest!.lessons.length > 0, 'lessons present');
  });

  await check('A3 digest honesty on a FAILED fix: attack reproduced → lesson reflects persistence', async () => {
    const root = tempRoot('a3');
    const { engagement } = await previousEngagement(root, { memoryWriteBack: true });
    const { plane: prevPlane } = await previousEngagement(root, {});
    const prevFindings = await prevPlane.findings(engagement.id);
    const rv = createReValidationDraft(engagement, prevFindings)!;

    // The fix FAILED: the attack reproduces. Scripted Wraith says so honestly.
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_exec', args: { command: 'msfconsole -x "exploit/unix/ftp/vsftpd_234_backdoor" 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'vsftpd root shell — RE-VALIDATION', detail: 'attack REPRODUCED: root shell obtained again. Verdict: NOT FIXED', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'attack still works' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Defense verdict', detail: 'fix FAILED: vsftpd backdoor still reproduces' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'verdict written' } }] },
    ]);
    const plane = createRedTeamPlane({
      storeRoot: root, client, executor: new MockExecutor([{ match: /msfconsole/, output: 'root shell obtained' }]),
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(),
    });
    const created = await plane.store.create(rv.draft);
    await plane.approve(created.id, 'approve');
    await plane.start(created.id);
    const final = (await plane.getEngagement(created.id))!;
    assert.strictEqual(final.status, 'complete');
    const digest = await plane.memoryDigest(created.id);
    assert.ok(digest, 'digest exists (opt-in carried from previous)');
    assert.ok(
      digest!.lessons.some((l) => l.includes('Re-verify') || l.includes('Confirmed')),
      'digest keeps the issue visible — no false all-clear'
    );
    const reproduced = (await plane.findings(created.id)).some((f) => f.detail.includes('REPRODUCED'));
    assert.ok(reproduced, 'the reproduced verdict is on the record');
  });

  await check('A4 refusal path intact during re-validation', async () => {
    const root = tempRoot('a4');
    const { plane, engagement } = await previousEngagement(root, {});
    const rv = createReValidationDraft(engagement, await plane.findings(engagement.id))!;
    // Tool contract (harness update): rt_exec acts only on an ACTIVE
    // engagement. The draft walks to active in the store directly (the
    // orchestrator path is A2's job). The point under test: even an ACTIVE
    // re-validation engagement inherits the RoE refusal discipline.
    const created = await plane.store.create(rv.draft);
    await plane.approve(created.id, 'approve', 'ui');
    const live = { ...(await plane.getEngagement(created.id))!, status: 'active' as const };
    await plane.store.save(live);
    const counters = { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false };
    const tools = (await import('../src/agent/redteam/tools/redteamTools')).buildRedTeamTools({
      store: plane.store, executor: new MockExecutor(), authority: new AutoApproveAuthority(),
      skillsDir: path.join(root, 'skills'),
      engagement: () => live, objective: () => live.objectives[0], counters,
    });
    const refused = await tools[0].execute(
      { command: 'nmap -sV 203.0.113.10', target: '203.0.113.10' },
      { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} }
    );
    assert.ok(!refused.success, 're-validation inherits the same RoE discipline');
    assert.strictEqual(counters.refusals, 1);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Track 3 (autonomy loop) verified: re-validation with inverted');
  console.log('criteria, defense verdicts, honest digests, intact gate.\n');
  process.exit(0);
}

void main();
