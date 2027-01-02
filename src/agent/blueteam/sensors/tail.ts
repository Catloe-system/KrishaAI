/**
 * Blue Team Plane - tail contract (Phase B1).
 *
 * The AutoBot log-reader discipline, natively: byte-offset + file-identity
 * cursors, complete UTF-8 lines only, and every anomaly (replacement,
 * truncation, invalid encoding, oversized input, missing source) becomes a
 * REPORTED GAP - never silently-continued evidence. One mebibyte line cap.
 *
 * The core is transport-agnostic: `RemoteFile` abstracts "a file somewhere"
 * (local fs in localTail.ts, OS ssh in sshTail.ts). The same poll logic and
 * cursor semantics run over both, so dev-range behavior == lab behavior.
 *
 * Receiver-clock rule: timestamps are assigned by the store, not by the
 * source. Source-supplied times are attrs (data), never the join clock.
 */

export interface FileIdentity {
  dev: string;
  inode: string;
  size: number;
}

/** "A file somewhere" - implemented by LocalTailSensor and SshTailSensor. */
export interface RemoteFile {
  readonly path: string;
  /** Identity + size, or null when the file is missing/unreadable. */
  stat(): Promise<FileIdentity | null>;
  /** Bytes at [offset, offset + maxBytes) - offset is 0-based. */
  readFrom(offset: number, maxBytes: number): Promise<Buffer>;
}

export type TailGapKind =
  | 'source_missing'
  | 'source_replaced'
  | 'source_truncated'
  | 'oversized_line'
  | 'invalid_encoding'
  | 'sensor_error';

export interface TailGap {
  kind: TailGapKind;
  detail: string;
  at: number;
}

export interface TailCursor {
  path: string;
  /** Next byte to read (0-based). Only ever advances over PROCESSED bytes. */
  offset: number;
  /** dev:inode when available, else a size-mtime fallback (Windows). */
  fileId: string;
}

export interface TailLine {
  raw: string;
  /** Byte offset where this line started (diagnostics). */
  startOffset: number;
}

export interface TailPollResult {
  lines: TailLine[];
  gaps: TailGap[];
  cursor: TailCursor;
}

export interface TailCoreOptions {
  /** Max bytes fetched per poll (default 256 KiB). */
  maxBytesPerPoll?: number;
  /** Max single-line bytes before the line is reported and skipped (default 1 MiB, AutoBot's cap). */
  maxLineBytes?: number;
  /** Max lines processed per poll (default 500; leftovers wait for the next poll). */
  maxLines?: number;
}

const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_LINE = 1024 * 1024;
const DEFAULT_MAX_LINES = 500;

/**
 * Identity helper. POSIX: dev:inode survives and detects replacement.
 * Windows: dev/inode are unreliable in Node, so the fallback is
 * size:mtimeMs - replacement detection is best-effort there (documented
 * limitation, same honesty as AutoBot's "Windows ACLs remain unverified").
 */
export function identityOf(stat: FileIdentity): string {
  if (stat.dev !== '0' || stat.inode !== '0') return `${stat.dev}:${stat.inode}`;
  return `sz${stat.size}.m${stat.dev === '0' ? 'w' : 'p'}`;
}

/**
 * The shared poll state machine. One instance per watched file; holds the
 * cursor between polls. Pure with respect to its RemoteFile.
 */
export class TailCore {
  readonly file: RemoteFile;
  private cursor: TailCursor | null = null;
  private readonly opts: Required<TailCoreOptions>;

  constructor(file: RemoteFile, opts: TailCoreOptions = {}) {
    this.file = file;
    this.opts = {
      maxBytesPerPoll: opts.maxBytesPerPoll ?? DEFAULT_MAX_BYTES,
      maxLineBytes: opts.maxLineBytes ?? DEFAULT_MAX_LINE,
      maxLines: opts.maxLines ?? DEFAULT_MAX_LINES,
    };
  }

  /** Current cursor (null before the first successful poll). */
  getCursor(): TailCursor | null {
    return this.cursor ? { ...this.cursor } : null;
  }

  /** Restore a persisted cursor (monitor restart resume). */
  restoreCursor(cursor: TailCursor): void {
    this.cursor = { ...cursor };
  }

