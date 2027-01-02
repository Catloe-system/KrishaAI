/**
 * Blue Team Plane - local tail sensor (Phase B1, DEV-ONLY transport).
 *
 * Tails files on THIS machine over the plain fs. Same tail contract as the
 * SSH transport (byte-offset + identity cursors, complete UTF-8 lines,
 * reported gaps) so dev-range behavior == lab behavior.
 *
 * !! THIS IS NOT A SECURITY BOUNDARY !!
 * Like LocalRangeExecutor, this reads whatever paths it is given on the
 * local machine. Use ONLY for local virtual ranges you own
 * (scripts/virtual-range-targets + blue-range-demo). Production planes
 * point at lab VMs through SshTailSensor - target-scoped and allowlisted.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';

import { TailCore, type FileIdentity, type RemoteFile, type TailCoreOptions, type TailPollResult } from './tail';

export interface LocalTailOptions extends TailCoreOptions {
  /** Sensor id used as the event `source` (e.g. 'local:auth.log'). */
  id: string;
  path: string;
  /** Lab host label carried on events (e.g. 'range-host' or the VM IP). */
  target: string;
}

export class LocalTailFile implements RemoteFile {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async stat(): Promise<FileIdentity | null> {
    try {
      const s = await fsp.stat(this.path);
      return { dev: String(s.dev), inode: String(s.ino), size: Number(s.size) };
    } catch {
      return null;
    }
  }

  async readFrom(offset: number, maxBytes: number): Promise<Buffer> {
    const handle = await fsp.open(this.path, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, offset);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
}

export class LocalTailSensor {
  readonly id: string;
  readonly target: string;
  readonly core: TailCore;

  constructor(options: LocalTailOptions) {
    if (!options.id || !options.path || !options.target) {
      throw new Error('LocalTailSensor requires id, path and target');
    }
    this.id = options.id;
    this.target = options.target;
    this.core = new TailCore(new LocalTailFile(options.path), options);
  }

  /** One poll; errors surface as gaps inside the result, never thrown. */
  poll(): Promise<TailPollResult> {
    return this.core.poll();
  }

  /** Best-effort existence probe for monitor status. */
  exists(): boolean {
    try {
      fs.statSync(this.core.file.path);
      return true;
    } catch {
      return false;
    }
  }
}
