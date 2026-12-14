/*
 * Sync engine: plan → (preview) → execute [preflight → backup → transfer → database → verify] → history.
 *
 * The engine talks to the local site ONLY through LocalTarget and to the remote only through Transport.
 * A SyncSession keeps one transport (one ssh master = one authentication) for plan + execute.
 */
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError, serializeError } from '../errors.js';
import type { Job, JobContext, JobManager } from '../jobs/index.js';
import { parseDbSizeJson, PROBE_PHP, parseProbeOutput, stripTrailingSlash } from '../transports/ssh/ssh-transport.js';
import { createTransport } from '../transports/index.js';
import { ftpEndpointLabel, plainFtpSecurityWarnings, warnPlainFtpOnce } from '../transports/ftp/ftp-transport.js';
import { sftpEndpointLabel } from '../transports/sftp/sftp-transport.js';
import { bridgeSiteCheck } from '../transports/shared/remote-checks.js';
import type { BridgeSiteCheck } from '../transports/shared/remote-checks.js';
import { StepTimer, SYNC_STEP_TIMEOUTS_MS } from '../transports/shared/step-timeout.js';
import type { SyncStepName } from '../transports/shared/step-timeout.js';
import { sameNameCollisions } from '../transports/shared/local-names.js';
import type {
  DbTableInfo,
  FileChange,
  FileChangeSet,
  FileTransferResult,
  FileTransferSpec,
  NameCollisionGroup,
  RemoteSiteInfo,
  SkippedFileChange,
  Transport,
} from '../transports/types.js';
import { environmentNeedsInstall, HttpUrlSchema, isEnvironmentProtected, SyncRequestSchema } from '../types/index.js';
import type { Environment, SyncRequest } from '../types/index.js';
import { exec, ExecError } from '../util/exec.js';
import { newId } from '../util/ids.js';
import { translatedDumpFor } from '../util/sql-collations.js';
import type { DbServer } from '../util/sql-collations.js';
import { dumpTableNames, inspectDumpFile, sanitizeDumpFile } from '../util/sql-dump.js';
import {
  acquireSiteLock,
  appendSyncHistory,
  assertConfirmed,
  backupBaseName,
  backupsDir,
  confirmationPhrase,
  fileTimestamp,
  requiresConfirmation,
  siteJobKey,
  siteLockFile,
} from './history.js';
import type { SiteLock } from './history.js';
import { writeAddedList } from './added-files.js';
import { planCodeDeployFiles } from './code-deploy.js';
import { buildFilterRules, normalizeSelectedPaths, readIgnoreFiles } from './ignore.js';
import { environmentEndpoint } from './endpoint.js';
import { buildSearchReplacePairs } from './search-replace.js';
import { removeFailedSnapshot, snapshotNamesBefore } from './snapshot-cleanup.js';
import { diffLocalTables, dropTablesSql, listLocalTables, tableList } from './tables.js';
import { PLAN_MAX_ENTRIES, SYNC_PLAN_VERSION } from './types.js';
import { createWpeBackupPoint, planWpeApi, purgeWpeCaches, wpeApiSteps } from './wpe.js';
import type {
  DbPlan,
  FilePlan,
  SyncBackup,
  SyncDeps,
  SyncEndpointInfo,
  SyncHistoryEntry,
  SyncPlan,
  SyncResult,
  VerifyCheck,
} from './types.js';

export interface ExecuteOptions {
  /** Typed confirmation phrase (required for pushes to protected environments). */
  confirmation?: string;
  /**
   * This site's lock, already held by the caller (createSite's clone runs its pull inside its own
   * locked job): execute runs under it instead of acquiring it, and leaves releasing it to the caller.
   * Must be the lock execute would take (same site, same data dir), else SYNC_BAD_REQUEST.
   */
  siteLock?: SiteLock;
}

/** What a push assumes when the remote does not report its database server (WP Engine runs MySQL 8). */
const DB_BASELINE: DbServer = { type: 'mysql', version: '8.0' };
const DB_BASELINE_LABEL = 'MySQL 8.0';

export class SyncSession {
  readonly deps: SyncDeps;
  private transport: Transport | undefined;
  private readonly ownsTransport: boolean;

