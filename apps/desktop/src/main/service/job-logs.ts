/*
 * Saved job logs (T70). Job logs otherwise live only in memory (core's Job keeps them while the app
 * runs): a failed push's log would be gone after a restart. Every finished job of a kind in
 * LOGGED_JOB_KINDS is written to `<dir>/<YYYYMMDD-HHMMSS>-<site-slug>-<kind>-<job id>.log`: a plain-text
 * header (site, environment, operation, status, start / end, duration, error), then one line per event
 * with its timestamp and level.
 *
 * Built only from the job events main receives, which core has already redacted (every secret given to
 * the job or registered with `addSecret` is masked in log lines, progress messages and errors): never
 * from raw process output. Files are written atomically (core's atomicWriteFile), mode 0600 in a 0700
 * folder; the newest `keep` files (200) are kept, of which at most `keepPreviews` (50) previews, plus at most `keepTests`
 * (50) connection tests outside that count (T112: they never push another log out), none older than `maxAgeMs` (30 days),
 * checked after every write and at launch. A write that fails is logged, never reported to the job.
 *
 * The renderer names a log by its job id only (`logs.read`, `logs.reveal`, `logs.copy`): the id → file
 * map stays here, read from the headers of the files found.
 */
import { chmod, mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, isNotFound, NavetteError, TERMINAL_JOB_STATUSES } from '@navette/core';
import type { JobEvent, SerializedError } from '@navette/core';
import { LOG_READ_MAX_BYTES, LOG_READ_MAX_LINES, LOGGED_JOB_KINDS } from '../../shared/job-logs.js';
import type { JobLogHeader, JobLogLevel, JobLogLine, JobLogStatus, JobLogView } from '../../shared/job-logs.js';
import { transportErrorDetails } from '../../shared/transport-errors.js';
import type { NavetteService } from '../../shared/types.js';

export const JOB_LOG_KEEP = 200;
/**
 * Saved previews (T109) kept, newest first: previews run often (a changed option builds a new one), so they never
 * push a pull or push log out of the JOB_LOG_KEEP newest.
 */
export const JOB_LOG_KEEP_PREVIEWS = 50;
/**
 * Saved connection tests (T112: FTP and SFTP together) kept, newest first, apart from JOB_LOG_KEEP: a form tested again and again never pushes
 * a sync, preview or any other log out.
 */
export const JOB_LOG_KEEP_TESTS = 50;
export const JOB_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Lines kept per job while it runs (a longer log keeps its end and says how many lines went). */
export const JOB_LOG_MAX_LINES = 50_000;
/** `logs.copy` without a selection: at most this much of the file's end goes on the clipboard. */
export const JOB_LOG_COPY_MAX_BYTES = 16 * 1024 * 1024;

/** `20261209-143012-acme-blog-pull-job_0123456789ab.log` */
export const JOB_LOG_NAME_RE = /^\d{8}-\d{6}-[a-z0-9-]+-[a-z]+-[A-Za-z0-9_-]+\.log$/;
/** A saved preview's file name (`…-preview-<job id>.log`; core's job ids hold no `-`). */
const PREVIEW_LOG_RE = new RegExp(`-${LOGGED_JOB_KINDS['sync.plan']!.word}-[A-Za-z0-9_]+\\.log$`);
/** A saved connection test's file name (`…-test-<job id>.log`, T112): FTP and SFTP tests share the word, and the cap. */
const TEST_LOG_RE = new RegExp(`-${LOGGED_JOB_KINDS['ftp.test']!.word}-[A-Za-z0-9_]+\\.log$`);
const SEPARATOR = '-'.repeat(72);
const HEAD_BYTES = 32 * 1024;
/** Leftovers of an interrupted atomic write (`.<name>.<pid>.<hex>.tmp`) older than this go at the next prune. */
const STALE_TMP_MS = 60 * 60 * 1000;

/** What a log needs to know about a job when its first event arrives (main: core's Job). */
export interface LoggedJobInfo {
  kind: string;
  title: string;
  createdAt: number;
  meta?: Record<string, unknown> | undefined;
}

export interface JobLogSite {
  name: string;
  slug: string;
  environments: ReadonlyArray<{ id: string; name: string }>;
}

