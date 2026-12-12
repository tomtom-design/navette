/*
 * Phase 2 contract between the runtime (runtime/ddev) and the sync engine (sync/).
 * Owned by the orchestrator: change it only with a note in your report.
 *
 * The sync engine never talks to DDEV directly: it only uses `LocalTarget`.
 * DdevRuntime.localTarget(site) returns one; tests may provide their own.
 */
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { JobContext } from '../jobs/index.js';
import type { SearchReplacePair } from '../sync/search-replace.js';
import type { ExecResult } from '../util/exec.js';
import type { Site } from '../types/index.js';

export type RuntimeState = 'running' | 'stopped' | 'paused' | 'missing' | 'unhealthy' | 'unknown';

/** Stable identifiers for `RuntimeHealth.problems[].code`, one per known check. */
export const HEALTH_PROBLEM_CODES = [
  'DDEV_NOT_INSTALLED',
  'DOCKER_NOT_INSTALLED',
  'DOCKER_NOT_RUNNING',
  'MKCERT_NOT_INSTALLED',
  'MKCERT_CA_NOT_TRUSTED',
  'CHECK_TIMED_OUT',
  'CHECK_FAILED',
] as const;
export type HealthProblemCode = (typeof HEALTH_PROBLEM_CODES)[number];

/** Tools `checkHealth` probes; identifies which one a `CHECK_TIMED_OUT`/`CHECK_FAILED` problem is about. */
export const HEALTH_TOOLS = ['ddev', 'docker', 'mkcert'] as const;
export type HealthTool = (typeof HEALTH_TOOLS)[number];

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
  problems: { message: string; fix?: string; code?: HealthProblemCode; tool?: HealthTool }[];
}

export interface DbExportOptions {
  /** Only these tables (default: all tables with the WP prefix). */
  tables?: string[];
  excludeTables?: string[];
  /** gzip the output (default false). */
  gzip?: boolean;
}

/** One local database snapshot, as `LocalTarget.listSnapshots` reports it. */
export const DbSnapshotInfoSchema = z.object({
  /** The name `restoreSnapshot` takes. */
  name: z.string(),
  /** ISO time the snapshot was written, when the runtime knows it. */
  at: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  /**
   * The database server the snapshot was made for (T172), when the runtime knows it: DDEV's file suffix
   * `<type>_<version>` (`mysql`, `8.0`). DDEV restores a snapshot only onto that type and version.
   */
  dbType: z.string().optional(),
  dbVersion: z.string().optional(),
});
export type DbSnapshotInfo = z.infer<typeof DbSnapshotInfoSchema>;

/** What the sync engine needs from "the local side" of a site. */
export interface LocalTarget {
  readonly site: Site;
  /** Absolute host path of the WordPress docroot (rsync/sftp source/destination). */
  readonly docroot: string;
  /**
   * Run WP-CLI against the local site. `args` excludes the leading `wp`.
   * `readOnly: true` is the caller's promise that the command changes nothing (option/theme/eval
   * reads, table lists): the runtime may then take a faster path (DDEV: `docker exec` into the web
   * container instead of `ddev exec`). Never inferred from the command; writes leave it unset.
   */
  wp(args: string[], ctx?: JobContext, opts?: { input?: string; timeoutMs?: number; readOnly?: boolean }): Promise<ExecResult>;
  /** Current home URL as stored in the local DB. */
  homeUrl(ctx?: JobContext): Promise<string>;
  /** Export the local DB to a host file (plain .sql or .sql.gz per opts.gzip). */
  dbExport(destFile: string, ctx: JobContext, opts?: DbExportOptions): Promise<void>;
  /** Import a host .sql / .sql.gz file into the local DB: the tables in the file replace the same tables, other tables stay. */
  dbImport(srcFile: string, ctx: JobContext): Promise<void>;
  /** Fast restorable snapshot of the local DB (pre-pull safety net). Returns the snapshot name. */
  snapshot(name: string, ctx: JobContext): Promise<string>;
  restoreSnapshot(name: string, ctx: JobContext): Promise<void>;
  /**
   * Every snapshot of the local DB (not only Navette's), newest first. Read-only: never starts the
   * site nor runs a container (DDEV: reads the project's `.ddev/db_snapshots` folder on the host).
   * Throws when the site folder itself is gone or unreachable (never an empty list then).
   */
  listSnapshots(ctx?: JobContext): Promise<DbSnapshotInfo[]>;
  /**
   * Remove the snapshot `name` (everything the runtime keeps for it), e.g. what a failed or cancelled
   * `snapshot` left behind. Never starts the site nor runs a container (DDEV: removes the matching
   * entries of `.ddev/db_snapshots` on the host). No snapshot of that name is not an error. Best
   * effort: callers swallow its errors (T170).
   */
  removeSnapshot(name: string, ctx?: JobContext): Promise<void>;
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

/** A site's status, pushed by the runtime outside any call (see RuntimeProvider.onStatus). */
export interface RuntimeStatusEvent {
  /** `site.id` (the key `statusAll()` uses). */
  siteId: string;
  status: RuntimeSiteStatus;
}

export interface RuntimeProvider {
  readonly id: 'ddev';
  health(ctx?: JobContext): Promise<RuntimeHealth>;
  /** Create/refresh the runtime config for a site (idempotent). Never writes inside the docroot. */
  ensureProject(site: Site, ctx: JobContext): Promise<void>;
  /**
   * Start the site; resolves as soon as it runs. The state and URL come from the start itself:
   * details that change per start (`dbHostPort`, `mailpitUrl`, versions) may be missing and
   * follow as an `onStatus` event. A site that already runs is left as is (use `restart`).
   */
  start(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus>;
  /** Stop the site; once it resolves the site is stopped (an `onStatus` event says so too). */
  stop(site: Site, ctx: JobContext): Promise<void>;
  /** Restart the site (applies config changes); same result shape as `start`. */
  restart(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus>;
  status(site: Site): Promise<RuntimeSiteStatus>;
  statusAll(): Promise<Map<string /* site.id */, RuntimeSiteStatus>>;
  /** Remove containers/volumes for the site. Never deletes site files. */
  remove(site: Site, ctx: JobContext, opts?: { keepDatabase?: boolean }): Promise<void>;
  localTarget(site: Site): LocalTarget;
  /** Streams for logs panes (web/db), optional. */
  logs?(site: Site, service: 'web' | 'db', opts?: { follow?: boolean; signal?: AbortSignal }): Readable;
  /**
   * Statuses the runtime learns after a call returned: after `start`/`restart` the full status
   * (db host port, Mailpit URL, versions) once it is read in the background; after `stop` the
   * stopped state. A status older than a later start/stop/restart of the same site is dropped.
   * Optional; returns the unsubscribe function.
   */
  onStatus?(listener: (event: RuntimeStatusEvent) => void): () => void;
}
