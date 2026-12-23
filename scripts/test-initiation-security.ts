/**
 * Phase 2C — focused initiation control-channel regression tests.
 *
 * Verifies that timer/rule-driven initiations cannot enter the durable queue
 * while the E5 stop is active or uncertain, that user-requested alarms keep
 * their deliberate exemption, and that no model/tool path can reach the
 * initiation mutation routes. Read-only source assertions are labelled.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'initiation-security-'));
let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.log(`  ✗ ${msg}`); }
}

const { InitiationManager } = await import('../src/agent/initiation/initiationManager');
const REPO = process.cwd();

console.log('\nA. Stop-state gate on the durable initiation queue');
{
  const dir = path.join(tmp, 'stopped');
  fs.mkdirSync(dir, { recursive: true });
  const audits: Array<{ kind: string; [key: string]: unknown }> = [];
  const manager = new InitiationManager({
    storageDir: dir,
    isStopped: () => true,
    audit: (event) => audits.push(event),
  });

  const mission = manager.enqueueInitiation({
    source: 'scheduler',
    kind: 'custom_task',
    action: 'execute_task',
    title: 'blocked mission',
    message: 'must not queue',
    taskPrompt: 'do something autonomous',
  });
  assert(mission === null, 'scheduler initiation refused while stop is active');
  assert(manager.queue.list().length === 0, 'nothing reached the durable queue');
  assert(audits.some((e) => e.kind === 'initiation_stop_refused'), 'the refusal is auditable');

  const alarm = manager.enqueueInitiation({
    source: 'reminder',
    kind: 'reminder',
    action: 'notify',
    title: 'alarm',
    message: 'the user asked for this',
  });
  assert(alarm !== null, 'a user-requested reminder remains exempt from the stop gate');
  assert(manager.queue.list().some((r) => r.source === 'reminder'), 'the alarm is queued for delivery');
}

console.log('\nB. Normal operation is unchanged when stop is inactive');
{
  const dir = path.join(tmp, 'active');
  fs.mkdirSync(dir, { recursive: true });
  const manager = new InitiationManager({ storageDir: dir, isStopped: () => false });
  const mission = manager.enqueueInitiation({
    source: 'event_trigger',
    kind: 'file_created',
    action: 'suggest',
    title: 'file seen',
    message: 'a watched file changed',
  });
  assert(mission !== null, 'autonomous initiation is queued while stop is inactive');
}

console.log('\nC. Source-level model/tool boundary');
{
  const serverSource = fs.readFileSync(path.join(REPO, 'server.ts'), 'utf8');
  assert(
    serverSource.includes('isStopped: () => stopKind() !== "INACTIVE"'),
    'the server injects the authoritative stop check into the trigger engine [source]'
  );

  const clientSource = fs.readFileSync(path.join(REPO, 'src/utils/initiationClient.ts'), 'utf8');
  assert(clientSource.includes('system.core.submit('), 'executor uses the default-permission core path [source]');
  const clientCode = clientSource.split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
    .join('\n');
  assert(!/runAgentTask\s*\(/.test(clientCode), 'executor never grants itself permissions via runAgentTask [source]');

  const sensitiveSources = [
    'src/agent/bridge.ts',
    'src/agent/safety/safetyTools.ts',
    'src/agent/planner.ts',
  ];
  const forbidden = [
    '/api/initiation/missions',
    '/api/initiation/rules',
    '/api/initiation/watch',
    '/api/initiation/sync-goals',
  ];
  for (const file of sensitiveSources) {
    const source = fs.readFileSync(path.join(REPO, file), 'utf8');
    assert(
      forbidden.every((route) => !source.includes(route)),
      `${file} exposes no initiation control route [source]`
    );
  }
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n== INITIATION SECURITY: ${passed} passed, ${failed} failed ==`);
if (failed > 0) process.exit(1);
