/*
 * WP Engine API steps of a push (deps.wpeApi): a backup point after Navette's own backup (a failure aborts
 * the push before anything is written) and an object + page cache purge after a successful push (a failure
 * is only a warning).
 *
 * WP Engine allows only one page-cache purge per install every 300 s. `wpengine/purge-store.ts` remembers
 * the last one (per install) across pushes; within the window the page purge is skipped, with an info
 * line plus a warning that the page cache may be stale (the object purge still runs: nothing suggests
 * the API limits it the same way). A 429 on the object purge is a plain failure warning; a 429 on the
 * page purge gets the same "may be stale" warning and is still recorded as a purge so the next push
 * also waits.
 *
 * Both are named steps (T111, step-timeout.ts): `wpe-backup-point` is a fixed ceiling for the request and
 * the whole wait (30 min by default: the API reports no progress, only `requested` then `in_progress`, and
 * each poll has its own request timeout, so a dead API fails fast); `cache-purge` bounds each purge (180 s:
 * a request, one honoured Retry-After of up to 120 s, the retry). A timeout is SYNC_STEP_TIMEOUT: it stops
 * the push before anything is written (backup point), or is a warning like any purge failure.
 */
import { NavetteError, serializeError } from '../errors.js';
import type { JobContext } from '../jobs/job.js';
import { isStepTimeout, StepTimer, SYNC_STEP_TIMEOUTS_MS, syncStepTimeoutError } from '../transports/shared/step-timeout.js';
import type { Environment, Site, SyncDirection } from '../types/index.js';
import { WpeApiError } from '../wpengine/client.js';
import type { WpeApiClient, WpeCacheType } from '../wpengine/client.js';
import { recordWpePagePurge, secondsSinceWpePagePurge } from '../wpengine/purge-store.js';
import type { SyncBackup, SyncPlan, SyncWpeApiPlan } from './types.js';

/** How long a push waits for WP Engine to finish its backup point (the `wpe-backup-point` step's default). */
export const WPE_BACKUP_POINT_TIMEOUT_MS = SYNC_STEP_TIMEOUTS_MS['wpe-backup-point'];
export const WPE_PURGE_CACHE_TYPES: readonly WpeCacheType[] = ['object', 'page'];
/** WP Engine allows one page-cache purge per install every 5 minutes. */
export const WPE_PAGE_PURGE_WINDOW_SECONDS = 300;

/** `SyncPlan.wpeApi` for a direction/environment (undefined unless pushing to WP Engine). */
export function planWpeApi(direction: SyncDirection, env: Environment, client: WpeApiClient | undefined): SyncWpeApiPlan | undefined {
  if (direction !== 'push' || env.host.type !== 'wpengine') return undefined;
  if (!client) return { backupPoint: false, purgeCache: false, reason: 'no API credentials' };
  if (!client.notificationEmail) {
    return { backupPoint: false, purgeCache: true, reason: 'no notification email (WP Engine requires one for backup points)' };
  }
  return { backupPoint: true, purgeCache: true };
}

export interface WpeApiSteps {
  client: WpeApiClient;
  install: string;
  backupPoint: boolean;
  purgeCache: boolean;
}

/**
 * What to run at execute time, from the live deps (never trust a plan to add a step the client cannot do,
 * nor to drop a backup point it promised: that is a stale plan).
 */
export function wpeApiSteps(plan: Pick<SyncPlan, 'direction' | 'wpeApi'>, env: Environment, client: WpeApiClient | undefined): WpeApiSteps | undefined {
  const live = planWpeApi(plan.direction, env, client);
  if (plan.wpeApi?.backupPoint && !live?.backupPoint) {
    throw new NavetteError(
      'SYNC_PLAN_STALE',
      `The plan includes a WP Engine backup point that is no longer possible (${live?.reason ?? 'not a push to WP Engine'}): plan again`,
    );
  }
  if (!live || !client || env.host.type !== 'wpengine' || !env.host.install) return undefined;
  if (!live.backupPoint && !live.purgeCache) return undefined;
  return { client, install: env.host.install, backupPoint: live.backupPoint, purgeCache: live.purgeCache };
}

/**
 * Create a WP Engine backup point and wait for it, as the `wpe-backup-point` step (`opts.timeoutMs`, default
 * WPE_BACKUP_POINT_TIMEOUT_MS; 0: none). Failure → SYNC_BACKUP_FAILED, timeout → SYNC_STEP_TIMEOUT: either
 * way the push (or the remote restore, `opts.operation`, T136) must stop.
 */
