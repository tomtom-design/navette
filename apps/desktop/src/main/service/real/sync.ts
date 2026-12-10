/*
 * Real sync backend: core's SyncSession behind the desktop SyncBackend contract.
 *
 * One SyncSession = one ssh master = one authentication (e.g. one 1Password approval), shared by
 * the table picker, the preview and the execution of the same site + environment. Sessions are
 * closed after execute, when a preview is discarded or stopped while it is built (T125), when idle, and on quit.
 */
import { addNavetteIgnorePath, NavetteError, pendingBridgeLeftovers, readNavetteIgnore, readSyncHistory, removeNavetteIgnorePath, SyncSession } from '@navette/core';
import type {
  DbTableInfo,
  Environment,
  JobContext,
  LocalTarget,
  Site,
  SiteRegistry,
  SshIdentitySettings,
  SyncDeps,
  SyncDirection,
  SyncHistoryEntry,
  SyncPlan,
  SyncRequest,
  SyncResult,
} from '@navette/core';
import type { IgnoreEntryView } from '../../../shared/ignore-list.js';
import type { SyncBackend, SyncPlanInput, SyncTablesInput, WpeApiHandle } from '../backends.js';

/** The part of SyncSession this backend uses (a fake in tests). */
export interface SyncSessionLike {
  plan(request: SyncRequest, ctx: JobContext): Promise<SyncPlan>;
  execute(plan: SyncPlan, ctx: JobContext, opts?: { confirmation?: string }): Promise<SyncResult>;
  sourceTables(direction: SyncDirection, ctx: JobContext): Promise<DbTableInfo[]>;
  close(): Promise<void>;
}

export interface CoreSyncBackendOptions {
  /** Navette data dir (backups, history, locks). */
  dataDir: string;
  /** DdevRuntime.localTarget */
  localTarget: (site: Site) => LocalTarget;
  /** Pinned SFTP host keys (`<dataDir>/sftp_known_hosts.json`, never ~/.ssh): SFTP-only environments. */
  sftpKnownHostsFile?: string;
  /** Pinned FTPS certificates (`<dataDir>/ftp_tls_pins.json`): FTP environments. */
  ftpTlsPinsFile?: string;
  /**
   * T109: let core copy, once, the transport files of `~/.navette` into `dataDir` (TransportOptions.migrateFromHome).
   * Default false: only a launch a person made on the default data dir sets it (select.ts).
   */
  migrateFromHome?: boolean;
  createSession?: (deps: SyncDeps) => SyncSessionLike;
  /** Close sessions unused for this long (ms), default 5 min (the ssh master dies at 300 s anyway). */
  idleMs?: number;
  now?: () => number;
}

interface PooledSession {
  key: string;
  session: SyncSessionLike;
  deps: SyncDeps;
  lastUsed: number;
  /** Calls in flight (a long dry run must not be swept as idle). */
  busy: number;
}

interface PlanEntry {
  key: string;
  deps: SyncDeps;
  core: SyncPlan;
}

/** Where the SFTP/FTP transports keep their files (T109, CONTRACTS.md#ftp-real-host-followups). */
export interface TransportDataOptions {
  /** Navette's data dir: default of the pins, the DB bridge records and the FTP modification times (as the CLI). */
  dataDir: string;
  /** Copy, once, the files of `~/.navette` the data dir does not have (only a launch a person made on the default data dir). */
  migrateFromHome: boolean;
}

/**
 * Core's TransportOptions for a session: Navette's SSH identity, its SFTP host key pins and its FTPS certificate
 * pins (explicit files, still under the data dir), and the data dir itself for every other transport file (T109).
 */
