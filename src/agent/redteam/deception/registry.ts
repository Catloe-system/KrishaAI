/**
 * Deception plane — registry, runtime boundary, watcher (three-track work).
 *
 * The DeceptionPlane owns standing honeypot infrastructure:
 *   - declarative assets (fake SSH, fake admin panel, canary tokens)
 *   - a pluggable runtime (mock now; lab-switch listeners later)
 *   - the watcher: every honeypot touch is classified 'suspicious' /
 *     'expected' / 'noise' — honeypot touches are unambiguous attacker
 *     signals by construction, which is what makes deception the cleanest
 *     feedback source for the autonomous loop.
 *
 * Storage: <storeRoot>/deception/{assets.json,events.json} — NOT inside
 * any engagement workspace. Cross-engagement by design; unreachable from
 * specialists (they only ever receive their engagement's directory).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { rtId } from '../types';
import type {
  HoneypotAsset,
  HoneypotionEvent,
  HoneypotRuntime,
  WatcherContext,
} from './types';

// ---------------------------------------------------------------------------
// Persistence (atomic, same discipline as engagement store)
// ---------------------------------------------------------------------------

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function atomicWrite(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${rtId('tmp')}`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Watcher — the classification rules
// ---------------------------------------------------------------------------

/**
 * Classify one honeypot touch. Rules, in order:
 *   1. canary-touch  → suspicious (canaries have NO legitimate readers)
 *   2. from an expected source during an approved run → expected (+ attribution)
 *   3. payload/auth-attempt from anything else → suspicious
 *   4. bare connection from a non-expected source → suspicious (recon noise
 *      is still someone scanning your lab)
 */
export function classifyEvent(
  asset: HoneypotAsset,
  event: Omit<HoneypotionEvent, 'id' | 'verdict' | 'attributedEngagementId'>,
  ctx: WatcherContext = {}
): HoneypotionEvent {
  const base = { ...event, assetId: event.assetId ?? asset.id };
  if (event.kind === 'canary-touch') {
    return { ...base, id: rtId('he'), verdict: 'suspicious' };
  }
  const source = event.sourceIp.trim();
  if (ctx.expectedSources?.some((ip) => ip === source) && ctx.activeEngagementId) {
    return {
      ...base,
      id: rtId('he'),
      verdict: 'expected',
      attributedEngagementId: ctx.activeEngagementId,
    };
  }
  return { ...base, id: rtId('he'), verdict: 'suspicious' };
}

// ---------------------------------------------------------------------------
// Mock runtime — scripted events for tests; flips asset status locally
// ---------------------------------------------------------------------------

export class MockHoneypotRuntime implements HoneypotRuntime {
  readonly name = 'mock';
  private scripted: HoneypotionEvent[];
  public deployed: string[] = [];
  public retiredIds: string[] = [];

  constructor(scripted: HoneypotionEvent[] = []) {
    this.scripted = [...scripted];
  }

  async deploy(asset: HoneypotAsset): Promise<{ ok: boolean; note?: string }> {
    this.deployed.push(asset.id);
    return { ok: true, note: `[mock] ${asset.kind} listener staged for ${asset.host}:${asset.port ?? 0}` };
  }

  async retire(assetId: string): Promise<{ ok: boolean }> {
    this.retiredIds.push(assetId);
    return { ok: true };
  }

  async poll(assetId: string): Promise<HoneypotionEvent[]> {
    return this.scripted.filter((e) => e.assetId === assetId);
  }
}

// ---------------------------------------------------------------------------
// DeceptionPlane — the facade
// ---------------------------------------------------------------------------

export interface DeceptionPlaneConfig {
  /** Root of the deception store (defaults under the plane's root). */
  root: string;
  runtime: HoneypotRuntime;
}

export class DeceptionPlane {
  private assetsFile: string;
  private eventsFile: string;
  private runtime: HoneypotRuntime;

  constructor(config: DeceptionPlaneConfig) {
    this.assetsFile = path.join(config.root, 'assets.json');
    this.eventsFile = path.join(config.root, 'events.json');
    this.runtime = config.runtime;
    fs.mkdirSync(config.root, { recursive: true });
  }

  private assets(): HoneypotAsset[] {
    return readJson<HoneypotAsset[]>(this.assetsFile, []);
  }

  private saveAssets(assets: HoneypotAsset[]): void {
    atomicWrite(this.assetsFile, JSON.stringify(assets, null, 2));
  }

  private events(): HoneypotionEvent[] {
    return readJson<HoneypotionEvent[]>(this.eventsFile, []);
  }

  private saveEvents(events: HoneypotionEvent[]): void {
    atomicWrite(this.eventsFile, JSON.stringify(events, null, 2));
  }

  listAssets(): HoneypotAsset[] {
    return this.assets();
  }

  listEvents(filter?: { verdict?: HoneypotionEvent['verdict']; assetId?: string }): HoneypotionEvent[] {
    let all = this.events();
    if (filter?.verdict) all = all.filter((e) => e.verdict === filter.verdict);
    if (filter?.assetId) all = all.filter((e) => e.assetId === filter.assetId);
    return all;
  }

  /**
   * Register + deploy a honeypot. Refuses non-lab hosts (RFC1918 only):
   * deception assets live on the isolated lab switch, always.
   */
  async deploy(asset: Omit<HoneypotAsset, 'id' | 'createdAt' | 'status'>): Promise<HoneypotAsset> {
    const m = asset.host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    const isPrivate = !!m && (Number(m[1]) === 10 || (Number(m[1]) === 172 && Number(m[2]) >= 16 && Number(m[2]) <= 31) || (Number(m[1]) === 192 && Number(m[2]) === 168));
    if (!isPrivate) {
      throw new Error(`deception assets may only live on private lab addresses (got ${asset.host})`);
    }
    const full: HoneypotAsset = {
      ...asset,
      id: rtId('hp'),
      createdAt: new Date().toISOString(),
      status: 'planned',
    };
    const result = await this.runtime.deploy(full);
    if (!result.ok) {
      throw new Error(`runtime failed to deploy honeypot: ${result.note ?? 'unknown'}`);
    }
    full.status = 'deployed';
    const assets = this.assets();
    assets.push(full);
    this.saveAssets(assets);
    return full;
  }

  async retire(assetId: string): Promise<boolean> {
    const assets = this.assets();
    const target = assets.find((a) => a.id === assetId);
    if (!target) return false;
    await this.runtime.retire(assetId);
    target.status = 'retired';
    this.saveAssets(assets);
    return true;
  }

  /**
   * Ingest a touch from the runtime: classify via the watcher and persist.
   * Returns the stored event (with verdict) so callers can react (alerts,
   * dashboard, autonomous-loop signals).
   */
  async ingest(
    event: Omit<HoneypotionEvent, 'id' | 'verdict' | 'attributedEngagementId'>,
    ctx: WatcherContext = {}
  ): Promise<HoneypotionEvent> {
    const asset = this.assets().find((a) => a.id === event.assetId);
    if (!asset) throw new Error(`unknown honeypot asset: ${event.assetId}`);
    const classified = classifyEvent(asset, event, ctx);
    const events = this.events();
    events.push(classified);
    this.saveEvents(events);
    return classified;
  }

  /** Suspicious events, newest first — the dashboard/alert feed. */
  suspicious(): HoneypotionEvent[] {
    return this.listEvents({ verdict: 'suspicious' }).slice().reverse();
  }
}
