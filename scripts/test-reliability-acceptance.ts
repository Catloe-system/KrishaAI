/**
 * Feature-specific reliability acceptance suite (deterministic mocks).
 *
 * Every check has an explicit pass/fail criterion. Results are grouped by
 * feature and printed as a feature-by-feature acceptance summary.
 *
 * Labels:
 *   MOCKED       — deterministic fakes (drivers, binaries, capture, clock...)
 *   REAL-FILE-IO — real local files written/read in a temp folder (no model,
 *                  no network, no desktop interaction)
 *   STATIC       — source wiring assertion only (runtime UI is UNVERIFIED)
 *
 * Real desktop/browser/microphone checks are in scripts/real-machine-reliability.ts
 * and are labelled REAL-MACHINE there.
 *
 * Usage: npx tsx scripts/test-reliability-acceptance.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createSpreadsheet, readSpreadsheet, editSpreadsheet, createPresentation } from '../officeCore';
import {
  classifyStep,
  extractGoal,
  extractTextFileCreationRequest,
  extractWhatsAppFileRequest,
  extractWhatsAppExistingFileRequest,
  HeuristicPlanner,
  isComputerAchieveRequest,
} from '../src/agent/planner';
import { AgentCore } from '../src/agent/agentCore';
import { AgentEventBus } from '../src/agent/events';
import { TaskStore, MemoryStorage } from '../src/agent/taskState';
import { ToolRegistry } from '../src/agent/toolRegistry';
import { PermissionManager } from '../src/agent/permissions';
import { ok } from '../src/agent/types';
import type { AgentTool } from '../src/agent/types';
import { FilesystemService, ApplicationService } from '../src/agent/system/systemServices';
import { FakeFsBackend, FakeAppBackend } from '../src/agent/system/fakeSystem';
import { createSystemTools } from '../src/agent/system/systemTools';
import { createScreenTools } from '../src/agent/vision/screenTools';
import { ScreenObserver } from '../src/agent/vision/screenObserver';
import { FakeCaptureSource, HangingCaptureSource, solidFrame, splitFrame } from '../src/agent/vision/fakeCapture';
import { ComputerControlService } from '../src/agent/computer/computerControl';
import { FakeMouseBackend } from '../src/agent/computer/fakeMouse';
import { createMouseTools } from '../src/agent/computer/mouseTools';
import { createWhatsAppSendFileTool } from '../src/agent/computerUseGoal/computerAchieveTool';
import { achieveGoal } from '../src/agent/computerUseGoal/achieve';
import { runGoal } from '../src/agent/computerUseGoal/goalRunner';
import type { Action, ComputerDriver, Decider, Decision, Observation, RawObservation } from '../src/agent/computerUseGoal/computerUseTypes';
import { FakeClock, SimDesktop } from '../src/agent/computerUseGoal/simDesktop';
import { WakeWordManager, setSpeechRecognitionFactoryForTests, isSpeakerEcho } from '../src/utils/wakeWordListener';
import {
  ConversationTurnManager,
  DEFAULT_WAKE_SESSION_COMMANDS,
} from '../src/utils/conversationTurnManager';
import { VoiceSessionController } from '../src/utils/voiceSessionController';
import { RuntimeWatchdog } from '../src/utils/runtimeWatchdog';
import type { RuntimeWatchdogEvent } from '../src/utils/runtimeWatchdog';
import type { VisionAnalysis, VisionProvider } from '../src/agent/vision/visionTypes';

// ------------------------------------------------------------------ reporting

type Label = 'MOCKED' | 'REAL-FILE-IO' | 'STATIC' | 'UNVERIFIED';
interface Result {
  feature: string;
  criterion: string;
  label: Label;
  status: 'PASS' | 'FAIL' | 'UNVERIFIED';
  evidence: string;
}

const results: Result[] = [];
let currentFeature = '';

function feature(name: string): void {
  currentFeature = name;
  console.log(`\n=== ${name} ===`);
}

async function check(label: Label, criterion: string, fn: () => Promise<string | void> | string | void): Promise<void> {
  try {
    const evidence = (await fn()) ?? '';
    results.push({ feature: currentFeature, criterion, label, status: 'PASS', evidence: String(evidence).slice(0, 300) });
    console.log(`  PASS [${label}] ${criterion}${evidence ? ` — ${evidence}` : ''}`);
  } catch (err: any) {
    results.push({ feature: currentFeature, criterion, label, status: 'FAIL', evidence: String(err?.message || err).slice(0, 300) });
    console.log(`  FAIL [${label}] ${criterion} — ${String(err?.message || err).slice(0, 200)}`);
  }
}

function unverified(criterion: string, reason: string): void {
  results.push({ feature: currentFeature, criterion, label: 'UNVERIFIED', status: 'UNVERIFIED', evidence: reason });
  console.log(`  UNVERIFIED ${criterion} — ${reason}`);
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'krisha-reliability-'));

// =================================================================== planning

async function planningTests(): Promise<void> {
  feature('Task planning and execution');
  const planner = new HeuristicPlanner();
  const stepsOf = (text: string) => planner.makePlan(extractGoal(text)).steps.map((s) => s.toolName);

  await check('MOCKED', 'routing: TXT creation -> filesystem.create then read back', () => {
    const steps = stepsOf('create a text file named meeting notes with content Hello world');
    assert(steps[0] === 'filesystem.create', `first step ${steps.join(',')}`);
    assert(steps.includes('filesystem.read'), `missing read step: ${steps.join(',')}`);
    return steps.join(' -> ');
  });

  await check('MOCKED', 'routing: spreadsheet create/read -> spreadsheet tools', () => {
    const create = classifyStep('create spreadsheet budget.xlsx with columns Date, Item, Amount')?.toolName;
    const read = classifyStep('read the spreadsheet budget.xlsx')?.toolName;
    assert(create === 'spreadsheet.create', `create routed to ${create}`);
    assert(read === 'spreadsheet.read', `read routed to ${read}`);
    return `${create}, ${read}`;
  });

  await check('MOCKED', 'routing: presentation generate/create -> presentation tools', () => {
    const gen = classifyStep('create a presentation about photosynthesis for class 10')?.toolName;
    const make = classifyStep('make a pptx named demo.pptx with slides: Intro; Data; Conclusion')?.toolName;
    assert(gen === 'presentation.generate', `generate routed to ${gen}`);
    assert(make === 'presentation.create', `create routed to ${make}`);
    return `${gen}, ${make}`;
  });

  await check('MOCKED', 'routing: create-file-and-send WhatsApp plan keeps the create step', () => {
    const text = 'create a text file named hello world with content Hi Alex and send it to the chat named Alex on WhatsApp';
    const steps = stepsOf(text);
    const joined = steps.join(' -> ');
    assert(steps[0] === 'filesystem.create', `create step dropped: ${joined}`);
    assert(steps.indexOf('filesystem.read') < steps.indexOf('whatsapp.send_file'), `order wrong: ${joined}`);
    assert(steps.includes('whatsapp.send_file'), `send step missing: ${joined}`);
    return joined;
  });

  await check('MOCKED', 'routing: screen goal / compound screen actions -> single computer.achieve step', () => {
    const g1 = stepsOf('open Calculator and do 1+1');
    const g2 = stepsOf('click the Save button then type hello');
    const g3 = stepsOf('type hello then click Save');
    assert(JSON.stringify(g1) === JSON.stringify(['computer.achieve']), `calculator goal: ${g1.join(',')}`);
    assert(JSON.stringify(g2) === JSON.stringify(['computer.achieve']), `click->type: ${g2.join(',')}`);
    assert(JSON.stringify(g3) === JSON.stringify(['computer.achieve']), `type->click: ${g3.join(',')}`);
    assert(isComputerAchieveRequest('type hello then click Save'), 'whole mixed sequence not recognized');
    return `${g1} | ${g2} | ${g3}`;
  });

  await check('MOCKED', 'multi-step completion: AgentCore runs ordered steps and completes', async () => {
    const bus = new AgentEventBus();
    const registry = new ToolRegistry(bus);
    const order: string[] = [];
    const mk = (name: string): AgentTool => ({
      name,
      description: '',
      category: 'test',
      riskLevel: 'low',
      execute: async () => {
        order.push(name);
        return ok({ output: { summary: `${name} done` } });
      },
    });
    registry.register(mk('test.step_a'));
    registry.register(mk('test.step_b'));
    const core = new AgentCore({ registry, events: bus, store: new TaskStore(new MemoryStorage()), permissions: new PermissionManager() });
    // Force a deterministic plan without depending on classifier coverage.
    Object.defineProperty(core, 'planner', {
      value: {
        makePlan: () => ({
          goal: { description: 'two steps', rawInput: 'two steps', kind: 'command' },
          steps: [
            { id: 's1', description: 'A', toolName: 'test.step_a', input: {}, status: 'pending', attempts: 0 },
            { id: 's2', description: 'B', toolName: 'test.step_b', input: {}, status: 'pending', attempts: 0 },
          ],
          createdAt: Date.now(),
          revision: 1,
        }),
        proposeAlternative: () => null,
      },
      configurable: true,
    });
    // Bypass PlanningEngine validation: registry has no permissions needed.
    const task = await core.submit('two steps');
    assert(task.status === 'completed', `status ${task.status}`);
    assert(order.join(',') === 'test.step_a,test.step_b', `order ${order.join(',')}`);
    return `order=${order.join(' -> ')}, status=${task.status}`;
  });

  await check('MOCKED', 'retry limit: always-failing tool stops at maxAttempts and reports failure honestly', async () => {
    const registry = new ToolRegistry(new AgentEventBus());
    let calls = 0;
    registry.register({
      name: 'test.fail',
      description: '',
      category: 'test',
      riskLevel: 'low',
      execute: async () => {
        calls++;
        return { success: false, error: 'backend temporarily unavailable', errorKind: 'execution_error', retryable: true } as any;
      },
    });
    const core = new AgentCore({
      registry,
      events: new AgentEventBus(),
      store: new TaskStore(new MemoryStorage()),
      permissions: new PermissionManager(),
      maxAttemptsPerStep: 2,
      retryDelayMs: 1,
    });
    Object.defineProperty(core, 'planner', {
      value: {
        makePlan: () => ({
          goal: { description: 'fail', rawInput: 'fail', kind: 'command' },
          steps: [{ id: 's1', description: 'failing step', toolName: 'test.fail', input: {}, status: 'pending', attempts: 0 }],
          createdAt: Date.now(),
          revision: 1,
        }),
        proposeAlternative: () => null,
      },
      configurable: true,
    });
    const task = await core.submit('fail');
    assert(calls <= 2, `retried too many times: ${calls}`);
    assert(task.status === 'failed', `expected failed, got ${task.status}`);
    assert(task.summary!.toLowerCase().includes('fail') || Boolean(task.error), 'summary does not report failure');
    return `attempts=${calls}, status=${task.status}`;
  });

  await check('MOCKED', 'planner loop prevention: repeating no-effect action stops with honest failure', async () => {
    const clock = new FakeClock();
    const driver: ComputerDriver = {
      capabilities: { activeWindow: true, visibleText: true, readElement: false, launch: false, focus: false },
      observe: async () => ({ activeWindow: { title: 'Editor' }, visibleText: 'blank page', fingerprint: 'same' }),
      perform: async () => undefined,
    };
    let calls = 0;
    const decider: Decider = {
      usesModel: false,
      decide: async () => {
        calls++;
        return { kind: 'act', action: { type: 'click', x: 10, y: 10 }, reason: 'click it again' };
      },
    };
    const r = await runGoal({ goal: 'click the button', driver, decider, clock, limits: { maxSameAction: 3 } });
    assert(r.status === 'failed', `expected failed, got ${r.status}`);
    assert(/repeating|no effect|stuck/i.test(r.reason ?? ''), `unclear reason: ${r.reason}`);
    assert(calls <= 5, `loop not bounded: ${calls} decisions`);
    return `status=${r.status}, decisions=${calls}, reason=${r.reason}`;
  });

  await check('MOCKED', 'honest failure: done claim with no action is rejected', async () => {
    const clock = new FakeClock();
    const driver: ComputerDriver = {
      capabilities: { activeWindow: true, visibleText: true, readElement: false, launch: false, focus: false },
      observe: async () => ({ activeWindow: { title: 'Editor' }, visibleText: 'nothing done', fingerprint: 'x' }),
      perform: async () => undefined,
    };
    const decider: Decider = {
      usesModel: false,
      decide: async () => ({ kind: 'done', summary: 'all done', evidence: { quote: 'nothing done' } }),
    };
    const r = await runGoal({ goal: 'do the thing', driver, decider, clock, limits: { maxDoneRejections: 2 } });
    assert(r.status === 'failed', `expected failed, got ${r.status}`);
    assert(r.verified === false, 'unverified work must not be verified');
    assert(r.stats.actions === 0, `actions ${r.stats.actions}`);
    return `status=${r.status}, verified=${r.verified}, actions=${r.stats.actions}`;
  });

  await check('MOCKED', 'non-retryable failure is not retried', async () => {
    const registry = new ToolRegistry(new AgentEventBus());
    let calls = 0;
    registry.register({
      name: 'test.denied',
      description: '',
      category: 'test',
      riskLevel: 'low',
      execute: async () => {
        calls++;
        return { success: false, error: 'invalid permission', errorKind: 'permission_denied', retryable: false } as any;
      },
    });
    const core = new AgentCore({
      registry,
      events: new AgentEventBus(),
      store: new TaskStore(new MemoryStorage()),
      permissions: new PermissionManager(),
      maxAttemptsPerStep: 4,
      retryDelayMs: 1,
    });
    Object.defineProperty(core, 'planner', {
      value: {
        makePlan: () => ({
          goal: { description: 'denied', rawInput: 'denied', kind: 'command' },
          steps: [{ id: 's1', description: 'denied step', toolName: 'test.denied', input: {}, status: 'pending', attempts: 0 }],
          createdAt: Date.now(),
          revision: 1,
        }),
        proposeAlternative: () => null,
      },
      configurable: true,
    });
    const task = await core.submit('denied');
    assert(calls === 1, `non-retryable retried: ${calls}`);
    assert(task.status === 'failed', `status ${task.status}`);
    return `attempts=${calls}`;
  });
}

// =================================================================== computer

async function computerTests(): Promise<void> {
  feature('Computer control');
  const world = (o: Record<string, unknown> = {}) => {
    const clock = new FakeClock();
    const sim = new SimDesktop({ clock, ...(o as any) });
    clock.onAdvance = () => sim.pump();
    return { clock, sim };
  };

  await check('MOCKED', 'normal: open Calculator, type 1+1, Enter, verify final screen shows 2', async () => {
    const w = world();
    const r = await achieveGoal('open Calculator and do 1+1', { driver: w.sim.driver, clock: w.clock });
    assert(r.status === 'success', `${r.status}: ${r.message}`);
    assert(r.verified === true, 'not independently verified');
    assert(w.sim.calc.display === '2', `display ${w.sim.calc.display}`);
    return `verified=true, display=${w.sim.calc.display}, actions=${r.stats.actions}`;
  });

  await check('MOCKED', 'focus change: a window steals focus; nothing is typed into the wrong window', async () => {
    const w = world({ stealFocus: 'once' });
    const r = await achieveGoal('open Calculator and do 1+1', { driver: w.sim.driver, clock: w.clock });
    assert(r.status === 'success', `${r.status}: ${r.message}`);
    assert(w.sim.stray.length === 0, `stray input: ${JSON.stringify(w.sim.stray)}`);
    return `verified=true, stray=0`;
  });

  await check('MOCKED', 'missed keystrokes: dropped characters are recovered and the result is verified', async () => {
    const w = world({ dropChars: { count: 2 } });
    const r = await achieveGoal('open Calculator and do 1+1', { driver: w.sim.driver, clock: w.clock });
    assert(r.status === 'success', `${r.status}: ${r.message}`);
    assert(w.sim.calc.display === '2', `display ${w.sim.calc.display}`);
    return `display=${w.sim.calc.display}, actions=${r.stats.actions}`;
  });

  await check('MOCKED', 'delayed response: slow app launch still completes and is verified', async () => {
    const w = world({ launchDelayMs: 2500 });
    const r = await achieveGoal('open Calculator and do 1+1', { driver: w.sim.driver, clock: w.clock });
    assert(r.status === 'success', `${r.status}: ${r.message}`);
    assert(w.sim.calc.display === '2', `display ${w.sim.calc.display}`);
    return `status=success after simulated 2.5s launch delay`;
  });

  await check('MOCKED', 'timeout: step budget stops a non-finishing goal and reports budget_exhausted', async () => {
    const w = world();
    const decider: Decider = {
      usesModel: false,
      decide: async () => ({ kind: 'act', action: { type: 'wait', ms: 10 }, reason: 'waiting forever' }),
    };
    const r = await runGoal({
      goal: 'wait forever',
      driver: w.sim.driver,
      decider,
      clock: w.clock,
      limits: { maxSteps: 3 },
    });
    assert(r.status === 'budget_exhausted', `status ${r.status}`);
    assert(r.verified === false, 'budget exhaustion cannot be verified');
    return `status=${r.status}, steps=${r.stats.steps}`;
  });

  await check('MOCKED', 'unavailable screen: capture error fails honestly instead of claiming success', async () => {
    const driver: ComputerDriver = {
      capabilities: { activeWindow: false, visibleText: false, readElement: false, launch: false, focus: false },
      observe: async () => {
        throw new Error('screen capture unavailable');
      },
      perform: async () => undefined,
    };
    const decider: Decider = { usesModel: false, decide: async () => ({ kind: 'done', summary: 'done' }) };
    const r = await runGoal({ goal: 'do something', driver, decider, clock: new FakeClock() });
    assert(r.status === 'failed', `status ${r.status}`);
    assert(r.verified === false, 'must not be verified');
    assert(/could not capture/i.test(r.message), `message: ${r.message}`);
    return r.message.slice(0, 80);
  });
}

// =================================================================== screen

async function screenTests(): Promise<void> {
  feature('Screen observation');
  const analysis: { current: Partial<VisionAnalysis> } = {
    current: {
      elements: [{ type: 'button', text: 'Save', bounds: { x: 0.5, y: 0.5, width: 0.2, height: 0.1 }, confidence: 0.9, actionable: true }],
      texts: [{ text: 'Save', kind: 'button_label', bounds: { x: 0.5, y: 0.5, width: 0.2, height: 0.1 }, confidence: 0.9 }],
    },
  };
  const provider: VisionProvider = {
    name: 'scripted',
    available: () => true,
    analyze: async () => ({
      provider: 'scripted',
      summary: 'Editor with a Save button',
      texts: [],
      elements: [],
      dialogs: [],
      errors: [],
      warnings: [],
      confidence: 0.9,
      ...analysis.current,
    }),
  };
  const source = new FakeCaptureSource([solidFrame(192, 108, 40), solidFrame(192, 108, 200)]);
  const permissions = new PermissionManager();
  permissions.grant('screen.observation');
  const observer = new ScreenObserver({ captureSource: source, permissions, providers: [provider], captureTimeoutMs: 2000 });
  const registry = new ToolRegistry();
  registry.registerAll(createScreenTools(observer));
  const ctx = { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {}, permissions };

  await check('MOCKED', 'schema: valid arguments pass validation and return usable screen evidence', async () => {
    const res = await registry.execute('screen.observe', { analyze: 'local', question: 'what is visible?' }, ctx);
    assert(res.success, `failed: ${res.error}`);
    const out = res.output as any;
    assert(typeof out.stateId === 'string' && out.stateId.length > 0, 'no stateId');
    assert(Array.isArray(out.texts) && out.texts.some((t: any) => t.text === 'Save'), 'no text evidence');
    assert(out.activeWindow?.title, 'no active window evidence');
    return `stateId=${out.stateId}, texts=${out.texts.length}`;
  });

  await check('MOCKED', 'schema: invalid enum, wrong type, and unknown key are rejected with invalid_input', async () => {
    const badEnum = await registry.execute('screen.observe', { analyze: 'invalid-mode' }, ctx);
    const badType = await registry.execute('screen.observe', { maxAgeMs: 'soon' }, ctx);
    const unknown = await registry.execute('screen.observe', { bogus: true }, ctx);
    assert(!badEnum.success && badEnum.errorKind === 'invalid_input', `enum: ${badEnum.errorKind}`);
    assert(!badType.success && badType.errorKind === 'invalid_input', `type: ${badType.errorKind}`);
    assert(!unknown.success && unknown.errorKind === 'invalid_input', `unknown: ${unknown.errorKind}`);
    return 'all rejected before execution';
  });

  await check('MOCKED', 'permission denied: observation returns structured permission_denied', async () => {
    const noPerm = new ScreenObserver({ captureSource: source, permissions: new PermissionManager(), providers: [provider] });
    const r = new ToolRegistry();
    r.registerAll(createScreenTools(noPerm));
    const res = await r.execute('screen.observe', {}, { ...ctx, permissions: new PermissionManager() });
    assert(!res.success && res.errorKind === 'permission_denied', `got ${res.errorKind}`);
    return `errorKind=${res.errorKind}`;
  });

  await check('MOCKED', 'unavailable observation: capture failure reported honestly as retryable failure', async () => {
    const broken = {
      capture: async () => {
        throw new Error('capture device missing');
      },
      getActiveWindowInfo: () => ({ available: false, source: 'unavailable' as const }),
      stop: () => undefined,
    };
    const obs = new ScreenObserver({ captureSource: broken as any, permissions, providers: [provider] });
    const r = new ToolRegistry();
    r.registerAll(createScreenTools(obs));
    const res = await r.execute('screen.observe', {}, ctx);
    assert(!res.success, 'capture failure was reported as success');
    assert(res.errorKind === 'execution_error' && res.retryable === true, `kind=${res.errorKind}, retryable=${res.retryable}`);
    return `errorKind=${res.errorKind}, retryable=${res.retryable}`;
  });

  await check('MOCKED', 'transient failure recovery: the next observation succeeds with evidence', async () => {
    let failOnce = true;
    const flaky = {
      capture: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('temporary capture glitch');
        }
        return solidFrame(192, 108, 80);
      },
      getActiveWindowInfo: () => ({ available: true, title: 'Editor', surface: 'window' as const, source: 'display_media_track' as const }),
      stop: () => undefined,
    };
    const obs = new ScreenObserver({ captureSource: flaky as any, permissions, providers: [provider] });
    let firstError = '';
    try {
      await obs.getCurrentState({ maxAgeMs: 0 });
    } catch (e: any) {
      firstError = String(e?.kind ?? e?.message);
    }
    const state = await obs.getCurrentState({ maxAgeMs: 0 });
    assert(firstError.length > 0, 'first failure was swallowed');
    assert(Boolean(state.id) && state.activeWindow.title === 'Editor', 'recovery observation missing evidence');
    return `first=${firstError}, recovered=${state.id}`;
  });

  await check('MOCKED', 'timeout: hanging capture times out as a structured timeout failure', async () => {
    const obs = new ScreenObserver({ captureSource: new HangingCaptureSource(), permissions, providers: [provider], captureTimeoutMs: 40 });
    const r = new ToolRegistry();
    r.registerAll(createScreenTools(obs));
    const res = await r.execute('screen.observe', { maxAgeMs: 0 }, ctx);
    assert(!res.success && res.errorKind === 'timeout', `kind=${res.errorKind}`);
    assert(res.retryable === true, 'timeout should be retryable');
    return `errorKind=${res.errorKind}, retryable=${res.retryable}`;
  });
}

// =================================================================== TXT

async function txtTests(): Promise<void> {
  feature('TXT creation');
  const fsBackend = new FakeFsBackend();
  const permissions = new PermissionManager();
  permissions.grant('filesystem.read');
  permissions.grant('filesystem.write');
  const service = new FilesystemService({ fs: fsBackend });
  const apps = new ApplicationService({ fs: fsBackend, apps: new FakeAppBackend() });
  const registry = new ToolRegistry();
  registry.registerAll(createSystemTools(service, apps));
  const ctx = { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {}, permissions };

  const name = 'meeting notes.txt';
  const target = `C:\\Users\\test\\Documents\\${name}`;
  const content = 'Line one: exact text!\nLine two — "quoted" & symbols.';

  await check('MOCKED', 'planner extraction keeps names with spaces and exact content', () => {
    const req = extractTextFileCreationRequest('create a text file named meeting notes with content: Line one: exact text!');
    assert(Boolean(req), 'no request parsed');
    assert(req!.fileName === 'meeting notes.txt', `fileName=${req!.fileName}`);
    assert(req!.content === 'Line one: exact text!', `content=${req!.content}`);
    return `fileName=${req!.fileName}`;
  });

  await check('MOCKED', 'create with exact name + content; reopen and verify saved contents', async () => {
    const created = await registry.execute('filesystem.create', { path: target, type: 'file', content }, ctx);
    assert(created.success, `create failed: ${created.error}`);
    assert((created.output as any).verified === true, 'creation not verified');
    const read = await registry.execute('filesystem.read', { path: target }, ctx);
    assert(read.success, `read failed: ${read.error}`);
    assert((read.output as any).content === content, `content mismatch: ${JSON.stringify((read.output as any).content)}`);
    assert(fsBackend.tree.has(target), 'file not present in backend');
    return `verified=true, ${content.length} chars round-tripped`;
  });

  await check('MOCKED', 'overwrite protection: creating the same file again is refused', async () => {
    const again = await registry.execute('filesystem.create', { path: target, type: 'file', content: 'other' }, ctx);
    assert(!again.success, 'duplicate create was accepted');
    assert((again.error ?? '').toLowerCase().includes('exist'), `error=${again.error}`);
    return bothOr(again.error);
  });

  await check('MOCKED', 'content verification: a mismatched read-back is reported as unverified', async () => {
    const corruptFs = new FakeFsBackend();
    const origRead = corruptFs.read.bind(corruptFs);
    corruptFs.read = async (p: string) => {
      const r = await origRead(p);
      if (r.success && r.result) return { ...r, result: { ...r.result, content: 'CORRUPTED' } };
      return r;
    };
    const svc = new FilesystemService({ fs: corruptFs });
    const badPath = 'C:\\Users\\test\\Documents\\corrupt check.txt';
    const res = await svc.create(badPath, 'file', 'expected content');
    assert(res.verified === false, 'corrupt content was reported as verified');
    assert(res.uncertain === true, 'mismatch not marked uncertain');
    return `verified=${res.verified}, note=${res.verificationNote}`;
  });

  await check('MOCKED', 'permission gate: creation denied without filesystem.write', async () => {
    const ro = new PermissionManager();
    ro.grant('filesystem.read');
    const res = await registry.execute('filesystem.create', { path: 'C:\\Users\\test\\Documents\\x.txt', type: 'file', content: 'x' }, { ...ctx, permissions: ro });
    assert(!res.success && res.errorKind === 'permission_denied', `kind=${res.errorKind}`);
    return `errorKind=${res.errorKind}`;
  });
}

function bothOr(text: string | undefined): string {
  return text ? text.slice(0, 90) : 'refused';
}

// =================================================================== office

async function loadExcelJs(): Promise<any> {
  const mod: any = await import('exceljs');
  return mod.default ?? mod;
}
async function loadJSZip(): Promise<any> {
  const mod: any = await import('jszip');
  return mod.default ?? mod;
}

async function officeTests(): Promise<void> {
  const exceljs = await loadExcelJs();
  const JSZip = await loadJSZip();

  // ----------------------------------------------------------- PowerPoint
  feature('PowerPoint generation');
  const pptxPath = path.join(tmpRoot, 'reliability deck.pptx');
  const slides = [
    { title: 'Overview', bullets: ['Created locally', 'Verified after write'], notes: 'speaker note one' },
    { title: 'Evidence', bullets: ['Slide count checked', 'Text content checked'] },
    { title: 'End', bullets: ['Reopened from disk'] },
  ];

  await check('REAL-FILE-IO', 'create .pptx: format, output path, slide count, verified flag', async () => {
    const res = await createPresentation({ path: pptxPath, title: 'Reliability Deck', slides });
    assert(res.kind === 'pptx', `kind=${res.kind}`);
    assert(res.path.toLowerCase().endsWith('.pptx'), `path=${res.path}`);
    assert(fs.existsSync(res.path), 'file missing on disk');
    assert(res.path === path.resolve(pptxPath), `unexpected output path ${res.path}`);
    assert(res.slides === 3, `slides=${res.slides}`);
    assert(res.verified === true, `verification failed: ${res.verificationNote}`);
    assert(res.bytes > 1000, `bytes=${res.bytes}`);
    return `bytes=${res.bytes}, slides=${res.slides}, note=${res.verificationNote}`;
  });

  await check('REAL-FILE-IO', 'reopen file: ZIP container, exact slide count, titles and bullets present', async () => {
    const zip = await JSZip.loadAsync(fs.readFileSync(path.resolve(pptxPath)));
    const slidePaths = Object.keys(zip.files).filter((p: string) => /^ppt\/slides\/slide\d+\.xml$/.test(p));
    assert(slidePaths.length === 3, `slide files=${slidePaths.length}`);
    const all: string[] = [];
    for (const p of slidePaths) {
      const xml = await zip.files[p].async('string');
      all.push(...[...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m: any) => m[1]));
    }
    const joined = all.join('\n');
    for (const s of slides) {
      assert(joined.includes(s.title), `missing title ${s.title}`);
      for (const b of s.bullets) assert(joined.includes(b), `missing bullet ${b}`);
    }
    return `reopened ${slidePaths.length} slides, all titles/bullets found`;
  });

  await check('REAL-FILE-IO', 'boundaries: overwrite refusal + opt-in replace, empty deck refused', async () => {
    let overwriteErr = '';
    try {
      await createPresentation({ path: pptxPath, slides });
    } catch (e: any) {
      overwriteErr = String(e?.message || e);
    }
    assert(/already exists/.test(overwriteErr), `overwrite refusal missing: ${overwriteErr}`);
    const replaced = await createPresentation({ path: pptxPath, slides: slides.slice(0, 2), overwrite: true });
    assert(replaced.verified === true && replaced.slides === 2, 'overwrite did not verify');
    let emptyErr = '';
    try {
      await createPresentation({ path: path.join(tmpRoot, 'empty.pptx'), slides: [] });
    } catch (e: any) {
      emptyErr = String(e?.message || e);
    }
    assert(/at least one slide/i.test(emptyErr), `empty deck error: ${emptyErr}`);
    return 'overwrite refused, overwrite:true verified, empty refused';
  });

  // ----------------------------------------------------------- Spreadsheet
  feature('Spreadsheet generation');
  const xlsxPath = path.join(tmpRoot, 'budget check.xlsx');
  const sheets = [
    {
      name: 'Budget',
      rows: [
        ['Item', 'Qty', 'Price', 'Total'],
        ['Pen', 3, 1.5, '=B2*C2'],
        ['Notebook', 2, 4.25, '=B3*C3'],
      ],
    },
    { name: 'Notes', rows: [['Note', 'Text'], [1, 'Local only']] },
  ];

  await check('REAL-FILE-IO', 'create .xlsx: format, sheet names, cell values, formula storage, verified', async () => {
    const res = await createSpreadsheet({ path: xlsxPath, sheets });
    assert(res.kind === 'xlsx', `kind=${res.kind}`);
    assert(res.path.toLowerCase().endsWith('.xlsx'), `path=${res.path}`);
    assert(fs.existsSync(res.path), 'file missing');
    assert(res.verified === true, `not verified: ${res.verificationNote}`);
    assert(res.sheets?.map((s) => s.name).join(',') === 'Budget,Notes', `sheets=${JSON.stringify(res.sheets)}`);
    const wb = new exceljs.Workbook();
    await wb.xlsx.readFile(path.resolve(xlsxPath));
    assert(wb.worksheets.map((w: any) => w.name).join(',') === 'Budget,Notes', 'sheet names mismatch on reopen');
    const ws = wb.getWorksheet('Budget');
    assert(ws.getCell('A2').value === 'Pen', `A2=${ws.getCell('A2').value}`);
    assert(ws.getCell('B2').value === 3, `B2=${ws.getCell('B2').value}`);
    assert(ws.getCell('C3').value === 4.25, `C3=${ws.getCell('C3').value}`);
    assert(ws.getCell('D2').value?.formula === 'B2*C2', `D2 formula=${JSON.stringify(ws.getCell('D2').value)}`);
    assert(ws.getCell('D3').value?.formula === 'B3*C3', `D3 formula=${JSON.stringify(ws.getCell('D3').value)}`);
    return `sheets=Budget,Notes; formula D2=${ws.getCell('D2').value.formula}`;
  });

  await check('REAL-FILE-IO', 'read back via API: sheet metadata, cell values, formula text, names match', async () => {
    const read = await readSpreadsheet({ path: xlsxPath, sheet: 'Budget' });
    assert(read.sheets.length === 2, `sheet count ${read.sheets.length}`);
    assert(read.sheets[0].name === 'Budget' && read.sheets[1].name === 'Notes', 'sheet names wrong');
    const rows = read.sheet!.rows;
    assert(rows.length === 3, `rows=${rows.length}`);
    assert(rows[1][0] === 'Pen' && rows[1][1] === 3 && rows[1][2] === 1.5, `row 2=${JSON.stringify(rows[1])}`);
    // Regression: formula cells must read back as '=FORMULA', never '[object Object]'.
    assert(rows[1][3] === '=B2*C2', `formula cell D2 read as ${JSON.stringify(rows[1][3])}`);
    assert(rows[2][3] === '=B3*C3', `formula cell D3 read as ${JSON.stringify(rows[2][3])}`);
    return `sheets=${read.sheets.map((s) => s.name).join(',')}, rows=${rows.length}, D2=${rows[1][3]}`;
  });

  await check('REAL-FILE-IO', 'edit workbook: set_cells, append_rows, add_sheet all verified and readable', async () => {
    const edited = await editSpreadsheet({
      path: xlsxPath,
      ops: [
        { type: 'set_cells', sheet: 'Budget', cells: [{ cell: 'A4', value: 'Pencil' }, { cell: 'B4', value: 10 }] },
        { type: 'append_rows', sheet: 'Budget', rows: [['Eraser', 4, 0.5, '=B5*C5']] },
        { type: 'add_sheet', name: 'Summary', rows: [['Total rows', 5]] },
      ],
    });
    assert(edited.verified === true, `not verified: ${edited.verificationNote}`);
    const wb = new exceljs.Workbook();
    await wb.xlsx.readFile(path.resolve(xlsxPath));
    assert(wb.getWorksheet('Budget').getCell('A4').value === 'Pencil', 'set_cells A4 mismatch');
    assert(wb.getWorksheet('Budget').getCell('A5').value === 'Eraser', 'append_rows A5 mismatch');
    assert(wb.getWorksheet('Budget').getCell('D5').value?.formula === 'B5*C5', 'append formula missing');
    assert(wb.getWorksheet('Summary').getCell('B1').value === 5, 'add_sheet value mismatch');
    const readBack = await readSpreadsheet({ path: xlsxPath, sheet: 'Budget' });
    assert(readBack.sheet!.rows[4][3] === '=B5*C5', `appended formula read as ${JSON.stringify(readBack.sheet!.rows[4][3])}`);
    return `verified=true, set_cells/append_rows/add_sheet confirmed by reopen; formula readback=${readBack.sheet!.rows[4][3]}`;
  });

  await check('REAL-FILE-IO', 'boundaries: overwrite refused, forbidden sheet name refused', async () => {
    let overwriteErr = '';
    try {
      await createSpreadsheet({ path: xlsxPath, sheets });
    } catch (e: any) {
      overwriteErr = String(e?.message || e);
    }
    assert(/already exists/.test(overwriteErr), `overwrite refusal missing: ${overwriteErr}`);
    let badNameErr = '';
    try {
      await createSpreadsheet({ path: path.join(tmpRoot, 'bad.xlsx'), sheets: [{ name: 'Bad/Name', rows: [['x']] }] });
    } catch (e: any) {
      badNameErr = String(e?.message || e);
    }
    assert(/forbidden characters/.test(badNameErr), `bad sheet error: ${badNameErr}`);
    return 'overwrite refused; forbidden sheet name refused';
  });
}

// =================================================================== WhatsApp

function makeWhatsAppDriver(scenario: 'success' | 'no-action' | 'bad-quote') {
  let visible = 'WhatsApp\nChats';
  let sends = 0;
  const driver: ComputerDriver = {
    capabilities: { activeWindow: true, visibleText: true, readElement: false, launch: false, focus: false },
    observe: async (): Promise<RawObservation> => ({
      activeWindow: { title: 'WhatsApp' },
      visibleText: visible,
      fingerprint: `${visible.length}:${sends}`,
    }),
    perform: async (action: Action) => {
      if (action.type === 'click') {
        sends += 1;
        visible = 'WhatsApp\nChat: Alex\nYou\nhello world.txt sent';
      }
    },
  };
  let call = 0;
  const visionCall = async (): Promise<string> => {
    call += 1;
    if (scenario === 'success') {
      if (call === 1) return JSON.stringify({ kind: 'act', action: { type: 'click', x: 20, y: 20 }, reason: 'open chat' });
      return JSON.stringify({ kind: 'done', summary: 'sent the file', evidence: { quote: 'hello world.txt sent' } });
    }
    if (scenario === 'no-action') {
      return JSON.stringify({ kind: 'done', summary: 'sent', evidence: { quote: 'hello world.txt sent' } });
    }
    if (call === 1) return JSON.stringify({ kind: 'act', action: { type: 'click', x: 20, y: 20 }, reason: 'open chat' });
    return JSON.stringify({ kind: 'done', summary: 'sent', evidence: { quote: 'not actually on screen' } });
  };
  return { driver, visionCall, get sends() { return sends; } };
}

async function whatsappTests(): Promise<void> {
  feature('WhatsApp automation');
  const text = 'create a text file named hello world with content Hi Alex and send it to the chat named Alex on WhatsApp';

  await check('MOCKED', 'parsing: exact recipient, filename with spaces, exact message content', () => {
    const req = extractWhatsAppFileRequest(text);
    assert(Boolean(req), 'request not parsed');
    assert(req!.recipient === 'Alex', `recipient=${req!.recipient}`);
    assert(req!.fileName === 'hello world.txt', `fileName=${req!.fileName}`);
    assert(req!.content === 'Hi Alex', `content=${req!.content}`);
    assert(extractWhatsAppExistingFileRequest(text) === null, 'creation request wrongly parsed as existing-file send');
    return `recipient=${req!.recipient}, file=${req!.fileName}, content=${req!.content}`;
  });

  await check('MOCKED', 'plan: create -> open -> verify -> send, no duplicate or dropped step', () => {
    const steps = new HeuristicPlanner().makePlan(extractGoal(text)).steps.map((s) => s.toolName);
    assert(steps.includes('filesystem.create'), `no create step: ${steps.join(',')}`);
    assert(steps.includes('filesystem.open_file'), `no open step: ${steps.join(',')}`);
    assert(steps.includes('filesystem.read'), `no read-back step: ${steps.join(',')}`);
    assert(steps.filter((s) => s === 'whatsapp.send_file').length === 1, `send count wrong: ${steps.join(',')}`);
    return steps.join(' -> ');
  });

  await check('MOCKED', 'existing-file send remains supported (no create step)', () => {
    const req = extractWhatsAppExistingFileRequest('send the file named hello world.txt to Alex on WhatsApp');
    assert(Boolean(req) && req!.recipient === 'Alex' && req!.fileName === 'hello world.txt', JSON.stringify(req));
    const steps = new HeuristicPlanner().makePlan(extractGoal('send the file named hello world.txt to Alex on WhatsApp')).steps.map((s) => s.toolName);
    assert(!steps.includes('filesystem.create'), `unexpected create: ${steps.join(',')}`);
    assert(steps.includes('whatsapp.send_file'), `no send: ${steps.join(',')}`);
    return steps.join(' -> ');
  });

  await check('MOCKED', 'send-once with evidence: verified success only after action and on-screen proof', async () => {
    const wa = makeWhatsAppDriver('success');
    const [tool] = createWhatsAppSendFileTool({
      driver: wa.driver,
      visionCall: wa.visionCall,
      limits: { settlePollMs: 1, settleStableMs: 1, settleTimeoutMs: 20, maxMs: 5000 },
      clock: new FakeClock(),
    });
    const res = await tool.execute(
      { path: 'C:\\Users\\test\\Desktop\\hello world.txt', recipient: 'Alex' },
      { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} }
    );
    assert(res.success, `tool failed: ${res.error}`);
    const out = res.output as any;
    assert(out.verified === true, 'success without verified evidence');
    assert(out.recipient === 'Alex' && out.path.endsWith('hello world.txt'), 'recipient/path altered');
    assert(wa.sends === 1, `expected exactly one send action, got ${wa.sends}`);
    return `verified=true, send actions=${wa.sends}, method=${out.verification?.method}`;
  });

  await check('MOCKED', 'no evidence: a done claim with no action is reported as failure (never sent)', async () => {
    const wa = makeWhatsAppDriver('no-action');
    const [tool] = createWhatsAppSendFileTool({
      driver: wa.driver,
      visionCall: wa.visionCall,
      limits: { settlePollMs: 1, settleStableMs: 1, settleTimeoutMs: 20, maxMs: 3000 },
      clock: new FakeClock(),
    });
    const res = await tool.execute(
      { path: 'C:\\Users\\test\\Desktop\\hello world.txt', recipient: 'Alex' },
      { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} }
    );
    assert(!res.success, 'claimed success without any action/evidence');
    assert((res.output as any)?.verified === false, 'verified flag must be false');
    assert(wa.sends === 0, 'sent unexpectedly');
    return `success=false, verified=false, sends=0`;
  });

  await check('MOCKED', 'wrong evidence quote: success is not claimed when proof is absent from screen', async () => {
    const wa = makeWhatsAppDriver('bad-quote');
    const [tool] = createWhatsAppSendFileTool({
      driver: wa.driver,
      visionCall: wa.visionCall,
      limits: { settlePollMs: 1, settleStableMs: 1, settleTimeoutMs: 20, maxMs: 3000 },
      clock: new FakeClock(),
    });
    const res = await tool.execute(
      { path: 'C:\\Users\\test\\Desktop\\hello world.txt', recipient: 'Alex' },
      { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} }
    );
    assert(!res.success, 'claimed success with false evidence');
    assert((res.output as any)?.verified === false, 'verified flag must be false');
    return `success=false, verified=false`;
  });

  await check('MOCKED', 'validation: missing recipient/path is invalid_input and never touches the driver', async () => {
    const wa = makeWhatsAppDriver('success');
    const [tool] = createWhatsAppSendFileTool({ driver: wa.driver, visionCall: wa.visionCall, clock: new FakeClock() });
    const res = await tool.execute({ path: 'x.txt', recipient: '' }, { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {} });
    assert(!res.success && res.errorKind === 'invalid_input', `kind=${res.errorKind}`);
    assert(wa.sends === 0, 'driver touched on invalid input');
    return `errorKind=${res.errorKind}`;
  });

  unverified('real WhatsApp Desktop chat identity/attachment/send confirmation', 'requires the real WhatsApp desktop app and a logged-in account; not run to avoid sending real messages');
}

// =================================================================== voice

class FakeRecognition {
  running = false;
  startCalls = 0;
  stopCalls = 0;
  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onstart: (() => void) | null = null;
  onresult: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;
  onend: (() => void) | null = null;
  results: Array<{ isFinal: boolean; text: string }> = [];
  private lastIndex = -1;

  constructor(private delayStartThrow = false) {}

  start(): void {
    if (this.running) {
      if (this.delayStartThrow) throw new Error('already started');
      throw new Error('already started');
    }
    this.running = true;
    this.startCalls++;
    this.onstart?.();
  }
  stop(): void {
    this.running = false;
    this.stopCalls++;
    this.onend?.();
  }
  private emit(index: number): void {
    const results = this.results.map((r) => ({ isFinal: r.isFinal, 0: { transcript: r.text }, length: 1 }));
    this.onresult?.({ resultIndex: index, results });
  }
  say(text: string): void {
    this.results.push({ isFinal: true, text });
    this.lastIndex = this.results.length - 1;
    this.emit(this.lastIndex);
  }
  partial(text: string): void {
    this.results.push({ isFinal: false, text });
    this.lastIndex = this.results.length - 1;
    this.emit(this.lastIndex);
  }
  finalize(index: number): void {
    if (!this.results[index]) return;
    this.results[index].isFinal = true;
    this.emit(index);
  }
  error(code: string): void {
    this.onerror?.({ error: code });
    this.running = false;
    this.onend?.();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function voiceTests(): Promise<void> {
  feature('Voice and wake-word');

  await check('MOCKED', 'wake detection: leading wake word triggers once; cooldown blocks duplicates; mid-sentence ignored', async () => {
    const rec = new FakeRecognition();
    setSpeechRecognitionFactoryForTests(() => rec);
    const now = { t: 1_000_000 };
    const mgr = new WakeWordManager({ now: () => now.t });
    mgr.setNowForTests(() => now.t);
    const wakes: string[] = [];
    mgr.startListening((res) => wakes.push(res.fullTranscript), undefined, undefined, 'en');
    rec.say('Krisha');
    assert(wakes.length === 1, `wake count ${wakes.length}`);
    rec.say('Krisha'); // same clock -> cooldown
    assert(wakes.length === 1, `cooldown failed: ${wakes.length}`);
    now.t += 5000;
    rec.say('tell Krisha to turn on the lights');
    assert(wakes.length === 1, 'mid-sentence wake word triggered');
    now.t += 5000;
    rec.say('Hey Krisha what is the time');
    assert(wakes.length === 2, `expected second wake, got ${wakes.length}`);
    mgr.stopListening();
    setSpeechRecognitionFactoryForTests(null);
    return `wakes=${wakes.length}, cooldown + mid-sentence guard ok`;
  });

  await check('MOCKED', 'fragmented speech joining + silence-based submission sends one exact request', async () => {
    const sent: string[] = [];
    const tm = new ConversationTurnManager();
    const controller = new VoiceSessionController({
      sendCommand: (t) => sent.push(t),
      maxCommands: DEFAULT_WAKE_SESSION_COMMANDS,
      endpointSilenceMs: 35,
      turnManager: tm,
    });
    controller.handleWakeWord({ fullTranscript: 'Krisha', command: null, wakeWordMatched: 'Krisha' });
    controller.handleUtterance('turn on');
    controller.handleUtterance('the lights');
    assert(sent.length === 0, 'submitted before silence endpoint');
    await sleep(80);
    assert(sent.length === 1, `expected one submission, got ${sent.length}`);
    assert(sent[0] === 'turn on the lights', `joined text: ${sent[0]}`);
    assert(tm.getVoiceSessionState() === 'PROCESSING_RESPONSE', `state=${tm.getVoiceSessionState()}`);
    return `sent="${sent[0]}", state=PROCESSING_RESPONSE`;
  });

  await check('MOCKED', 'one-request-per-wake: session closes after reply; extra utterance ignored until next wake', async () => {
    const sent: string[] = [];
    const tm = new ConversationTurnManager();
    const controller = new VoiceSessionController({
      sendCommand: (t) => sent.push(t),
      maxCommands: DEFAULT_WAKE_SESSION_COMMANDS,
      endpointSilenceMs: 0,
      turnManager: tm,
    });
    assert(DEFAULT_WAKE_SESSION_COMMANDS === 1, `default ${DEFAULT_WAKE_SESSION_COMMANDS}`);
    controller.handleWakeWord({ fullTranscript: 'Krisha', command: 'what is the time', wakeWordMatched: 'Krisha' });
    assert(sent.length === 1 && sent[0] === 'what is the time', `inline command failed: ${JSON.stringify(sent)}`);
    // Krisha answers and playback completes.
    tm.notifySpeechStarted();
    tm.notifySpeechEnded();
    assert(tm.getVoiceSessionDiagnostics().active === false, 'session still active after reply');
    const second = controller.handleUtterance('play some music');
    assert(second === false, 'second utterance accepted without a new wake word');
    assert(sent.length === 1, `sent extra command: ${JSON.stringify(sent)}`);
    // New wake opens a fresh request.
    controller.handleWakeWord({ fullTranscript: 'Krisha', command: null, wakeWordMatched: 'Krisha' });
    controller.handleUtterance('play some music');
    assert(sent.length === 2 && sent[1] === 'play some music', `new wake request failed: ${JSON.stringify(sent)}`);
    return `sent=${sent.length}, one request per wake, session closes after reply`;
  });

  await check('MOCKED', 'echo guard: Krisha\'s own speech during playback is not accepted as a command', async () => {
    const sent: string[] = [];
    const tm = new ConversationTurnManager();
    const rec = new FakeRecognition();
    setSpeechRecognitionFactoryForTests(() => rec);
    const now = { t: 5_000_000 };
    const mgr = new WakeWordManager({ now: () => now.t });
    mgr.setNowForTests(() => now.t);
    const controller = new VoiceSessionController({ sendCommand: (t) => sent.push(t), maxCommands: 1, endpointSilenceMs: 0, turnManager: tm });
    mgr.startListening((res) => controller.handleWakeWord(res), undefined, undefined, 'en');
    mgr.setFinalTranscriptListener((text) => controller.handleUtterance(text));
    mgr.setBargeInEnabled(true);
    rec.say('Krisha');
    mgr.setPlaybackState(true, 'It is half past four.');
    tm.notifySpeechStarted();
    rec.say('it is half past four');
    assert(sent.length === 0, 'own playback was accepted as a command');
    mgr.setPlaybackState(false, 'It is half past four.');
    tm.notifySpeechEnded();
    rec.say('half past four'); // echo tail
    assert(sent.length === 0, 'echo tail was accepted as a command');
    assert(isSpeakerEcho('it is half past four', 'It is half past four.'), 'echo detector failed');
    mgr.stopListening();
    setSpeechRecognitionFactoryForTests(null);
    return 'playback and echo-tail utterances ignored';
  });

  await check('MOCKED', 'recognition error recovery: error is classified and the listener restarts', async () => {
    const rec = new FakeRecognition();
    setSpeechRecognitionFactoryForTests(() => rec);
    const mgr = new WakeWordManager();
    const diags: string[] = [];
    const statuses: string[] = [];
    mgr.setDiagnosticListener((k) => diags.push(k));
    mgr.startListening(() => undefined, (s) => statuses.push(s), undefined, 'en');
    const before = rec.startCalls;
    rec.error('network');
    assert(diags.includes('audio_service_unavailable'), `diag=${diags.join(',')}`);
    await sleep(650);
    assert(rec.startCalls > before, `recognition did not restart (${rec.startCalls})`);
    assert(mgr.getStatus() === 'listening', `status=${mgr.getStatus()}`);
    mgr.stopListening();
    setSpeechRecognitionFactoryForTests(null);
    return `diag=${diags[0]}, restarts=${rec.startCalls - before}, status=listening`;
  });

  await check('STATIC', 'chime + visual feedback wiring is present in App.tsx handleWakeWordDetected', () => {
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf8');
    const idx = appSrc.indexOf('const handleWakeWordDetected');
    assert(idx >= 0, 'handleWakeWordDetected not found');
    const block = appSrc.slice(idx, idx + 2200);
    assert(/playWakeChime\(\)/.test(block), 'playWakeChime call missing');
    assert(/setWakeWordDetectedAlert\(true\)/.test(block), 'visual alert state missing');
    return 'source wires playWakeChime() and setWakeWordDetectedAlert(true)';
  });
  unverified('audible wake chime + visible wake cue at runtime', 'requires a real browser with audio output/React UI; not available in Node test');
  unverified('real microphone wake-word capture and real speech recognition', 'requires a real microphone and browser SpeechRecognition');
}

// =================================================================== cursor

async function cursorTests(): Promise<void> {
  feature('Cursor behavior');
  const analysis: { current: Partial<VisionAnalysis> } = { current: {} };
  const provider: VisionProvider = {
    name: 'scripted',
    available: () => true,
    analyze: async () => ({
      provider: 'scripted',
      summary: 'Editor',
      texts: [],
      elements: [],
      dialogs: [],
      errors: [],
      warnings: [],
      confidence: 0.9,
      ...analysis.current,
    }),
  };
  const permissions = new PermissionManager();
  permissions.grant('screen.observation');
  permissions.grant('mouse.control');
  const source = new FakeCaptureSource([solidFrame(), solidFrame(), solidFrame()]);
  const events = new AgentEventBus();
  const observer = new ScreenObserver({ captureSource: source, permissions, providers: [provider] });
  const backend = new FakeMouseBackend();
  const service = new ComputerControlService({ backend, observer, events, permissions, maxStaleMs: 8000 });
  const registry = new ToolRegistry();
  registry.registerAll(createMouseTools(service));
  const ctx = { taskId: 't', stepId: 's', signal: new AbortController().signal, memory: {}, permissions };

  await check('MOCKED', 'pointer movement: moves to requested point and verifies final position', async () => {
    const r = await service.moveTo({ coordinates: { x: 321, y: 123 } });
    assert(r.final.x === 321 && r.final.y === 123, `final=${JSON.stringify(r.final)}`);
    assert(r.verification.verified === true, 'move not verified');
    assert(backend.actions.some((a) => a.action === 'move'), 'backend move missing');
    return `final=${JSON.stringify(r.final)}, verified=true`;
  });

  await check('MOCKED', 'movement mismatch: different final position is reported verified=false honestly', async () => {
    const hBackend = new FakeMouseBackend();
    hBackend.moveOffset = { x: 400, y: 300 };
    const svc = new ComputerControlService({ backend: hBackend, permissions });
    const r = await svc.moveTo({ coordinates: { x: 100, y: 200 } });
    assert(r.verification.verified === false, 'drifted move reported verified');
    assert(/instead of the intended/.test(r.verification.note ?? ''), `note=${r.verification.note}`);
    return `verified=false, note=${r.verification.note}`;
  });

  await check('MOCKED', 'invalid coordinates: NaN / out-of-bounds rejected before touching the backend', async () => {
    const freshBackend = new FakeMouseBackend();
    const svc = new ComputerControlService({ backend: freshBackend, permissions });
    for (const bad of [{ x: NaN, y: 5 }, { x: 99999, y: 5 }, {} as any]) {
      let kind = '';
      try {
        await svc.moveTo({ coordinates: bad });
      } catch (e: any) {
        kind = e?.kind;
      }
      assert(kind === 'invalid_coordinates', `bad=${JSON.stringify(bad)} kind=${kind}`);
    }
    assert(freshBackend.actions.length === 0, 'backend touched by invalid coordinates');
    return 'rejected without backend action';
  });

  await check('MOCKED', 'cleanup after error/cancel: no stuck state; next valid action still works', async () => {
    const freshBackend = new FakeMouseBackend();
    const svc = new ComputerControlService({ backend: freshBackend, permissions });
    const ac = new AbortController();
    ac.abort();
    let cancelled = '';
    try {
      await svc.click('left', { coordinates: { x: 10, y: 10 } }, ac.signal);
    } catch (e: any) {
      cancelled = e?.kind;
    }
    assert(cancelled === 'cancelled', `cancel kind=${cancelled}`);
    assert(freshBackend.actions.length === 0, 'action ran after cancellation');
    // Failure path (timeout) then recovery.
    freshBackend.hangMs = 30;
    let failed = '';
    try {
      await svc.moveTo({ coordinates: { x: 5, y: 5 } });
    } catch (e: any) {
      failed = e?.kind;
    }
    assert(failed === 'timeout', `failure kind=${failed}`);
    freshBackend.hangMs = 0;
    const okMove = await svc.moveTo({ coordinates: { x: 20, y: 30 } });
    assert(okMove.verification.verified === true, 'service stuck after error');
    return `cancel=${cancelled}, timeout=${failed}, recovery=verified`;
  });

  await check('MOCKED', 'tool schema + permission gate for cursor tool', async () => {
    const okRes = await registry.execute('computer.get_cursor', {}, ctx);
    assert(okRes.success, `get_cursor failed: ${okRes.error}`);
    const ro = new PermissionManager();
    const denied = await registry.execute('computer.move_cursor', { x: 10, y: 10 }, { ...ctx, permissions: ro });
    assert(!denied.success && denied.errorKind === 'permission_denied', `kind=${denied.errorKind}`);
    return `get_cursor ok, move denied without mouse.control`;
  });

  const cursorAsset = path.join(process.cwd(), 'public', 'cursors', 'krisha-neon.cur');
  const appMatches = [
    path.join(process.cwd(), 'src', 'index.css'),
    path.join(process.cwd(), 'index.html'),
    path.join(process.cwd(), 'src', 'App.tsx'),
  ]
    .filter((p) => fs.existsSync(p))
    .map((p) => fs.readFileSync(p, 'utf8'))
    .join('\n');
  await check('REAL-FILE-IO', 'custom cursor asset file exists', () => {
    assert(fs.existsSync(cursorAsset), `missing ${cursorAsset}`);
    const size = fs.statSync(cursorAsset).size;
    assert(size > 0, 'cursor asset is empty');
    return `public/cursors/krisha-neon.cur (${size} bytes)`;
  });
  if (!/krisha-neon\.cur/.test(appMatches)) {
    unverified('visible custom cursor behavior + restoration to the normal cursor', 'asset exists but is not referenced by the UI/CSS; custom cursor is not implemented and restoration cannot be verified');
  }
}

// =================================================================== runtime

class RuntimeClock {
  value = 1_000_000;
  now = () => this.value;
}
class FakeScheduler {
  scheduledDelay = -1;
  private fn: (() => void) | null = null;
  constructor(private clock: RuntimeClock) {}
  schedule = (fn: () => void, delayMs: number) => {
    this.scheduledDelay = delayMs;
    this.fn = fn;
    return () => {
      this.fn = null;
    };
  };
  fire(): void {
    const f = this.fn;
    this.fn = null;
    if (f) f();
  }
}
const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

async function runtimeTests(): Promise<void> {
  feature('Runtime/server management');
  const make = (responses: Array<{ ok: boolean; status?: number; body?: any }>) => {
    const clock = new RuntimeClock();
    const scheduler = new FakeScheduler(clock);
    const events: RuntimeWatchdogEvent[] = [];
    let i = 0;
    const fetchImpl = (async () => {
      const r = responses[Math.min(i++, responses.length - 1)];
      if (r.status === 0) throw new Error('network error');
      return {
        ok: r.ok,
        status: r.status ?? (r.ok ? 200 : 503),
        json: async () => r.body ?? { runtime: { uptimeMs: 1000, startedAt: 100, serverTime: 200 } },
      } as any;
    }) as unknown as typeof fetch;
    const wd = new RuntimeWatchdog({ fetchImpl, scheduleFn: scheduler.schedule, now: clock.now });
    wd.subscribe((e) => events.push(e));
    return { clock, scheduler, events, wd };
  };

  await check('MOCKED', 'startup: initial probe runs and server_ok carries runtime metadata', async () => {
    const t = make([{ ok: true, body: { runtime: { uptimeMs: 1234, startedAt: 100, serverTime: 200 } } }]);
    t.wd.start();
    assert(t.scheduler.scheduledDelay === 0, `initial probe delay=${t.scheduler.scheduledDelay}`);
    t.scheduler.fire();
    await flush();
    const okEvt = t.events.find((e) => e.kind === 'server_ok');
    assert(Boolean(okEvt), 'no server_ok event');
    assert((okEvt as any).uptimeMs === 1234, 'runtime metadata missing');
    assert(t.wd.getStatus().serverAvailable === true, 'status not available');
    assert(t.scheduler.scheduledDelay === 60_000, `next beat=${t.scheduler.scheduledDelay}`);
    t.wd.stop();
    return `beat scheduled=${t.scheduler.scheduledDelay} after ok, uptimeMs=1234`;
  });

  await check('MOCKED', 'health retry: one missed probe is transient and rechecked in 5s; second marks lost', async () => {
    const t = make([{ ok: true }, { ok: false, status: 503 }, { ok: false, status: 0 }, { ok: false, status: 0 }, { ok: true }]);
    t.wd.start();
    t.scheduler.fire(); // ok
    await flush();
    t.scheduler.fire(); // transient failure
    await flush();
    assert(!t.events.some((e) => e.kind === 'server_lost'), 'single miss reported as outage');
    assert(t.wd.getStatus().serverAvailable === true, 'marked unavailable after one miss');
    assert(t.scheduler.scheduledDelay === 5_000, `retry delay=${t.scheduler.scheduledDelay}`);
    t.scheduler.fire(); // second failure -> lost
    await flush();
    const lost = t.events.filter((e) => e.kind === 'server_lost');
    assert(lost.length === 1 && (lost[0] as any).consecutiveFailures === 2, `lost events=${JSON.stringify(lost)}`);
    assert(t.wd.getStatus().serverAvailable === false, 'not marked unavailable after threshold');
    assert(t.scheduler.scheduledDelay === 60_000, `backoff=${t.scheduler.scheduledDelay}`);
    t.wd.stop();
    return 'one miss -> 5s recheck; two misses -> server_lost(2), 60s backoff';
  });

  await check('MOCKED', 'outage reporting: continued failures do not spam server_lost; backoff grows bounded', async () => {
    const t = make([{ ok: true }, { ok: false, status: 0 }, { ok: false, status: 0 }, { ok: false, status: 0 }, { ok: false, status: 0 }]);
    t.wd.start();
    t.scheduler.fire();
    await flush();
    for (let i = 0; i < 4; i++) {
      t.scheduler.fire();
      await flush();
    }
    const lost = t.events.filter((e) => e.kind === 'server_lost');
    assert(lost.length === 1, `server_lost emitted ${lost.length} times`);
    assert(t.scheduler.scheduledDelay >= 30_000, `backoff did not grow: ${t.scheduler.scheduledDelay}`);
    t.wd.stop();
    return `server_lost once, current backoff=${t.scheduler.scheduledDelay}`;
  });

  await check('MOCKED', 'server restart/restore: server_restored reports downtime and resets failures', async () => {
    const t = make([{ ok: true }, { ok: false, status: 0 }, { ok: false, status: 0 }, { ok: true, body: { runtime: { uptimeMs: 50, startedAt: 9999, serverTime: 10000 } } }]);
    t.wd.start();
    t.scheduler.fire();
    await flush();
    t.clock.value += 60_000;
    t.scheduler.fire(); // fail 1 at t+60s
    await flush();
    t.clock.value += 5_000;
    t.scheduler.fire(); // fail 2 at t+65s
    await flush();
    t.clock.value += 30_000;
    t.scheduler.fire(); // ok at t+95s (30s downtime)
    await flush();
    const restored = t.events.find((e) => e.kind === 'server_restored') as any;
    assert(Boolean(restored), 'no server_restored event');
    assert(restored.downtimeMs >= 30_000, `downtimeMs=${restored.downtimeMs}`);
    assert(t.wd.getStatus().serverAvailable === true, 'status not restored');
    assert(t.wd.getStatus().consecutiveFailures === 0, 'failures not reset');
    assert(t.scheduler.scheduledDelay === 60_000, `cadence after restore=${t.scheduler.scheduledDelay}`);
    t.wd.stop();
    return `downtimeMs=${restored.downtimeMs}, cadence=60000`;
  });

  await check('MOCKED', 'health HTTP error status counts as failure; non-2xx is never treated as ok', async () => {
    const t = make([{ ok: false, status: 500 }, { ok: false, status: 500 }]);
    t.wd.start();
    t.scheduler.fire();
    await flush();
    t.scheduler.fire();
    await flush();
    assert(t.events.some((e) => e.kind === 'server_lost'), 'HTTP 500 did not mark server lost');
    assert(!t.events.some((e) => e.kind === 'server_ok'), 'HTTP 500 emitted server_ok');
    t.wd.stop();
    return 'HTTP 500 counted as failure; server_lost emitted';
  });

  await check('MOCKED', 'sleep/resume: large timer drift emits system_resumed detection', async () => {
    const t = make([{ ok: true }, { ok: true }]);
    t.wd.start();
    t.scheduler.fire();
    await flush();
    t.clock.value += 3_600_000;
    t.scheduler.fire();
    await flush();
    const resumed = t.events.find((e) => e.kind === 'system_resumed') as any;
    assert(Boolean(resumed) && resumed.detection === 'timer_drift', `resumed=${JSON.stringify(resumed)}`);
    t.wd.stop();
    return `detection=${resumed.detection}`;
  });
}

// =================================================================== main

async function main(): Promise<void> {
  console.log('Krisha reliability acceptance suite (deterministic mocks + real file IO)');
  console.log(`temp dir: ${tmpRoot}`);
  try {
    await planningTests();
    await computerTests();
    await screenTests();
    await txtTests();
    await officeTests();
    await whatsappTests();
    await voiceTests();
    await cursorTests();
    await runtimeTests();
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }

  // Summary by feature
  console.log('\n================ ACCEPTANCE SUMMARY ================');
  const features = [...new Set(results.map((r) => r.feature))];
  let failed = 0;
  for (const f of features) {
    const rs = results.filter((r) => r.feature === f);
    const pass = rs.filter((r) => r.status === 'PASS').length;
    const fail = rs.filter((r) => r.status === 'FAIL').length;
    const unv = rs.filter((r) => r.status === 'UNVERIFIED').length;
    failed += fail;
    console.log(`${fail === 0 && unv === 0 ? 'ACCEPTED' : fail === 0 ? 'ACCEPTED (with UNVERIFIED items)' : 'NOT ACCEPTED'} | ${f}: ${pass} pass, ${fail} fail, ${unv} unverified`);
    for (const r of rs.filter((x) => x.status !== 'PASS')) {
      console.log(`   ${r.status}: ${r.criterion} — ${r.evidence}`);
    }
  }
  console.log(`\nTotal: ${results.filter((r) => r.status === 'PASS').length} passed, ${failed} failed, ${results.filter((r) => r.status === 'UNVERIFIED').length} unverified`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('SUITE CRASH:', err);
  process.exit(2);
});
