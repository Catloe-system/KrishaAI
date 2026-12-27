/**
 * Node-only file-backed StorageAdapter for LearningStore.
 *
 * Kept separate from `learningStore.ts` so browser Vite bundles never pull in
 * `node:fs` or `node:path`. Uses atomic write-then-rename so learning state
 * survives server/tray restarts without partial-write corruption.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { StorageAdapter } from '../taskState';

export function createFileStorageAdapter(dirPath: string): StorageAdapter {
  const ensureDir = () => {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  };
  const fileFor = (key: string) =>
    path.join(dirPath, `${key.replace(/[^a-z0-9._-]/gi, '_')}.json`);

  return {
    getItem(key: string): string | null {
      try {
        const target = fileFor(key);
        if (!fs.existsSync(target)) return null;
        return fs.readFileSync(target, 'utf8');
      } catch {
        return null;
      }
    },
    setItem(key: string, value: string): void {
      ensureDir();
      const target = fileFor(key);
      const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, value, 'utf8');
      fs.renameSync(tmp, target);
    },
    removeItem(key: string): void {
      try {
        const target = fileFor(key);
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {
        // ignore
      }
    },
  };
}
