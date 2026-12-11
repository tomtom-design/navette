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
import { createInterface } from 'node:readline';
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

/** What a dump says about the site it holds (readDumpSite). */
export interface DumpSite {
  /** The `home` option (as stored, unescaped), from the options table. */
  home?: string;
  /** The `siteurl` option. */
  siteUrl?: string;
  /** Tables the dump creates, sorted. */
  tables: string[];
  /** It ends with mysqldump's `-- Dump completed` trailer (only comments after it). */
  complete: boolean;
}

const INSERT_RE = /^(?:INSERT(?: IGNORE)?|REPLACE) INTO `((?:[^`]|``)+)`\s*(?:\(([^)]*)\))?\s*VALUES\s*/;
const CREATE_LINE_RE = /^CREATE TABLE (?:IF NOT EXISTS )?`((?:[^`]|``)+)`/;
const MYSQL_ESCAPES: Readonly<Record<string, string>> = { '0': '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a' };
const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\n' || c === '\r' || c === '\t';

/**
 * The values of every tuple of an extended INSERT's `VALUES (...),(...)` text from `from` (one line of it:
 * mysqldump writes a whole statement per line, mariadb-dump one row per line): quoted strings unescaped
 * (backslash escapes, doubled quotes), anything else (numbers, NULL, 0x...) as written. Calls `row` for each
 * tuple. Returns `end` when the statement ends on this line (its `;`), `stop` when `row` returned true, else
 * `more` (its next rows are on the next lines).
 */
function scanTuples(text: string, from: number, row: (values: string[]) => boolean): 'end' | 'stop' | 'more' {
  const n = text.length;
  let i = from;
  while (i < n) {
    while (i < n && text[i] !== '(') {
      if (text[i] === ';') return 'end';
      i++;
    }
    if (i >= n) break;
    i++;
    const values: string[] = [];
    let open = true;
    while (open && i < n) {
      while (isBlank(text[i])) i++;
      if (text[i] === "'") {
        let v = '';
        for (i++; i < n; i++) {
          const c = text[i]!;
          if (c === '\\' && i + 1 < n) {
            i++;
            v += MYSQL_ESCAPES[text[i]!] ?? text[i]!;
          } else if (c === "'" && text[i + 1] === "'") {
            v += "'";
            i++;
          } else if (c === "'") break;
          else v += c;
        }
        i++;
        values.push(v);
      } else {
        const start = i;
        while (i < n && text[i] !== ',' && text[i] !== ')') i++;
        values.push(text.slice(start, i).trim());
      }
      while (i < n && text[i] !== ',' && text[i] !== ')') i++;
      open = text[i] === ',';
      i++;
    }
    if (row(values)) return 'stop';
  }
  return 'more';
}

/**
 * The home and site URLs a dump (plain or .gz) stores in its options table, and the tables it creates:
 * read line by line (mysqldump and the DB bridge write one statement per line, mariadb-dump one row per
 * line after its `INSERT` / `REPLACE` line), never the whole file in one string. The options table is `<prefix>options` when `prefix` is given; else `wp_options`, or the
 * only `*options` table with a `home` row. Rows of other tables are never read as options.
 */
export async function readDumpSite(file: string, opts: { prefix?: string } = {}): Promise<DumpSite> {
  const raw = createReadStream(file);
  const input = file.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
  raw.on('error', (err) => input.destroy(err));
  const tables = new Set<string>();
  const found = new Map<string, { home?: string; siteUrl?: string }>();
  let complete = false;
  /** The options INSERT whose rows continue on the next lines (mariadb-dump), if any. */
  let rows: ((values: string[]) => boolean) | undefined;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (rows) {
      if (line.startsWith('(')) {
        if (scanTuples(line, 0, rows) !== 'more') rows = undefined;
        continue;
      }
      rows = undefined;
    }
    if (line.startsWith('-- Dump completed')) {
      complete = true;
      continue;
    }
    if (complete && line.trim() !== '' && !line.startsWith('--') && !line.startsWith('/*')) complete = false;
    const created = CREATE_LINE_RE.exec(line);
    if (created) {
      tables.add(created[1]!.replace(/``/g, '`'));
      continue;
    }
    const insert = INSERT_RE.exec(line);
    if (!insert) continue;
    const table = insert[1]!.replace(/``/g, '`');
    if (!table.endsWith('options') || (opts.prefix !== undefined && table !== `${opts.prefix}options`)) continue;
    const cols = insert[2]?.split(',').map((c) => c.trim().replace(/^`|`$/g, ''));
    const nameAt = cols ? cols.indexOf('option_name') : 1;
    const valueAt = cols ? cols.indexOf('option_value') : 2;
    if (nameAt < 0 || valueAt < 0) continue;
    const got = found.get(table) ?? {};
    found.set(table, got);
    const row = (v: string[]): boolean => {
      const value = v[valueAt];
      if (value !== undefined && v[nameAt] === 'home') got.home ??= value;
      else if (value !== undefined && v[nameAt] === 'siteurl') got.siteUrl ??= value;
      return got.home !== undefined && got.siteUrl !== undefined;
    };
    if (scanTuples(line, insert[0].length, row) === 'more') rows = row;
  }
  let site: { home?: string; siteUrl?: string } | undefined;
  if (opts.prefix !== undefined) site = found.get(`${opts.prefix}options`);
  else {
    const withHome = [...found.values()].filter((s) => s.home !== undefined);
    site = found.get('wp_options') ?? (withHome.length === 1 ? withHome[0] : undefined);
  }
  return {
    ...(site?.home !== undefined ? { home: site.home } : {}),
    ...(site?.siteUrl !== undefined ? { siteUrl: site.siteUrl } : {}),
    tables: [...tables].sort(),
    complete,
  };
}
