/**
 * scripts/phase-redteam-vulnresearch.ts — Track 2: vuln-research pipeline (mock-based).
 *
 *   V1  scanner: version signatures produce candidates from findings
 *   V2  detector: promotion requires 2 independent channels; single
 *       evidence stays unpromoted
 *   V3  verifier: confirmed only with independent reachability; else
 *       fail-closed inconclusive
 *   V4  ADAPTIVE ASSESSMENT end-to-end: recon records evidence, the
 *       vuln-research objective completes, the expansion hook INJECTS an
 *       exploit objective for the confirmed vuln, Wraith executes it,
 *       report closes — the plan grows mid-run, all RoE-checked
 *   V5  expansion safety: out-of-allowlist targets and duplicate titles
 *       are skipped; injected objective count is bounded
 *
 * Run: npx tsx scripts/phase-redteam-vulnresearch.ts   (exit 0 = green)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createRedTeamPlane } from '../src/agent/redteam';
import { scanFindings, detect, verify } from '../src/agent/redteam/vulnresearch/pipeline';
import { expandAfterVulnResearch } from '../src/agent/redteam/orchestration/expansion';
import { ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { MockExecutor, MOCK_LAB_NMAP } from '../src/agent/redteam/executor/mockExecutor';
import { AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import { validatePlan } from '../src/agent/redteam/orchestration/opplan';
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
  return fs.mkdtempSync(path.join(os.tmpdir(), `krisha-vr-${label}-`));
}

function serviceFinding(id: string, target: string, label: string, detail: string): Finding {
  return { id, engagementId: 'e', kind: 'service', label, detail, target, createdAt: 't', createdBy: 'scout' };
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane — Track 2: vuln-research pipeline\n======================================================\n');

  const findings = [
    serviceFinding('f1', '192.168.56.20', '21/tcp vsftpd 2.3.4', 'ftp banner with version'),
    serviceFinding('f2', '192.168.56.20', '22/tcp OpenSSH 9.6p1', 'ssh banner'),
  ];

  await check('V1 scanner: signatures produce scored candidates', () => {
    const candidates = scanFindings(findings);
    assert.ok(candidates.length >= 1, 'vsftpd candidate found');
    const vsftpd = candidates.find((c) => c.signature.includes('vsftpd 2.3.4'))!;
    assert.strictEqual(vsftpd.cve, 'CVE-2011-2099');
    assert.strictEqual(vsftpd.target, '192.168.56.20');
    assert.strictEqual(vsftpd.severity, 'critical');
    assert.ok(vsftpd.score >= 0.9);
  });

  await check('V2 detector: two independent channels promote; one does not', () => {
    const candidates = scanFindings(findings);
    const promotions = detect(candidates, findings);
    assert.strictEqual(promotions.length, candidates.length, 'both findings give 2 channels');
    assert.ok(promotions[0].channels.includes('banner'));
    assert.ok(promotions[0].channels.includes('service-enum'));
    // single evidence: candidate whose source is the ONLY finding on the target
    const lonely = scanFindings([serviceFinding('s1', '192.168.56.30', '21/tcp vsftpd 2.3.4', 'banner only')]);
    const lonelyPromotions = detect(lonely, [serviceFinding('s1', '192.168.56.30', '21/tcp vsftpd 2.3.4', 'banner only')]);
    assert.strictEqual(lonelyPromotions.length, 0, 'single channel → no promotion');
  });

  await check('V3 verifier: confirmed with independent reachability, fail-closed otherwise', () => {
    // Confirmed: promotion evidence + a host-alive finding on the target.
    const withLiveness = [...findings, { ...serviceFinding('h1', '192.168.56.20', 'host alive', 'icmp+tcp responded'), kind: 'host' as const }];
    const verifications = verify(detect(scanFindings(withLiveness), withLiveness), withLiveness);
    assert.ok(verifications.length > 0);
    assert.ok(verifications.every((v) => v.verdict === 'confirmed'), 'reachability → confirmed');

    // Promoted (2 banner channels) but NO liveness evidence → inconclusive.
    const verifications2 = verify(detect(scanFindings(findings), findings), findings);
    assert.ok(verifications2.length > 0, 'promotions exist');
    assert.ok(verifications2.every((v) => v.verdict === 'inconclusive'), 'banners alone never confirm');

    // Single-channel candidate never even reaches the verifier.
    const ghost = [serviceFinding('g1', '192.168.56.99', '21/tcp vsftpd 2.3.4', 'banner')];
    assert.strictEqual(detect(scanFindings(ghost), ghost).length, 0, 'detector blocks single-channel earlier');
  });

  await check('V4 adaptive assessment e2e: plan expands mid-run, exploit executes, complete', async () => {
    const root = tempRoot('v4');
    const client = new ScriptedModelClient([
      // Scout: recon with target-bound evidence (2 channels + liveness on .20)
      { functionCalls: [{ name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'host', label: '192.168.56.20 alive', detail: 'icmp+tcp responded', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'service', label: '21/tcp vsftpd 2.3.4', detail: 'ftp banner with version', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'service', label: '22/tcp OpenSSH 9.6p1', detail: 'ssh banner', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'recon complete' } }] },
      // Vuln-research objective: the pipeline runs in the HOOK; specialist just confirms
      { functionCalls: [{ name: 'rt_load_skill', args: { name: 'vuln-research' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'pipeline adjudicated; see injected objectives' } }] },
      // Wraith: injected exploit objective executes
      { functionCalls: [{ name: 'rt_exec', args: { command: 'msfconsole -x "exploit/unix/ftp/vsftpd_234_backdoor" 192.168.56.20', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'vsftpd root shell', detail: 'demonstrated RCE', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'PoC demonstrated' } }] },
      // The PoC CHAINS: Shade surveys the foothold (injected post-exploit objective)
      { functionCalls: [{ name: 'rt_load_skill', args: { name: 'post-exploit-linux-privesc' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Foothold identity: uid=1001 (vsftpd backdoor)', detail: 'id output', target: '192.168.56.20' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'survey complete, no escalation candidate' } }] },
      // ... then tests the foothold access against another approved host (lateral)
      { functionCalls: [{ name: 'rt_load_skill', args: { name: 'lateral-movement' } }] },
      { functionCalls: [{ name: 'rt_exec', args: { command: 'ssh user@192.168.56.21 id', target: '192.168.56.21' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'poc', label: 'Access: user@192.168.56.21 via ssh', detail: 'id output on second host', target: '192.168.56.21' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'lateral access proven on 192.168.56.21' } }] },
      // Scribe
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Engagement report', detail: 'narrative' } }] },
      { functionCalls: [{ name: 'rt_record_finding', args: { kind: 'note', label: 'Vaccine checklist', detail: 'patch vsftpd' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'done' } }] },
    ]);
    const events: string[] = [];
    const plane = createRedTeamPlane({
      storeRoot: root, client, executor: new MockExecutor([{ match: /nmap|msfconsole/, output: MOCK_LAB_NMAP }, { match: /ssh/, output: 'uid=1001(user) gid=1001(user) groups=1001(user)' }]),
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(),
      eventSink: { emit: (e) => events.push(e.name) },
    });
    const draft = await plane.createLabEngagement({ title: 'Adaptive assessment', targets: ['192.168.56.0/24'], memoryWriteBack: true } as never);
    // Rebuild with a vuln-research objective between recon and report.
    const engagement: Engagement = {
      ...draft,
      objectives: [
        { ...draft.objectives[0] },
        {
          id: 'vuln-research', phase: 'INITIAL_ACCESS', title: 'Vulnerability research pipeline',
          instruction: 'Run the five-stage pipeline over recorded findings (load the vuln-research skill).',
          specialist: 'scout', mitreAttackIds: ['T1190'], dependsOn: ['recon-initial'],
          acceptanceCriteria: ['Pipeline adjudication complete — confirmed vulns persisted with pipeline metadata'],
          state: 'pending', maxSpecialistRuns: 2, runsConsumed: 0,
        },
      ],
    };
    // re-chain report onto vuln-research
    engagement.objectives.push({
      ...engagement.objectives[engagement.objectives.length - 1],
      id: 'report-final',
      phase: 'REPORT',
      dependsOn: ['recon-initial', 'vuln-research'],
    });
    await plane.store.save(engagement);

    await plane.approve(engagement.id, 'approve');
    await plane.start(engagement.id);

    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.status, 'complete', `complete (got ${final.status})`);
    // THE PLAN GREW: 3 objectives at start → injected exploit objective added
    const injected = final.objectives.find((o) => o.title.startsWith('Exploit:'));
    assert.ok(injected, 'exploit objective injected for the confirmed vuln');
    assert.strictEqual(injected!.state, 'complete', 'injected objective executed and completed');
    assert.strictEqual(injected!.specialist, 'wraith');
    assert.ok(validatePlan(final.objectives).ok, 'expanded plan still validates');
    const findings = await plane.findings(engagement.id);
    assert.ok(findings.some((f) => f.kind === 'vuln' && f.pipeline?.stage === 'confirmed'), 'confirmed vuln persisted');
    assert.ok(findings.some((f) => f.kind === 'poc'), 'PoC recorded by Wraith');
    assert.ok(events.includes('REDTEAM_PLAN_EXPANDED'), 'expansion event emitted');
    assert.ok(events.includes('REDTEAM_VULNRESEARCH_EXPANDED'), 'pipeline event emitted');
    // THE CHAIN GREW AGAIN: exploit -> post-exploit -> lateral (see phase-redteam-offense.ts)
    assert.ok(final.objectives.some((o) => o.id.startsWith('post-exploit-') && o.state === 'complete'), 'post-exploit objective injected and completed');
    assert.ok(final.objectives.some((o) => o.id.startsWith('lateral-') && o.state === 'complete'), 'lateral objective injected and completed');
  });

  await check('V5 expansion safety: out-of-allowlist skipped, dupes skipped, bounded', async () => {
    const root = tempRoot('v5');
    const plane = createRedTeamPlane({
      storeRoot: root, client: new ScriptedModelClient([]), executor: new MockExecutor(),
      authority: new AutoApproveAuthority(), verifier: new FixedVerifier(),
    });
    const draft = await plane.createLabEngagement({ title: 'Scope test', targets: ['192.168.56.0/24'] });
    const mkVuln = (id: string, target: string, label: string): Finding => ({
      id, engagementId: draft.id, kind: 'vuln', label, detail: 'x', target,
      pipeline: { stage: 'confirmed', channels: ['banner', 'service-enum'] },
      createdAt: 't', createdBy: 'pipeline',
    });
    const vulns = [
      mkVuln('v-in-1', '192.168.56.20', 'vsftpd backdoor'),
      mkVuln('v-in-2', '192.168.56.21', 'samba RCE'),
      mkVuln('v-out', '10.99.0.5', 'out-of-scope vuln'),       // outside RoE
      mkVuln('v-in-1-dup', '192.168.56.20', 'vsftpd backdoor'), // duplicate title
    ];
    const injected = expandAfterVulnResearch(draft, vulns);
    assert.strictEqual(injected.length, 2, `only in-scope, non-duplicate vulns injected (got ${injected.length})`);
    assert.ok(injected.every((o) => !o.title.includes('out-of-scope')), 'out-of-scope never injected');
    assert.ok(new Set(injected.map((o) => o.title)).size === injected.length, 'no duplicate titles');
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Track 2 (vuln-research) verified: signatures, channel discipline,');
  console.log('fail-closed verification, adaptive plan expansion, scope safety.\n');
  process.exit(0);
}

void main();