  /**
   * One poll. Returns complete lines + gaps, and the advanced cursor.
   * Errors thrown by the transport surface as a sensor_error gap (never a
   * crash of the monitor loop).
   */
  async poll(): Promise<TailPollResult> {
    const gaps: TailGap[] = [];
    const now = Date.now();

    let stat: FileIdentity | null;
    try {
      stat = await this.file.stat();
    } catch (error) {
      gaps.push({ kind: 'sensor_error', detail: `stat failed: ${(error as Error).message}`, at: now });
      return this.result([], gaps);
    }
    if (stat === null) {
      gaps.push({ kind: 'source_missing', detail: `stat: file missing: ${this.file.path}`, at: now });
      return this.result([], gaps);
    }

    const id = identityOf(stat);
    if (this.cursor === null) {
      // First sight: start at EOF? No - start at 0. Blue watches a target's
      // history from the moment the sensor is attached; the operator opted
      // into the whole file (matches /blue up semantics). Bounded by store
      // retention, so a huge pre-existing file floods once, then settles.
      this.cursor = { path: this.file.path, offset: 0, fileId: id };
    } else if (this.cursor.fileId !== id) {
      gaps.push({
        kind: 'source_replaced',
        detail: `file identity changed (${this.cursor.fileId} -> ${id}); re-reading from 0`,
        at: now,
      });
      this.cursor = { path: this.file.path, offset: 0, fileId: id };
    } else if (stat.size < this.cursor.offset) {
      gaps.push({
        kind: 'source_truncated',
        detail: `size ${stat.size} < cursor ${this.cursor.offset}; re-reading from 0`,
        at: now,
      });
      this.cursor = { ...this.cursor, offset: 0 };
    }

    const unread = stat.size - this.cursor.offset;
    if (unread <= 0) return this.result([], gaps);

    let buffer: Buffer;
    try {
      buffer = await this.file.readFrom(this.cursor.offset, Math.min(unread, this.opts.maxBytesPerPoll));
    } catch (error) {
      gaps.push({ kind: 'sensor_error', detail: `read failed: ${(error as Error).message}`, at: now });
      return this.result([], gaps);
    }

    // Complete lines only: cut at the last newline IN THE BUFFER.
    let lastNewline = buffer.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      // No complete line yet. If the backlog can never become a sane line
      // (already past the cap without a newline), report and skip it.
      if (unread > this.opts.maxLineBytes) {
        gaps.push({
          kind: 'oversized_line',
          detail: `${unread} bytes with no newline (cap ${this.opts.maxLineBytes}); skipped`,
          at: now,
        });
        this.cursor = { ...this.cursor, offset: stat.size };
      }
      return this.result([], gaps);
    }

    const consumed = buffer.subarray(0, lastNewline + 1);

    // Invalid encoding is REPORTED, then decoded with replacement chars -
    // the line still becomes evidence, honestly marked.
    let text: string;
    let replacementChars = 0;
    try {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      text = decoder.decode(consumed);
      replacementChars = (text.match(/\uFFFD/g) ?? []).length;
    } catch (error) {
      gaps.push({ kind: 'invalid_encoding', detail: `decode failed: ${(error as Error).message}`, at: now });
      this.cursor = { ...this.cursor, offset: this.cursor.offset + consumed.length };
      return this.result([], gaps);
    }
    if (replacementChars > 0) {
      gaps.push({
        kind: 'invalid_encoding',
        detail: `${replacementChars} replacement char(s) in ${consumed.length} bytes`,
        at: now,
      });
    }

    // Split, enforce the per-line cap, cap the per-poll line count. The
    // cursor only advances over PROCESSED lines, so leftovers re-read next
    // poll (no loss, no duplication - the store dedups by nothing else).
    const rawLines = text.split('\n');
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

    const lines: TailLine[] = [];
    let processedBytes = 0;
    for (const line of rawLines) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (Buffer.byteLength(line, 'utf8') > this.opts.maxLineBytes) {
        gaps.push({
          kind: 'oversized_line',
          detail: `line of ${Buffer.byteLength(line, 'utf8')} bytes exceeds cap ${this.opts.maxLineBytes}; skipped`,
          at: now,
        });
        processedBytes += lineBytes;
        continue;
      }
      if (lines.length >= this.opts.maxLines) break; // leftover waits, cursor stops here
      processedBytes += lineBytes;
      if (line.trim() === '') continue; // blank lines carry no evidence
      lines.push({ raw: line, startOffset: this.cursor.offset + processedBytes - lineBytes });
    }

    this.cursor = { ...this.cursor, offset: this.cursor.offset + processedBytes };
    return this.result(lines, gaps);
  }

  private result(lines: TailLine[], gaps: TailGap[]): TailPollResult {
    return { lines, gaps, cursor: this.getCursor()! };
  }
}
