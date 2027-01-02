/**
 * Red Team Plane — engagement store (Red Team Phase 0).
 *
 * State lives on disk, never in agent memory (blueprint §7.2). v1 uses ONE
 * DIRECTORY PER ENGAGEMENT with JSON files + atomic tmp/rename writes:
 *
 *   <root>/engagements/<id>/engagement.json
 *   <root>/engagements/<id>/findings.json
 *   <root>/engagements/<id>/runs.json
 *   <root>/engagements/<id>/evidence/<tag>.txt
 *
 * Deviation from blueprint §6 (SQLite): per-engagement files give *stronger*
 * isolation against cross-engagement bleed (threat model §12) and zero
 * native dependencies on Windows. The EngagementStore interface is the
 * stable seam; a SQLite implementation can drop in behind it later.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Engagement, Finding, RunRecord } from '../types';
import { rtId } from '../types';

export interface EngagementStore {
  readonly root: string;
  create(draft: Engagement): Promise<Engagement>;
  get(id: string): Promise<Engagement | null>;
  save(engagement: Engagement): Promise<void>;
  list(): Promise<Engagement[]>;
  addFinding(engagementId: string, finding: Omit<Finding, 'id' | 'engagementId' | 'createdAt'>): Promise<Finding>;
  listFindings(engagementId: string): Promise<Finding[]>;
  addRun(engagementId: string, run: Omit<RunRecord, 'id' | 'engagementId'>): Promise<RunRecord>;
  listRuns(engagementId: string): Promise<RunRecord[]>;
  /** Write raw evidence (offloaded tool output); returns relative path. */
  writeEvidence(engagementId: string, tag: string, data: string): Promise<string>;
  readEvidence(engagementId: string, relativePath: string): Promise<string | null>;
  /** Write a named artifact (e.g. report.md) into the engagement workspace. */
  saveArtifact(engagementId: string, name: string, content: string): Promise<string>;
}

// ---------------------------------------------------------------------------
// JSON implementation
// ---------------------------------------------------------------------------

function atomicWrite(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${rtId('tmp')}`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

function safeEngagementId(id: string): string {
  // Engagement ids are machine-generated, but refuse path tricks anyway.
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(id)) throw new Error(`illegal engagement id`);
  return id;
}

export class JsonEngagementStore implements EngagementStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(path.join(root, 'engagements'), { recursive: true });
  }

  private engagementDir(id: string): string {
    return path.join(this.root, 'engagements', safeEngagementId(id));
  }

  async create(draft: Engagement): Promise<Engagement> {
    const dir = this.engagementDir(draft.id);
    if (fs.existsSync(path.join(dir, 'engagement.json'))) {
      throw new Error(`engagement ${draft.id} already exists`);
    }
    atomicWrite(path.join(dir, 'engagement.json'), JSON.stringify(draft, null, 2));
    atomicWrite(path.join(dir, 'findings.json'), '[]');
    atomicWrite(path.join(dir, 'runs.json'), '[]');
    fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
    return draft;
  }

  async get(id: string): Promise<Engagement | null> {
    try {
      const raw = fs.readFileSync(path.join(this.engagementDir(id), 'engagement.json'), 'utf8');
      return JSON.parse(raw) as Engagement;
    } catch {
      return null;
    }
  }

  async save(engagement: Engagement): Promise<void> {
    engagement.updatedAt = new Date().toISOString();
    atomicWrite(path.join(this.engagementDir(engagement.id), 'engagement.json'), JSON.stringify(engagement, null, 2));
  }

  async list(): Promise<Engagement[]> {
    const base = path.join(this.root, 'engagements');
    const out: Engagement[] = [];
    for (const entry of fs.readdirSync(base)) {
      try {
        const raw = fs.readFileSync(path.join(base, entry, 'engagement.json'), 'utf8');
        out.push(JSON.parse(raw) as Engagement);
      } catch {
        // partial/corrupt dir — skip, never crash the plane
      }
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return out;
  }

  async addFinding(engagementId: string, finding: Omit<Finding, 'id' | 'engagementId' | 'createdAt'>): Promise<Finding> {
    const dir = this.engagementDir(engagementId);
    const file = path.join(dir, 'findings.json');
    const findings: Finding[] = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Reliability repair R2: identical (kind, label, target) records are the
    // SAME finding. Retried runs and re-run pipeline stages used to append
    // copies; now the existing finding is returned unchanged (idempotent).
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
    const dedupKey = (f: Pick<Finding, 'kind' | 'label' | 'target'>) => `${f.kind}::${norm(f.label)}::${f.target ?? ''}`;
    const duplicate = findings.find((f) => dedupKey(f) === dedupKey(finding as Pick<Finding, 'kind' | 'label' | 'target'>));
    if (duplicate) return duplicate;
    const full: Finding = {
      ...finding,
      id: rtId('find'),
      engagementId,
      createdAt: new Date().toISOString(),
    };
    findings.push(full);
    atomicWrite(file, JSON.stringify(findings, null, 2));
    return full;
  }

  async listFindings(engagementId: string): Promise<Finding[]> {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.engagementDir(engagementId), 'findings.json'), 'utf8')) as Finding[];
    } catch {
      return [];
    }
  }

  async addRun(engagementId: string, run: Omit<RunRecord, 'id' | 'engagementId'>): Promise<RunRecord> {
    const file = path.join(this.engagementDir(engagementId), 'runs.json');
    const runs: RunRecord[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    const full: RunRecord = { ...run, id: rtId('run'), engagementId };
    runs.push(full);
    atomicWrite(file, JSON.stringify(runs, null, 2));
    return full;
  }

  async listRuns(engagementId: string): Promise<RunRecord[]> {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.engagementDir(engagementId), 'runs.json'), 'utf8')) as RunRecord[];
    } catch {
      return [];
    }
  }

  async writeEvidence(engagementId: string, tag: string, data: string): Promise<string> {
    // Tag is sanitized into a filename; content is never executed, only read.
    const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const rel = path.join('evidence', `${safeTag}-${Date.now().toString(36)}.txt`);
    const abs = path.join(this.engagementDir(engagementId), rel);
    atomicWrite(abs, data);
    return rel;
  }

  async readEvidence(engagementId: string, relativePath: string): Promise<string | null> {
    // Containment: the relative path may never escape the engagement dir.
    const base = this.engagementDir(engagementId);
    const abs = path.resolve(base, relativePath);
    if (!abs.startsWith(path.resolve(base) + path.sep)) return null;
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  }

  async saveArtifact(engagementId: string, name: string, content: string): Promise<string> {
    // Artifacts are operator-facing files (reports); strictly named, never
    // executable, and contained in the engagement workspace.
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!/\.(md|txt|json)$/.test(safe)) {
      throw new Error('artifact name must end in .md, .txt or .json');
    }
    const rel = path.join('artifacts', safe);
    const abs = path.join(this.engagementDir(engagementId), rel);
    atomicWrite(abs, content);
    return rel;
  }
}

/** Default root: %APPDATA%/Krisha/redteam on Windows, ~/.krisha/redteam elsewhere. */
export function defaultStoreRoot(): string {
  const appData = process.env.APPDATA ?? process.env.XDG_DATA_HOME;
  if (appData) {
    const isWindows = process.platform === 'win32';
    return path.join(appData, isWindows ? 'Krisha' : 'krisha', 'redteam');
  }
  return path.join(os.homedir(), '.krisha', 'redteam');
}
