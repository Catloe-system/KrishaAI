/**
 * scripts/phase-redteam-reliability.ts — Reliability repairs for the seven
 * weaknesses found in the live virtual-range run (mock-based).
 *
 *   T1  R2 duplicate findings: identical (kind, label, target) records are
 *       one finding — retried runs no longer pollute the store
 *   T2  R3 anti-mush guard: vague labels on evidence-bearing kinds are
 *       rejected with guidance; concrete labels pass; notes stay free
 *   T3  R4 mechanical acceptance: criteria naming PoC/finding are checked
 *       deterministically BEFORE any model judging; prose criteria are not
 *   T4  R4+R5 e2e: an objective that declares done without evidence fails
 *       the mechanical pre-check, retries with an ATTEMPT banner and a
 *       CHANGE STRATEGY directive, and honestly fails at budget end
 *   T5  R6 FallbackModelClient: errors and empty turns retry, then degrade
 *       to the fallback client; two dead clients fail loudly
 *   T6  R1 introspection: rt_list_tools shows exactly the role's tools,
 *       rt_list_skills lists available skills
 *   T7  R7 self-diagnosis: a run with zero tool calls is diagnosed and the
 *       diagnosis reaches the retry note
 *
 * Run: npx tsx scripts/phase-redteam-reliability.ts   (exit 0 = green)
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createRedTeamPlane } from '../src/agent/redteam';
import { mechanicalAcceptance } from '../src/agent/redteam/orchestration/mechanicalAcceptance';
import { buildRedTeamTools } from '../src/agent/redteam/tools/redteamTools';
import { seedSkills } from '../src/agent/redteam/skills/seedSkills';
import { FallbackModelClient, ScriptedModelClient } from '../src/agent/redteam/specialists/modelClient';
import { MockExecutor } from '../src/agent/redteam/executor/mockExecutor';
import type { AcceptanceVerifier } from '../src/agent/redteam/orchestration/orchestrator';
import type { Engagement, ModelCallRequest, ModelTurn, Objective, RedTeamModelClient } from '../src/agent/redteam/types';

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
  constructor(private readonly met: boolean) {}
  async verify(): Promise<{ met: boolean; evidence: string }> {
    return { met: this.met, evidence: this.met ? 'scripted: met' : 'scripted: NOT met' };
  }
}

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `krisha-rel-${label}-`));
}

function soloObjective(overrides: Partial<Objective> = {}): Objective {
  return {
    id: 'solo', phase: 'ACTION', title: 'Solo objective',
    instruction: 'x', mitreAttackIds: [], dependsOn: [],
    acceptanceCriteria: ['A finding is recorded for the target'],
    state: 'pending', maxSpecialistRuns: 2, runsConsumed: 0, specialist: 'scout',
    ...overrides,
  };
}

async function planeWith(root: string, client: RedTeamModelClient, verifier: AcceptanceVerifier, events: string[] = []) {
  return createRedTeamPlane({
    storeRoot: root, client, executor: new MockExecutor(),
    authority: undefined, verifier,
    eventSink: { emit: (e) => events.push(e.name) },
  } as never);
}

async function engagementWithObjective(plane: Awaited<ReturnType<typeof createRedTeamPlane>>, objective: Objective): Promise<Engagement> {
  const draft = await plane.createLabEngagement({ title: 'reliability', targets: ['192.168.56.0/24'] } as never);
  const engagement: Engagement = { ...draft, objectives: [objective] };
  await plane.store.save(engagement);
  await plane.approve(engagement.id, 'approve');
  return engagement;
}

/** Invoke a red-team tool directly (same deps shape the runner builds). */
function makeToolDeps(store: ReturnType<typeof createRedTeamPlane>['store'], engagement: Engagement, objective: Objective, skillsDir: string, availableTools?: string[]) {
  return {
    store,
    executor: new MockExecutor(),
    skillsDir,
    engagement: () => engagement,
    objective: () => objective,
    counters: { toolCalls: 0, interrupts: 0, refusals: 0, denied: 0, abortEngagement: false, confirmedCategoryThisRun: undefined },
    availableTools: availableTools ? () => availableTools : undefined,
  } as never;
}

