import { appendFile, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../errors.js';
import { isEnvironmentProtected } from '../types/index.js';
import type { Environment, Site } from '../types/index.js';
import { isNotFound } from '../util/fs.js';
import { SyncHistoryEntrySchema } from './types.js';
import type { SyncHistoryEntry, SyncPlan } from './types.js';

// ---------------------------------------------------------------------------
// Data dir layout
// ---------------------------------------------------------------------------

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_');

export function historyFile(dataDir: string, siteId: string): string {
  return path.join(dataDir, 'history', `${safeName(siteId)}.jsonl`);
}

export function backupsDir(dataDir: string, siteSlug: string): string {
  return path.join(dataDir, 'backups', safeName(siteSlug));
}

/** Compact UTC timestamp for file names: 20261207T125959Z. */
export function fileTimestamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export function backupBaseName(d: Date, envName: string, kind: 'pre-push' | 'pre-pull' | 'pre-restore'): string {
  return `${fileTimestamp(d)}-${safeName(envName)}-${kind}`;
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export async function appendSyncHistory(dataDir: string, entry: SyncHistoryEntry): Promise<void> {
  const file = historyFile(dataDir, entry.siteId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

/** Most recent first. Corrupt lines are skipped. */
export async function readSyncHistory(dataDir: string, siteId: string, opts: { limit?: number } = {}): Promise<SyncHistoryEntry[]> {
  const out = await readSyncHistoryFile(historyFile(dataDir, siteId));
  return opts.limit !== undefined ? out.slice(0, opts.limit) : out;
}

/** One history file (`historyFile`), most recent first: corrupt lines are skipped, an absent file is empty. */
export async function readSyncHistoryFile(file: string): Promise<SyncHistoryEntry[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const out: SyncHistoryEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = SyncHistoryEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) out.push(parsed.data);
    } catch {
      // skip corrupt line
    }
  }
  out.reverse();
  return out;
}

/**
 * Contract backups-prune (T134): the entries of every history file that carry `slug` (`siteSlug`), newest
 * first (by startedAt): the history of a site no longer in the registry, by its slug. A history file that
 * can't be read is counted in `unreadable` (its entries are left out); corrupt lines are skipped.
 */
export async function readSyncHistoryBySlug(dataDir: string, slug: string): Promise<{ entries: SyncHistoryEntry[]; unreadable: number }> {
  const dir = path.join(dataDir, 'history');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    return { entries: [], unreadable: isNotFound(err) ? 0 : 1 };
  }
  const entries: SyncHistoryEntry[] = [];
  let unreadable = 0;
  for (const n of names.sort()) {
    if (!n.endsWith('.jsonl')) continue;
    try {
      for (const e of await readSyncHistoryFile(path.join(dir, n))) if (e.siteSlug === slug) entries.push(e);
    } catch {
      unreadable++;
    }
  }
  const t = (iso: string): number => Date.parse(iso) || 0;
  return { entries: entries.sort((a, b) => t(b.startedAt) - t(a.startedAt)), unreadable };
}

// ---------------------------------------------------------------------------
// Per-site lock (cross-process: desktop app + CLI). In-process, JobManager's exclusiveKey does the same.
// ---------------------------------------------------------------------------

/** JobManager exclusive key shared by every operation that touches a site (sync, start/stop, delete). */
export function siteJobKey(siteId: string): string {
  return `site:${siteId}`;
}

/** Operations that take the per-site lock (named in SYNC_SITE_BUSY). */
export type SiteLockOp = 'sync' | 'adopt' | 'runtime' | 'create' | 'restore' | 'prune';

/** Written into the lock file: what holds the site (`op`, `jobId`, …). */
export interface SiteLockInfo {
  op?: SiteLockOp;
  jobId?: string;
  [key: string]: unknown;
}

export interface SiteLock {
  readonly siteId: string;
  /** The lock file (`<dataDir>/locks/<siteId>.lock`). */
  readonly file: string;
  release(): Promise<void>;
}

