/*
 * WP Engine API steps of a push (deps.wpeApi): a backup point after Navette's own backup (a failure aborts
 * the push before anything is written) and an object + page cache purge after a successful push (a failure
 * is only a warning).
 */
import { NavetteError, serializeError } from '../errors.js';
import type { JobContext } from '../jobs/job.js';
import type { Environment, Site, SyncDirection } from '../types/index.js';
import type { WpeApiClient, WpeCacheType } from '../wpengine/client.js';
import type { SyncBackup, SyncPlan, SyncWpeApiPlan } from './types.js';

/** How long a push waits for WP Engine to finish its backup point. */
export const WPE_BACKUP_POINT_TIMEOUT_MS = 30 * 60_000;
export const WPE_PURGE_CACHE_TYPES: readonly WpeCacheType[] = ['object', 'page'];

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

/** Create a WP Engine backup point and wait for it. Failure → SYNC_BACKUP_FAILED (the push must stop). */
export async function createWpeBackupPoint(steps: WpeApiSteps, scope: string, site: Site, ctx: JobContext): Promise<SyncBackup> {
  const description = `Navette: before a push of ${scope} from ${site.slug}`;
  try {
    ctx.info(`Requesting a WP Engine backup point of ${steps.install}`);
    const { id } = await steps.client.createBackup(steps.install, description, { ctx });
    await steps.client.waitForBackup(steps.install, id, { timeoutMs: WPE_BACKUP_POINT_TIMEOUT_MS, ctx });
    ctx.info(`WP Engine backup point ${id} of ${steps.install} completed`);
    return { kind: 'wpe-backup-point', name: id, description: `WP Engine backup point of ${steps.install} before the push` };
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const e = serializeError(err);
    throw new NavetteError('SYNC_BACKUP_FAILED', `WP Engine backup point failed: ${e.message} (push aborted: nothing was written)`, {
      cause: err,
      ...(e.code || e.details ? { details: { ...(e.code ? { code: e.code } : {}), ...e.details } } : {}),
    });
  }
}

/** Purge object + page caches. Returns warnings (a purge failure never fails the push). */
export async function purgeWpeCaches(steps: WpeApiSteps, ctx: JobContext): Promise<string[]> {
  const warnings: string[] = [];
  for (const type of WPE_PURGE_CACHE_TYPES) {
    try {
      await steps.client.purgeCache(steps.install, type, { ctx });
      ctx.info(`Purged the WP Engine ${type} cache of ${steps.install}`);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      const msg = `WP Engine ${type} cache purge failed: ${err instanceof Error ? err.message : String(err)}`;
      ctx.warn(msg);
      warnings.push(msg);
    }
  }
  return warnings;
}
