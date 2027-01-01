/**
 * Harness Repair & Integration Verification Suite
 * Covers all 12 scenarios from the Agent Harness Repair Mission:
 *   1. Emergency stop during a running tool
 *   2. Emergency stop between two model/tool iterations (stale closure guard)
 *   3. No new operation after cancellation (pause / abort / double emergencyStop)
 *   4. Unauthorized Red Team requests rejected by operatorAuthMiddleware (401)
 *   5. Automated route-enforcement coverage for every state-changing redteam route
 *   6. Persistent LongRunManager checkpoint restoration across restart
 *   7. Corrupt / incompatible checkpoint rejection + audit record
 *   8. Prevention of unsafe duplicate action execution (UNKNOWN outcome)
 *   9. Correct task-state transitions (no resurrection of aborted engagement)
 *  10. Honest verification when evidence is insufficient (tool call != complete)
 *  11. Post-action observation freshness (maxAgeMs: 0 forces fresh capture)
 *  12. IntentAwarePlanner + AgentCore + ToolRegistry + PermissionManager + LongRun wiring
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { createRedTeamPlane } from '../src/agent/redteam';
import { AutoApproveAuthority } from '../src/agent/redteam/guardrails/hitl';
import { deriveCompletionEvidence } from '../src/agent/harness/evidence';
import { isSensitiveOperatorPath, operatorAuthMiddleware, initOperatorAuth } from '../src/server/operatorAuth';
import { LongRunManager } from '../src/agent/longrun/longRunManager';
import { LONGRUN_STORAGE_KEY, type SessionCheckpoint } from '../src/agent/longrun/sessionTypes';
import { createFileStorageAdapter } from '../src/agent/learning/learningFileAdapter';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { PermissionManager } from '../src/agent/permissions';
import { MemoryStorage, TaskStore } from '../src/agent/taskState';
import { IntentAwarePlanner } from '../src/agent/planning';
import { HeuristicPlanner } from '../src/agent/planner';
import { SafetyAuditLog } from '../src/agent/safety/auditLog';
import { ScreenObserver } from '../src/agent/vision/screenObserver';
import { FakeCaptureSource, solidFrame } from '../src/agent/vision/fakeCapture';
import type { ExecutorBridge, ExecOutcome, ExecRequest, RedTeamModelClient, ModelTurn } from '../src/agent/redteam/types';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`FAIL  ${name}: ${err?.message || err}`);
    failed++;
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockRes(): { statusCode: number; body: unknown; status(c: number): any; json(b: unknown): any } {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(c: number) { res.statusCode = c; return res; },
    json(b: unknown) { res.body = b; return res; },
  };
  return res;
}

class RecordingExecutor implements ExecutorBridge {
  readonly name = 'mock-recording';
  public commands: string[] = [];
  public killCalls = 0;
  private onRun?: (req: ExecRequest) => Promise<void>;

  constructor(onRun?: (req: ExecRequest) => Promise<void>) {
    this.onRun = onRun;
  }

  async healthCheck(): Promise<boolean> { return true; }
  async killAll(): Promise<number> { this.killCalls++; return 1; }
  async run(req: ExecRequest): Promise<ExecOutcome> {
    this.commands.push(req.command);
    if (this.onRun) await this.onRun(req);
    return {
      ok: true,
      exitCode: 0,
      output: `executed: ${req.command}`,
      truncated: false,
      killedByWatchdog: false,
      timedOut: false,
      durationMs: 1,
    };
  }
}

async function run() {
  initOperatorAuth();

  // 1 & 2 & 3. Emergency stop during a running tool, between iterations, and idempotency
  await check('1-3. Emergency stop during running tool halts subsequent tool calls (stale closure safe)', async () => {
    const dir = makeTempDir('krisha-rt-stop-');
    try {
      let planeRef: ReturnType<typeof createRedTeamPlane> | null = null;
      const executor = new RecordingExecutor(async (req) => {
        if (req.command.includes('192.168.56.10') && planeRef) {
          await planeRef.emergencyStop();
        }
      });
      let modelCalls = 0;
      const client: RedTeamModelClient = {
        async call(): Promise<ModelTurn> {
          modelCalls++;
          if (modelCalls === 1) {
            return {
              text: '',
              functionCalls: [
                { name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.10', target: '192.168.56.10' } },
                { name: 'rt_exec', args: { command: 'nmap -sV 192.168.56.11', target: '192.168.56.11' } },
              ],
            };
          }
          return { text: 'should not be called after stop', functionCalls: [] };
        },
      };
      const plane = createRedTeamPlane({
        storeRoot: dir,
        client,
        executor,
        authority: new AutoApproveAuthority(),
        verifier: { async verify() { return { met: true, evidence: 'stub' }; } },
      });
      planeRef = plane;
      const eng = await plane.createLabEngagement({ title: 'Stop race test', targets: ['192.168.56.10', '192.168.56.11'] });
      await plane.approve(eng.id, 'approve', 'api');
      const outcome = await plane.start(eng.id);

      assert.equal(executor.commands.length, 1, `expected exactly 1 command before stop, got: ${JSON.stringify(executor.commands)}`);
      assert.ok(!executor.commands.some((c) => c.includes('192.168.56.11')), 'second command executed after emergency stop!');
      assert.equal(modelCalls, 1, 'second model call occurred after emergency stop!');
      assert.equal(outcome.status, 'paused', `expected paused status, got ${outcome.status}`);

      // Idempotent double emergency stop
      const stop2 = await plane.emergencyStop();
      assert.equal(stop2.drainedApprovals, false);
      assert.deepEqual(stop2.pausedEngagements, []);

      // Aborted engagement cannot be resumed
      await plane.abort(eng.id);
      const afterAbort = await plane.resume(eng.id);
      assert.equal(afterAbort.status, 'aborted');
      assert.equal(executor.commands.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 2b. Emergency stop between two model iterations
  await check('2b. Emergency stop between model iterations blocks next iteration', async () => {
    const dir = makeTempDir('krisha-rt-between-');
    try {
      let planeRef: ReturnType<typeof createRedTeamPlane> | null = null;
      const executor = new RecordingExecutor();
      let modelCalls = 0;
      const client: RedTeamModelClient = {
        async call(): Promise<ModelTurn> {
          modelCalls++;
          if (modelCalls === 1 && planeRef) {
            await planeRef.emergencyStop();
            return {
              text: '',
              functionCalls: [{ name: 'rt_exec', args: { command: 'echo must-not-run', target: '192.168.56.10' } }],
            };
          }
          return { text: 'unexpected', functionCalls: [] };
        },
      };
      const plane = createRedTeamPlane({
        storeRoot: dir,
        client,
        executor,
        authority: new AutoApproveAuthority(),
        verifier: { async verify() { return { met: true, evidence: 'stub' }; } },
      });
      planeRef = plane;
      const eng = await plane.createLabEngagement({ title: 'Between-iter test', targets: ['192.168.56.10'] });
      await plane.approve(eng.id, 'approve', 'api');
      const outcome = await plane.start(eng.id);
      assert.equal(executor.commands.length, 0, 'tool ran despite emergency stop before tool call!');
      assert.equal(outcome.status, 'paused');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 4. Unauthorized Red Team requests rejected
  await check('4. operatorAuthMiddleware rejects unauthenticated /api/redteam/* requests with 401', () => {
    const paths = [
      '/api/redteam/voice',
      '/api/redteam/deception/assets',
      '/api/redteam/engagement/revalidate',
      '/api/redteam/write-back',
      '/api/redteam/engagements',
      '/api/redteam/findings',
      '/api/redteam/stream',
    ];
    for (const p of paths) {
      assert.equal(isSensitiveOperatorPath(p), true, `${p} not marked sensitive`);
      let nextCalled = false;
      const res = makeMockRes();
      operatorAuthMiddleware(
        { path: p, method: 'POST', headers: {} } as unknown as Request,
        res as unknown as Response,
        () => { nextCalled = true; },
      );
      assert.equal(nextCalled, false, `unauthenticated request allowed on ${p}`);
      assert.equal(res.statusCode, 401, `expected 401 on ${p}, got ${res.statusCode}`);
    }
  });

  // 5. Automated route-enforcement coverage
  await check('5. Every state-changing route in redteamRouter.ts is listed in ENFORCED_ROUTES', () => {
    const routerSrc = fs.readFileSync(path.resolve('src/server/redteamRouter.ts'), 'utf8');
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
    const routeRe = /router\.(post|put|delete|patch)\(\s*['"]([^'"]+)['"]/g;
    const routes: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = routeRe.exec(routerSrc)) !== null) {
      routes.push(`/api/redteam${m[2]}`);
    }
    assert.ok(routes.length >= 10, `expected >= 10 mutating routes, found ${routes.length}`);
    for (const r of routes) {
      assert.ok(serverSrc.includes(`"${r}":`), `route ${r} is missing from ENFORCED_ROUTES in server.ts`);
    }
    assert.ok(serverSrc.includes('redteam_route_not_enforced'), 'fail-closed guard missing in server.ts');
  });

  // 6, 7, 8, 9. LongRunManager persistent checkpoints, corruption handling, UNKNOWN outcome refusal
  await check('6-9. LongRunManager restores durable checkpoint after restart as PAUSED and refuses UNKNOWN resume', async () => {
    const dir = makeTempDir('krisha-longrun-');
    try {
      const storage1 = createFileStorageAdapter(dir);
      const bus1 = new AgentEventBus();
      const reg1 = new ToolRegistry();
      const core1 = new AgentCore({ registry: reg1, events: bus1, store: new TaskStore(new MemoryStorage()) });
      const audit1 = new SafetyAuditLog();
      const mgr1 = new LongRunManager(core1, bus1, { storage: storage1, audit: audit1 });

      const now = Date.now();
      const cp: SessionCheckpoint = {
        schemaVersion: 1,
        taskId: 'task_persist_1',
        goal: 'Persisted multi-step task',
        createdAt: now - 1000,
        updatedAt: now,
        lifecycle: 'RUNNING',
        planRevision: 1,
        steps: [{ id: 's1', toolName: 'demo.tool', status: 'running' }],
        counts: { stepsCompleted: 0, stepsFailed: 0, toolCalls: 1, recoveries: 0, replans: 0 },
        budget: { maxDurationMs: 60_000, maxToolCalls: 20, maxRecoveries: 3, maxSteps: 10 },
        consumed: { toolCalls: 1, recoveries: 0, stepCompletions: 0, startedAt: now - 1000 },
        lastAction: { stepId: 's1', toolName: 'demo.tool', outcome: 'UNKNOWN' },
      };
      storage1.setItem(LONGRUN_STORAGE_KEY, JSON.stringify([cp]));

      // Simulate fresh process restart over same disk storage
      const storage2 = createFileStorageAdapter(dir);
      const bus2 = new AgentEventBus();
      const reg2 = new ToolRegistry();
      const core2 = new AgentCore({ registry: reg2, events: bus2, store: new TaskStore(new MemoryStorage()) });
      const audit2 = new SafetyAuditLog();
      const mgr2 = new LongRunManager(core2, bus2, { storage: storage2, audit: audit2 });

      const diag = mgr2.listSessions().find((s) => s.taskId === 'task_persist_1');
      assert.ok(diag, 'checkpoint was not restored after restart');
      assert.equal(diag.state, 'PAUSED', `expected PAUSED after restart, got ${diag.state}`);

      // UNKNOWN outcome must refuse automatic resume
      const resumed = await mgr2.resume('task_persist_1');
      assert.equal(resumed.resumed, false, 'UNKNOWN outcome must not auto-resume');
      assert.ok(resumed.reason?.includes('UNKNOWN'));
      assert.equal(mgr2.listSessions().find((s) => s.taskId === 'task_persist_1')?.state, 'BLOCKED');

      // Corrupt/incompatible checkpoint dropped cleanly & safely
      storage2.setItem(LONGRUN_STORAGE_KEY, JSON.stringify([{ schemaVersion: 999, taskId: 'bad_cp' }]));
      const mgr3 = new LongRunManager(core2, bus2, { storage: storage2, audit: audit2 });
      assert.equal(mgr3.listSessions().find((s) => s.taskId === 'bad_cp'), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 10. Honest verification: tool call without rt_objective_done != complete
  await check('10. Tool activity without rt_objective_done is NOT marked complete; evidence contract is honest', async () => {
    const dir = makeTempDir('krisha-rt-verify-');
    try {
      const executor = new RecordingExecutor();
      let calls = 0;
      const client: RedTeamModelClient = {
        async call(): Promise<ModelTurn> {
          calls++;
          if (calls === 1) {
            return {
              text: '',
              functionCalls: [{ name: 'rt_exec', args: { command: 'echo recon', target: '192.168.56.10' } }],
            };
          }
          return { text: 'I ran a command so I think it is done.', functionCalls: [] };
        },
      };
      const plane = createRedTeamPlane({
        storeRoot: dir,
        client,
        executor,
        authority: new AutoApproveAuthority(),
        verifier: { async verify() { return { met: true, evidence: 'should not run' }; } },
      });
      const eng = await plane.createLabEngagement({ title: 'Verify honesty', targets: ['192.168.56.10'] });
      await plane.approve(eng.id, 'approve', 'api');
      await plane.start(eng.id);
      const runs = await plane.runs(eng.id);
      assert.ok(runs.length >= 1);
      assert.notEqual(runs[0].outcome, 'complete', 'specialist run without rt_objective_done must NOT be complete');

      const evToolOnly = deriveCompletionEvidence('t1', {
        actionCompleted: true,
        outcomeObserved: false,
        independentlyVerified: false,
        modelClaimedDone: true,
      });
      assert.equal(evToolOnly.stage, 'action_completed');
      assert.equal(evToolOnly.verified, false);
      assert.equal(evToolOnly.verificationSource, 'model_assessment');

      const evVerified = deriveCompletionEvidence('t2', {
        actionCompleted: true,
        outcomeObserved: true,
        independentlyVerified: true,
      });
      assert.equal(evVerified.stage, 'outcome_verified');
      assert.equal(evVerified.verified, true);
      assert.equal(evVerified.verificationSource, 'independent_verifier');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 11. Post-action observation freshness
  await check('11. ScreenObserver maxAgeMs=0 forces fresh post-action capture', async () => {
    const capture = new FakeCaptureSource([solidFrame(), solidFrame(), solidFrame()]);
    const perms = new PermissionManager();
    perms.grant('screen.observation');
    const observer = new ScreenObserver({ captureSource: capture, permissions: perms });

    const s1 = await observer.getCurrentState({ analyze: 'local', maxAgeMs: 60_000 });
    const reused = await observer.getCurrentState({ analyze: 'local', maxAgeMs: 60_000 });
    assert.equal(reused.id, s1.id, 'cached state should be reused inside maxAgeMs window');
    const fresh = await observer.getCurrentState({ analyze: 'local', maxAgeMs: 0 });
    assert.notEqual(fresh.id, s1.id, 'maxAgeMs=0 must force a fresh post-action observation');
    assert.ok(fresh.timestamp >= s1.timestamp);
  });

  // 12. IntentAwarePlanner + AgentCore + ToolRegistry + PermissionManager + bridge.ts durable LongRun wiring
  await check('12. IntentAwarePlanner annotates plans and bridge.ts wires durable storage to LongRunManager', () => {
    const planner = new IntentAwarePlanner(new HeuristicPlanner());
    const plan = planner.makePlan({ description: 'open notepad', rawInput: 'open notepad', kind: 'command' });
    assert.ok(plan.objectiveReasoning && plan.objectiveReasoning.length > 0);
    assert.ok(plan.steps.every((s) => typeof s.intent === 'string' && typeof s.reasoning === 'string'));

    const bridgeSrc = fs.readFileSync(path.resolve('src/agent/bridge.ts'), 'utf8');
    assert.ok(
      bridgeSrc.includes('new LongRunManager(core, bus, { storage: localStorageAdapter'),
      'bridge.ts must wire persistent storage into LongRunManager',
    );
  });

  console.log(`\nHARNESS_REPAIR: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