export function siteLockFile(dataDir: string, siteId: string): string {
  return path.join(path.resolve(dataDir), 'locks', `${safeName(siteId)}.lock`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface LockHolder {
  pid?: number;
  at?: string;
  op?: string;
  jobId?: string;
}

/** "Another operation (adopt, pid 123, since …) is running on this site". */
function busyError(holder: LockHolder, sameProcess: boolean): NavetteError {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
  const op = str(holder.op);
  const at = str(holder.at);
  const jobId = str(holder.jobId);
  const who = [op, sameProcess ? 'this process' : `pid ${String(holder.pid)}`, `since ${at ?? '?'}`].filter(Boolean).join(', ');
  return new NavetteError('SYNC_SITE_BUSY', `Another operation (${who}) is ${sameProcess ? 'already ' : ''}running on this site`, {
    details: { holder: { pid: holder.pid, ...(at ? { at } : {}), ...(op ? { op } : {}), ...(jobId ? { jobId } : {}) } },
  });
}

/**
 * Cross-process lock on one site (sync, adopt, runtime edits, new site): one operation per site
 * between the desktop app and the CLI. Refuses with SYNC_SITE_BUSY naming the holder
 * (`details.holder`: pid, at, op, jobId); a lock left by a dead process is taken over.
 */
export async function acquireSiteLock(dataDir: string, siteId: string, info: SiteLockInfo = {}): Promise<SiteLock> {
  const file = siteLockFile(dataDir, siteId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const h = await open(file, 'wx', 0o600);
      await h.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...info }));
      await h.close();
      let released = false;
      return {
        siteId,
        file,
        release: async () => {
          if (released) return;
          released = true;
          await rm(file, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let holder: LockHolder = {};
      try {
        holder = JSON.parse(await readFile(file, 'utf8')) as LockHolder;
      } catch {
        // unreadable: treat as stale
      }
      if (typeof holder.pid === 'number' && holder.pid !== process.pid && pidAlive(holder.pid)) throw busyError(holder, false);
      if (typeof holder.pid === 'number' && holder.pid === process.pid) throw busyError(holder, true);
      await rm(file, { force: true }); // stale lock
    }
  }
  throw new NavetteError('SYNC_SITE_BUSY', 'Could not lock the site');
}

/** Run `fn` holding the site's lock (released after it settles, whatever the outcome). */
export async function withSiteLock<T>(dataDir: string, siteId: string, info: SiteLockInfo, fn: (lock: SiteLock) => Promise<T>): Promise<T> {
  const lock = await acquireSiteLock(dataDir, siteId, info);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}

// ---------------------------------------------------------------------------
// Confirmation for protected environments
// ---------------------------------------------------------------------------

/** Phrase to type before pushing to a protected env: the WP Engine install name, else the site slug. */
export function confirmationPhrase(site: Site, env: Environment): string {
  return env.host.type === 'wpengine' && env.host.install ? env.host.install : site.slug;
}

export function requiresConfirmation(direction: 'pull' | 'push', env: Environment): boolean {
  return direction === 'push' && isEnvironmentProtected(env);
}

/** Throws unless the plan (a sync plan, or a git deploy) may run with this confirmation text. */
export function assertConfirmed(
  plan: Pick<SyncPlan, 'requiresConfirmation' | 'confirmationPhrase'> & { env: Pick<SyncPlan['env'], 'name'> },
  confirmation: string | undefined,
): void {
  if (!plan.requiresConfirmation) return;
  if (confirmation === undefined || confirmation === '') {
    throw new NavetteError(
      'SYNC_CONFIRMATION_REQUIRED',
      `"${plan.env.name}" is protected: type "${plan.confirmationPhrase ?? ''}" to confirm this push`,
      { details: { phrase: plan.confirmationPhrase } },
    );
  }
  if (confirmation.trim() !== plan.confirmationPhrase) {
    throw new NavetteError('SYNC_CONFIRMATION_MISMATCH', `Confirmation does not match "${plan.confirmationPhrase ?? ''}": push refused`);
  }
}
