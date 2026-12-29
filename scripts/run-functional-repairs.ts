/** Run isolated functional checks. Real desktop and external services are excluded. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const suites = [
  ['unit', 'test-memory-repair.ts'],
  ['unit', 'test-chat-availability.ts'],
  ['unit', 'test-screen-routing.ts'],
  ['integration', 'test-tool-outcomes.ts'],
  ['integration', 'test-outcome-truth.ts'],
  ['integration', 'test-planner-coverage.ts'],
  ['integration', 'test-goal-planner-integration.ts'],
  ['integration', 'test-project-briefing.ts'],
  ['unit', 'test-learning-verification.ts'],
  ['integration', 'test-learning-regression.ts'],
  ['integration', 'test-learning-mechanism.ts'],
  ['unit', 'test-knowledge-graph.ts'],
  // Stage 2 (computer interaction & deterministic verification) — SYNTHETIC: no desktop,
  // no PowerShell, no UI Automation, no model.
  ['unit', 'test-uia-element-info.ts'],
  ['unit', 'test-app-interaction-routing.ts'],
  ['integration', 'test-text-entry-verifier.ts'],
  ['integration', 'test-completion-integrity.ts'],
  ['integration', 'test-timeout-consistency.ts'],
  // Not listed (needs Windows PowerShell): scripts/test-uia-snapshot-script.ts — run it directly.
] as const;

const results: { suite: string; kind: string; passed: boolean; exit: number | null; error?: string }[] = [];
for (const [kind, suite] of suites) {
  console.log(`\n=== ${kind}: ${suite} ===`);
  const run = spawnSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), resolve('scripts', suite)], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  results.push({ suite, kind, passed: run.status === 0 && !run.error, exit: run.status, error: run.error?.message });
}
console.log('\n=== Functional repair summary ===');
console.log(JSON.stringify(results, null, 2));
console.log('Real desktop acceptance and security acceptance were not run.');
process.exitCode = results.every(r => r.passed) ? 0 : 1;
