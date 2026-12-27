import assert from 'node:assert/strict';
import { SkillPromotionGate } from '../src/agent/learning/skillPromotionGate';
import { LearningStore } from '../src/agent/learning/learningStore';
import { MemoryStorage } from '../src/agent/taskState';
import type { LearnedWorkflow } from '../src/agent/learning/learningTypes';
import type { EpisodeRecord } from '../src/agent/learning/episodeLog';

const store = new LearningStore(new MemoryStorage());
const gate = new SkillPromotionGate();
const workflow: LearnedWorkflow = {
  id: 'fixture-workflow', name: 'Fixture operation',
  trigger: { goalPattern: 'fixture operation', requiredCapabilities: [], domains: [] },
  steps: [{ order: 1, toolName: 'fixture.change', inputTemplate: {} }],
  corrections: [], evidence: [], confidence: 0.9, status: 'active', version: 1,
  versionHistory: [], usage: { totalUses: 3, successfulUses: 3, failedUses: 0 },
  createdAt: 1, updatedAt: 1,
};
const episode = (id: string, pass: boolean): EpisodeRecord => ({
  id, timestamp: 1, goal: 'fixture operation', route: 'fixture.change', steps: [],
  outcome: pass ? 'pass' : 'fail', verified: pass, duration_ms: 1, error: null, model_calls: 0,
});
assert.equal((await gate.evaluateAndPromote(workflow, store)).promoted, false);
const promoted = await gate.evaluateAndPromote(workflow, store, {
  recentEpisodes: ['1', '2', '3'].map(id => episode(id, true)),
});
assert.equal(promoted.promoted, true);
const regression = gate.checkRegression(promoted.skill!.id, 'fixture.change',
  [episode('4', false), episode('5', false)], store);
assert.equal(regression.demoted, true);
assert.equal(store.getSkill(promoted.skill!.id)?.masteryStatus, 'unverified');
console.log('Learning regression: evidence gate, promotion and demotion passed.');
