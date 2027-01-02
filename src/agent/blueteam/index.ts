/**
 * Blue Team Plane - substrate entry point (Phase B0).
 *
 * B0 = the substrate only: rules engine (AutoBot-compatible + aggregation
 * superset) and the JSONL event store. Sensors, monitor, sentry watch and
 * spine integration arrive in B1/B2 per krisha-blue-team-blueprint.md.
 *
 * This module executes NOTHING - it observes. Response capability comes
 * from the existing spine (securityintel E / incidents F / containment D),
 * joined in the main process only.
 */

export * from './rules/types';
export { loadRulesFile, ruleFromEntry, validateCondition, parseCondition } from './rules/loader';
export { RuleEngine, evaluateRuleOnEvent, resolveField } from './rules/matcher';
export { BlueEventStore, resolveBlueRoot } from './store/blueStore';
export type { BlueStoreOptions, ListOptions, ListResult, StoreStats } from './store/blueStore';
export { BlueEventHub } from './store/hub';
export type { BlueHubEvent } from './store/hub';
export { BlueIncidentStore } from './store/incidents';
export type { BlueIncidentStoreOptions } from './store/incidents';

// Sensors + monitor (B1)
export { TailCore, identityOf } from './sensors/tail';
export type {
  RemoteFile,
  FileIdentity,
  TailCursor,
  TailGap,
  TailGapKind,
  TailLine,
  TailPollResult,
  TailCoreOptions,
} from './sensors/tail';
export { LocalTailSensor, LocalTailFile } from './sensors/localTail';
export type { LocalTailOptions } from './sensors/localTail';
export { SshTailSensor, SshTailFile, spawnSshRunner, DEFAULT_LAB_CIDR } from './sensors/sshTail';
export type { SshTailOptions, SshCommandRunner } from './sensors/sshTail';
export { BlueMonitor } from './monitor';
export type { BlueMonitorOptions, MonitorStatus, SensorStatus, PollableSensor } from './monitor';

// Sentry + wall + hardening (B2)
export { buildBlueTools, blueToolSpecs, toolResultForModel } from './tools/blueTools';
export type { BlueToolDeps } from './tools/blueTools';
export { SentryWatchAgent, validateDecision } from './watch/watchAgent';
export type { SentryOptions, SentryDecision, WindowOutcome, WindowReview } from './watch/watchAgent';
export { sentrySystemPrompt } from './watch/prompt';
export { wrapUntrusted, neutralizeUntrustedTokens, UNTRUSTED_POLICY } from './safety/untrusted';
export type { NeutralizeResult } from './safety/untrusted';