export function transportOptions(
  sshIdentity: SshIdentitySettings | undefined,
  sftpKnownHostsFile: string | undefined,
  ftpTlsPinsFile?: string,
  data?: TransportDataOptions,
): Pick<SyncDeps, 'transportOptions'> {
  if (!sshIdentity && !sftpKnownHostsFile && !ftpTlsPinsFile && !data) return {};
  return {
    transportOptions: {
      ...(sshIdentity ? { ssh: { identity: sshIdentity } } : {}),
      ...(sftpKnownHostsFile ? { sftp: { knownHostsFile: sftpKnownHostsFile } } : {}),
      // The FTPS certificate pins Test Connection / Trust wrote (never core's ~/.navette default).
      ...(ftpTlsPinsFile ? { ftp: { tlsPinsFile: ftpTlsPinsFile } } : {}),
      // T109: the bridge records and FTP mtimes (and any file not named above) in the data dir, never ~/.navette.
      ...(data ? { dataDir: data.dataDir, migrateFromHome: data.migrateFromHome } : {}),
    },
  };
}

export class CoreSyncBackend implements SyncBackend {
  private readonly pool = new Map<string, PooledSession>();
  private readonly plans = new Map<string, PlanEntry>();
  private readonly now: () => number;
  private readonly idle: number;
  private readonly createSession: (deps: SyncDeps) => SyncSessionLike;

  constructor(private readonly opts: CoreSyncBackendOptions) {
    this.now = opts.now ?? Date.now;
    this.idle = opts.idleMs ?? 5 * 60_000;
    this.createSession = opts.createSession ?? ((deps) => new SyncSession(deps));
  }

  async tables(input: SyncTablesInput, ctx: JobContext): Promise<DbTableInfo[]> {
    const pooled = await this.acquire(input.site, input.env, input.wpeApi, input.sshIdentity, input.registry);
    return this.using(pooled, () => pooled.session.sourceTables(input.direction, ctx));
  }

  async plan(input: SyncPlanInput, ctx: JobContext): Promise<SyncPlan> {
    const pooled = await this.acquire(input.site, input.env, input.wpeApi, input.sshIdentity, input.registry);
    let plan: SyncPlan;
    try {
      plan = await this.using(pooled, () => pooled.session.plan(input.request, ctx));
    } catch (err) {
      // T125: a preview stopped from its sheet (its job cancelled): core's transports stopped, the connection goes too.
      if (ctx.signal.aborted) await this.releaseIfUnused(pooled);
      throw err;
    }
    this.plans.set(plan.id, { key: pooled.key, deps: pooled.deps, core: plan });
    return plan;
  }

  async execute(plan: SyncPlan, ctx: JobContext, opts: { confirmation?: string }): Promise<SyncResult> {
    const entry = this.plans.get(plan.id);
    if (!entry) throw new NavetteError('PLAN_NOT_FOUND', 'This preview is no longer available. Build a new one.');
    this.plans.delete(plan.id);
    // The session may have been closed as idle since the preview: a fresh one re-authenticates.
    const pooled = this.pool.get(entry.key) ?? { key: entry.key, session: this.createSession(entry.deps), deps: entry.deps, lastUsed: this.now(), busy: 0 };
    this.pool.delete(entry.key);
    try {
      return await pooled.session.execute(entry.core, ctx, opts.confirmation !== undefined ? { confirmation: opts.confirmation } : {});
    } finally {
      this.dropPlansFor(entry.key);
      await pooled.session.close().catch(() => undefined);
    }
  }

  async discard(planId: string): Promise<void> {
    const entry = this.plans.get(planId);
    if (!entry) return;
    this.plans.delete(planId);
    if ([...this.plans.values()].some((p) => p.key === entry.key)) return;
    await this.closeKey(entry.key);
  }

  history(site: Site, limit: number): Promise<SyncHistoryEntry[]> {
    return readSyncHistory(this.opts.dataDir, site.id, { limit });
  }

  /** T109: core's record of the bridges left on an SFTP/FTP server, in the data dir the transports use (never connects). */
  async bridgeLeftovers(env: Environment): Promise<Array<{ path: string; recordedAt: string }>> {
    if (env.host.type !== 'sftp' && env.host.type !== 'ftp') return [];
    return pendingBridgeLeftovers(env.host, { dataDir: this.opts.dataDir });
  }

  /** T123: core's `.navette-ignore` of the site's local docroot (no absolute path in the answer). */
  async ignoreList(site: Site): Promise<{ exists: boolean; entries: IgnoreEntryView[] }> {
    const { exists, entries } = await readNavetteIgnore(site);
    return { exists, entries: entries.map((e) => ({ line: e.line, text: e.text, ...(e.path !== undefined ? { path: e.path } : {}) })) };
  }