  constructor(deps: SyncDeps) {
    this.deps = deps;
    this.transport = deps.transport;
    this.ownsTransport = deps.transport === undefined;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** The timeout of a step the engine runs itself, in ms (0: none). */
  private stepMs(step: SyncStepName): number {
    return this.deps.stepTimeoutsMs?.[step] ?? SYNC_STEP_TIMEOUTS_MS[step];
  }

  private getTransport(): Transport {
    if (!this.transport) this.transport = createTransport(this.deps.env, this.deps.transportOptions);
    return this.transport;
  }

  /** Close the transport if this session created it. */
  async close(): Promise<void> {
    if (this.ownsTransport && this.transport) await this.transport.close();
  }

  /** Tables (+ sizes) of the source database of a direction, for a table picker. */
  async sourceTables(direction: 'pull' | 'push', ctx: JobContext): Promise<DbTableInfo[]> {
    return direction === 'pull' ? this.getTransport().dbTables(ctx) : localTables(this.deps.local, ctx);
  }

  // -------------------------------------------------------------------------
  // Plan
  // -------------------------------------------------------------------------

  async plan(requestInput: SyncRequest, ctx: JobContext): Promise<SyncPlan> {
    const request = SyncRequestSchema.parse(requestInput);
    const { site, env, local } = this.deps;
    if (request.siteId !== site.id) throw new NavetteError('SYNC_BAD_REQUEST', `Request is for site ${request.siteId}, not ${site.id}`);
    if (request.envId !== env.id) throw new NavetteError('SYNC_BAD_REQUEST', `Request is for environment ${request.envId}, not ${env.id}`);
    if (environmentNeedsInstall(env)) {
      throw new NavetteError('SYNC_NEEDS_INSTALL', `Environment "${env.name}" has no WP Engine install name yet: set it before syncing`);
    }
    const direction = request.direction;
    const transport = this.getTransport();
    const warnings: string[] = [];
    const blockers: string[] = [];
    // Plain FTP (T120): one WARN per plan job, even on an already connected session; structured on the plan.
    const securityWarnings = plainFtpSecurityWarnings(env.host);
    if (securityWarnings) warnPlainFtpOnce(ctx);

    const remoteInfo = await ctx.step(`Connect to ${env.name}`, () => transport.probe(ctx));
    const localInfo = await ctx.step('Read local site', () => probeLocal(local, ctx));

    // SFTP / FTP: the DB bridge must have reached the site of the environment's public URL. Its www alias
    // is the same site: the bridge is then reached through the home's host (this plan and its execute).
    // A genuine mismatch blocks a plan with a database step, a files-only push that deletes (any
    // environment) and a files-only push to a protected environment; any other files-only plan gets a
    // files-worded warning (siteMismatchNote).
    let detectedPublicUrl: SyncPlan['detectedPublicUrl'];
    const siteCheck = bridgeSiteCheckFor(env, remoteInfo.home);
    if (siteCheck) {
      transport.setBridgeUrl?.(siteCheck.relation === 'www-alias' ? siteCheck.bridgeUrl : undefined);
      if (siteCheck.relation === 'www-alias') {
        ctx.info(siteCheck.message);
        detectedPublicUrl = { url: siteCheck.detectedUrl, relation: 'www-alias' };
      } else if (siteCheck.relation === 'mismatch') {
        const note = siteMismatchNote(siteCheck, direction, { withDb: request.db !== undefined, deletes: request.files?.delete === true }, env);
        (note.blocks ? blockers : warnings).push(note.message);
        if (siteCheck.detectedUrl !== undefined) detectedPublicUrl = { url: siteCheck.detectedUrl, relation: 'mismatch' };
      }
    }

    if (env.url && stripTrailingSlash(env.url) !== remoteInfo.home) {
      warnings.push(`Configured URL ${env.url} differs from the remote home URL ${remoteInfo.home}; using ${remoteInfo.home}`);
    }

    let files: FilePlan | undefined;
    if (request.files) {
      const req = request.files;
      files = await ctx.step('Compare files (dry run)', async () => {
        const ignore = await readIgnoreFiles(local.docroot, direction);
        const paths = normalizeSelectedPaths(req.paths);
        // git-deployed envs: pushes exclude the repo's code paths, pulls warn (see sync/code-deploy.ts)
        const code = await planCodeDeployFiles(env, local.docroot, direction, paths, { log: ctx, signal: ctx.signal });
        if (code) warnings.push(...code.warnings);
        const filters = buildFilterRules({ direction, ignoreFiles: ignore, paths, codePaths: code?.exclude ?? [] });
        const spec: FileTransferSpec = { direction, localRoot: local.docroot, filters, delete: req.delete === true, ...collisionsSpec(request) };
        const set = await transport.planFiles(spec, ctx);
        const filePlan = toFilePlan(set, { paths, delete: req.delete === true, filters, ignoreFiles: ignore.map((f) => f.name) });
        if (code) filePlan.codeDeployed = code.codeDeployed;
        // A keep-newest pull: the groups it resolved, and one warning per left-out file (contract sync-name-collisions).
        if (set.nameCollisions && set.nameCollisions.groups.length > 0) {
          filePlan.nameCollisions = { groups: set.nameCollisions.groups, folders: set.nameCollisions.folders };
          if (set.skipped?.length) filePlan.skipped = set.skipped;
          warnings.push(...leftOutWarnings(set.skipped ?? [], new Set(set.nameCollisions.sameTime)));
        }
        // A listing glitch (a folder listed empty) shows up in the preview, before anything is confirmed.
        for (const d of set.emptySourceDirs ?? []) {
          warnings.push(
            d.path
              ? `Remote folder ${d.path} was listed empty: ${d.deletes} local file(s) under it will be DELETED`
              : `The remote root was listed empty: ${d.deletes} local file(s) will be DELETED`,
          );
        }
        return filePlan;
      });
      const dest = direction === 'pull' ? 'the local site' : env.name;
      if (files.counts.delete > 0) warnings.push(`${files.counts.delete} file(s) will be DELETED on ${dest}`);
    }

    // Pull only: the remote's verified www alias (SFTP/FTP, `detectedPublicUrl.relation === 'www-alias'`)
    // may also appear in content, on either host — add it as a search-replace source too (T106 item 5).
    // Never a guess: only the alias the DB bridge's own site check already confirmed is this site.
    const homeAlias =
      direction === 'pull' && siteCheck?.relation === 'www-alias' && (env.host.type === 'sftp' || env.host.type === 'ftp')
        ? env.host.publicUrl
        : undefined;

    let db: DbPlan | undefined;
    if (request.db) {
      const reqDb = request.db;
      db = await ctx.step('Inspect database', async () => {
        const tables = direction === 'pull' ? await transport.dbTables(ctx) : await localTables(local, ctx);
        const remote = endpointInfo(remoteInfo);
        const from = direction === 'pull' ? remote : localInfo;
        const to = direction === 'pull' ? localInfo : remote;
        const pairs = buildSearchReplacePairs(
          { home: from.url, siteUrl: from.siteUrl, absPath: from.absPath, ...(homeAlias ? { homeAlias } : {}) },
          // Push target is always the remote's canonical home/siteurl (`to.url`/`to.siteUrl`, i.e.
          // remoteInfo.home): never the environment's publicUrl, which may be the www-alias form.
          { home: to.url, siteUrl: to.siteUrl, absPath: to.absPath },
        );
        const dbPlan = toDbPlan(reqDb, tables, pairs, warnings);
        if (direction === 'pull' && reqDb.mode === 'full') {
          const diff = diffLocalTables(await listLocalTables(local, ctx), tables.map((t) => t.name), localInfo.tablePrefix);
          dbPlan.dropLocalTables = diff.drop;
          dbPlan.keptLocalTables = diff.keep;
          if (diff.drop.length) {
            warnings.push(`${diff.drop.length} local table(s) not on ${env.name} will be DROPPED (snapshot kept): ${tableList(diff.drop)}`);
          }
          if (diff.keep.length) {
            warnings.push(`${diff.keep.length} local table(s) with another prefix are not on ${env.name} and are kept: ${tableList(diff.keep)}`);
          }
        }
        return dbPlan;
      });
      if (remoteInfo.tablePrefix !== localInfo.tablePrefix) {
        blockers.push(
          `Table prefix mismatch: remote "${remoteInfo.tablePrefix}" vs local "${localInfo.tablePrefix}" (wp-config.php is never synced): align $table_prefix first`,
        );
      }
      if (remoteInfo.multisite || localInfo.multisite) blockers.push('Multisite database sync is not supported yet');
      if (direction === 'push' && isEnvironmentProtected(env)) {
        warnings.push(`The ${env.name} database will be REPLACED (a backup is downloaded first)`);
      }
    }

    // No file changes (adds/updates/deletes, including directory-only adds/deletes), nor does an empty
    // `files` plan, and no database step at all: there is nothing for execute to do.
    const filesEmpty =
      !files ||
      files.counts.add + files.counts.update + files.counts.delete + files.counts.dirsAdded + files.counts.dirsDeleted === 0;
    const planEmpty = filesEmpty && !db;
    if (planEmpty) warnings.push(`Nothing to ${direction === 'pull' ? 'pull' : 'push'}: ${env.name} already matches`);

    const needsConfirm = requiresConfirmation(direction, env);
    const plan: SyncPlan = {
      version: SYNC_PLAN_VERSION,
      id: newId('plan'),
      createdAt: this.now().toISOString(),
      request,
      direction,
      site: { id: site.id, slug: site.slug, name: site.name },
      env: { id: env.id, name: env.name, hostType: env.host.type, protected: isEnvironmentProtected(env), label: transport.label },
      local: { ...localInfo, docroot: local.docroot },
      remote: { ...endpointInfo(remoteInfo), root: remoteInfo.root, ...(remoteInfo.wpVersion ? { wpVersion: remoteInfo.wpVersion } : {}) },
      source: direction === 'pull' ? { side: 'remote', url: remoteInfo.home } : { side: 'local', url: localInfo.url },
      destination: direction === 'pull' ? { side: 'local', url: localInfo.url } : { side: 'remote', url: remoteInfo.home },
      transport: { kind: transport.kind, label: transport.label, ...(await rsyncInfo(transport)) },
      warnings,
      blockers,
      requiresConfirmation: needsConfirm,
      planEmpty,
    };
    if (needsConfirm) plan.confirmationPhrase = confirmationPhrase(site, env);
    if (detectedPublicUrl) plan.detectedPublicUrl = detectedPublicUrl;
    if (securityWarnings) plan.securityWarnings = securityWarnings;
    const wpeApi = planWpeApi(direction, env, this.deps.wpeApi);
    if (wpeApi) plan.wpeApi = wpeApi;
    if (files) plan.files = files;
    if (db) plan.db = db;
    return plan;
  }

  // -------------------------------------------------------------------------
  // Execute
  // -------------------------------------------------------------------------

  async execute(plan: SyncPlan, ctx: JobContext, opts: ExecuteOptions = {}): Promise<SyncResult> {
    const { site, env, local, dataDir } = this.deps;
    // Plain FTP (T120): one WARN per sync job; the plan's securityWarnings go on the result and the history.
    const securityWarnings = plan.securityWarnings ?? plainFtpSecurityWarnings(env.host);
    if (securityWarnings) warnPlainFtpOnce(ctx);
    if (plan.version !== SYNC_PLAN_VERSION) throw new NavetteError('SYNC_PLAN_VERSION', `Unsupported plan version ${String(plan.version)}`);
    if (plan.site.id !== site.id || plan.env.id !== env.id) throw new NavetteError('SYNC_BAD_REQUEST', 'Plan does not match this site/environment');
    if (plan.request.dryRun) throw new NavetteError('SYNC_DRY_RUN', 'This plan is a dry run: nothing to execute');
    if (plan.blockers.length > 0) throw new NavetteError('SYNC_BLOCKED', `Sync blocked: ${plan.blockers.join('; ')}`);
    if (plan.planEmpty) {
      throw new NavetteError(
        'SYNC_NOTHING_TO_DO',
        `Nothing to ${plan.direction === 'pull' ? 'pull' : 'push'}: the destination already matches`,
      );
    }
    // Recompute protection from the live env too (never trust a plan to lower it).
    const mustConfirm = plan.requiresConfirmation || requiresConfirmation(plan.direction, env);
    assertConfirmed({ ...plan, requiresConfirmation: mustConfirm, confirmationPhrase: confirmationPhrase(site, env) }, opts.confirmation);
    // Every file change the preview found (the plan's `entries` may be capped): the apply makes no other.
    const previewed = plan.files ? previewedChanges(plan.files) : undefined;
    const wpe = wpeApiSteps(plan, env, this.deps.wpeApi);

    const started = this.now();
    const direction = plan.direction;
    const transport = this.getTransport();
    // The bridge URL the plan used (www alias of the public URL), re-checked against the live environment:
    // set before the preflight probe, so a fresh transport never goes through the other host.
    transport.setBridgeUrl?.(planBridgeUrl(plan, env));
    const backups: SyncBackup[] = [];
    const warnings: string[] = [...plan.warnings];
    const historyId = newId('sync');
    const tmp = path.join(dataDir, 'tmp', historyId);
    const backupDir = backupsDir(dataDir, site.slug);
    let resultFiles: SyncResult['files'];
    let resultDb: SyncResult['db'];
    let verification: SyncResult['verification'] | undefined;
    let storedEnvUrl: string | undefined;
    /** Contract sync-skipped-structured: every previewed change left out of the apply, engine + transport. */
    let skippedChanges: SkippedFileChange[] = [];
    /** T133: the sidecar listing the files this pull added (history `files.addedList`). */
    let addedList: string | undefined;
    let failure: unknown;

    const held = opts.siteLock;
    if (held && (held.siteId !== site.id || held.file !== siteLockFile(dataDir, site.id))) {
      throw new NavetteError('SYNC_BAD_REQUEST', `The lock passed to execute is not ${site.slug}'s lock in ${dataDir}`);
    }
    // A held lock stays the caller's to release.
    const lock = held
      ? { release: () => Promise.resolve() }
      : await acquireSiteLock(dataDir, site.id, { op: 'sync', jobId: ctx.jobId, planId: plan.id, direction });
    try {
      await mkdir(tmp, { recursive: true, mode: 0o700 });

      // 1. Preflight -------------------------------------------------------
      const { remoteInfo, localInfo } = await ctx.step('Preflight', async () => {
        await stat(local.docroot).catch(() => {
          throw new NavetteError('SYNC_LOCAL_MISSING', `Local docroot ${local.docroot} does not exist`);
        });
        const remoteInfo = await transport.probe(ctx, { refresh: true });
        const localInfo = await probeLocal(local, ctx);
        if (remoteInfo.home !== plan.remote.url) {
          throw new NavetteError('SYNC_PLAN_STALE', `Remote home URL changed since the plan (${plan.remote.url} → ${remoteInfo.home}): plan again`);
        }
        if (localInfo.url !== plan.local.url) {
          throw new NavetteError('SYNC_PLAN_STALE', `Local home URL changed since the plan (${plan.local.url} → ${localInfo.url}): plan again`);
        }
        if (plan.db && remoteInfo.tablePrefix !== localInfo.tablePrefix) {
          throw new NavetteError('SYNC_BLOCKED', 'Table prefix mismatch between local and remote');
        }
        // The site check against the live environment (never trust a plan to lower it: e.g. protected since).
        const liveSite = bridgeSiteCheckFor(env, remoteInfo.home);
        if (liveSite?.relation === 'mismatch') {
          const note = siteMismatchNote(liveSite, direction, { withDb: plan.db !== undefined, deletes: plan.files?.delete === true }, env);
          if (note.blocks) throw new NavetteError('SYNC_BLOCKED', `Sync blocked: ${note.message}`);
        }
        ctx.info(`${direction === 'pull' ? 'Pulling' : 'Pushing'} ${describeScope(plan)} ${direction === 'pull' ? 'from' : 'to'} ${env.name} (${transport.label})`);
        return { remoteInfo, localInfo };
      });

      // Fresh file list right before acting (the plan may be minutes old). The previewed changes it still has
      // (same path, same action) are the candidates: what is backed up, and all the apply may change.
      let fileSpec: FileTransferSpec | undefined;
      let candidates: FileChange[] = [];
      /** Changes left out before the transfer: previewed ones that changed, unplanned ones, not backed up. */
      const leftOut: SkippedFileChange[] = [];
      /** T87-2: a previewed add/update left out as changed/gone (here or below): plain deletes are withheld. */
      let writeChanged = false;
      /** A keep-newest pull: the groups the refreshed list resolved (the plan's), for the apply. */
      let collisionGroups: NameCollisionGroup[] | undefined;
      if (plan.files && previewed) {
        fileSpec = { direction, localRoot: local.docroot, filters: plan.files.filters, delete: plan.files.delete, ...collisionsSpec(plan.request) };
        const spec = fileSpec;
        const current = await ctx.step('Refresh file list', () => transport.planFiles(spec, ctx));
        // Names that are one file on this Mac: the same groups, keeping the same files, or preview again.
        const now = current.nameCollisions?.groups ?? [];
        if (!sameNameCollisions(plan.files.nameCollisions?.groups ?? [], now)) {
          throw new NavetteError(
            'SYNC_PLAN_STALE',
            'The remote names that are one file on this Mac (or the newest of them) changed since the preview: nothing was changed, preview again',
          );
        }
        if (now.length > 0) {
          collisionGroups = now;
          leftOut.push(...(current.skipped ?? []).filter((s) => s.reason === 'name-collision'));
        }
        const cmp = comparePreview(previewed, current.changes);
        candidates = cmp.candidates;
        leftOut.push(...cmp.skipped);
        writeChanged = cmp.writeChanged;
      }
      /** Destination files the backup could not find (not overwritten either). */
      const notBackedUp = new Set<string>();

      // 2. Backup destination ----------------------------------------------
      await ctx.step('Back up destination', async () => {
        const ts = this.now();
        const touched = candidates.filter((c) => (c.action === 'update' || c.action === 'delete') && c.kind !== 'dir');
        if (direction === 'pull') {
          if (plan.db) {
            const name = `navette-${fileTimestamp(ts)}-pre-pull`;
            const before = await snapshotNamesBefore(local, ctx);
            let snap: string;
            try {
              snap = await local.snapshot(name, ctx);
            } catch (err) {
              // A failed or cancelled snapshot may have left a partial one: removed, best effort (T170),
              // unless that name was taken before (an earlier good snapshot, T172); the snapshot's own
              // error is the one reported.
              await removeFailedSnapshot(local, name, before);
              throw err;
            }
            backups.push({ kind: 'local-db-snapshot', name: snap, description: 'Local database before the pull' });
          }
          if (touched.length > 0) {
            const file = path.join(backupDir, `${backupBaseName(ts, env.name, 'pre-pull')}-files.tar.gz`);
            await removedOnFailure(file, () => tarLocalFiles(local.docroot, touched, file, tmp, ctx));
            backups.push({ kind: 'local-files', path: file, description: `${touched.length} local file(s) that the pull overwrites or deletes` });
          }
        } else {
          if (plan.db) {
            const file = path.join(backupDir, `${backupBaseName(ts, env.name, 'pre-push')}.sql.gz`);
            await mkdir(backupDir, { recursive: true, mode: 0o700 });
            await removedOnFailure(file, async () => {
              await transport.dbExport(file, ctx);
              const check = await inspectDumpFile(file);
              if (!check.complete || !check.hasCreateTable) {
                throw new NavetteError('SYNC_BACKUP_FAILED', `Remote database backup ${file} is incomplete: push aborted`);
              }
            });
            backups.push({ kind: 'remote-db', path: file, description: `${env.name} database before the push` });
          }
          if (touched.length > 0) {
            const dir = path.join(backupDir, `${backupBaseName(ts, env.name, 'pre-push')}-files`);
            const res = await removedOnFailure(dir, () =>
              transport.downloadFiles(
                touched.map((c) => c.path),
                dir,
                ctx,
              ),
            );
            warnings.push(...res.warnings);
            for (const p of res.missing ?? []) notBackedUp.add(p);
            backups.push({ kind: 'remote-files', path: dir, description: `${touched.length} remote file(s) that the push overwrites or deletes` });
          }
        }
        if (backups.length === 0) ctx.info('Nothing on the destination is overwritten: no backup needed');
        for (const b of backups) ctx.info(`Backup: ${b.path ?? b.name ?? ''} (${b.description})`);
      });

      // 2b. WP Engine backup point (API): after Navette's own backup; a failure aborts before anything is written.
      if (wpe?.backupPoint) {
        const timeoutMs = this.stepMs('wpe-backup-point');
        backups.push(await ctx.step('WP Engine backup point', () => createWpeBackupPoint(wpe, describeScope(plan), site, ctx, { timeoutMs })));
      }

      // 3. Files -----------------------------------------------------------
      // Only the candidates the backup holds. Every transport applies nothing else and checks each one again
      // (SSH: re-check + rsync --files-from + explicit deletions; SFTP/FTP: its own fresh listing), so
      // there is no after-the-fact count check: whatever was left out is listed, change by change.
      if (fileSpec) {
        const spec = fileSpec;
        for (const c of candidates) {
          if (c.action !== 'add' && notBackedUp.has(c.path)) {
            leftOut.push({ path: c.path, action: c.action, kind: c.kind, reason: 'gone' });
            if (c.action === 'update') writeChanged = true; // an update's destination vanished before the backup
          }
        }
        const allowed = allowedChanges(candidates, notBackedUp);
        // T87-2: a previewed add/update was left out as changed/gone (above, or the backup's own miss just
        // above): plain deletes are withheld, not applied (a rename's old side must not survive its add
        // alone). Kind changes have no plain-delete counterpart here; the transport's own re-check still
        // applies this rule too, for changes detected during the transfer itself.
        if (writeChanged && allowed.delete.size > 0) {
          const deleteKind = new Map(candidates.filter((c) => c.action === 'delete').map((c) => [c.path, c.kind]));
          for (const p of allowed.delete) leftOut.push({ path: p, action: 'delete', kind: deleteKind.get(p) ?? 'file', reason: 'blocked' });
          allowed.delete.clear();
          warnings.push('Skipped deletion(s): source changed during the sync: run it again');
        }
        const total = candidates.reduce((n, c) => n + (allowed[c.action].has(c.path) ? c.bytes : 0), 0);
        // The engine's own list first: a transfer that fails still leaves it in the history entry, with the
        // same warnings and job-log lines as on success (T116); the transport's own entries join it once it
        // returns.
        skippedChanges = mergeSkipped(leftOut, []);
        const dest = direction === 'pull' ? 'the local site' : env.name;
        // T133 / T136: what the sync added (pull: to the local site; push: to the remote, as sent from the
        // local site), so restoring its backups removes it again; also when the transfer failed or was
        // cancelled midway (it may have added any of the allowed adds by then).
        const addedFile = path.join(backupDir, `${backupBaseName(started, env.name, direction === 'pull' ? 'pre-pull' : 'pre-push')}-added.json.gz`);
        let res: FileTransferResult;
        try {
          res = await ctx.step('Transfer files', () =>
            transport.transferFiles(spec, ctx, { totalBytes: total, allowed, ...(collisionGroups ? { nameCollisions: collisionGroups } : {}) }),
          );
        } catch (err) {
          if (skippedChanges.length > 0) warnings.push(...skippedWarnings(skippedChanges, dest, ctx));
          addedList = await recordAdds(direction, candidates, allowed, [], addedFile, local.docroot, ctx, warnings, true);
          throw err;
        }
        warnings.push(...res.warnings);
        skippedChanges = mergeSkipped(leftOut, res.skipped ?? []);
        if (skippedChanges.length > 0) warnings.push(...skippedWarnings(skippedChanges, dest, ctx));
        resultFiles = { counts: res.counts, bytes: res.bytes };
        addedList = await recordAdds(direction, candidates, allowed, res.skipped ?? [], addedFile, local.docroot, ctx, warnings);
      }

      // 4. Database --------------------------------------------------------
      if (plan.db) {
        const dbPlan = plan.db;
        const exportOpts = {
          ...(dbPlan.exportTables ? { tables: dbPlan.exportTables } : {}),
          ...(dbPlan.excludeTables ? { excludeTables: dbPlan.excludeTables } : {}),
        };
        let dropped: string[] = [];
        await ctx.step('Database', async () => {
          if (direction === 'pull') {
            const dump = path.join(tmp, 'pull.sql.gz');
            await transport.dbExport(dump, ctx, exportOpts);
            const snapshot = backups.find((b) => b.kind === 'local-db-snapshot')?.name;
            try {
              ctx.info('Importing into the local database');
              await local.dbImport(dump, ctx);
              if (dbPlan.mode === 'full') dropped = await this.dropStaleLocalTables(dump, localInfo.tablePrefix, ctx, warnings);
              ctx.info(`Search-replace (${dbPlan.searchReplace.length} pass(es))`);
              await local.searchReplace(dbPlan.searchReplace, ctx);
            } catch (err) {
              if (snapshot) {
                ctx.warn(`Database import failed: restoring local snapshot ${snapshot}`);
                // Runs even after a cancel: a half-imported local DB must not be left behind.
                await local.restoreSnapshot(snapshot, uncancellable(ctx)).catch((e: unknown) => {
                  ctx.error(`Snapshot restore failed: ${e instanceof Error ? e.message : String(e)}`);
                });
              }
              throw err;
            }
          } else {
            const raw = path.join(tmp, 'push-raw.sql');
            const upload = path.join(tmp, 'push.sql');
            ctx.info(`Exporting the local database with ${dbPlan.searchReplace.length} search-replace pass(es) (scratch copy)`);
            await local.exportWithReplacements(dbPlan.searchReplace, raw, ctx, exportOpts);
            const { complete } = await sanitizeDumpFile(raw, upload, { outputGzip: false });
            await rm(raw, { force: true });
            if (!complete) throw new NavetteError('DB_EXPORT_INCOMPLETE', 'Local database export is incomplete: push aborted');
            // T89: collation names the remote server does not know (MariaDB's uca1400 on MySQL 8, MySQL 8's
            // 0900 on MariaDB < 11.4) are rewritten on a copy; none: the scratch export goes up as is.
            if (!remoteInfo.db) ctx.info(`${env.name} did not report its database server: checking collations against ${DB_BASELINE_LABEL}`);
            const translated = await translatedDumpFor(upload, remoteInfo.db ?? DB_BASELINE, ctx);
            if (translated) await rm(upload, { force: true });
            try {
              await transport.dbImport(translated ?? upload, ctx);
            } catch (err) {
              throw withDbBackup(err, backups, { slug: site.slug, historyId });
            }
          }
          const included = dbPlan.tables.filter((t) => t.included).length;
          resultDb = { tables: included, searchReplacePairs: dbPlan.searchReplace.length, ...(dropped.length ? { droppedTables: dropped } : {}) };
        });
      }

      if (direction === 'push') {
        await ctx.step('Flush caches', async () => {
          warnings.push(...(await transport.flushCaches(ctx)));
        });
      }
      if (wpe?.purgeCache) {
        await ctx.step('Purge WP Engine cache', async () => {
          warnings.push(...(await purgeWpeCaches(wpe, ctx, { dataDir, now: () => this.now(), stepTimeoutMs: this.stepMs('cache-purge') })));
        });
      }

      // 5. Verify ----------------------------------------------------------
      verification = await ctx.step('Verify', () => this.verify(plan, ctx, transport, remoteInfo, localInfo));
      for (const c of verification.checks) {
        if (c.ok) ctx.info(`ok: ${c.name}: ${c.detail}`);
        else ctx.warn(`FAILED: ${c.name}: ${c.detail}`);
      }
      if (!verification.ok) warnings.push('Verification failed: check the site');

      // 6. Remember the remote home on an environment without a URL (never fails the sync) ----------
      // Never a home the site check says is another site's (a files-only sync onto a mismatch).
      if (bridgeSiteCheckFor(env, remoteInfo.home)?.relation !== 'mismatch') {
        storedEnvUrl = await this.storeEnvUrl(remoteInfo.home, ctx, warnings);
      }
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      const ended = this.now();
      const entry: SyncHistoryEntry = {
        id: historyId,
        planId: plan.id,
        jobId: ctx.jobId,
        siteId: site.id,
        siteSlug: site.slug,
        envId: env.id,
        envName: env.name,
        direction,
        status: failure === undefined ? 'succeeded' : ctx.signal.aborted ? 'cancelled' : 'failed',
        startedAt: started.toISOString(),
        endedAt: ended.toISOString(),
        durationMs: ended.getTime() - started.getTime(),
        backups,
        warnings,
      };
      if (plan.files) {
        entry.files = { paths: plan.files.paths, delete: plan.files.delete };
        if (resultFiles) {
          entry.files.counts = resultFiles.counts;
          entry.files.bytes = resultFiles.bytes;
        }
        if (addedList) entry.files.addedList = addedList;
      }
      if (plan.db) entry.db = { mode: plan.db.mode, tables: plan.db.tables.filter((t) => t.included).length };
      // T136: where a push wrote, so a remote restore of its backups refuses another host.
      const endpoint = direction === 'push' ? environmentEndpoint(env) : undefined;
      if (endpoint) entry.endpoint = endpoint;
      if (skippedChanges.length > 0) entry.skipped = skippedChanges;
      if (securityWarnings) entry.securityWarnings = securityWarnings;
      if (failure !== undefined) {
        const e = serializeError(failure);
        entry.error = { message: e.message, ...(e.code ? { code: e.code } : {}) };
      }
      await appendSyncHistory(dataDir, entry).catch((e: unknown) => ctx.warn(`Could not write sync history: ${String(e)}`));
      await lock.release();
    }

    const ended = this.now();
    const result: SyncResult = {
      planId: plan.id,
      siteId: site.id,
      envId: env.id,
      direction,
      startedAt: started.toISOString(),
      endedAt: ended.toISOString(),
      durationMs: ended.getTime() - started.getTime(),
      backups,
      verification: verification ?? { ok: true, checks: [] },
      warnings,
      historyId,
    };
    if (resultFiles) result.files = resultFiles;
    if (resultDb) result.db = resultDb;
    if (storedEnvUrl) result.storedEnvUrl = storedEnvUrl;
    if (skippedChanges.length > 0) result.skipped = skippedChanges;
    if (securityWarnings) result.securityWarnings = securityWarnings;
    return result;
  }

  /**
   * After a successful sync: store the remote `home` read during it as the environment's `url` when the
   * registry (checked under its lock, not the possibly stale `deps.env`) has none. Returns the stored URL.
   * Never throws: a failure adds one warning.
   */
  private async storeEnvUrl(home: string, ctx: JobContext, warnings: string[]): Promise<string | undefined> {
    const { registry, site, env } = this.deps;
    if (!registry) return undefined;
    try {
      const url = stripTrailingSlash(home.trim());
      if (!HttpUrlSchema.safeParse(url).success) throw new Error('the remote home is not an http(s) URL');
      if (!(await registry.setEnvironmentUrlIfUnset(site.id, env.id, url))) return undefined;
      ctx.info(`Stored ${url} as the URL of ${env.name}`);
      return url;
    } catch (err) {
      warnings.push(`Could not store the remote home URL on ${env.name}: ${shortReason(err)}`);
      return undefined;
    }
  }

  /**
   * After a FULL pull import: drop local tables with the site prefix that the dump did not create, so the
   * local DB matches the remote. Tables with another prefix are kept. Recomputed from the actual dump.
   */
  private async dropStaleLocalTables(dump: string, prefix: string, ctx: JobContext, warnings: string[]): Promise<string[]> {
    const dumped = await dumpTableNames(dump);
    if (!dumped.has(`${prefix}options`)) {
      warnings.push(`The remote dump has no ${prefix}options table: stale local tables were NOT dropped`);
      return [];
    }
    const diff = diffLocalTables(await listLocalTables(this.deps.local, ctx), dumped, prefix);
    if (diff.keep.length) ctx.info(`Keeping local tables with another prefix: ${tableList(diff.keep)}`);
    if (diff.drop.length === 0) return [];
    ctx.info(`Dropping ${diff.drop.length} local table(s) that are not on the remote: ${tableList(diff.drop)}`);
    await this.deps.local.wp(['db', 'query', dropTablesSql(diff.drop)], ctx);
    return diff.drop;
  }

  private async verify(
    plan: SyncPlan,
    ctx: JobContext,
    transport: Transport,
    remoteBefore: RemoteSiteInfo,
    localBefore: SyncEndpointInfo,
  ): Promise<SyncResult['verification']> {
    const checks: VerifyCheck[] = [];
    if (plan.direction === 'pull') {
      if (plan.db) {
        const after = await probeLocal(this.deps.local, ctx);
        checks.push(
          { name: 'local siteurl', ok: after.siteUrl === localBefore.siteUrl, detail: `${after.siteUrl} (expected ${localBefore.siteUrl})` },
          { name: 'local home', ok: after.url === localBefore.url, detail: `${after.url} (expected ${localBefore.url})` },
        );
      }
      checks.push(await this.httpCheck(localBefore.url, 'local site responds', true));
    } else {
      if (plan.db) {
        // SSH: a probe that hangs here times out as the `verify` step.
        const after = await transport.probe(ctx, { refresh: true, step: 'verify' });
        checks.push(
          { name: 'remote home', ok: after.home === remoteBefore.home, detail: `${after.home} (expected ${remoteBefore.home})` },
          { name: 'remote siteurl', ok: after.siteUrl === remoteBefore.siteUrl, detail: `${after.siteUrl} (expected ${remoteBefore.siteUrl})` },
        );
      }
      checks.push(await this.httpCheck(remoteBefore.home, 'remote site responds', false));
    }
    return { ok: checks.every((c) => c.ok), checks };
  }

  private httpCheck(url: string, name: string, local: boolean): Promise<VerifyCheck> {
    return httpVerifyCheck(url, name, { local, timeoutMs: this.stepMs('verify'), ...(this.deps.httpStatus ? { httpStatus: this.deps.httpStatus } : {}) });
  }
}

/**
 * One HTTP check of a `verify` step (a sync's; T136: a remote restore's): a GET of `<url>/` that answers
 * 2xx or 3xx. A GET that does not answer within `timeoutMs` is a failed check whose detail is the
 * SYNC_STEP_TIMEOUT message (like any other failed GET: never a failed sync). `local`: a TLS error is not a
 * failure (local HTTPS uses mkcert certificates Node may not trust).
 */
export async function httpVerifyCheck(
  url: string,
  name: string,
  opts: { local?: boolean; timeoutMs: number; httpStatus?: NonNullable<SyncDeps['httpStatus']> },
): Promise<VerifyCheck> {
  const timer = new StepTimer(url);
  timer.enter('verify', opts.timeoutMs);
  try {
    const status = await timer.race((opts.httpStatus ?? defaultHttpStatus)(url + '/', { signal: timer.signal }));
    return { name, ok: status >= 200 && status < 400, detail: `GET ${url}/ → HTTP ${status}` };
  } catch (err) {
    const msg = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    if (opts.local && /certificate|self[- ]signed|CERT/i.test(msg)) {
      return { name, ok: true, detail: `GET ${url}/ skipped (TLS: ${msg})` };
    }
    return { name, ok: false, detail: `GET ${url}/ failed: ${msg}` };
  } finally {
    timer.dispose();
  }
}

/** SFTP / FTP: the DB bridge's site check of `remoteHome` against the environment's public URL. */
function bridgeSiteCheckFor(env: Environment, remoteHome: string): BridgeSiteCheck | undefined {
  if (env.host.type === 'sftp') return bridgeSiteCheck(sftpEndpointLabel(env.host), env.host.publicUrl, remoteHome);
  if (env.host.type === 'ftp') return bridgeSiteCheck(ftpEndpointLabel(env.host), env.host.publicUrl, remoteHome);
  return undefined;
}

/**
 * Where a genuine mismatch of the DB bridge's site check goes: a blocker for a plan with a database step
 * (the bridge may reach another site's database), for a files-only push that deletes, on any environment
 * (files would be deleted in a WordPress root that may be another site's: never only a warning, T116), and
 * for a files-only push to a protected environment (files would be written there); a files-worded warning
 * for any other files-only plan.
 */
function siteMismatchNote(
  check: Extract<BridgeSiteCheck, { relation: 'mismatch' }>,
  direction: 'pull' | 'push',
  plan: { withDb: boolean; deletes: boolean },
  env: Environment,
): { blocks: boolean; message: string } {
  if (plan.withDb) return { blocks: true, message: check.message };
  if (direction === 'push' && plan.deletes) return { blocks: true, message: `${check.filesPushMessage}. ${MISMATCH_DELETES_REFUSED}` };
  if (direction === 'push') return { blocks: isEnvironmentProtected(env), message: check.filesPushMessage };
  return { blocks: false, message: check.filesPullMessage };
}

/** Appended to the files-push text of a site mismatch when the push deletes (siteMismatchNote). */
const MISMATCH_DELETES_REFUSED = 'A push that deletes files is refused there, on any environment: fix the environment settings, or push without deleting';

/**
 * The URL execute reaches the DB bridge through: the www alias the plan found (`detectedPublicUrl`),
 * recomputed from the live environment and the plan's remote home URL (the preflight then checks that
 * home again). Undefined: the public URL. SYNC_PLAN_STALE when the public URL no longer is the home's
 * host nor its www alias.
 */
function planBridgeUrl(plan: SyncPlan, env: Environment): string | undefined {
  if (plan.detectedPublicUrl?.relation !== 'www-alias') return undefined;
  const check = bridgeSiteCheckFor(env, plan.remote.url);
  if (check?.relation === 'www-alias') return check.bridgeUrl;
  if (check?.relation === 'same') return undefined;
  throw new NavetteError(
    'SYNC_PLAN_STALE',
    `The public URL of ${env.name} changed since the plan: it is no longer the site of ${plan.detectedPublicUrl.url}: plan again`,
  );
}

// ---------------------------------------------------------------------------
// Function forms
// ---------------------------------------------------------------------------

/** Build a plan (no changes anywhere). Closes the transport unless `deps.transport` was given. */
export async function planSync(request: SyncRequest, deps: SyncDeps, ctx: JobContext): Promise<SyncPlan> {
  const session = new SyncSession(deps);
  try {
    return await session.plan(request, ctx);
  } finally {
    await session.close();
  }
}

/** Execute a plan. Refuses protected pushes without the confirmation phrase. */
export async function executeSync(plan: SyncPlan, ctx: JobContext, deps: SyncDeps & ExecuteOptions): Promise<SyncResult> {
  const session = new SyncSession(deps);
  try {
    return await session.execute(plan, ctx, deps.confirmation !== undefined ? { confirmation: deps.confirmation } : {});
  } finally {
    await session.close();
  }
}

/** Queue a plan's execution on a JobManager with the per-site exclusive key. */
export function enqueueSync(jobs: JobManager, plan: SyncPlan, deps: SyncDeps & ExecuteOptions): Job<SyncResult> {
  return jobs.enqueue('sync', (ctx) => executeSync(plan, ctx, deps), {
    title: `${plan.direction === 'pull' ? 'Pull' : 'Push'} ${describeScope(plan)} ${plan.direction === 'pull' ? 'from' : 'to'} ${plan.env.name}`,
    exclusiveKey: siteJobKey(plan.site.id),
    meta: { siteId: plan.site.id, envId: plan.env.id, direction: plan.direction, planId: plan.id },
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** First line of an error message, credentials in URLs masked, at most 200 characters (no stack). */
function shortReason(err: unknown): string {
  const first = (err instanceof Error ? err.message : String(err)).split('\n')[0]?.trim() ?? '';
  const masked = first.replace(/\/\/[^/\s@]+@/g, '//***@');
  return (masked.length > 200 ? `${masked.slice(0, 199)}…` : masked) || 'unknown error';
}

/**
 * A push import that failed once the remote import had started (`details.importStarted`: SSH, whatever ended
 * its import past the point of no return: the ceiling, a dropped link, WP-CLI's error; T136, SFTP and FTP:
 * whatever stopped the DB bridge import once its first statements were sent) may have left the
 * destination database partially imported: the error then names the database backup taken before the push
 * (same code, `details.backup`) and the command that puts it back (T136: `navette backups restore <slug>
 * <pushHistoryId> --remote`, `details.remoteRestore.historyEntryId` = the push's history entry). Any other
 * error as is.
 */
function withDbBackup(err: unknown, backups: readonly SyncBackup[], push: { slug: string; historyId: string }): unknown {
  const backup = backups.find((b) => b.kind === 'remote-db')?.path;
  if (!(err instanceof NavetteError) || err.details?.importStarted !== true || backup === undefined) return err;
  const command = `navette backups restore ${push.slug} ${push.historyId} --remote`;
  return new NavetteError(err.code, `${err.message}. Its database from before the push is backed up in ${backup}. To put it back: ${command}`, {
    cause: err,
    details: { ...err.details, backup, remoteRestore: { historyEntryId: push.historyId } },
  });
}

/** Same logging/steps, but a signal that never aborts: for rollbacks/cleanup after a cancel. */
export function uncancellable(ctx: JobContext): JobContext {
  return { ...ctx, signal: new AbortController().signal, throwIfCancelled: () => undefined };
}

export function describeScope(plan: Pick<SyncPlan, 'files' | 'db'>): string {
  if (plan.files && plan.db) return 'files + database';
  return plan.files ? 'files' : 'database';
}

function endpointInfo(r: RemoteSiteInfo): SyncEndpointInfo {
  return { url: r.home, siteUrl: r.siteUrl, absPath: r.absPath, tablePrefix: r.tablePrefix, multisite: r.multisite };
}

async function probeLocal(local: SyncDeps['local'], ctx: JobContext): Promise<SyncEndpointInfo> {
  let home: string;
  let stdout: string;
  try {
    home = stripTrailingSlash((await local.homeUrl(ctx)).trim());
    stdout = (await local.wp(['--skip-plugins', '--skip-themes', 'eval', PROBE_PHP], ctx, { readOnly: true })).stdout;
  } catch (err) {
    throw new NavetteError('SYNC_LOCAL_UNAVAILABLE', `Cannot reach the local site's WordPress (is it running?): ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`, {
      cause: err,
    });
  }
  const probe = parseProbeOutput(stdout);
  if (!probe) throw new NavetteError('SYNC_LOCAL_UNAVAILABLE', 'Could not read the local WordPress settings');
  return {
    url: home,
    siteUrl: stripTrailingSlash(probe.siteurl),
    absPath: stripTrailingSlash(probe.abspath),
    tablePrefix: probe.prefix,
    multisite: probe.multisite,
  };
}

async function localTables(local: SyncDeps['local'], ctx: JobContext): Promise<DbTableInfo[]> {
  // --all-tables-with-prefix: what LocalTarget exports by default (plugin tables included).
  const res = await local.wp(['db', 'size', '--tables', '--all-tables-with-prefix', '--size_format=b', '--format=json'], ctx, { readOnly: true });
  return parseDbSizeJson(res.stdout);
}

async function rsyncInfo(t: Transport): Promise<{ rsync?: { path: string; flavor: string; version: string } }> {
  const maybe = t as Transport & { rsync?: () => Promise<{ path: string; flavor: string; version: string }> };
  if (typeof maybe.rsync !== 'function') return {};
  try {
    const r = await maybe.rsync();
    return { rsync: { path: r.path, flavor: r.flavor, version: r.version } };
  } catch {
    return {};
  }
}

const ACTION_ORDER: Record<FileChange['action'], number> = { delete: 0, update: 1, add: 2 };

/**
 * The full change list of each file plan this process built, by plan object (`entries` is capped at
 * PLAN_MAX_ENTRIES): execute applies nothing else. In memory only, so a plan executes in the process that
 * previewed it, as the CLI and the desktop app do (a serialized copy works when it is not truncated).
 */
const previewedFiles = new WeakMap<FilePlan, readonly FileChange[]>();

function toFilePlan(
  set: FileChangeSet,
  meta: Pick<FilePlan, 'paths' | 'delete' | 'filters' | 'ignoreFiles'>,
): FilePlan {
  const sorted = [...set.changes].sort((a, b) => ACTION_ORDER[a.action] - ACTION_ORDER[b.action]);
  const bytesByAction = { add: 0, update: 0 };
  for (const c of set.changes) if (c.action !== 'delete') bytesByAction[c.action] += c.bytes;
  const plan: FilePlan = {
    ...meta,
    counts: set.counts,
    bytes: set.bytes,
    bytesByAction,
    entries: sorted.slice(0, PLAN_MAX_ENTRIES),
    truncated: sorted.length > PLAN_MAX_ENTRIES,
  };
  previewedFiles.set(plan, set.changes);
  return plan;
}

/** Every change of a file plan's preview; SYNC_PLAN_STALE when only a capped list is left. */
function previewedChanges(files: FilePlan): readonly FileChange[] {
  const full = previewedFiles.get(files);
  if (full) return full;
  if (!files.truncated) return files.entries;
  throw new NavetteError(
    'SYNC_PLAN_STALE',
    `This preview lists more than ${PLAN_MAX_ENTRIES} file changes and its full list is no longer available: preview again`,
  );
}

/**
 * The refreshed list (execute time) against the preview: `candidates` are the previewed changes it still
 * has with the same action (backed up, then applied); every other change on either list is left out:
 * a previewed add that is now an update `exists`, any other previewed change no longer there (or with
 * another action) `changed`, a change only the refreshed list has `unplanned`. `writeChanged`: a previewed
 * add/update left out for any reason but `exists` (T87-2: its source changed during the sync), so the
 * caller knows to withhold the previewed plain deletions too (a rename's old side must not survive its
 * add alone).
 */
function comparePreview(previewed: readonly FileChange[], current: readonly FileChange[]): { candidates: FileChange[]; skipped: SkippedFileChange[]; writeChanged: boolean } {
  const now = new Map(current.map((c) => [`${c.action} ${c.path}`, c]));
  const nowByPath = new Map(current.map((c) => [c.path, c]));
  const previewedPaths = new Set(previewed.map((c) => c.path));
  const candidates: FileChange[] = [];
  const skipped: SkippedFileChange[] = [];
  let writeChanged = false;
  for (const c of previewed) {
    const same = now.get(`${c.action} ${c.path}`);
    if (same) {
      candidates.push(same);
      continue;
    }
    const other = nowByPath.get(c.path);
    const exists = other !== undefined && c.action === 'add' && other.action === 'update';
    if (!exists && c.action !== 'delete') writeChanged = true;
    if (other) skipped.push({ path: c.path, action: other.action, kind: other.kind, reason: exists ? 'exists' : 'changed' });
    else skipped.push({ path: c.path, action: c.action, kind: c.kind, reason: 'changed' });
  }
  for (const c of current) if (!previewedPaths.has(c.path)) skipped.push({ path: c.path, action: c.action, kind: c.kind, reason: 'unplanned' });
  return { candidates, skipped, writeChanged };
}

/** What the apply may change: the candidates, minus destination files the backup did not find. */
function allowedChanges(candidates: readonly FileChange[], notBackedUp: ReadonlySet<string>): Record<FileChange['action'], Set<string>> {
  const out = { add: new Set<string>(), update: new Set<string>(), delete: new Set<string>() };
  for (const c of candidates) if (c.action === 'add' || !notBackedUp.has(c.path)) out[c.action].add(c.path);
  return out;
}

/**
 * Both lists, each change once (by action and path, the first one wins). A left-out `name-collision` file
 * is its own entry: its path can be the local spelling of the kept file's own change.
 */
function mergeSkipped(a: readonly SkippedFileChange[], b: readonly SkippedFileChange[]): SkippedFileChange[] {
  const seen = new Set<string>();
  return [...a, ...b].filter((s) => {
    const k = `${s.reason === 'name-collision' ? 'name-collision ' : ''}${s.action} ${s.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The transport spec's `collisions` of a request: `keep-newest` on a pull that asks for it, else nothing (refuse). */
function collisionsSpec(request: SyncRequest): Pick<FileTransferSpec, 'collisions'> {
  return request.direction === 'pull' && request.files?.collisions === 'keep-newest' ? { collisions: 'keep-newest' } : {};
}

/** Most "Left out …" plan warnings, one per left-out file; then one "…and N more". */
const LEFT_OUT_WARNINGS = 50;

/**
 * One plan warning per file a keep-newest pull left out (capped at LEFT_OUT_WARNINGS); `sameTime`: those
 * whose kept file has the same time (kept by name order).
 */
function leftOutWarnings(skipped: readonly SkippedFileChange[], sameTime: ReadonlySet<string>): string[] {
  const out = skipped
    .slice(0, LEFT_OUT_WARNINGS)
    .map(
      (s) =>
        `Left out ${s.path}: same name as ${s.kept ?? 'another file'} on this Mac, ${sameTime.has(s.path) ? 'which has the same time and comes first by name' : 'which is newer'}`,
    );
  if (skipped.length > LEFT_OUT_WARNINGS) out.push(`…and ${skipped.length - LEFT_OUT_WARNINGS} more`);
  return out;
}

const SKIPPED_LOG_LIMIT = 200;
const SKIPPED_LISTED = 20;

/**
 * Changes the sync did not make (not, or no longer, what the preview had): each one in the job log
 * (capped), and one warning per reason for the result and the history, listing the first paths. A
 * keep-newest pull's left-out files (`name-collision`) are logged only: their warnings are the plan's.
 */
function skippedWarnings(skipped: readonly SkippedFileChange[], dest: string, ctx: JobContext): string[] {
  const verb = { add: 'adding', update: 'updating', delete: 'deleting' } as const;
  const newFile = (s: SkippedFileChange): boolean => s.reason === 'exists' && s.action !== 'delete';
  const why: Record<SkippedFileChange['reason'], string> = {
    unplanned: 'not in the preview',
    exists: `${dest} has something there that the preview did not have (never backed up)`,
    gone: 'it is gone since the preview',
    changed: 'it changed since the preview',
    unchanged: `${dest} already had the same size and time, nothing to transfer`,
    blocked: 'source changed during the sync: run it again',
    'name-collision': 'same name as another file on this Mac',
  };
  skipped.slice(0, SKIPPED_LOG_LIMIT).forEach((s) =>
    ctx.warn(
      s.reason === 'name-collision'
        ? `Left out ${s.path}: same name as ${s.kept ?? 'another file'} on this Mac, which is kept`
        : newFile(s)
          ? `Skipped ${s.path}: previewed as a new file, but ${dest} has it now and it was never backed up`
          : `Skipped ${verb[s.action]} ${s.path}: ${why[s.reason]}`,
    ),
  );
  if (skipped.length > SKIPPED_LOG_LIMIT) ctx.warn(`... and ${skipped.length - SKIPPED_LOG_LIMIT} more skipped change(s)`);
  const list = (items: readonly SkippedFileChange[], fmt: (s: SkippedFileChange) => string): string =>
    items.slice(0, SKIPPED_LISTED).map(fmt).join(', ') + (items.length > SKIPPED_LISTED ? `, … (${items.length - SKIPPED_LISTED} more in the job log)` : '');
  const change = (s: SkippedFileChange): string => `${verb[s.action]} ${s.path}`;
  const of = (reason: SkippedFileChange['reason']): SkippedFileChange[] => skipped.filter((s) => s.reason === reason && !newFile(s));
  const out: string[] = [];
  const added = skipped.filter(newFile);
  if (added.length > 0) {
    out.push(`Skipped ${list(added, (s) => s.path)}: previewed as a new file, but ${dest} has it now and it was never backed up (preview again to replace it)`);
  }
  const exists = of('exists');
  if (exists.length > 0) out.push(`Skipped ${list(exists, change)}: ${dest} has something there that the preview did not have, never backed up (preview again)`);
  const gone = of('gone');
  if (gone.length > 0) out.push(`Skipped ${gone.length} change(s) whose file is gone since the preview: ${list(gone, change)}`);
  const changed = of('changed');
  if (changed.length > 0) {
    out.push(`Skipped ${changed.length} previewed change(s) that changed since the preview (preview again to include them): ${list(changed, change)}`);
  }
  const unplanned = of('unplanned');
  if (unplanned.length > 0) {
    out.push(`Skipped ${unplanned.length} change(s) not in the preview (the files changed since; preview again to include them): ${list(unplanned, change)}`);
  }
  const unchanged = of('unchanged');
  if (unchanged.length > 0) {
    out.push(`Skipped ${unchanged.length} previewed update(s) that ${dest} already had (same size and time, nothing transferred): ${list(unchanged, change)}`);
  }
  return out;
}

export function toDbPlan(
  req: NonNullable<SyncRequest['db']>,
  tables: DbTableInfo[],
  pairs: DbPlan['searchReplace'],
  warnings: string[],
): DbPlan {
  const names = new Set(tables.map((t) => t.name));
  let included: (name: string) => boolean = () => true;
  const plan: DbPlan = { mode: req.mode, tables: [], totalBytes: 0, includedBytes: 0, searchReplace: pairs };
  if (req.mode === 'tables') {
    if (req.include?.length) {
      const inc = new Set(req.include);
      for (const t of req.include) if (!names.has(t)) warnings.push(`Table ${t} does not exist on the source`);
      included = (n) => inc.has(n);
      plan.exportTables = req.include.filter((t) => names.has(t));
      if (plan.exportTables.length === 0) throw new NavetteError('SYNC_NO_TABLES', 'None of the requested tables exist on the source');
    }
    if (req.exclude?.length) {
      const exc = new Set(req.exclude);
      const prev = included;
      included = (n) => prev(n) && !exc.has(n);
      plan.excludeTables = req.exclude.filter((t) => names.has(t));
    }
  }
  for (const t of tables) {
    const inc = included(t.name);
    plan.tables.push({ name: t.name, bytes: t.bytes, included: inc });
    plan.totalBytes += t.bytes;
    if (inc) plan.includedBytes += t.bytes;
  }
  return plan;
}

/** HTTP status of a URL without following redirects (3xx counts as reachable); `opts.signal`, else 30 s. */
export async function defaultHttpStatus(url: string, opts: { signal?: AbortSignal } = {}): Promise<number> {
  const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: opts.signal ?? AbortSignal.timeout(30_000) });
  await res.body?.cancel().catch(() => undefined);
  return res.status;
}

/**
 * Runs a backup write to `dest` (file or folder). When it fails or is cancelled, what it left at `dest`
 * is removed (best effort) before the original error propagates: a half-written archive, an incomplete
 * dump or a partial download must never sit in the backups folder looking like a backup.
 */
async function removedOnFailure<T>(dest: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * T133: after a pull's transfer, list the files and folders it added (the previewed adds it was allowed
 * to make, minus those the transport skipped) with their size and mtime as written locally, in the
 * sidecar `file` (contract backups-restore). T136: a push lists the files it added to the remote the same
 * way, with the size and mtime of the local files it sent. Returns the sidecar's path, undefined when the
 * sync added nothing. Never fails the sync: a problem is one warning (restoring its backups then leaves the
 * added files in place).
 *
 * T136 follow-up: a transfer that failed or was cancelled (`interrupted`) lists every allowed add, as it
 * may have made any of them: a pull's list keeps only the files now on the local disk (lstat); a push's
 * list is checked by the remote restore, which removes only what the remote has with the recorded size
 * (and mtime, link target).
 */
async function recordAdds(
  direction: 'pull' | 'push',
  candidates: readonly FileChange[],
  allowed: Record<FileChange['action'], Set<string>>,
  skippedChanges: readonly SkippedFileChange[],
  file: string,
  docroot: string,
  ctx: JobContext,
  warnings: string[],
  interrupted = false,
): Promise<string | undefined> {
  const skipped = new Set(skippedChanges.filter((s) => s.action === 'add').map((s) => s.path));
  const adds = candidates
    .filter((c) => c.action === 'add' && allowed.add.has(c.path) && !skipped.has(c.path))
    .map((c) => (c.kind === 'dir' && !c.path.endsWith('/') ? `${c.path}/` : c.path));
  if (adds.length === 0) return undefined;
  try {
    const n = await writeAddedList(file, docroot, adds);
    if (n === 0) {
      await rm(file, { force: true });
      return undefined;
    }
    ctx.info(`Listed the ${n} file(s) and folder(s) this ${direction} ${interrupted ? 'may have added before it stopped' : 'added'}: ${file}`);
    return file;
  } catch (err) {
    warnings.push(`Could not list the files this ${direction} added (${shortReason(err)}): restoring its backups will leave them in place`);
    return undefined;
  }
}

/** tar.gz of local files (relative paths) that a pull will overwrite or delete. */
async function tarLocalFiles(docroot: string, changes: FileChange[], dest: string, tmp: string, ctx: JobContext): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  const list = path.join(tmp, 'tar-list');
  await writeFile(list, changes.map((c) => c.path).join('\0') + '\0', { mode: 0o600 });
  try {
    await exec('tar', ['-czf', dest, '-C', docroot, '--null', '-T', list], {
      log: ctx,
      signal: ctx.signal,
      killProcessGroup: true,
      stderrLevel: 'warn',
      timeoutMs: 3600_000,
    });
  } catch (err) {
    if (ctx.signal.aborted || !(err instanceof ExecError) || err.code !== 'EXEC_NONZERO') throw err;
    // bsdtar names the file it could not read: `tar: <path>: Cannot stat: ...`
    const file = /^tar: (.+?): (?!Error exit)/m.exec(err.result?.stderr ?? '')?.[1];
    throw new NavetteError(
      'SYNC_BACKUP_FAILED',
      `Could not back up ${file ?? 'the local files the pull replaces'} (${err.message.split('\n')[0] ?? ''}): stopped before changing anything`,
      { cause: err, ...(file ? { details: { path: file } } : {}) },
    );
  }
}
