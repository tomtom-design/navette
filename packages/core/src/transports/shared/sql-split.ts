/*
 * Streaming SQL statement splitter for dumps (mysqldump / mariadb-dump / wp db export / bridge dumps),
 * byte-based so binary-safe: quotes ('...', "...", `...`, backslash escapes, doubled quotes), `-- ` and
 * `#` line comments (dropped), block comments (kept; `/*! ... *\/` versioned comments count as code),
 * and the mysql client's `DELIMITER` command (for triggers). Statements consisting only of comments
 * are dropped (the server would answer "Query was empty").
 */

type State = 'normal' | 'squote' | 'dquote' | 'btick' | 'block' | 'line';

const NL = 0x0a;
const isSpace = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c;
/** Bytes kept back when not final, so multi-byte tokens (`-- `, `/*!`, doubled quotes, delimiters) are seen whole. */
const LOOKAHEAD = 16;
const DELIMITER_RE = /^[ \t]*delimiter[ \t]+(\S+)[ \t]*\r?$/i;
const MAX_DELIMITER_LINE = 256;

export class SqlSplitter {
  private state: State = 'normal';
  private pending: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private hasCode = false;
  private delimiter = Buffer.from(';');
  private atLineStart = true;

  /** Feed bytes; returns the statements completed so far (without their delimiter, trimmed). */
  push(chunk: Buffer): Buffer[] {
    return this.process(chunk, false);
  }

  /** End of input: returns the remaining statement, if any. */
  end(): Buffer[] {
    return this.process(Buffer.alloc(0), true);
  }

  private process(chunk: Buffer, final: boolean): Buffer[] {
    const buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const out: Buffer[] = [];
    let i = 0;
    let seg = 0; // start of the bytes to copy into the current statement
    const flushSeg = (end: number): void => {
      if (end > seg) this.parts.push(buf.subarray(seg, end));
      seg = end;
    };
    const emit = (): void => {
      const stmt = trim(Buffer.concat(this.parts));
      if (this.hasCode && stmt.length > 0) out.push(stmt);
      this.parts = [];
      this.hasCode = false;
    };

    scan: while (i < buf.length) {
      if (!final && buf.length - i < LOOKAHEAD) break;
      const c = buf[i]!;
      switch (this.state) {
        case 'normal': {
          if (this.atLineStart && !this.hasCode && (c === 0x44 || c === 0x64 || c === 0x20 || c === 0x09)) {
            // Possible `DELIMITER x` line (short): look at the rest of the line.
            const window = buf.subarray(i, Math.min(buf.length, i + MAX_DELIMITER_LINE));
            const nl = window.indexOf(NL);
            if (nl === -1 && !final && window.length < MAX_DELIMITER_LINE) break scan; // wait for more bytes
            const m = nl === -1 && window.length >= MAX_DELIMITER_LINE ? null : DELIMITER_RE.exec(window.toString('latin1', 0, nl === -1 ? window.length : nl));
            if (m) {
              flushSeg(i);
              this.delimiter = Buffer.from(m[1]!, 'latin1');
              i += nl === -1 ? window.length : nl + 1;
              seg = i;
              this.atLineStart = true;
              continue;
            }
          }
          if (c === NL) {
            this.atLineStart = true;
            i++;
            continue;
          }
          if (!isSpace(c)) this.atLineStart = false;
          if (buf.compare(this.delimiter, 0, this.delimiter.length, i, i + this.delimiter.length) === 0) {
            flushSeg(i);
            emit();
            i += this.delimiter.length;
            seg = i;
            continue;
          }
          if (c === 0x27) {
            this.state = 'squote';
            this.hasCode = true;
          } else if (c === 0x22) {
            this.state = 'dquote';
            this.hasCode = true;
          } else if (c === 0x60) {
            this.state = 'btick';
            this.hasCode = true;
          } else if (c === 0x23) {
            flushSeg(i);
            this.state = 'line';
          } else if (c === 0x2d && buf[i + 1] === 0x2d && (i + 2 >= buf.length || isSpace(buf[i + 2]!))) {
            flushSeg(i);
            this.state = 'line';
          } else if (c === 0x2f && buf[i + 1] === 0x2a) {
            // `/*!` (MySQL) and `/*M!` (MariaDB) versioned comments are executed by the server.
            if (buf[i + 2] === 0x21 || (buf[i + 2] === 0x4d && buf[i + 3] === 0x21)) this.hasCode = true;
            this.state = 'block';
            i += 2;
            continue;
          } else if (!isSpace(c)) {
            this.hasCode = true;
          }
          i++;
          break;
        }
        case 'squote':
        case 'dquote':
        case 'btick': {
          const q = this.state === 'squote' ? 0x27 : this.state === 'dquote' ? 0x22 : 0x60;
          if (c === 0x5c && q !== 0x60) {
            i += 2;
          } else if (c === q) {
            if (buf[i + 1] === q) i += 2;
            else {
              this.state = 'normal';
              i++;
            }
          } else {
            i++;
          }
          break;
        }
        case 'block': {
          if (c === 0x2a && buf[i + 1] === 0x2f) {
            this.state = 'normal';
            i += 2;
          } else {
            i++;
          }
          break;
        }
        case 'line': {
          if (c === NL) {
            // The comment is dropped, its newline kept (it separates tokens).
            this.state = 'normal';
            this.atLineStart = true;
            seg = i;
            i++;
          } else {
            i++;
          }
          break;
        }
      }
    }
    const stop = Math.min(i, buf.length);
    if (this.state !== 'line') flushSeg(stop);
    this.pending = stop < buf.length ? Buffer.from(buf.subarray(stop)) : Buffer.alloc(0);
    if (this.state === 'line') seg = stop;
    if (final) {
      emit();
      this.state = 'normal';
    } else {
      // Detach kept parts from `buf` (it may be a reused chunk).
      this.parts = this.parts.map((p) => Buffer.from(p));
    }
    return out;
  }
}

