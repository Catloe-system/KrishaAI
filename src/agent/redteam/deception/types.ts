/**
 * Deception plane — types (three-track work, track 1).
 *
 * Deception is STANDING DEFENSE, not an engagement: honeypots and canaries
 * live across engagements on the lab switch, in their own store (outside
 * any engagement workspace). That placement IS the wall: red-team
 * specialists read engagement stores; they have no path to deception logs.
 */

export type HoneypotKind = 'ssh' | 'http-admin' | 'smb-share' | 'canary-file' | 'canary-token';

export interface HoneypotAsset {
  id: string;
  name: string;
  kind: HoneypotKind;
  /** Where the honeypot listens — must be on the isolated lab switch. */
  host: string;
  port?: number;
  /** What makes it tempting ("Admin panel — prod-config", "passwords.xlsx"). */
  bait: string;
  createdAt: string;
  status: 'planned' | 'deployed' | 'retired';
}

export type HoneypotionEventKind = 'connection' | 'auth-attempt' | 'canary-touch' | 'payload';

export interface HoneypotionEvent {
  id: string;
  assetId: string;
  kind: HoneypotionEventKind;
  sourceIp: string;
  detail: string;
  occurredAt: string;
  /** Set by the watcher: 'expected' = our own plane during an approved run. */
  verdict: 'suspicious' | 'expected' | 'noise';
  /** When verdict is 'expected', WHICH engagement owned the touch. */
  attributedEngagementId?: string;
}

/**
 * The execution boundary for honeypots. Mock runtime for tests; the real
 * runtime deploys lightweight listeners on the lab switch via the sandbox
 * bridge (Phase-real later). NOTE: the runtime never executes specialist
 * commands, and specialists have no tool that reaches this interface —
 * deception management and red-team execution are structurally separate.
 */
export interface HoneypotRuntime {
  readonly name: string;
  deploy(asset: HoneypotAsset): Promise<{ ok: boolean; note?: string }>;
  retire(assetId: string): Promise<{ ok: boolean }>;
  poll(assetId: string): Promise<HoneypotionEvent[]>;
}

/** Context the watcher needs to distinguish "us" from "an attacker". */
export interface WatcherContext {
  /**
   * Source IPs expected during an ACTIVE approved engagement (the sandbox's
   * egress address on the lab switch). Touches from these during a run are
   * 'expected', not suspicious.
   */
  expectedSources?: string[];
  /** The engagement currently approved against the lab, if any. */
  activeEngagementId?: string;
}