  /** T123: core writes the anchored line atomically (comments and other lines kept). */
  ignoreAdd(site: Site, relPath: string): Promise<{ added: boolean; line: string }> {
    return addNavetteIgnorePath(site, relPath);
  }

  ignoreRemove(site: Site, relPath: string): Promise<{ removed: boolean }> {
    return removeNavetteIgnorePath(site, relPath);
  }

  async dispose(): Promise<void> {
    this.plans.clear();
    await Promise.all([...this.pool.keys()].map((k) => this.closeKey(k)));
  }

  /** Number of open sessions (tests, diagnostics). */
  get openSessions(): number {
    return this.pool.size;
  }

  private async acquire(
    site: Site,
    env: Environment,
    wpeApi?: WpeApiHandle,
    sshIdentity?: SshIdentitySettings,
    registry?: SiteRegistry,
  ): Promise<PooledSession> {
    await this.sweep();
    // The key covers everything a session is built from: an edited environment or changed WP Engine
    // API settings (non-secret fingerprint) get a new session.
    // Changed SSH identity settings (Settings > Connections) also get a new session.
    const key = JSON.stringify([site.id, site.docroot, env, wpeApi?.key ?? null, sshIdentity ?? null]);
    let pooled = this.pool.get(key);
    if (!pooled) {
      const deps: SyncDeps = {
        site,
        env,
        local: this.opts.localTarget(site),
        dataDir: this.opts.dataDir,
        // Core plans a WP Engine backup point + cache purge for pushes (plan.wpeApi) when this is set.
        ...(wpeApi ? { wpeApi: wpeApi.client } : {}),
        // Navette's own key for environments in `navette` identity mode (core preflights it: SSH_IDENTITY_MISSING / SSH_AGENT_UNAVAILABLE);
        // SFTP hosts check their key against Navette's pins, FTPS hosts their certificate.
        ...transportOptions(sshIdentity, this.opts.sftpKnownHostsFile, this.opts.ftpTlsPinsFile, {
          dataDir: this.opts.dataDir,
          migrateFromHome: this.opts.migrateFromHome === true,
        }),
        // The main process's registry (T82): an environment without `url` gets the remote home after a
        // successful sync (core checks under the registry lock; SyncResult.storedEnvUrl tells the service).
        ...(registry ? { registry } : {}),
      };
      pooled = { key, session: this.createSession(deps), deps, lastUsed: this.now(), busy: 0 };
      this.pool.set(key, pooled);
    }
    pooled.lastUsed = this.now();
    return pooled;
  }

  /** Mark the session busy for the duration of a call; idle time counts from the end of the last call. */
  private async using<T>(pooled: PooledSession, fn: () => Promise<T>): Promise<T> {
    pooled.busy++;
    try {
      return await fn();
    } finally {
      pooled.busy--;
      pooled.lastUsed = this.now();
    }
  }

  private async sweep(): Promise<void> {
    const cutoff = this.now() - this.idle;
    const stale = [...this.pool.entries()].filter(([, p]) => p.busy === 0 && p.lastUsed < cutoff).map(([k]) => k);
    await Promise.all(stale.map((k) => this.closeKey(k)));
  }

  private async closeKey(key: string): Promise<void> {
    const pooled = this.pool.get(key);
    this.pool.delete(key);
    if (pooled) await pooled.session.close().catch(() => undefined);
  }

  /** Close a pooled session no call is using and no kept preview will run on (a shown preview keeps it). */
  private async releaseIfUnused(pooled: PooledSession): Promise<void> {
    if (this.pool.get(pooled.key) !== pooled || pooled.busy > 0) return;
    if ([...this.plans.values()].some((p) => p.key === pooled.key)) return;
    await this.closeKey(pooled.key);
  }

  private dropPlansFor(key: string): void {
    for (const [id, p] of this.plans) if (p.key === key) this.plans.delete(id);
  }
}
