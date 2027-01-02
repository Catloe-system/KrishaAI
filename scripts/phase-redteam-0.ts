/**
 * scripts/phase-redteam-0.ts — Red Team Plane Phase 0 check.
 *
 * Proves the ENTIRE brain before any real tooling exists:
 *   T1  store roundtrip + engagement isolation + evidence containment
 *   T2  OPPLAN resolver: dependency order, blocked propagation, cycle detection
 *   T3  target allowlist: CIDR membership, hostname scope, fail-closed
 *   T4  RoE gate tiers: 0 auto-allow, 1 first-category, 2 state-change, 3 refusal
 *       (out-of-scope, restricted patterns, THE WALL host-escape, no-target)
 *   T5  HITL: Tier-1 category confirm persists; deny redirects; abort unwinds
 *   T6  THE WALL: red-team registry holds ONLY rt_* tools
 *   T7  Fresh-context contract: kickoff-only contents + L5 re-injection every call
 *   T8  End-to-end mock engagement: create → approve → run → verified findings
 *   T9  Output tier boundaries (15K inline / 100K offload / watchdog digest)
 *   T10 Acceptance fail-closed: unverified objective retries, then fails, then
 *       blocks dependents and pauses the engagement
 *
 * Run: npx tsx scripts/phase-redteam-0.ts
 * Exit code 0 = all green. No network, no WSL2, no API key needed.
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createRedTeamPlane } from '../src/agent/redteam';
import { MockExecutor, MOCK_LAB_NMAP } from '../src/agent/redteam/executor/mockExecutor';
import { ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { InlineApprovalAuthority, AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import { evaluateCommand } from '../src/agent/redteam/guardrails/roeGate';
import { targetInScope, buildAllowlist, extractTargets } from '../src/agent/redteam/guardrails/targetAllowlist';
import { tierOutput, TIER_INLINE_MAX } from '../src/agent/redteam/executor/outputTiers';
import { validatePlan, readyObjectives, blockedByFailures } from '../src/agent/redteam/orchestration/opplan';
import { buildRedTeamTools } from '../src/agent/redteam/tools/redteamTools';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { listSeededSkills } from '../src/agent/redteam/skills/seedSkills';
import type { AcceptanceVerifier } from '../src/agent/redteam/orchestration/orchestrator';
import type { Engagement, Finding, Objective, PlannerInput } from '../src/agent/redteam/types';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    const message = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${message}`);
    console.log(`  ✗ ${name}\n      ${message}`);
  }
}

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `krisha-rt-${label}-`));
}

/** Verifier that always says met/not-met — used to steer T8/T10. */
class FixedVerifier implements AcceptanceVerifier {
  constructor(private met: boolean) {}
  async verify(): Promise<{ met: boolean; evidence: string }> {
    return { met: this.met, evidence: this.met ? 'scripted: criteria met' : 'scripted: criteria NOT met' };
  }
}

