import assert from 'node:assert/strict';
import { AgentEventBus, toolOutcomeName } from '../src/agent/events';
import { ToolRegistry } from '../src/agent/toolRegistry';

const bus = new AgentEventBus();
const registry = new ToolRegistry(bus);
const outcomes: string[] = [];
bus.on('TOOL_COMPLETED', event => outcomes.push('success:' + toolOutcomeName(event.payload)));
bus.on('TOOL_FAILED', event => outcomes.push('failure:' + toolOutcomeName(event.payload)));
for (const success of [true, false]) {
  const name = success ? 'fixture.ok' : 'fixture.fail';
  registry.register({
    name, description: 'Synthetic outcome', category: 'fixture', riskLevel: 'low',
    execute: async () => ({ success, error: success ? undefined : 'fixture failure' }),
  });
  await registry.execute(name, {});
}
assert.deepEqual(outcomes, ['success:fixture.ok', 'failure:fixture.fail']);
assert.equal(toolOutcomeName({ toolName: 'incorrect field' }), undefined);
console.log('Tool outcome events matched successful and failed executions.');