export interface JobLogStoreOptions {
  /** `<dataDir>/logs/jobs` */
  dir: string;
  job(jobId: string): LoggedJobInfo | undefined;
  /** The registry's site (name, slug, environment names), when it still has it. */
  site(siteId: string): Promise<JobLogSite | undefined>;
  /** Rotation clock (default Date.now). */
  now?: () => number;
  /** Main's console (a failed write or prune). */
  log?: (line: string) => void;
  /** A log was saved (main tells the renderer: Show Log appears). */
  onSaved?: (header: JobLogHeader) => void;
  keep?: number;
  /** Saved previews kept (default JOB_LOG_KEEP_PREVIEWS), within `keep`. */
  keepPreviews?: number;
  /** Saved connection tests kept (default JOB_LOG_KEEP_TESTS), outside `keep`. */
  keepTests?: number;
  maxAgeMs?: number;
  maxLinesPerJob?: number;
}

interface OpenLog {
  info: LoggedJobInfo;
  startedAt?: number;
  lines: string[];
  omitted: number;
  steps: Map<string, { title: string; ts: number }>;
}

interface IndexEntry {
  file: string;
  header: JobLogHeader;
}

export class JobLogStore {
  private readonly open = new Map<string, OpenLog>();
  private readonly pending = new Map<string, Promise<void>>();
  /** Job id → file name and header (loaded from the folder on first use, then kept up to date). */
  private index: Map<string, IndexEntry> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private dirReady = false;
  private readonly now: () => number;
  private readonly keep: number;
  private readonly keepPreviews: number;
  private readonly keepTests: number;
  private readonly maxAgeMs: number;
  private readonly maxLines: number;

  constructor(private readonly opts: JobLogStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.keep = opts.keep ?? JOB_LOG_KEEP;
    this.keepPreviews = opts.keepPreviews ?? JOB_LOG_KEEP_PREVIEWS;
    this.keepTests = opts.keepTests ?? JOB_LOG_KEEP_TESTS;
    this.maxAgeMs = opts.maxAgeMs ?? JOB_LOG_MAX_AGE_MS;
    this.maxLines = opts.maxLinesPerJob ?? JOB_LOG_MAX_LINES;
  }

  get dir(): string {
    return this.opts.dir;
  }

  /** Feed every job event (main: JobManager.subscribe). Never throws. */
  onEvent(e: JobEvent): void {
    try {
      this.handle(e);
    } catch (err) {
      this.warn(`could not record an event of job ${e.jobId}: ${messageOf(err)}`);
    }
  }

  /** Saved logs, newest first (headers only). */
  async list(): Promise<JobLogHeader[]> {
    const index = await this.serial(() => this.loadIndex());
    return [...index.values()].map((e) => e.header).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  }

  /** The saved log of a job (its last LOG_READ_MAX_LINES lines, from at most LOG_READ_MAX_BYTES); null when there is none. */
  async read(jobId: string): Promise<JobLogView | null> {
    const file = await this.fileOf(jobId);
    if (!file) return null;
    const entry = this.index?.get(jobId);
    try {
      const { head, body, truncated } = await readParts(file, LOG_READ_MAX_BYTES);
      let lines = body.split('\n');
      if (lines.at(-1) === '') lines.pop();
      let cut = truncated;
      if (lines.length > LOG_READ_MAX_LINES) {
        lines = lines.slice(-LOG_READ_MAX_LINES);
        cut = true;
      }
      const header = parseHeader(head) ?? entry?.header;
      if (!header) return null;
      return { header, lines: lines.map(parseLine), ...(cut ? { truncated: true } : {}) };
    } catch (err) {
      if (isNotFound(err)) {
        this.index?.delete(jobId);
        return null;
      }
      throw err;
    }
  }

  /** The whole saved log as text (its end when larger than JOB_LOG_COPY_MAX_BYTES); null when there is none. */
  async text(jobId: string): Promise<string | null> {
    const file = await this.fileOf(jobId);
    if (!file) return null;
    try {
      const { size } = await stat(file);
      if (size <= JOB_LOG_COPY_MAX_BYTES) return await readRange(file, 0, size);
      const { head, body } = await readParts(file, JOB_LOG_COPY_MAX_BYTES);
      return `${head}${SEPARATOR}\n${body}`;
    } catch (err) {
      if (isNotFound(err)) {
        this.index?.delete(jobId);
        return null;
      }
      throw err;
    }
  }

