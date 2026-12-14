/*
 * Export Database…, Import Database… and Take Snapshot (T147). Main shows the save / open panel and keeps the path:
 * the renderer names the site, and for an import confirms the file main kept by its id (single use, expires like a
 * preview). Each action is a job under the site's key (never alongside a sync, start or stop of the site), with the
 * CLI's job kinds and core calls. A site that isn't running starts first, in the same job, through the existing start
 * (its errors keep their codes: runtimeProblem() words them). An import takes a snapshot first and restores it when
 * the import fails. T173: the import's choice id is spent before the first await; the file is checked before the start
 * and the snapshot (still there, a file, gzip when named .gz), so a bad file touches nothing; the snapshot is restored
 * only for a failure of the import step itself (core's dbImport, which may have written). T179: and again once the
 * snapshot is taken, outside the restoring block: a .sql.gz read through gunzip (cut short, damaged), any file still
 * there and readable; one that fails it, or a cancel there, stops with the database not touched and nothing restored.
 */
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { CancelledError, NavetteError, newId, siteJobKey, uncancellable } from '@navette/core';
import type { JobContext, JobSnapshot, RuntimeSiteStatus, Site } from '@navette/core';
import {
  DB_EXPORT_JOB_KIND,
  DB_FILE_INVALID,
  DB_IMPORT_JOB_KIND,
  DB_IMPORT_RESTORED,
  DB_RESTORE_FAILED,
  DB_SNAPSHOT_FAILED,
  DB_SNAPSHOT_JOB_KIND,
  defaultExportName,
  dumpFileProblem,
  isGzipDump,
  snapshotName,
} from '../../shared/database.js';
import type { DatabaseImportChoice, DbExportResult, DbImportResult, DbSnapshotResult } from '../../shared/database.js';
import type { FilePanelRequest } from '../file-panels.js';
import type { DatabaseBackend } from './backends.js';
import type { JobHub } from './jobs.js';

export interface DatabaseActionsDeps {
  hub: JobHub;
  backend: DatabaseBackend | undefined;
  /** The save / open panel (main: on the window; a background launch: its script). Undefined: cancelled. */
  choose: ((request: FilePanelRequest) => Promise<string | undefined>) | undefined;
  /** The site, or SITE_NOT_FOUND. */
  requireSite(id: string): Promise<Site>;
  /** SITE_NOT_SET_UP for a Local import not set up (its folder is Local's). */
  requireSetUp(site: Site): Promise<void>;
  /** The site as the UI sees it (demo overlays). */
  shown(site: Site): Promise<Site>;
  /** The runtime's fresh state of the site. */
  status(site: Site): Promise<RuntimeSiteStatus>;
  /** The existing start (Start / Stop's): state pushed to the window, WordPress info marked stale. */
  start(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus>;
  /** After the job: a failed start leaves the state unknown (refresh it), a start that worked may show a new icon. */
  afterStart(siteId: string, started: boolean): void;
  /** After an import that changed the database: the active theme may have changed. */
  afterImport(siteId: string): void;
  home: string;
  now(): number;
  /** How long a chosen import file may be confirmed. */
  ttlMs: number;
}

/** What the Export / Import / Snapshot job would have done, in the start failure's message. */
type Outcome = 'nothing was exported' | 'nothing was imported' | 'no snapshot was taken';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, '');
const isCancel = (err: unknown, ctx: JobContext): boolean => ctx.signal.aborted || err instanceof CancelledError;

/** A file that can't be read: gone (or a folder on its path gone), else the reason. */
const unreadable = (err: unknown, fileName: string): string => {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? `${fileName} is no longer there` : `Can’t read ${fileName}: ${messageOf(err)}`;
};

/**
 * T173: why the file main kept can't be imported now, or undefined: gone, not a file, unreadable, or named .gz without
 * gzip's first two bytes (RFC 1952). Reads at most those two bytes and writes nothing: the database is not touched.
 */