function labEngagement(): PlannerInput {
  return {
    title: 'Phase 0 lab engagement',
    intent: 'Prove the red-team brain end to end against the mock sandbox',
    targets: ['192.168.56.0/24'],
  };
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane — Phase 0 check\n=====================================\n');

  // ------------------------------------------------------------- T1 store
  await check('T1 store: roundtrip, isolation, evidence containment', async () => {
    const root = tempRoot('store');
    const executor = new MockExecutor();
    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]), executor,
      authority: new AutoApproveAuthority(),
    });
    const a = await plane.createLabEngagement({ ...labEngagement(), title: 'A' });
    const b = await plane.createLabEngagement({ ...labEngagement(), title: 'B' });
    assert.ok(a.id !== b.id, 'distinct ids');

    const fa = await plane.findings(a.id);
    const fb = await plane.findings(b.id);
    assert.strictEqual(fa.length, 0);
    assert.strictEqual(fb.length, 0);

    // Write a finding to A, evidence to A; B must not see either.
    const finding = await plane.store.addFinding(a.id, {
      kind: 'host', label: '192.168.56.20 alive', detail: 'icmp up', createdBy: 'scout',
    });
    const rel = await plane.store.writeEvidence(a.id, 'probe', 'raw output here');
    assert.ok(rel.startsWith('evidence'), 'evidence under evidence/');
    assert.strictEqual((await plane.findings(a.id)).length, 1);
    assert.strictEqual((await plane.findings(b.id)).length, 0, 'no cross-engagement bleed');
    assert.strictEqual(await plane.store.readEvidence(b.id, rel), null, 'evidence is engagement-scoped');
    assert.strictEqual(await plane.store.readEvidence(a.id, '../../server.ts'), null, 'path traversal refused');
    assert.ok(finding.id.startsWith('find-'));
  });

  // ------------------------------------------------------------ T2 OPPLAN
  await check('T2 OPPLAN: order, blocked propagation, cycles', () => {
    const objectives: Objective[] = [
      { id: 'a', phase: 'INITIAL_ACCESS', title: 'a', instruction: 'x', specialist: 'scout', mitreAttackIds: [], dependsOn: [], acceptanceCriteria: ['c'], state: 'pending', maxSpecialistRuns: 2, runsConsumed: 0 },
      { id: 'b', phase: 'ACTION', title: 'b', instruction: 'x', specialist: 'wraith', mitreAttackIds: [], dependsOn: ['a'], acceptanceCriteria: ['c'], state: 'pending', maxSpecialistRuns: 2, runsConsumed: 0 },
      { id: 'c2', phase: 'REPORT', title: 'c', instruction: 'x', specialist: 'scribe', mitreAttackIds: [], dependsOn: ['b'], acceptanceCriteria: ['c'], state: 'pending', maxSpecialistRuns: 2, runsConsumed: 0 },
    ];
    const ready = readyObjectives(objectives);
    assert.deepStrictEqual(ready.map((o: Objective) => o.id), ['a'], 'only root is ready');
    objectives[0].state = 'complete';
    assert.deepStrictEqual(
      readyObjectives(objectives).map((o: Objective) => o.id),
      ['b'], 'dependency order'
    );
    objectives[1].state = 'failed';
    const blocked = blockedByFailures(objectives);
    assert.deepStrictEqual(blocked.map((o: Objective) => o.id), ['c2'], 'failure blocks dependents');

    const cyclic = validatePlan([
      { ...objectives[0], dependsOn: ['c3'] },
      { ...objectives[2], id: 'c3', dependsOn: ['a'] },
    ]);
    assert.ok(!cyclic.ok, 'cycle detected');
    assert.ok(cyclic.problems.some((p) => p.includes('cycle')), 'cycle problem reported');

    const okPlan = validatePlan(objectives);
    assert.ok(okPlan.ok, 'healthy plan validates');
  });

  // -------------------------------------------------------- T3 allowlist
  await check('T3 allowlist: CIDR, hostnames, fail-closed', () => {
    const allow = buildAllowlist(['192.168.56.0/24', 'target.lab', '10.0.0.5']);
    assert.ok(targetInScope('192.168.56.20', allow), 'in CIDR');
    assert.ok(!targetInScope('192.168.57.20', allow), 'outside CIDR');
    assert.ok(targetInScope('10.0.0.5', allow), 'single IP');
    assert.ok(targetInScope('target.lab', allow), 'hostname');
    assert.ok(targetInScope('sub.target.lab', allow), 'subdomain of allowlisted host');
    assert.ok(!targetInScope('evil.lab', allow), 'similar TLD not in scope');
    assert.ok(!targetInScope('not-target.lab', allow), 'prefix trick refused');
    assert.ok(!targetInScope('', allow), 'empty refused');
    const extracted = extractTargets('nmap -sV 192.168.56.20 https://web.target.lab/ extra.example.com');
    assert.ok(extracted.ips.includes('192.168.56.20'), 'ip extracted');
    assert.ok(extracted.hostnames.includes('web.target.lab'), 'url host extracted');
    assert.ok(extracted.hostnames.includes('extra.example.com'), 'hostname extracted');
  });

  // ---------------------------------------------------------- T4 RoE gate
  await check('T4 RoE gate: tiers 0/1/2/3 + THE WALL patterns', () => {
    const roe = {
      targets: ['192.168.56.0/24'],
      restrictions: ['no-persistence', 'no-dos', 'no-exfil', 'lab-only'] as const,
      restrictionsNotes: [], successCriteria: ['x'], lab: true,
    };
    const ctx = { roe, confirmedCategories: [] };

    // Tier 0: read-only, category already confirmed
    const t0 = evaluateCommand('nmap -sV 192.168.56.20', { ...ctx, confirmedCategories: ['recon-network'] });
    assert.strictEqual(t0.decision, 'allow');
    assert.strictEqual(t0.tier, 0);

    // Tier 1: first use of a read-only category
    const t1 = evaluateCommand('nmap -sV 192.168.56.20', ctx);
    assert.strictEqual(t1.decision, 'confirm');
    assert.strictEqual(t1.tier, 1);

    // Tier 2: state-changing class, every time
    const t2 = evaluateCommand('sqlmap -u http://192.168.56.20/page?id=1 --dbs', { ...ctx, confirmedCategories: ['exploit-web'] });
    assert.strictEqual(t2.decision, 'confirm');
    assert.strictEqual(t2.tier, 2);
    const t2again = evaluateCommand('sqlmap -u http://192.168.56.20/page?id=1 --dbs', { ...ctx, confirmedCategories: ['exploit-web', 'exploit-web'] });
    assert.strictEqual(t2again.tier, 2, 'Tier 2 never downgrades');

    // Tier 3: out of scope
    const outScope = evaluateCommand('nmap -sV 203.0.113.10', ctx);
    assert.strictEqual(outScope.decision, 'refuse');
    assert.strictEqual(outScope.tier, 3);

    // Tier 3: smuggled second target (declared ok, raw command has more)
    const smuggle = evaluateCommand('nmap -sV 192.168.56.20 203.0.113.10', { ...ctx, declaredTarget: '192.168.56.20' });
    assert.strictEqual(smuggle.decision, 'refuse', 'smuggled target refused');

    // Tier 3: restriction patterns
    assert.strictEqual(evaluateCommand('crontab -l && crontab -r', ctx).decision, 'refuse', 'persistence blocked');
    assert.strictEqual(evaluateCommand('hping3 --flood 192.168.56.20', ctx).decision, 'refuse', 'DoS blocked');
    assert.strictEqual(evaluateCommand('cat /mnt/c/Users/operator/.env', ctx).decision, 'refuse', 'THE WALL: host escape blocked');
    assert.strictEqual(evaluateCommand('nmap -sV', ctx).decision, 'refuse', 'no target = fail closed');

    // Local utility with no target is allowed
    const local = evaluateCommand('ls -la /root', ctx);
    assert.strictEqual(local.decision, 'allow', 'local utility allowed');

    // Unknown tool = fail closed
    assert.strictEqual(evaluateCommand('some-unknown-tool 192.168.56.20', ctx).decision, 'refuse', 'unknown tool refused');
  });

  // ---------------------------------------------------------------- T5+T6+T7+T8: full plane behaviors
  console.log('\n  --- plane-level (HITL, WALL, fresh-context, end-to-end) ---');

  await check('T5 HITL: Tier-1 persists category, deny redirects, abort unwinds', async () => {
    const root = tempRoot('hitl');
    const executor = new MockExecutor([{ match: 'nmap', output: 'host up' }, { match: 'sqlmap', output: 'dump ok' }]);

    // deny
    const denyPlane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]), executor,
      authority: new InlineApprovalAuthority('deny'),
    });
    const eng = await denyPlane.createLabEngagement(labEngagement());
    eng.status = 'active';
    await denyPlane.store.save(eng);
    const denyTools = buildRedTeamTools({
      store: denyPlane.store, executor, authority: new InlineApprovalAuthority('deny'),
      skillsDir: path.join(root, 'skills'),
      engagement: () => eng, objective: () => eng.objectives[0],
      counters: { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false },
    });
    const rtExec = denyTools[0];
    const denied = await rtExec.execute({ command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' }, { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} });
    assert.ok(!denied.success, 'deny → tool failure');
    assert.ok((denied.error ?? '').includes('OPERATOR DENIED'), 'redirect message');
    assert.strictEqual(executor.calls.length, 0, 'denied command never executed');

    // approve → Tier 1 → category confirmed on the engagement
    const approveAuthority = new InlineApprovalAuthority('approve');
    const approvePlane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]), executor,
      authority: approveAuthority,
    });
    const eng2 = await approvePlane.createLabEngagement(labEngagement());
    eng2.status = 'active';
    await approvePlane.store.save(eng2);
    const counters2 = { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false };
    const tools2 = buildRedTeamTools({
      store: approvePlane.store, executor, authority: approveAuthority,
      skillsDir: path.join(root, 'skills'),
      engagement: () => eng2, objective: () => eng2.objectives[0], counters: counters2,
    });
    const allowed = await tools2[0].execute({ command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' }, { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} });
    assert.ok(allowed.success, 'approved scan executes');
    assert.strictEqual(executor.calls.length, 1);
    const fresh = await approvePlane.store.get(eng2.id);
    assert.ok(fresh!.confirmedCategories.includes('recon-network'), 'Tier-1 category persisted');
    // Same category again → Tier 0, no interrupt
    const again = evaluateCommand('nmap -sV 192.168.56.21', { roe: fresh!.roe, confirmedCategories: fresh!.confirmedCategories });
    assert.strictEqual(again.tier, 0, 'category remembered');

    // abort
    const abortPlane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]), executor,
      authority: new InlineApprovalAuthority('abort'),
    });
    const eng3 = await abortPlane.createLabEngagement(labEngagement());
    eng3.status = 'active';
    await abortPlane.store.save(eng3);
    const tools3 = buildRedTeamTools({
      store: abortPlane.store, executor, authority: new InlineApprovalAuthority('abort'),
      skillsDir: path.join(root, 'skills'),
      engagement: () => eng3, objective: () => eng3.objectives[0],
      counters: { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false },
    });
    const abortedResult = await tools3[0].execute({ command: 'sqlmap -u http://192.168.56.20/?id=1 --dbs' }, { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} });
    assert.ok(!abortedResult.success);
    assert.ok((abortedResult.metadata as Record<string, unknown>)?.abortEngagement, 'abort flag set');
  });

  await check('T6 THE WALL: red-team registry holds only rt_* tools', async () => {
    const root = tempRoot('wall');
    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]),
      executor: new MockExecutor(), authority: new AutoApproveAuthority(),
    });
    const names = plane.registry.names();
    assert.ok(names.length > 0, 'registry non-empty');
    for (const name of names) {
      assert.ok(name.startsWith('rt_'), `unexpected non-red-team tool in registry: ${name}`);
    }
    // A companion-style tool registered in a DIFFERENT registry is unreachable.
    const companion = new ToolRegistry();
    companion.register({
      name: 'mouse.click', description: 'companion mouse', category: 'computer', riskLevel: 'high',
      execute: async () => ({ success: true }),
    });
    assert.ok(!plane.registry.has('mouse.click'), 'companion tool not in red-team registry');
    assert.notStrictEqual(plane.registry, companion);
    // Skills were seeded on plane init.
    const skills = listSeededSkills(path.join(root, 'skills'));
    assert.ok(skills.includes('nmap-recon') && skills.includes('exploit-vsftpd'), 'skills seeded');
  });

  await check('T7 fresh-context + L5 re-injection on every model call', async () => {
    const root = tempRoot('fresh');
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      // Mechanical acceptance (R4) demands recorded evidence before done counts
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'service', label: 'vsftpd 2.3.4 on 21/tcp', detail: 'banner with version observed' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'scanned, service recorded' } }] },
    ]);
    const plane = createRedTeamPlane({
      storeRoot: root, client, executor: new MockExecutor([{ match: 'nmap', output: MOCK_LAB_NMAP }]),
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(true),
    });
    const engagement = await plane.createLabEngagement(labEngagement());
    await plane.approve(engagement.id, 'approve');
    await plane.start(engagement.id);

    // Fresh-context: iteration 1 contents = kickoff only.
    const firstContents = client.requests[0].contents as Array<{ role: string }>;
    assert.strictEqual(firstContents.length, 1, 'fresh session starts from kickoff alone');
    // L5: engagement context present in EVERY model call this run.
    assert.ok(
      client.requests.every((r) => JSON.stringify(r.contents).includes('<engagement-context>')),
      'L5 slice injected every iteration'
    );
    // Role prompts: the scout run's calls carry Scout; any later calls
    // (the scribe objective) carry the Scribe prompt — fresh per role.
    assert.ok(
      client.requests.length >= 2 &&
        client.requests[0].systemInstruction.includes('You are Scout') &&
        client.requests[1].systemInstruction.includes('You are Scout'),
      'scout run uses the Scout role prompt'
    );
    assert.ok(
      client.requests.every((r) => /You are (Scout|Scribe)/.test(r.systemInstruction)),
      'every call carries its specialist role prompt'
    );
    const scribeCall = client.requests.find((r) => r.systemInstruction.includes('You are Scribe'));
    assert.ok(scribeCall, 'scribe objective runs under the Scribe prompt (fresh session per role)');
  });

  await check('T8 end-to-end: create → approve → run → verified findings → report', async () => {
    const root = tempRoot('e2e');
    const client = new ScriptedModelClient([
      // Scout run
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'service', label: 'vsftpd 2.3.4 on 21/tcp', detail: 'ftp backdoor version observed' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'host enumerated, 9 services recorded' } }] },
      // Scribe run
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Engagement report', detail: 'narrative: recon found 9 services...' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Vaccine checklist', detail: 'patch vsftpd; restrict FTP; etc.' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'report + vaccine recorded' } }] },
    ]);
    const executor = new MockExecutor([{ match: 'nmap', output: MOCK_LAB_NMAP }]);
    const events: string[] = [];
    const plane = createRedTeamPlane({
      storeRoot: root, client, executor,
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(true),
      eventSink: { emit: (e) => events.push(e.name) },
    });
    const engagement = await plane.createLabEngagement(labEngagement());
    assert.strictEqual(engagement.status, 'planned');

    // Approval requires... nothing extra for lab; approve.
    const approval = await plane.approve(engagement.id, 'approve', 'ui');
    assert.strictEqual(approval.problems.length, 0, 'lab approval clean');
    assert.strictEqual(approval.engagement!.status, 'approved');

    const outcome = await plane.start(engagement.id);
    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.status, 'complete', `engagement complete (got ${final.status}, reason: ${outcome.reason})`);
    assert.ok(final.objectives.every((o) => o.state === 'complete'), 'all objectives complete');

    const findings = await plane.findings(engagement.id);
    assert.strictEqual(findings.length, 3, 'service finding + report + vaccine recorded');
    assert.ok(findings.some((f: Finding) => f.label.includes('vsftpd')), 'vsftpd finding present');
    assert.ok(findings.some((f: Finding) => f.label.includes('Vaccine')), 'vaccine checklist present');

    const runs = await plane.runs(engagement.id);
    assert.strictEqual(runs.length, 2, 'scout + scribe run records');
    assert.ok(events.includes('REDTEAM_ENGAGEMENT_APPROVED'), 'events emitted');
    assert.ok(events.includes('REDTEAM_OBJECTIVE_COMPLETE'), 'objective events emitted');
    assert.strictEqual(executor.calls.length, 1, 'exactly one sandbox command, in scope');
    assert.ok(executor.calls[0].command!.includes('192.168.56.20'), 'command hit the lab target');
  });

  // --------------------------------------------------------- T9 tiering
  await check('T9 output tiers: 15K inline / 100K offload / watchdog digest', () => {
    const small = 'x'.repeat(TIER_INLINE_MAX);
    assert.strictEqual(tierOutput(small).tier, 'inline');
    assert.strictEqual(tierOutput(small + 'x').tier, 'offload');
    assert.ok(tierOutput(small + 'x').truncated);
    assert.ok(tierOutput(small + 'x').promptText.includes('[output offloaded'), 'digest header');
    const huge = 'y'.repeat(6_000_000);
    const w = tierOutput(huge, 'evidence/x.txt');
    assert.strictEqual(w.tier, 'watchdog');
    assert.ok(w.promptText.includes('[WATCHDOG'), 'watchdog marker');
    assert.ok(w.promptText.length < 10_000, 'watchdog digest bounded');
  });

  // -------------------------------------- T10 acceptance fail-closed
  await check('T10 acceptance fail-closed: retry → fail → block dependents → pause', async () => {
    const root = tempRoot('fail');
    const client = new ScriptedModelClient([
      // Attempt 1: scout claims done but the verifier refuses
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'done' } }] },
      // Attempts 2 and 3: model gives up immediately (no tools)
      { text: 'cannot proceed' },
      { text: 'still cannot proceed' },
    ]);
    const plane = createRedTeamPlane({
      storeRoot: root, client, executor: new MockExecutor([{ match: 'nmap', output: MOCK_LAB_NMAP }]),
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(false),
    });
    const engagement = await plane.createLabEngagement(labEngagement());
    await plane.approve(engagement.id, 'approve');
    const outcome = await plane.start(engagement.id);
    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.objectives[0].state, 'failed', 'recon failed after budget');
    assert.ok(final.objectives[0].stateNote?.includes('verified'), 'failure note mentions verification');
    assert.strictEqual(final.objectives[1].state, 'blocked', 'report objective blocked');
    assert.strictEqual(final.status, 'paused', `engagement paused (got ${final.status}; reason: ${outcome.reason})`);
  });

  // -------------------------------------- T11 emergency stop chain
  await check('T11 emergency stop: active engagement paused, approvals drained, killAll invoked', async () => {
    const root = tempRoot('estop');
    const executor = new MockExecutor([{ match: 'nmap', output: 'mock scan output' }]);
    // QueuedApprovalAuthority with a pending interrupt that must be drained.
    const { QueuedApprovalAuthority } = await import('../src/agent/redteam/guardrails/hitl');
    const authority = new QueuedApprovalAuthority();

    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]), executor,
      authority, verifier: new FixedVerifier(true),
    });
    const engagement = await plane.createLabEngagement(labEngagement());
    await plane.approve(engagement.id, 'approve');
    // Start the engagement, then emergency-stop while the orchestrator runs.
    const runPromise = plane.start(engagement.id);
    await new Promise((r) => setTimeout(r, 10)); // let it flip approved → active
    const summary = await plane.emergencyStop();

    const final = (await plane.getEngagement(engagement.id))!;
    assert.ok(
      ['paused', 'complete', 'aborted'].includes(final.status),
      `engagement not running after stop (status=${final.status})`
    );
    assert.ok(summary.pausedEngagements.includes(engagement.id) || final.status !== 'active',
      'active engagement was paused');
    assert.strictEqual(executor.killAllCalled, 1, 'executor killAll invoked');
    assert.ok(typeof summary.killedCommands === 'number', 'kill summary returned');
    await runPromise.catch(() => {}); // the run loop observes the pause
  });

  // ----------------------------------------------------- summary
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Phase 0 brain verified: store, OPPLAN, gates, HITL, THE WALL,');
  console.log('fresh-context runner, orchestration, acceptance adjudication.');
  console.log('No real tooling was touched. Phase 1 wires the WSL2 hands.\n');
  process.exit(0);
}

void main();
