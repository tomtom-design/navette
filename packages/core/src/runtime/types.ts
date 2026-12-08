/*
 * Phase 2 contract between the runtime (runtime/ddev) and the sync engine (sync/).
 * Owned by the orchestrator: change it only with a note in your report.
 *
 * The sync engine never talks to DDEV directly: it only uses `LocalTarget`.
 * DdevRuntime.localTarget(site) returns one; tests may provide their own.
 */
import type { Readable } from 'node:stream';
import type { JobContext } from '../jobs/index.js';
import type { SearchReplacePair } from '../sync/search-replace.js';
import type { ExecResult } from '../util/exec.js';
import type { Site } from '../types/index.js';

export type RuntimeState = 'running' | 'stopped' | 'paused' | 'missing' | 'unhealthy' | 'unknown';

export interface RuntimeSiteStatus {
  state: RuntimeState;
  /** Browser URL (https on the router's https port): `site.localUrl` when DDEV serves its hostname. */
  url?: string;
  urls?: string[];
  mailpitUrl?: string;
  /** Host-side DB port for external clients (TablePlus etc.). */
  dbHostPort?: number;
  phpVersion?: string;
  database?: { type: string; version: string };
  raw?: unknown;
}

export interface RuntimeHealth {
  ok: boolean;
  dockerRunning: boolean;
  providerInstalled: boolean;
  providerVersion?: string;
  routerPorts?: { http: number; https: number };
  /** Human-readable problems with a suggested fix each. */
  problems: { message: string; fix?: string }[];
}

export interface DbExportOptions {
  /** Only these tables (default: all tables with the WP prefix). */
  tables?: string[];
  excludeTables?: string[];
  /** gzip the output (default false). */
  gzip?: boolean;
}

/** What the sync engine needs from "the local side" of a site. */
export interface LocalTarget {
  readonly site: Site;
  /** Absolute host path of the WordPress docroot (rsync/sftp source/destination). */
  readonly docroot: string;
  /** Run WP-CLI against the local site. `args` excludes the leading `wp`. */
  wp(args: string[], ctx?: JobContext, opts?: { input?: string; timeoutMs?: number }): Promise<ExecResult>;
  /** Current home URL as stored in the local DB. */
  homeUrl(ctx?: JobContext): Promise<string>;
  /** Export the local DB to a host file (plain .sql or .sql.gz per opts.gzip). */
  dbExport(destFile: string, ctx: JobContext, opts?: DbExportOptions): Promise<void>;
  /** Replace the local DB with a host .sql / .sql.gz file. */
  dbImport(srcFile: string, ctx: JobContext): Promise<void>;
  /** Fast restorable snapshot of the local DB (pre-pull safety net). Returns the snapshot name. */
  snapshot(name: string, ctx: JobContext): Promise<string>;
  restoreSnapshot(name: string, ctx: JobContext): Promise<void>;
  /**
   * Search-replace pairs on a COPY of the local DB and write the result to `destFile` (.sql),
   * leaving the live local DB untouched. Used before a push.
   * Pairs apply in order; `boundary: 'host'` pairs must be honoured (run wpSearchReplacePasses(pairs)).
   */
  exportWithReplacements(
    pairs: SearchReplacePair[],
    destFile: string,
    ctx: JobContext,
    opts?: DbExportOptions,
  ): Promise<void>;
  /** Run search-replace pairs on the live local DB (after a pull); same pair semantics as above. */
  searchReplace(pairs: SearchReplacePair[], ctx: JobContext): Promise<void>;
}

export interface RuntimeProvider {
  readonly id: 'ddev';
  health(ctx?: JobContext): Promise<RuntimeHealth>;
  /** Create/refresh the runtime config for a site (idempotent). Never writes inside the docroot. */
  ensureProject(site: Site, ctx: JobContext): Promise<void>;
  start(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus>;
  stop(site: Site, ctx: JobContext): Promise<void>;
  restart(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus>;
  status(site: Site): Promise<RuntimeSiteStatus>;
  statusAll(): Promise<Map<string /* site.id */, RuntimeSiteStatus>>;
  /** Remove containers/volumes for the site. Never deletes site files. */
  remove(site: Site, ctx: JobContext, opts?: { keepDatabase?: boolean }): Promise<void>;
  localTarget(site: Site): LocalTarget;
  /** Streams for logs panes (web/db), optional. */
  logs?(site: Site, service: 'web' | 'db', opts?: { follow?: boolean; signal?: AbortSignal }): Readable;
}
