/*
 * Database export, import and snapshot of a site set up in Navette (T147): the Site menu's Export Database…, Import
 * Database… and Take Snapshot, mirrored on the site page. Main shows the save and open panels and keeps every path;
 * the renderer sends site ids, and for an import the id of the file main kept. Each action is a job under the site's
 * key, with the CLI's job kinds and core calls (`navette db export|import|snapshot`). Pure: shared by main and renderer.
 */
import type { SiteSetupState } from './adopt.js';

export const DB_EXPORT_JOB_KIND = 'db.export';
export const DB_IMPORT_JOB_KIND = 'db.import';
export const DB_SNAPSHOT_JOB_KIND = 'db.snapshot';
/** Every database job kind starts with it (activeJobForSite's prefix). */
export const DB_JOB_PREFIX = 'db.';

/** The import failed and the snapshot taken before it was restored: the database is as it was. */
export const DB_IMPORT_RESTORED = 'DB_IMPORT_RESTORED';
/** The import failed and restoring its snapshot failed too: the database may be partly imported. */
export const DB_RESTORE_FAILED = 'DB_RESTORE_FAILED';
/** No snapshot could be taken before an import: nothing was imported. */
export const DB_SNAPSHOT_FAILED = 'DB_SNAPSHOT_FAILED';
/**
 * A file main refuses: a name that is not .sql / .sql.gz, or (T173) an import's file that failed the check before the
 * snapshot (gone, not a file, unreadable, not gzip), or (T179) the one after it, right before the import (removed
 * meanwhile, a .sql.gz cut short or damaged): nothing was imported, the database was not touched.
 */
export const DB_FILE_INVALID = 'DB_FILE_INVALID';

/** Import Database…'s file, as main kept it: the renderer gets its name and size, never its path. */
export interface DatabaseImportChoice {
  /** Sent back with the confirmation (single use, valid while main keeps it). */
  id: string;
  siteId: string;
  fileName: string;
  bytes: number;
}

/** A finished export (`file`: where main wrote it; shown, never sent back). */
export interface DbExportResult {
  file: string;
  fileName: string;
  gzip: boolean;
  /** Demo backend: nothing was written. */
  demo?: true;
}

export interface DbImportResult {
  fileName: string;
  /** The snapshot taken before the import (kept in the site's .ddev/db_snapshots). */
  snapshot: string;
  demo?: true;
}

export interface DbSnapshotResult {
  snapshot: string;
  demo?: true;
}

/** Why a dump file name is refused: core's dbExport / dbImport take `.sql` or `.sql.gz` (any case). */
export function dumpFileProblem(fileName: string): string | undefined {
  return /^.+\.sql(?:\.gz)?$/i.test(fileName) ? undefined : 'Choose a file whose name ends in .sql or .sql.gz.';
}

/** A `.gz` dump: exported gzipped (the CLI's rule: `--gzip`, else the name ends in .gz). */
export function isGzipDump(fileName: string): boolean {
  return /\.gz$/i.test(fileName);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Export Database…'s suggested name: `<slug>-<yyyy-mm-dd>.sql.gz` (the local day). */
export function defaultExportName(slug: string, at: Date): string {
  return `${slug}-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}.sql.gz`;
}

/** The CLI's snapshot name (`navette-<UTC yyyymmddhhmmss>`), `-pre-import` for the one an import takes first. */
export function snapshotName(at: Date, suffix?: 'pre-import'): string {
  const stamp = at.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `navette-${stamp}${suffix ? `-${suffix}` : ''}`;
}

/** Why Export / Import Database… and Take Snapshot are unavailable now (tooltip, toast), or undefined. */
export function databaseBlocker(setupState: SiteSetupState | undefined, activeJob: { title: string } | undefined): string | undefined {
  if (setupState !== undefined && setupState !== 'set-up') {
    return 'Set the site up in Navette first: the database is exported, imported and snapshotted on its DDEV copy.';
  }
  if (activeJob) return `Wait for “${activeJob.title}” to finish.`;
  return undefined;
}

/** What a failed import means (Activity's box above the log), by the error code main gives it. */
export function databaseProblem(code: string | undefined, details?: Record<string, unknown>): { title: string; fix: string } | undefined {
  const snapshot = typeof details?.snapshot === 'string' ? details.snapshot : undefined;
  switch (code) {
    case DB_IMPORT_RESTORED:
      return {
        title: 'Import failed: the database was restored',
        fix: 'Navette restored the snapshot it took before the import, so nothing changed. Check that the file is a database export (.sql or .sql.gz), then import it again.',
      };
    case DB_RESTORE_FAILED:
      return {
        title: 'Import failed, and the snapshot couldn’t be restored',
        fix: `The database may be partly imported. In the site folder, run ddev snapshot restore ${snapshot ?? '<snapshot>'} to bring it back.`,
      };
    case DB_SNAPSHOT_FAILED:
      return { title: 'No snapshot: nothing was imported', fix: 'The database is as it was. Make sure the site runs, then try again.' };
    case DB_FILE_INVALID:
      return {
        title: 'Import stopped: the database was not touched',
        fix: 'Navette checks the file before it imports anything, so nothing changed. Choose a .sql file, or a complete .sql.gz compressed with gzip, and import it again.',
      };
    default:
      return undefined;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export function isDbExportResult(v: unknown): v is DbExportResult {
  return isRecord(v) && typeof v.file === 'string' && typeof v.fileName === 'string';
}

export function isDbImportResult(v: unknown): v is DbImportResult {
  return isRecord(v) && typeof v.fileName === 'string' && typeof v.snapshot === 'string';
}

export function isDbSnapshotResult(v: unknown): v is DbSnapshotResult {
  return isRecord(v) && typeof v.snapshot === 'string';
}

/** A finished database job's success line (the toast), or undefined for another kind or result. */
export function databaseJobSummary(job: { kind: string; result?: unknown }): string | undefined {
  const demo = (r: { demo?: true }) => (r.demo ? ' · Demo backend: nothing was written' : '');
  if (job.kind === DB_EXPORT_JOB_KIND && isDbExportResult(job.result)) return `Saved as ${job.result.fileName}${demo(job.result)}`;
  if (job.kind === DB_IMPORT_JOB_KIND && isDbImportResult(job.result)) {
    return `Imported ${job.result.fileName}. The snapshot taken before it is kept: ${job.result.snapshot}${demo(job.result)}`;
  }
  if (job.kind === DB_SNAPSHOT_JOB_KIND && isDbSnapshotResult(job.result)) return `Saved as ${job.result.snapshot}${demo(job.result)}`;
  return undefined;
}
