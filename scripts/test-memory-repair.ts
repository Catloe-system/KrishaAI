/** Synthetic, isolated persistence and recall checks. */
import assert from 'node:assert/strict';
import { MemoryService } from '../src/agent/memory/memoryService';
import { MemoryStorage } from '../src/agent/memory/memoryStore';
import { MEMORY_STORAGE_KEY, LEGACY_MEMORY_KEY, extractionResponse } from '../src/agent/memory/memoryTypes';

for (let run = 0; run < 3; run++) {
  const storage = new MemoryStorage();
  const memory = new MemoryService(storage);
  memory.recordUserInput('Call me Bali');
  const restarted = new MemoryService(storage);
  assert.match(restarted.recall('What is my nickname?')[0]?.content ?? '', /Bali/);
  restarted.recordUserInput('Call me Mira');
  assert.match(restarted.recall('What is my name?')[0]?.content ?? '', /Mira/);
  assert.equal(restarted.displayRecords().filter(r => r.metadata?.subject === 'user.addressName').length, 1);
}

const storage = new MemoryStorage();
const future = JSON.stringify({ schemaVersion: 999, records: [{ future: true }] });
storage.setItem(MEMORY_STORAGE_KEY, future);
storage.setItem(LEGACY_MEMORY_KEY, '["keep this"]');
const blocked = new MemoryService(storage);
assert.equal(blocked.remember('A user fact', { source: 'user_manual' }).action, 'rejected');
assert.equal(storage.getItem(MEMORY_STORAGE_KEY), future);
assert.equal(storage.getItem(LEGACY_MEMORY_KEY), '["keep this"]');

const isolated = new MemoryService(new MemoryStorage());
isolated.remember('Task completed in example', { category: 'episodic', source: 'agent_task' });
isolated.remember('Workflow example', { category: 'workflow', source: 'workflow_learning' });
assert.equal(isolated.displayRecords().length, 0);
assert.equal(isolated.recall('example task workflow').length, 0);
isolated.recordUserInput('No, use tabs instead');
assert.ok(isolated.recall('tabs').some(r => r.category === 'correction'));
const candidate = extractionResponse(['Enjoys jazz piano']).candidates[0];
const admitted = isolated.rememberExtracted(candidate);
assert.notEqual(admitted.action, 'rejected');
if (admitted.action !== 'rejected') {
  assert.equal(admitted.record.source, 'conversation_extract');
  assert.equal(admitted.record.metadata?.confirmation, 'unconfirmed');
}
console.log('Memory repair: 3 restart runs, future schema, history separation and correction passed.');