function trim(b: Buffer): Buffer {
  let s = 0;
  let e = b.length;
  while (s < e && isSpace(b[s]!)) s++;
  while (e > s && isSpace(b[e - 1]!)) e--;
  return b.subarray(s, e);
}

/** Split a whole SQL text (tests, small inputs). */
export function splitSql(text: string | Buffer): string[] {
  const s = new SqlSplitter();
  const buf = typeof text === 'string' ? Buffer.from(text) : text;
  return [...s.push(buf), ...s.end()].map((b) => b.toString());
}

/** Frame statements for the bridge `import` action: [uint32 BE length][bytes]... */
export function frameStatements(statements: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const s of statements) {
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(s.length, 0);
    parts.push(len, s);
  }
  return Buffer.concat(parts);
}

/**
 * A session-level `SET`, possibly inside a versioned comment (`/*!NNNNN ... *\/` or MariaDB's
 * `/*M!NNNNNN ... *\/`), possibly after MariaDB's `/*M!999999\- enable the sandbox mode *\/` line.
 */
const SESSION_SET = /^(?:\s|\/\*M!\d+\\-[^*]*\*\/)*(?:\/\*M?!\d*\s*)?SET\s/i;
const MAX_SESSION_STATEMENTS = 100;
const MAX_SESSION_STATEMENT_BYTES = 1024;

export interface SqlChunk {
  /** Statements to send, in order: the session replay (if any), then the chunk's own statements. */
  statements: Buffer[];
  /** Number of the dump's own statements in this chunk (replayed ones excluded). */
  count: number;
}

/**
 * Group a dump's statements into chunks of about `maxBytes`, each run on its own DB connection.
 * Every chunk after the first starts by replaying the session `SET`s seen so far (charset, time zone,
 * SQL mode, key checks, the dump's @OLD_* / @saved_* variables, autocommit...) so each connection runs
 * its statements in the session state a single-connection import would have. The distinct SETs are
 * replayed twice: in first-seen order (defines every variable before a later SET reads it, e.g.
 * `SET @OLD_AUTOCOMMIT=@@AUTOCOMMIT, @@AUTOCOMMIT=0` before `SET AUTOCOMMIT=@OLD_AUTOCOMMIT`), then in
 * last-seen order (ends in the state of the most recent SETs). Re-running a dump's SETs is harmless:
 * the @OLD_* values they capture only matter to the restores at the very end of the dump.
 */
export async function* sqlChunks(source: AsyncIterable<Buffer>, maxBytes: number): AsyncGenerator<SqlChunk> {
  const splitter = new SqlSplitter();
  const firstSeen: string[] = [];
  const lastSeen: string[] = [];
  let prefix: Buffer[] = [];
  let batch: Buffer[] = [];
  let size = 0;
  const add = (stmt: Buffer): void => {
    if (batch.length === 0) prefix = [...firstSeen, ...lastSeen].map((s) => Buffer.from(s, 'latin1'));
    batch.push(stmt);
    size += stmt.length;
    if (stmt.length <= MAX_SESSION_STATEMENT_BYTES) {
      const text = stmt.toString('latin1');
      if (SESSION_SET.test(text)) {
        if (!firstSeen.includes(text) && firstSeen.length < MAX_SESSION_STATEMENTS) firstSeen.push(text);
        const i = lastSeen.indexOf(text);
        if (i >= 0) lastSeen.splice(i, 1);
        lastSeen.push(text);
        if (lastSeen.length > MAX_SESSION_STATEMENTS) lastSeen.shift();
      }
    }
  };
  const take = (): SqlChunk => {
    const out = { statements: [...prefix, ...batch], count: batch.length };
    batch = [];
    size = 0;
    return out;
  };
  for await (const piece of source) {
    for (const stmt of splitter.push(piece)) {
      add(stmt);
      if (size >= maxBytes) yield take();
    }
  }
  for (const stmt of splitter.end()) add(stmt);
  if (batch.length > 0) yield take();
}