export async function createWpeBackupPoint(
  steps: WpeApiSteps,
  scope: string,
  site: Site,
  ctx: JobContext,
  opts: { timeoutMs?: number; operation?: 'push' | 'restore' } = {},
): Promise<SyncBackup> {
  const op = opts.operation ?? 'push';
  const description = op === 'push' ? `Navette: before a push of ${scope} from ${site.slug}` : `Navette: before a restore of ${scope} from backups (${site.slug})`;
  const ms = opts.timeoutMs ?? WPE_BACKUP_POINT_TIMEOUT_MS;
  const timer = new StepTimer(steps.install, ctx.signal);
  timer.enter('wpe-backup-point', ms);
  try {
    const call = { ctx, signal: timer.signal };
    const id = await timer.race(
      (async () => {
        ctx.info(`Requesting a WP Engine backup point of ${steps.install}`);
        const { id } = await steps.client.createBackup(steps.install, description, call);
        // The step is the ceiling; the client's own deadline is the same (never shorter, never none).
        await steps.client.waitForBackup(steps.install, id, { ...call, timeoutMs: ms > 0 && Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER });
        return id;
      })(),
    );
    ctx.info(`WP Engine backup point ${id} of ${steps.install} completed`);
    return { kind: 'wpe-backup-point', name: id, description: `WP Engine backup point of ${steps.install} before the ${op}` };
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const timedOut = isStepTimeout(err) ? err : err instanceof WpeApiError && err.code === 'WPE_BACKUP_TIMEOUT' ? syncStepTimeoutError('wpe-backup-point', ms, steps.install) : undefined;
    if (timedOut) {
      ctx.warn(`WP Engine backup point of ${steps.install} timed out: ${op} aborted, nothing was written`);
      throw timedOut;
    }
    const e = serializeError(err);
    throw new NavetteError('SYNC_BACKUP_FAILED', `WP Engine backup point failed: ${e.message} (${op} aborted: nothing was written)`, {
      cause: err,
      ...(e.code || e.details ? { details: { ...(e.code ? { code: e.code } : {}), ...e.details } } : {}),
    });
  } finally {
    timer.dispose();
  }
}

export interface PurgeWpeCachesOptions {
  /** Navette data dir: `wpengine/purge-store.ts` remembers the last page-cache purge per install here. */
  dataDir: string;
  /** Clock (tests). */
  now?: () => Date;
  /** Budget of each purge, the `cache-purge` step (default SYNC_STEP_TIMEOUTS_MS; 0: none). */
  stepTimeoutMs?: number;
}

/** Purge object + page caches. Returns warnings (a purge failure never fails the push). */
export async function purgeWpeCaches(steps: WpeApiSteps, ctx: JobContext, opts: PurgeWpeCachesOptions): Promise<string[]> {
  const warnings: string[] = [];
  const nowMs = (opts.now?.() ?? new Date()).getTime();
  for (const type of WPE_PURGE_CACHE_TYPES) {
    if (type === 'page') {
      const since = await secondsSinceWpePagePurge(opts.dataDir, steps.install, nowMs);
      if (since !== undefined && since < WPE_PAGE_PURGE_WINDOW_SECONDS) {
        const remaining = WPE_PAGE_PURGE_WINDOW_SECONDS - since;
        ctx.info(`page cache purged ${since} s ago; WP Engine allows one purge every 5 minutes (${steps.install})`);
        warnings.push(`WP Engine page cache not purged (rate limit): page cache may be stale for up to ${remaining} s`);
        continue;
      }
    }
    const timer = new StepTimer(steps.install, ctx.signal);
    timer.enter('cache-purge', opts.stepTimeoutMs ?? SYNC_STEP_TIMEOUTS_MS['cache-purge']);
    try {
      await timer.race(steps.client.purgeCache(steps.install, type, { ctx, signal: timer.signal }));
      ctx.info(`Purged the WP Engine ${type} cache of ${steps.install}`);
      if (type === 'page') await recordWpePagePurge(opts.dataDir, steps.install, nowMs);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (err instanceof WpeApiError && err.status === 429) {
        ctx.info(`WP Engine ${type} cache purge rate-limited (429) on ${steps.install}: will try again on a later push`);
        if (type === 'page') {
          warnings.push(`WP Engine page cache not purged (rate limit): page cache may be stale for up to ${WPE_PAGE_PURGE_WINDOW_SECONDS} s`);
          await recordWpePagePurge(opts.dataDir, steps.install, nowMs);
        }
        continue;
      }
      const msg = `WP Engine ${type} cache purge failed: ${err instanceof Error ? err.message : String(err)}`;
      ctx.warn(msg);
      warnings.push(msg);
    } finally {
      timer.dispose();
    }
  }
  return warnings;
}