async function dumpProblem(file: string, fileName: string): Promise<string | undefined> {
  try {
    if (!(await stat(file)).isFile()) return `${fileName} is not a file`;
  } catch (err) {
    return unreadable(err, fileName);
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, 'r');
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    if (isGzipDump(fileName) && (bytesRead < 2 || head[0] !== 0x1f || head[1] !== 0x8b)) return `${fileName} is not a gzip file`;
    return undefined;
  } catch (err) {
    return unreadable(err, fileName);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * T179: the check right before the import, once the snapshot is taken: dumpProblem again (a file removed meanwhile),
 * then a .sql.gz read to its end through gunzip into a discard sink, so one cut short or damaged behind a good header
 * fails here, before core's import reads it. A plain .sql is not read (core imports it as it is). Writes nothing.
 * Honours `signal`: an abort rejects (with the abort), never reported as a problem of the file.
 */
export async function dumpProblemBeforeImport(file: string, fileName: string, signal: AbortSignal): Promise<string | undefined> {
  const problem = await dumpProblem(file, fileName);
  if (problem !== undefined || !isGzipDump(fileName)) return problem;
  const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
  try {
    await pipeline(createReadStream(file), createGunzip(), discard, { signal });
    return undefined;
  } catch (err) {
    if (signal.aborted) throw err;
    // zlib's errors carry a Z_* code ("unexpected end of file": Z_BUF_ERROR; "invalid block type": Z_DATA_ERROR).
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.startsWith('Z_')) return `${fileName} is cut short or damaged (gzip: ${messageOf(err)})`;
    return unreadable(err, fileName);
  }
}

