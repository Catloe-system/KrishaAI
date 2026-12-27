import assert from 'node:assert/strict';
import { generateChatOrUnavailable } from '../src/agent/routing/chatAvailability';

const success = await generateChatOrUnavailable(async () => ({ text: 'A generated answer' }));
assert.deepEqual(success, { ok: true, value: { text: 'A generated answer' } });
const failure = await generateChatOrUnavailable(async () => { throw new Error('provider failed'); });
assert.equal(failure.ok, false);
if (!failure.ok) {
  assert.equal(failure.response.code, 'MODEL_UNAVAILABLE');
  assert.equal(failure.response.modelUnavailable, true);
  assert.ok(!failure.response.reply.includes('provider failed'));
}
console.log('Chat generation: success and simulated provider exhaustion passed.');
