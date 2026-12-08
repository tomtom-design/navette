/*
 * SQL dump stream helpers shared by transports and the sync engine.
 *
 * - Recent mariadb-dump versions start dumps with `/*M!999999\- enable the sandbox mode *\/`, which
 *   MySQL clients reject ("Unknown command '\-'"). Dumps cross MariaDB <-> MySQL boundaries here
 *   (DDEV MariaDB/MySQL <-> WP Engine MySQL), so that first line is dropped.
 * - mysqldump / mariadb-dump end complete dumps with `-- Dump completed on ...`: a missing trailer means
 *   the export was cut short (a failing `wp db export - | gzip` still exits 0).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import type { TransformCallback, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

const SANDBOX_LINE_RE = /^\/\*M!999999\\- enable the sandbox mode \*\/[ \t]*\r?\n/;
const TRAILER_RE = /-- Dump completed/;
const TAIL_BYTES = 4096;

export class DumpSanitizer extends Transform {
  private head: Buffer | undefined = Buffer.alloc(0);
  private tail = '';
  /** Bytes of SQL passed through. */
  bytes = 0;

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (this.head) {
      this.head = Buffer.concat([this.head, chunk]);
      const nl = this.head.indexOf(10);
      if (nl === -1 && this.head.length < 256) return cb();
      const text = this.head.toString('latin1', 0, Math.min(this.head.length, 256));
      const m = SANDBOX_LINE_RE.exec(text);
      chunk = m ? this.head.subarray(m[0].length) : this.head;
      this.head = undefined;
    }
    this.track(chunk);
    cb(null, chunk);
  }

  override _flush(cb: TransformCallback): void {
    if (this.head && this.head.length > 0) {
      const chunk = this.head;
      this.head = undefined;
      this.track(chunk);
      this.push(chunk);
    }
    cb();
  }

  /** True when the dump ended with mysqldump's completion trailer. */
  get complete(): boolean {
    return TRAILER_RE.test(this.tail);
  }

  private track(chunk: Buffer): void {
    this.bytes += chunk.length;
    this.tail = (this.tail + chunk.toString('latin1', Math.max(0, chunk.length - TAIL_BYTES))).slice(-TAIL_BYTES);
  }
}

export interface DumpSink {
  /** Feed raw bytes here (e.g. exec's `stdoutTo`). */
  input: Writable;
  sanitizer: DumpSanitizer;
  /** Resolves once the output file is fully written. */
  done: Promise<void>;
}

/**
 * Writable that turns an incoming dump (gzip or plain) into a sanitized file (gzip or plain).
 */
export function createDumpSink(destFile: string, opts: { inputGzip: boolean; outputGzip: boolean }): DumpSink {
  const sanitizer = new DumpSanitizer();
  const out = createWriteStream(destFile, { mode: 0o600 });
  const stages: (NodeJS.ReadWriteStream | Writable)[] = [];
  const gunzip = opts.inputGzip ? createGunzip() : undefined;
  if (gunzip) stages.push(gunzip);
  stages.push(sanitizer);
  if (opts.outputGzip) stages.push(createGzip());
  stages.push(out);
  const input = (gunzip ?? sanitizer) as Writable;
  const done = (pipeline as (...s: unknown[]) => Promise<void>)(...stages);
  return { input, sanitizer, done };
}

/** Copy a dump file (plain or .gz by extension) to `dest`, sanitized. Returns completeness + size. */
export async function sanitizeDumpFile(
  src: string,
  dest: string,
  opts: { outputGzip: boolean },
): Promise<{ complete: boolean; bytes: number }> {
  const sink = createDumpSink(dest, { inputGzip: src.endsWith('.gz'), outputGzip: opts.outputGzip });
  await Promise.all([pipeline(createReadStream(src), sink.input), sink.done]);
  return { complete: sink.sanitizer.complete, bytes: sink.sanitizer.bytes };
}

/** Read a dump (plain or .gz) and report whether it is complete and valid gzip (throws on corrupt gzip). */
export async function inspectDumpFile(file: string): Promise<{ complete: boolean; bytes: number; hasCreateTable: boolean }> {
  const sanitizer = new DumpSanitizer();
  let hasCreateTable = false;
  let carry = '';
  sanitizer.on('data', (c: Buffer) => {
    if (hasCreateTable) return;
    const t = carry + c.toString('latin1');
    hasCreateTable = /CREATE TABLE/.test(t);
    carry = t.slice(-16);
  });
  const stages: (NodeJS.ReadableStream | NodeJS.ReadWriteStream)[] = [createReadStream(file)];
  if (file.endsWith('.gz')) stages.push(createGunzip());
  stages.push(sanitizer);
  await (pipeline as (...s: unknown[]) => Promise<void>)(...stages);
  return { complete: sanitizer.complete, bytes: sanitizer.bytes, hasCreateTable };
}

const CREATE_TABLE_RE = /CREATE TABLE (?:IF NOT EXISTS )?`((?:[^`]|``)+)`/g;

/** Names of the tables a dump (plain or .gz) creates. */
export async function dumpTableNames(file: string): Promise<Set<string>> {
  const names = new Set<string>();
  let carry = '';
  const scan = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      const text = carry + chunk.toString('utf8');
      for (const m of text.matchAll(CREATE_TABLE_RE)) names.add(m[1]!.replace(/``/g, '`'));
      carry = text.slice(-512);
      cb();
    },
  });
  const stages: (NodeJS.ReadableStream | NodeJS.ReadWriteStream)[] = [createReadStream(file)];
  if (file.endsWith('.gz')) stages.push(createGunzip());
  stages.push(scan);
  await (pipeline as (...s: unknown[]) => Promise<void>)(...stages);
  return names;
}