export function createDatabaseActions(deps: DatabaseActionsDeps) {
  /** Files Import Database… chose, until confirmed (single use) or expired. */
  const imports = new Map<string, { siteId: string; file: string; fileName: string; bytes: number; expiresAt: number }>();

  const backendOrThrow = (): DatabaseBackend => {
    if (!deps.backend) throw new NavetteError('DATABASE_UNAVAILABLE', 'Database export and import aren’t available here.');
    return deps.backend;
  };

  /** The site, refused before any panel when it can't run in Navette. */
  const siteFor = async (siteId: string): Promise<Site> => {
    const raw = await deps.requireSite(siteId);
    await deps.requireSetUp(raw);
    return deps.shown(raw);
  };

  const choose = async (request: FilePanelRequest): Promise<string | undefined> => {
    if (!deps.choose) throw new NavetteError('DIALOG_UNAVAILABLE', 'No file panel in this context.');
    return deps.choose(request);
  };

  /** A chosen path main accepts: absolute, named .sql or .sql.gz. */
  const checkPath = (file: string): string => {
    if (!path.isAbsolute(file)) throw new NavetteError(DB_FILE_INVALID, 'The panel gave no full path to the file.');
    const problem = dumpFileProblem(path.basename(file));
    if (problem) throw new NavetteError(DB_FILE_INVALID, `${path.basename(file)}: ${problem}`);
    return path.normalize(file);
  };

  /** Start the site when it isn't running, as a step of the job; a failed start keeps its code (runtimeProblem). */
  const ensureRunning = async (site: Site, ctx: JobContext, outcome: Outcome, started: { value?: boolean }): Promise<void> => {
    const state = await deps
      .status(site)
      .then((s) => s.state)
      .catch(() => 'unknown');
    if (state === 'running') return;
    try {
      await ctx.step(`Start ${site.name}`, () => deps.start(site, ctx), { id: 'start' });
      started.value = true;
    } catch (err) {
      started.value = false;
      if (isCancel(err, ctx)) throw err;
      const code = err instanceof NavetteError ? err.code : 'RUNTIME_START_FAILED';
      const details = err instanceof NavetteError ? err.details : undefined;
      throw new NavetteError(code, `${site.name} did not start, so ${outcome}: ${messageOf(err)}`, { cause: err, ...(details ? { details } : {}) });
    }
  };

  /** Queue a database job under the site's key; after it, the start's follow-ups. `before`: steps ahead of the start. */
  const run = <R>(
    site: Site,
    job: { kind: string; title: string; action: 'db-export' | 'db-import' | 'db-snapshot'; meta?: Record<string, unknown> },
    outcome: Outcome,
    task: (ctx: JobContext) => Promise<R>,
    before?: (ctx: JobContext) => Promise<void>,
  ): { snapshot: JobSnapshot; done: Promise<JobSnapshot> } => {
    const started: { value?: boolean } = {};
    const handle = deps.hub.run(
      { kind: job.kind, title: job.title, meta: { siteId: site.id, action: job.action, ...job.meta }, exclusiveKey: siteJobKey(site.id) },
      async (ctx) => {
        await before?.(ctx);
        await ensureRunning(site, ctx, outcome, started);
        return task(ctx);
      },
    );
    void handle.done.then(() => {
      if (started.value !== undefined) deps.afterStart(site.id, started.value);
    });
    return { snapshot: handle.snapshot(), done: handle.done };
  };

  const demo = (): { demo?: true } => (deps.backend?.simulated ? { demo: true } : {});

  return {
    async export(siteId: string): Promise<JobSnapshot | null> {
      const backend = backendOrThrow();
      const site = await siteFor(siteId);
      const picked = await choose({
        kind: 'save',
        title: `Export ${site.name}’s Database`,
        message: 'Name the file .sql, or .sql.gz to compress it.',
        buttonLabel: 'Export',
        defaultPath: path.join(deps.home, 'Downloads', defaultExportName(site.slug, new Date(deps.now()))),
      });
      if (!picked) return null;
      const file = checkPath(picked);
      const fileName = path.basename(file);
      const gzip = isGzipDump(fileName);
      return run(site, { kind: DB_EXPORT_JOB_KIND, title: `Export ${site.name}’s database`, action: 'db-export', meta: { fileName } }, 'nothing was exported', async (ctx) => {
        await ctx.step('Export the database', () => backend.export(site, file, ctx, { gzip }), { id: 'export' });
        const result: DbExportResult = { file, fileName, gzip, ...demo() };
        return result;
      }).snapshot;
    },

    async chooseImport(siteId: string): Promise<DatabaseImportChoice | null> {
      backendOrThrow();
      const site = await siteFor(siteId);
      const picked = await choose({
        kind: 'open',
        title: `Import a Database into ${site.name}`,
        message: 'Choose a .sql or .sql.gz file. Navette takes a snapshot of the database before importing it.',
        buttonLabel: 'Choose',
        defaultPath: path.join(deps.home, 'Downloads'),
      });
      if (!picked) return null;
      const file = checkPath(picked);
      const fileName = path.basename(file);
      const info = await stat(file).catch((err: unknown) => {
        throw new NavetteError(DB_FILE_INVALID, `Can’t read ${fileName}: ${messageOf(err)}`);
      });
      if (!info.isFile()) throw new NavetteError(DB_FILE_INVALID, `${fileName} is not a file.`);
      for (const [id, entry] of imports) if (entry.expiresAt < deps.now()) imports.delete(id);
      const id = newId('dbimport');
      imports.set(id, { siteId: site.id, file, fileName, bytes: info.size, expiresAt: deps.now() + deps.ttlMs });
      return { id, siteId: site.id, fileName, bytes: info.size };
    },

    async import(siteId: string, choiceId: string): Promise<JobSnapshot> {
      const backend = backendOrThrow();
      const entry = imports.get(choiceId);
      if (!entry || entry.siteId !== siteId || entry.expiresAt < deps.now()) {
        if (entry && entry.expiresAt < deps.now()) imports.delete(choiceId);
        throw new NavetteError('DB_IMPORT_EXPIRED', 'Choose the file to import again (Import Database…).');
      }
      // T173: spent here, before the first await, so a second call with the same id is refused (one job, never two).
      // A site that can't be found or isn't set up below costs the choice: the import could not go on anyway.
      imports.delete(choiceId);
      const site = await siteFor(siteId);
      const { file, fileName } = entry;
      // T173: before the start and the snapshot. A file that fails it was never read by the import: nothing to restore.
      const check = (ctx: JobContext) =>
        ctx.step(
          `Check ${fileName}`,
          async () => {
            const problem = await dumpProblem(file, fileName);
            if (problem) throw new NavetteError(DB_FILE_INVALID, `${problem}, so nothing was imported: ${site.name}’s database was not touched.`);
          },
          { id: 'check' },
        );
      const handle = run(
        site,
        { kind: DB_IMPORT_JOB_KIND, title: `Import ${fileName} into ${site.name}`, action: 'db-import', meta: { fileName } },
        'nothing was imported',
        async (ctx) => {
          const wanted = snapshotName(new Date(deps.now()), 'pre-import');
          let snapshot: string;
          try {
            snapshot = await ctx.step('Take a snapshot', () => backend.snapshot(site, wanted, ctx), { id: 'snapshot' });
          } catch (err) {
            if (isCancel(err, ctx)) throw err;
            throw new NavetteError(DB_SNAPSHOT_FAILED, `Could not take a snapshot of ${site.name}’s database, so nothing was imported: ${messageOf(err)}`, { cause: err });
          }
          // T179: the file again, right before the import and outside the block below: a failure or a cancel here comes
          // before anything was written, so the snapshot is kept and never restored.
          await ctx.step(
            `Check ${fileName} again`,
            async () => {
              const problem = await dumpProblemBeforeImport(file, fileName, ctx.signal);
              if (problem) throw new NavetteError(DB_FILE_INVALID, `${problem}, so nothing was imported: ${site.name}’s database was not touched.`);
            },
            { id: 'recheck' },
          );
          // Only a failure of this step restores the snapshot: core's dbImport may have written by then.
          try {
            await ctx.step(`Import ${fileName}`, () => backend.import(site, file, ctx), { id: 'import' });
          } catch (err) {
            const cancelled = isCancel(err, ctx);
            ctx.warn(`Database import failed: restoring the snapshot ${snapshot} taken before it`);
            // The restore runs to its end, even after Cancel (the sync engine's rule).
            const restore = () => backend.restore(site, snapshot, uncancellable(ctx));
            try {
              if (cancelled) await restore();
              else await ctx.step('Restore the snapshot', restore, { id: 'restore' });
            } catch (restoreErr) {
              throw new NavetteError(
                DB_RESTORE_FAILED,
                `The import failed: ${messageOf(err)}, and restoring the snapshot taken before it failed too: ${messageOf(restoreErr)}. ` +
                  `To restore it by hand, run ddev snapshot restore ${snapshot} in ${site.name}’s folder.`,
                { cause: err, details: { snapshot, restored: false } },
              );
            }
            if (cancelled) throw err;
            throw new NavetteError(
              DB_IMPORT_RESTORED,
              `The import failed: ${messageOf(err)}. Navette restored the snapshot taken before it (${snapshot}), so ${site.name}’s database is as it was.`,
              { cause: err, details: { snapshot, restored: true } },
            );
          }
          const result: DbImportResult = { fileName, snapshot, ...demo() };
          return result;
        },
        check,
      );
      void handle.done.then((snap) => {
        if (snap.status === 'succeeded' || snap.error?.code === DB_RESTORE_FAILED) deps.afterImport(site.id);
      });
      return handle.snapshot;
    },

    async snapshot(siteId: string): Promise<JobSnapshot> {
      const backend = backendOrThrow();
      const site = await siteFor(siteId);
      return run(site, { kind: DB_SNAPSHOT_JOB_KIND, title: `Snapshot ${site.name}’s database`, action: 'db-snapshot' }, 'no snapshot was taken', async (ctx) => {
        const name = await ctx.step('Take a snapshot', () => backend.snapshot(site, snapshotName(new Date(deps.now())), ctx), { id: 'snapshot' });
        const result: DbSnapshotResult = { snapshot: name, ...demo() };
        return result;
      }).snapshot;
    },
  };
}