async function main(): Promise<void> {
  console.log('\nKrisha Red Team Plane — Reliability repairs\n===========================================\n');

  // ------------------------------------------------------------------- T1
  await check('T1 duplicate findings: identical (kind,label,target) records dedupe to one finding', async () => {
    const plane = await planeWith(tempRoot('dedup'), new ScriptedModelClient([]), new FixedVerifier(true));
    const draft = await plane.createLabEngagement({ title: 'dedup', targets: ['192.168.56.0/24'] } as never);
    const record = { kind: 'poc' as const, label: 'vsftpd backdoor root shell', detail: 'uid=0', target: '192.168.56.20', createdBy: 'wraith' as const };
    const first = await plane.store.addFinding(draft.id, record);
    const second = await plane.store.addFinding(draft.id, { ...record, detail: 'a retried run repeats itself' });
    assert.strictEqual(second.id, first.id, 'the duplicate returns the ORIGINAL finding');
    const all = await plane.findings(draft.id);
    assert.strictEqual(all.filter((f) => f.label === record.label).length, 1, 'store holds exactly one copy');
    // Different target or label is a DIFFERENT finding
    const other = await plane.store.addFinding(draft.id, { ...record, label: 'ssh access as user', target: '192.168.56.21' });
    assert.notStrictEqual(other.id, first.id);
    assert.strictEqual((await plane.findings(draft.id)).length, 2);
  });

  // ------------------------------------------------------------------- T2
  await check('T2 anti-mush guard: vague evidence labels rejected with guidance, concrete ones pass', async () => {
    const skillsDir = tempRoot('skills');
    seedSkills(skillsDir);
    const plane = await planeWith(tempRoot('mush'), new ScriptedModelClient([]), new FixedVerifier(true));
    const draft = await plane.createLabEngagement({ title: 'mush', targets: ['192.168.56.0/24'] } as never);
    const tools = buildRedTeamTools(makeToolDeps(plane.store, draft, soloObjective(), skillsDir));
    const record = tools.find((t) => t.name === 'rt_record_finding')!;

    for (const bad of ['works', 'done', 'poc', 'found something', 'vuln found', 'success', 'it worked', 'recon done', 'x']) {
      const res = await record.execute({ kind: 'poc', label: bad, detail: 'some detail here' });
      assert.strictEqual(res.success, false, `vague label rejected: "${bad}"`);
      const err = 'error' in res ? String((res as { error?: string }).error) : '';
      assert.ok(/concrete|vague|observed/i.test(err), `guidance explains what to record (got: ${err.slice(0, 80)})`);
    }
    for (const good of ['21/tcp vsftpd 2.3.4', 'vsftpd root shell', 'Access: user@192.168.56.21 via ssh']) {
      const res = await record.execute({ kind: 'poc', label: good, detail: 'exact command + output', target: '192.168.56.20' });
      assert.strictEqual(res.success, true, `concrete label accepted: "${good}"`);
    }
    // Notes stay narrative — the guard never blocks the report writer
    const res = await record.execute({ kind: 'note', label: 'done', detail: 'narrative is fine here' });
    assert.strictEqual(res.success, true, 'note findings are exempt from the guard');
  });

  // ------------------------------------------------------------------- T3
  await check('T3 mechanical acceptance: PoC/finding criteria enforced deterministically, prose left to the verifier', () => {
    const obj = soloObjective({ acceptanceCriteria: ['A PoC finding is recorded', 'Prose judgement about severity'] });
    const empty = mechanicalAcceptance(obj, []);
    assert.strictEqual(empty.enforced, true);
    assert.strictEqual(empty.met, false, 'no poc finding -> criteria plainly unmet');
    assert.strictEqual(empty.unmet.length, 1, 'the prose criterion is NOT enforced here');
    assert.ok(empty.unmet[0].includes('PoC'));

    const poc: never = { id: 'f1', engagementId: 'e', kind: 'poc', label: 'root shell on 192.168.56.20', detail: 'uid=0', target: '192.168.56.20', createdAt: 't', createdBy: 'wraith' } as never;
    assert.strictEqual(mechanicalAcceptance(obj, [poc]).met, true, 'evidence present -> mechanical pass');

    const findingCriterion = soloObjective({ acceptanceCriteria: ['At least one finding evidences the objective'] });
    assert.strictEqual(mechanicalAcceptance(findingCriterion, []).enforced, true);
    assert.strictEqual(mechanicalAcceptance(findingCriterion, [poc]).met, true);

    const proseOnly = soloObjective({ acceptanceCriteria: ['The narrative reads well'] });
    assert.strictEqual(mechanicalAcceptance(proseOnly, []).enforced, false, 'prose-only criteria defer to the model verifier');
  });

  // ------------------------------------------------------------------- T4
  await check('T4 e2e: unevidenced done fails mechanically, retries with CHANGE STRATEGY, fails honestly', async () => {
    const events: string[] = [];
    const client = new ScriptedModelClient([
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'I am sure I did it' } }] },
      { functionCalls: [{ name: 'rt_objective_done', args: { summary: 'I am sure I did it again' } }] },
    ]);
    const plane = await planeWith(tempRoot('mech'), client, new FixedVerifier(true), events);
    const engagement = await engagementWithObjective(plane, soloObjective());
    await plane.start(engagement.id);

    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.objectives[0].state, 'failed', `honest failure (got ${final.objectives[0].state}: ${final.objectives[0].stateNote})`);
    assert.ok(final.objectives[0].stateNote!.includes('mechanical pre-check'), `failure names the mechanical check (got: ${final.objectives[0].stateNote})`);
    assert.ok(events.includes('REDTEAM_ACCEPTANCE_MECHANICAL_FAIL'), 'mechanical failure event emitted');
    assert.ok(events.includes('REDTEAM_OBJECTIVE_RETRY'), 'objective retried');

    // R5: attempt 2 saw the banner and the directive
    const kickoffs = client.requests.map((r) => JSON.stringify(r.contents));
    assert.ok(!kickoffs[0].includes('ATTEMPT'), 'first attempt has no banner');
    assert.ok(kickoffs[1].includes('ATTEMPT 2 of 2'), 'second attempt is announced');
    assert.ok(kickoffs[1].includes('CHANGE STRATEGY'), 'the directive reaches the model');
    assert.ok(kickoffs[1].includes('did not verify'), 'the failure reason reaches the model');
    // The model verifier was never consulted — mechanical check stopped it
    assert.strictEqual(events.filter((e) => e === 'REDTEAM_ACCEPTANCE_MECHANICAL_FAIL').length, 2, 'both attempts stopped mechanically');
  });

  // ------------------------------------------------------------------- T5
  await check('T5 FallbackModelClient: retries, degrades to fallback, fails loudly when both die', async () => {
    const goodTurn: ModelTurn = { text: 'ok' };
    const req: ModelCallRequest = { systemInstruction: 's', contents: [], tools: [] };

    // Primary errors twice -> fallback serves the turn
    let fallbackCalls = 0;
    const flaky: RedTeamModelClient = { call: async () => { throw new Error('429 quota exhausted'); } };
    const solid: RedTeamModelClient = { call: async () => { fallbackCalls++; return goodTurn; } };
    const degraded: Error[] = [];
    const client = new FallbackModelClient(flaky, solid, { backoffMs: 1, onDegraded: (e) => degraded.push(e) });
    const turn = await client.call(req);
    assert.strictEqual(turn.text, 'ok');
    assert.strictEqual(fallbackCalls, 1, 'fallback used exactly once');
    assert.strictEqual(degraded.length, 1, 'degradation is reported, never silent');

    // Empty turns count as failures and still retry
    const empty: RedTeamModelClient = { call: async () => ({ text: '   ' }) };
    const client2 = new FallbackModelClient(empty, solid, { backoffMs: 1 });
    await client2.call(req);
    assert.strictEqual(fallbackCalls, 2, 'empty primary turn -> fallback');

    // Healthy primary is used directly
    const healthy: RedTeamModelClient = { call: async () => ({ functionCalls: [{ name: 'rt_exec', args: {} }] }) };
    const client3 = new FallbackModelClient(healthy, solid, { backoffMs: 1 });
    await client3.call(req);
    assert.strictEqual(fallbackCalls, 2, 'fallback untouched when the primary works');

    // Both dead: the run fails honestly with the ORIGINAL error
    const client4 = new FallbackModelClient(flaky, flaky, { backoffMs: 1 });
    await assert.rejects(() => client4.call(req), /429/, 'two dead clients propagate the error');
  });

  // ------------------------------------------------------------------- T6
  await check('T6 introspection: rt_list_tools shows the role tools, rt_list_skills lists skills', async () => {
    const skillsDir = tempRoot('skills6');
    seedSkills(skillsDir);
    const plane = await planeWith(tempRoot('intro'), new ScriptedModelClient([]), new FixedVerifier(true));
    const draft = await plane.createLabEngagement({ title: 'intro', targets: ['192.168.56.0/24'] } as never);
    const tools = buildRedTeamTools(makeToolDeps(plane.store, draft, soloObjective(), skillsDir, ['rt_exec', 'rt_list_tools', 'rt_objective_done']));
    const listTools = tools.find((t) => t.name === 'rt_list_tools')!;
    const listSkills = tools.find((t) => t.name === 'rt_list_skills')!;

    const toolsRes = await listTools.execute({});
    const payload = ((toolsRes as { output?: { tools?: { name: string; requiredArgs?: string[] }[] } }).output?.tools ?? []);
    assert.deepStrictEqual(payload.map((t) => t.name), ['rt_exec', 'rt_list_tools', 'rt_objective_done'], 'exactly THIS run\'s tools, no more');
    assert.ok(payload[0].requiredArgs !== undefined, 'argument hints included');

    const skillsRes = await listSkills.execute({});
    const skills = ((skillsRes as { output?: { skills?: string[] } }).output?.skills ?? []);
    assert.ok(skills.includes('lateral-movement'), 'skill names visible');
    assert.ok(skills.includes('payload-generation'), 'skill names visible');
    assert.ok(skills.every((s) => !s.endsWith('.md')), 'names are load-ready (no extensions)');
  });

  // ------------------------------------------------------------------- T7
  await check('T7 self-diagnosis: a run with zero tool calls is diagnosed into the retry note', async () => {
    const events: string[] = [];
    const client = new ScriptedModelClient([
      { text: 'I looked at it and I am confident.' },
      { text: 'Still confident.' },
    ]);
    const plane = await planeWith(tempRoot('diag'), client, new FixedVerifier(true), events);
    const engagement = await engagementWithObjective(plane, soloObjective());
    await plane.start(engagement.id);

    const final = (await plane.getEngagement(engagement.id))!;
    assert.strictEqual(final.objectives[0].state, 'failed', 'an empty run never verifies');
    assert.ok(final.objectives[0].stateNote!.includes('no tool calls'), `diagnosis present (got: ${final.objectives[0].stateNote})`);
    assert.ok(events.includes('REDTEAM_RUN_DIAGNOSIS'), 'diagnosis event emitted');
    const kickoffs = client.requests.map((r) => JSON.stringify(r.contents));
    assert.ok(kickoffs[1].includes('no tool calls'), 'attempt 2 sees WHY attempt 1 did nothing');
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    console.log('FAILURES:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('Reliability repairs verified: dedup, anti-mush, mechanical acceptance,');
  console.log('strategy-variation retries, fallback model client, introspection, diagnosis.\n');
  process.exit(0);
}

void main();