  /** Absolute path of a job's saved log (main only: Reveal in Finder), or undefined. */
  async fileOf(jobId: string): Promise<string | undefined> {
    await this.pending.get(jobId);
    const index = await this.serial(() => this.loadIndex());
    const entry = index.get(jobId);
    return entry ? path.join(this.opts.dir, entry.file) : undefined;
  }

  /** Delete logs beyond the newest `keep` (previews: `keepPreviews`; tests: `keepTests`, apart) and older than `maxAgeMs` (at launch, and after each write). */
  prune(): Promise<void> {
    return this.serial(() => this.pruneNow()).catch((err: unknown) => this.warn(`could not prune ${this.opts.dir}: ${messageOf(err)}`));
  }

  /** Wait for every write and prune queued so far (tests, quit). */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending.values()]);
    await this.chain.catch(() => undefined);
  }

  // -------------------------------------------------------------------------

  private handle(e: JobEvent): void {
    let log = this.open.get(e.jobId);
    if (!log) {
      // A job seen for the first time: its queued status (main subscribes before any job exists).
      const info = this.opts.job(e.jobId);
      if (!info || !Object.hasOwn(LOGGED_JOB_KINDS, info.kind)) return;
      log ={ info, lines: [], omitted: 0, steps: new Map() };
      this.open.set(e.jobId, log);
    }
    switch (e.type) {
      case 'log':
        this.push(log, e.ts, e.level, e.message);
        return;
      case 'progress':
        return; // the bar, not the log (its message repeats the lines)
      case 'step-start':
        log.steps.set(e.stepId, { title: e.title, ts: e.ts });
        this.push(log, e.ts, 'info', `▸ ${e.title}`);
        return;
      case 'step-end': {
        const step = log.steps.get(e.stepId);
        const title = step?.title ?? e.stepId;
        if (e.status === 'succeeded') this.push(log, e.ts, 'info', `✓ ${title}${step ? ` (${seconds(e.ts - step.ts)})` : ''}`);
        else if (e.status === 'failed') this.push(log, e.ts, 'error', `✗ ${title} failed${e.error ? `: ${errorText(e.error)}` : ''}`);
        else if (e.status === 'cancelled') this.push(log, e.ts, 'warn', `${title} cancelled`);
        else this.push(log, e.ts, 'info', `${title} skipped`);
        return;
      }
      case 'status': {
        if (e.status === 'running') {
          log.startedAt ??= e.ts;
          return;
        }
        if (!TERMINAL_JOB_STATUSES.has(e.status)) return;
        this.open.delete(e.jobId);
        const status = e.status as JobLogStatus;
        if (status === 'succeeded') this.push(log, e.ts, 'info', 'Finished');
        else if (status === 'failed') this.push(log, e.ts, 'error', `Failed${e.error ? `: ${errorText(e.error)}` : ''}`);
        else this.push(log, e.ts, 'warn', `Cancelled${e.error?.message ? `: ${e.error.message}` : ''}`);
        const jobId = e.jobId;
        const write = this.serial(() => this.write(jobId, log, status, e.ts, e.error))
          .catch((err: unknown) => this.warn(`could not save the log of “${log.info.title}” (${jobId}): ${messageOf(err)}`))
          .finally(() => this.pending.delete(jobId));
        this.pending.set(jobId, write);
        return;
      }
    }
  }

  private push(log: OpenLog, ts: number, level: JobLogLevel, message: string): void {
    const stamp = `${isoLocal(ts)} ${LEVEL_TAG[level]} `;
    for (const text of cleanLines(message)) log.lines.push(stamp + text);
    // Drop the oldest lines in batches (one splice per tenth of the budget).
    if (log.lines.length > this.maxLines + Math.ceil(this.maxLines / 10)) {
      const drop = log.lines.length - this.maxLines;
      log.lines.splice(0, drop);
      log.omitted += drop;
    }
  }

  private async write(jobId: string, log: OpenLog, status: JobLogStatus, endedAt: number, error: SerializedError | undefined): Promise<void> {
    if (log.lines.length > this.maxLines) {
      log.omitted += log.lines.length - this.maxLines;
      log.lines.splice(0, log.lines.length - this.maxLines);
    }
    const { info } = log;
    const word = LOGGED_JOB_KINDS[info.kind]!;
    const siteId = str(info.meta?.siteId);
    const envId = str(info.meta?.envId);
    const site = siteId ? await this.opts.site(siteId).catch(() => undefined) : undefined;
    const siteName = site?.name ?? str(info.meta?.siteName);
    const siteSlug = site?.slug ?? str(info.meta?.siteSlug);
    const envName = (envId ? site?.environments.find((x) => x.id === envId)?.name : undefined) ?? str(info.meta?.envName);
    const header: JobLogHeader = {
      jobId,
      kind: info.kind,
      operation: word.label,
      title: oneLine(info.title),
      status,
      ...(siteName ? { site: oneLine(siteName) } : {}),
      ...(envName ? { environment: oneLine(envName) } : {}),
      ...(log.startedAt !== undefined ? { startedAt: log.startedAt } : {}),
      endedAt,
      ...(log.startedAt !== undefined ? { durationMs: Math.max(0, endedAt - log.startedAt) } : {}),
      ...(error && status !== 'succeeded' ? { error: headerError(error) } : {}),
    };
    const name = `${fileStamp(info.createdAt)}-${fileSlug(siteSlug ?? siteName ?? 'site')}-${word.word}-${jobId}.log`;
    if (!JOB_LOG_NAME_RE.test(name)) throw new Error(`unexpected log file name ${name}`);
    const body = [...(log.omitted ? [`[${log.omitted.toLocaleString('en-US')} earlier lines were not kept]`] : []), ...log.lines];
    await this.ensureDir();
    await atomicWriteFile(path.join(this.opts.dir, name), `${headerText(header, siteSlug)}${body.join('\n')}${body.length ? '\n' : ''}`, {
      mode: 0o600,
      dirMode: 0o700,
    });
    (await this.loadIndex()).set(jobId, { file: name, header });
    try {
      this.opts.onSaved?.(header);
    } catch {
      // a listener's problem
    }
    await this.pruneNow();
  }

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
    await chmod(this.opts.dir, 0o700);
    this.dirReady = true;
  }

  private async loadIndex(): Promise<Map<string, IndexEntry>> {
    if (this.index) return this.index;
    const index = new Map<string, IndexEntry>();
    for (const name of await this.names()) {
      if (!JOB_LOG_NAME_RE.test(name)) continue;
      try {
        const header = parseHeader((await readParts(path.join(this.opts.dir, name), 0)).head);
        if (header) index.set(header.jobId, { file: name, header });
      } catch (err) {
        if (!isNotFound(err)) this.warn(`could not read ${name}: ${messageOf(err)}`);
      }
    }
    this.index = index;
    return index;
  }

  private async names(): Promise<string[]> {
    try {
      return await readdir(this.opts.dir);
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
  }

  private async pruneNow(): Promise<void> {
    const now = this.now();
    const logs: Array<{ name: string; mtime: number }> = [];
    for (const name of await this.names()) {
      const isTmp = name.startsWith('.') && name.endsWith('.tmp');
      if (!isTmp && !JOB_LOG_NAME_RE.test(name)) continue;
      const file = path.join(this.opts.dir, name);
      let mtime: number;
      try {
        mtime = (await stat(file)).mtimeMs;
      } catch (err) {
        if (isNotFound(err)) continue;
        throw err;
      }
      if (isTmp) {
        if (now - mtime > STALE_TMP_MS) await unlink(file).catch(() => undefined);
        continue;
      }
      logs.push({ name, mtime });
    }
    logs.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    // Newest first: too old, a connection test beyond the newest `keepTests` (T112, never counted in `keep`), a preview
    // beyond the newest `keepPreviews` (T109), then anything beyond the `keep` kept.
    let previews = 0;
    let tests = 0;
    let kept = 0;
    const gone = logs.filter((l) => {
      if (now - l.mtime > this.maxAgeMs) return true;
      if (TEST_LOG_RE.test(l.name)) return ++tests > this.keepTests;
      const drop = (PREVIEW_LOG_RE.test(l.name) && ++previews > this.keepPreviews) || kept >= this.keep;
      if (!drop) kept++;
      return drop;
    });
    for (const l of gone) {
      try {
        await unlink(path.join(this.opts.dir, l.name));
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    if (gone.length && this.index) {
      const names = new Set(gone.map((l) => l.name));
      for (const [id, entry] of this.index) if (names.has(entry.file)) this.index.delete(id);
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private warn(line: string): void {
    (this.opts.log ?? ((l: string) => console.warn(l)))(`[navette] job log: ${line}`);
  }
}

// ---------------------------------------------------------------------------
// IPC surface
// ---------------------------------------------------------------------------

/** What the log viewer says when a log is gone (rotated, deleted, or never saved). */
export const JOB_LOG_GONE = 'This log is no longer available.';

export interface JobLogsServiceDeps {
  store: JobLogStore;
  /** Main: shell.showItemInFolder (a background launch records it instead). */
  revealInFinder(file: string): void;
  /** Main: Electron's clipboard (a background launch records it instead). */
  writeClipboard(text: string): void | Promise<void>;
}

/** `logs.*`: job ids in, headers and lines out; paths stay in main. */
export function jobLogsService(deps: JobLogsServiceDeps): NavetteService['logs'] {
  const gone = () => new NavetteError('JOB_LOG_NOT_FOUND', JOB_LOG_GONE);
  const copy = async (text: string) => {
    await deps.writeClipboard(text);
    const lines = text.split('\n');
    return { lines: lines.length - (lines.at(-1) === '' ? 1 : 0) };
  };
  return {
    list: () => deps.store.list(),
    read: (jobId) => deps.store.read(jobId),
    reveal: async (jobId) => {
      const file = await deps.store.fileOf(jobId);
      if (!file || !(await stat(file).catch(() => undefined))) throw gone();
      deps.revealInFinder(file);
    },
    copy: async (jobId, opts) => {
      if (opts?.selection) return copy(opts.selection);
      const text = await deps.store.text(jobId);
      if (text === null) throw gone();
      return copy(text);
    },
  };
}

// ---------------------------------------------------------------------------
// Format
// ---------------------------------------------------------------------------

const LEVEL_TAG: Record<JobLogLevel, string> = { debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR' };
const LINE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})) (?:(DEBUG|ERROR) |(INFO|WARN) {2})(.*)$/;

/** The header block, ending with the separator line. */
function headerText(h: JobLogHeader, slug: string | undefined): string {
  const rows: Array<[string, string | undefined]> = [
    ['Site', h.site ? (slug && slug !== h.site ? `${h.site} (${slug})` : h.site) : undefined],
    ['Environment', h.environment],
    ['Operation', h.operation],
    ['Title', h.title],
    ['Kind', h.kind],
    ['Job', h.jobId],
    ['Status', h.status],
    ['Started', h.startedAt !== undefined ? isoLocal(h.startedAt) : undefined],
    ['Ended', h.endedAt !== undefined ? isoLocal(h.endedAt) : undefined],
    ['Duration', h.durationMs !== undefined ? seconds(h.durationMs) : undefined],
    ['Error', h.error ? (h.error.code ? `${h.error.code}: ${h.error.message}` : h.error.message) : undefined],
    ['Details', h.error?.details ? JSON.stringify(h.error.details) : undefined],
  ];
  const lines = ['Navette job log', ...rows.flatMap(([k, v]) => (v === undefined ? [] : [`${`${k}:`.padEnd(13)}${v}`]))];
  return `${lines.join('\n')}\n${SEPARATOR}\n`;
}

/** The header of a saved log (the text before its separator line); undefined when it is not one. */
export function parseHeader(head: string): JobLogHeader | undefined {
  const fields = new Map<string, string>();
  for (const line of head.split('\n')) {
    const m = /^([A-Z][a-z]+):\s+(.*)$/.exec(line);
    if (m) fields.set(m[1]!, m[2]!);
  }
  const jobId = fields.get('Job');
  const kind = fields.get('Kind');
  const status = fields.get('Status');
  if (!jobId || !kind || (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled')) return undefined;
  const site = fields.get('Site')?.replace(/ \([a-z0-9-]+\)$/, '');
  const environment = fields.get('Environment');
  const startedAt = time(fields.get('Started'));
  const endedAt = time(fields.get('Ended'));
  const err = fields.get('Error');
  const code = err ? /^([A-Z][A-Z0-9_]+): (.*)$/.exec(err) : null;
  return {
    jobId,
    kind,
    operation: fields.get('Operation') ?? LOGGED_JOB_KINDS[kind]?.label ?? kind,
    title: fields.get('Title') ?? kind,
    status,
    ...(site ? { site } : {}),
    ...(environment ? { environment } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(startedAt !== undefined && endedAt !== undefined ? { durationMs: Math.max(0, endedAt - startedAt) } : {}),
    ...(err ? { error: code ? { code: code[1]!, message: code[2]!, ...savedDetails(code[1]!, fields.get('Details')) } : { message: err } } : {}),
  };
}

/** A failed job's error for its header: code, one-line message, and the details the app words in plain language (T109). */
function headerError(error: SerializedError): NonNullable<JobLogHeader['error']> {
  const details = transportErrorDetails(error);
  return { ...(error.code ? { code: error.code } : {}), message: oneLine(error.message), ...(details ? { details: { ...details } } : {}) };
}

/** The header's Details row, validated again (a hand-edited or older file: none). */
function savedDetails(code: string, raw: string | undefined): { details?: Record<string, unknown> } {
  if (!raw) return {};
  try {
    const details = transportErrorDetails({ code, details: JSON.parse(raw) as Record<string, unknown> });
    return details ? { details: { ...details } } : {};
  } catch {
    return {};
  }
}

export function parseLine(raw: string): JobLogLine {
  const m = LINE_RE.exec(raw);
  if (!m) return { level: 'info', text: raw };
  const ts = Date.parse(m[1]!);
  const level = (m[2] ?? m[3]!).toLowerCase() as JobLogLevel;
  return { ...(Number.isNaN(ts) ? {} : { ts }), level, text: m[4]! };
}

function time(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `2026-12-09T14:30:12.345-05:00`: local time with its offset (readable, and exact). */
export function isoLocal(ts: number): string {
  const d = new Date(ts);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** `20261209-143012` (local time). */
function fileStamp(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function fileSlug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
      .replace(/-+$/, '') || 'site'
  );
}

function seconds(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${pad(Math.round(s - m * 60))} s`;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** One log message → its lines (ANSI colours and control characters removed). */
function cleanLines(message: string): string[] {
  const lines = message.replace(ANSI_RE, '').split(/\r\n|\n|\r/).map((l) => l.replace(CONTROL_RE, ''));
  while (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}

function oneLine(s: string): string {
  return s.replace(ANSI_RE, '').replace(/[\r\n]+/g, ' ').replace(CONTROL_RE, '').slice(0, 2000);
}

function errorText(e: { code?: string | undefined; message: string }): string {
  return e.code ? `${e.code}: ${e.message}` : e.message;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Bounded reads
// ---------------------------------------------------------------------------

/**
 * The header text (up to the separator) and the end of the body: at most `maxBody` bytes, starting at a
 * line boundary (`truncated` when it does not start at the body's beginning). `maxBody` 0: header only.
 */
async function readParts(file: string, maxBody: number): Promise<{ head: string; body: string; truncated: boolean }> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const headBuf = Buffer.alloc(Math.min(size, HEAD_BYTES));
    await fh.read(headBuf, 0, headBuf.length, 0);
    const marker = Buffer.from(`\n${SEPARATOR}\n`);
    const at = headBuf.indexOf(marker);
    const head = at === -1 ? '' : headBuf.subarray(0, at + 1).toString('utf8');
    const bodyStart = at === -1 ? 0 : at + marker.length;
    if (maxBody === 0) return { head, body: '', truncated: false };
    const bodyLen = size - bodyStart;
    const start = bodyLen > maxBody ? size - maxBody : bodyStart;
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let body = buf.toString('utf8');
    const truncated = start > bodyStart;
    if (truncated) body = body.slice(body.indexOf('\n') + 1); // a partial first line
    return { head, body, truncated };
  } finally {
    await fh.close();
  }
}

async function readRange(file: string, start: number, end: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}
