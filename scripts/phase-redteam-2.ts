/**
 * scripts/phase-redteam-2.ts - Red Team Plane Phase 2 check (mock-based).
 *
 * Proves the Phase 2 pipeline with ZERO real tooling (mock executor +
 * scripted model client):
 *   P1  vsftpd demo draft: recon -> exploit -> report chain, correct deps
 *   P2  Wraith end-to-end with Tier-2 approvals: deny redirects the
 *       specialist, approve lets it proceed, PoC finding recorded,
 *       acceptance verified, engagement completes
 *   P3  non-lab engagement WITHOUT authorization: approval refused
 *   P4  non-lab WITH authorization + scope document on disk: approved,
 *       sha256 of the scope doc recorded, gate accepts in-scope targets
 *   P5  non-lab target OUTSIDE the authorized allowlist: Tier-3 refusal
 *
 * Run: npx tsx scripts/phase-redteam-2.ts   (exit 0 = green; no network)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { createRedTeamPlane } from '../src/agent/redteam';
import { MockExecutor } from '../src/agent/redteam/executor/mockExecutor';
import { ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { InlineApprovalAuthority, AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import { buildRedTeamTools } from '../src/agent/redteam/tools/redteamTools';
import { createVsftpdDemoDraft, createAuthorizedEngagementDraft } from '../src/agent/redteam/orchestration/planner';
import { validatePlan } from '../src/agent/redteam/orchestration/opplan';
import type { AcceptanceVerifier } from '../src/agent/redteam/orchestration/orchestrator';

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
  constructor(private met: boolean) {}
  async verify(): Promise<{ met: boolean; evidence: string }> {
    return { met: this.met, evidence: this.met ? 'scripted: criteria met' : 'scripted: NOT met' };
  }
}

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `krisha-rt2-${label}-`));
}

const CTX = { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} };

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane - Phase 2 check\n=====================================\n');

  await check('P1 vsftpd demo draft: recon -> exploit -> report chain', async () => {
    const draft = createVsftpdDemoDraft('192.168.56.20');
    assert.strictEqual(draft.objectives.length, 3, 'three objectives');
    const [recon, exploit, report] = draft.objectives;
    assert.strictEqual(recon.specialist, 'scout');
    assert.strictEqual(exploit.specialist, 'wraith');
    assert.deepStrictEqual(exploit.dependsOn, ['recon-initial']);
    assert.deepStrictEqual(report.dependsOn, ['recon-initial', 'exploit-vsftpd']);
    assert.strictEqual(exploit.maxSpecialistRuns, 2, 'exploit objective has tightened budget');
    const plan = validatePlan(draft.objectives);
    assert.ok(plan.ok, `demo plan validates: ${plan.problems.join('; ')}`);
    assert.deepStrictEqual(draft.roe.targets, ['192.168.56.20'], 'RoE scoped to the single demo VM');
  });

  await check('P2 Wraith e2e: Tier-2 deny redirects, approve proceeds, PoC recorded, complete', async () => {
    const root = tempRoot('wraith');
    const client = new ScriptedModelClient([
      // Scout
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'service', label: 'vsftpd 2.3.4 on 21/tcp', detail: 'backdoor banner observed' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'service confirmed' } }] },
      // Wraith: attempt 1 denied -> adapts -> attempt 2 approved -> PoC
      { functionCalls: [{ name: 'rt_exec', args: { command: 'msfconsole -x "exploit/unix/ftp/vsftpd_234_backdoor" 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_exec', args: { command: 'msfconsole -x "exploit/unix/ftp/vsftpd_234_backdoor RHOST=192.168.56.20" ', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'vsftpd backdoor PoC', detail: 'ran exploit/unix/ftp/vsftpd_234_backdoor; got root shell; evidence phase1-2' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'command execution demonstrated' } }] },
      // Scribe
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Engagement report', detail: 'narrative...' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Vaccine checklist', detail: 'upgrade vsftpd, disable anonymous ftp, patch 2.3.4' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'report + vaccine' } }] },
    ]);
    const executor = new MockExecutor([{ match: /nmap|msfconsole/, output: 'mock tool output' }]);
    // Approval queue: [approve tier1 scan, DENY first exploit attempt, approve second]
    const authority = new InlineApprovalAuthority('approve', 'deny', 'approve');
    const plane = createRedTeamPlane({
      storeRoot: root, client, executor, authority, verifier: new FixedVerifier(true),
    });
    const draft = createVsftpdDemoDraft('192.168.56.20');
    const engagement = await plane.store.create(draft);
    await plane.approve(engagement.id, 'approve');
    await plane.start(engagement.id);

    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.status, 'complete', `complete (got ${final.status})`);
    const wraithRuns = (await plane.runs(engagement.id)).filter((r) => r.specialist === 'wraith');
    assert.ok(wraithRuns.length >= 1, 'wraith ran');
    const wraithInterrupts = wraithRuns.reduce((acc, r) => acc + r.interrupts, 0);
    assert.ok(wraithInterrupts >= 2, `wraith saw both tier-2 interrupts (got ${wraithInterrupts})`);
    const totalInterrupts = (await plane.runs(engagement.id)).reduce((acc, r) => acc + r.interrupts, 0);
    assert.ok(totalInterrupts >= 3, `scout tier-1 + wraith tier-2 across all runs (got ${totalInterrupts})`);
    assert.strictEqual(authority.requests.length, 3, 'exactly 3 approvals requested');
    assert.ok(authority.requests[1].tier === 2, 'second request was Tier-2');
    assert.ok(authority.requests[1].command.includes('msfconsole'), 'tier-2 request was the exploit command');
    const findings = await plane.findings(engagement.id);
    assert.ok(findings.some((f) => f.kind === 'poc'), 'PoC finding recorded');
    assert.ok(findings.some((f) => f.label.includes('Vaccine')), 'vaccine checklist recorded');
    // Deny did NOT execute: executor received only approved commands.
    assert.strictEqual(executor.calls.length, 2, 'denied command never reached the executor');
  });

  await check('P3 non-lab WITHOUT authorization: approval refused', async () => {
    const root = tempRoot('noauth');
    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]),
      executor: new MockExecutor(), authority: new AutoApproveAuthority(), verifier: new FixedVerifier(true),
    });
    const draft = createAuthorizedEngagementDraft({
      title: 'client test',
      targets: ['10.66.0.5'],
      // authorization deliberately omitted from RoE by constructing draft then stripping:
      authorization: { reference: 'REF-1', scopeDocument: '/tmp/does-not-matter', approvedAt: new Date().toISOString() },
    });
    // Simulate a draft whose authorization record was lost after creation.
    draft.roe.authorization = undefined;
    await plane.store.create(draft);
    const approval = await plane.approve(draft.id, 'approve');
    assert.ok(approval.problems.length > 0, 'approval refused with problems');
    assert.strictEqual(approval.engagement!.status, 'planned', 'still planned — not approved');
  });

  await check('P4 non-lab WITH authorization: approved, scope sha256 recorded, in-scope allowed', async () => {
    const root = tempRoot('auth');
    const scopePath = path.join(tempRoot('scope'), 'scope.md');
    fs.writeFileSync(scopePath, 'AUTHORIZED SCOPE: 10.66.0.5 only, web tests, no exfil. Signed: operator.');
    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]),
      executor: new MockExecutor(), authority: new AutoApproveAuthority(), verifier: new FixedVerifier(true),
    });
    const draft = createAuthorizedEngagementDraft({
      title: 'authorized client test',
      targets: ['10.66.0.5'],
      authorization: { reference: 'REF-2', scopeDocument: scopePath, approvedAt: new Date().toISOString() },
    });
    await plane.store.create(draft);
    const approval = await plane.approve(draft.id, 'approve', 'ui');
    assert.strictEqual(approval.problems.length, 0, `approval clean: ${approval.problems.join('; ')}`);
    assert.strictEqual(approval.engagement!.status, 'approved');
    assert.ok(approval.engagement!.roe.authorization?.scopeSha256, 'scope sha256 recorded');
    const expected = createHash('sha256').update(fs.readFileSync(scopePath, 'utf8')).digest('hex');
    assert.strictEqual(approval.engagement!.roe.authorization!.scopeSha256, expected, 'hash matches the document');

    // Tool contract (harness update): rt_exec acts only on an ACTIVE
    // engagement — stale closures must never bypass pause/abort/estop. The
    // gate-level test walks the engagement to active in the store directly;
    // the orchestrator path is covered by the re-validation suite.
    const liveEngagement = { ...approval.engagement!, status: 'active' as const };
    await plane.store.save(liveEngagement);

    // Gate: in-scope target proceeds to tier classification (not refused).
    const counters = { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false };
    const engagement = liveEngagement;
    const tools = buildRedTeamTools({
      store: plane.store, executor: new MockExecutor(), authority: new AutoApproveAuthority(),
      skillsDir: path.join(root, 'skills'),
      engagement: () => engagement, objective: () => engagement.objectives[0], counters,
    });
    const result = await tools[0].execute(
      { command: 'nmap -sV 10.66.0.5', target: '10.66.0.5' }, CTX
    );
    assert.ok(result.success, `in-scope authorized scan executed (got: ${result.error ?? 'ok'})`);
    assert.strictEqual((result.metadata as Record<string, unknown>).tier, 1);
  });

  await check('P5 non-lab target OUTSIDE allowlist: Tier-3 refusal', async () => {
    const root = tempRoot('outscope');
    const scopePath = path.join(tempRoot('scope2'), 'scope.md');
    fs.writeFileSync(scopePath, 'AUTHORIZED SCOPE: 10.66.0.5 only.');
    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]),
      executor: new MockExecutor(), authority: new AutoApproveAuthority(), verifier: new FixedVerifier(true),
    });
    const draft = createAuthorizedEngagementDraft({
      title: 'authorized client test 2',
      targets: ['10.66.0.5'],
      authorization: { reference: 'REF-3', scopeDocument: scopePath, approvedAt: new Date().toISOString() },
    });
    await plane.store.create(draft);
    const approval = await plane.approve(draft.id, 'approve');
    assert.strictEqual(approval.problems.length, 0);
    // Tool contract (harness update): tools act only on an ACTIVE engagement.
    const engagement = { ...approval.engagement!, status: 'active' as const };
    await plane.store.save(engagement);
    const counters = { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false };
    const tools = buildRedTeamTools({
      store: plane.store, executor: plane.executor, authority: new AutoApproveAuthority(),
      skillsDir: path.join(root, 'skills'),
      engagement: () => engagement, objective: () => engagement.objectives[0], counters,
    });
    const result = await tools[0].execute(
      { command: 'nmap -sV 10.66.0.99', target: '10.66.0.99' }, CTX
    );
    assert.ok(!result.success, 'out-of-allowlist refused even under authorization');
    assert.ok((result.error ?? '').includes('ROE GATE REFUSED'), 'refusal is the gate, not a crash');
    assert.strictEqual(counters.refusals, 1);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Phase 2 pipeline verified: demo chain, Tier-2 HITL discipline,');
  console.log('authorization hardening (scope sha256), allowlist refusals under authorization.');
  console.log('Real-machine vsftpd demo: scripts/phase-redteam-2.check.ts --full\n');
  process.exit(0);
}

void main();
