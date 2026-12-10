/*
 * Sync safety outcomes in plain words (T81, over engine T62): names this Mac's disk would merge
 * (SYNC_NAME_COLLISION), a destination file that could not be backed up (SYNC_BACKUP_FAILED), the changes a
 * sync skipped because they were not (or no longer) what the preview showed (core's structured `skipped` list
 * since T110, CONTRACTS.md#sync-skipped-structured; the "Skipped …" result and history warnings of older entries),
 * and the preview's "remote folder listed empty" warning (local files would be deleted).
 * Pure, type-only imports: shared by main, the renderer and the tests.
 */
import type { SkippedFileChange, SyncPlan } from '@navette/core';

/** Core: names on one side that this Mac's disk stores as one file (details `{ paths: string[][] }`); nothing was changed. */
export const SYNC_NAME_COLLISION = 'SYNC_NAME_COLLISION';
/** Core: the backup before the sync failed (details `{ path }` when a file is named); nothing was written. */
export const SYNC_BACKUP_FAILED = 'SYNC_BACKUP_FAILED';

type ErrorLike = { code?: string | undefined; details?: Record<string, unknown> | undefined } | undefined;

// ---------------------------------------------------------------------------
// SYNC_NAME_COLLISION
// ---------------------------------------------------------------------------

/** The groups of colliding names of a SYNC_NAME_COLLISION (core's `details.paths`); undefined for any other error or bad details. */
export function nameCollisionGroups(err: ErrorLike): string[][] | undefined {
  if (err?.code !== SYNC_NAME_COLLISION) return undefined;
  const paths = err.details?.paths;
  if (!Array.isArray(paths)) return undefined;
  const groups = paths.filter((g): g is string[] => Array.isArray(g) && g.length > 1 && g.every((p) => typeof p === 'string' && p.length > 0));
  return groups.length ? groups : undefined;
}

/** One group as the list shows it: the folder its names share ('' at the root), then the names ("Logo.png / logo.png"). */
export interface CollisionGroupView {
  /** "wp-content/uploads/2025/03/" (with its trailing slash), '' at the root or when the names are in different folders. */
  folder: string;
  names: string[];
  /** "Logo.png / logo.png". */
  text: string;
}

export function collisionGroupView(group: readonly string[]): CollisionGroupView {
  const slash = (p: string) => p.lastIndexOf('/');
  const parent = (p: string) => (slash(p) >= 0 ? p.slice(0, slash(p) + 1) : '');
  const folder = parent(group[0] ?? '');
  // Core groups names of one folder (a clash between folders is listed as the folders' own group).
  const shared = group.every((p) => parent(p) === folder);
  const names = shared ? group.map((p) => p.slice(folder.length)) : [...group];
  return { folder: shared ? folder : '', names, text: names.join(' / ') };
}

// ---------------------------------------------------------------------------
// SYNC_BACKUP_FAILED
// ---------------------------------------------------------------------------

/** The file a SYNC_BACKUP_FAILED could not back up (core's `details.path`); undefined without one (database dump, WP Engine backup point). */
export function backupFailedPath(err: ErrorLike): string | undefined {
  if (err?.code !== SYNC_BACKUP_FAILED) return undefined;
  const p = err.details?.path;
  return typeof p === 'string' && p.trim() ? p : undefined;
}

/**
 * The details of a safety refusal the renderer shows (main passes a failed preview's details only when allowed):
 * SYNC_NAME_COLLISION's `paths`, SYNC_BACKUP_FAILED's `path`; undefined for anything else.
 */
export function syncSafetyDetails(err: ErrorLike): { paths: string[][] } | { path: string } | undefined {
  const paths = nameCollisionGroups(err);
  if (paths) return { paths };
  const path = backupFailedPath(err);
  return path ? { path } : undefined;
}

// ---------------------------------------------------------------------------
// Changes the sync skipped (core's skippedWarnings, sync/engine.ts)
// ---------------------------------------------------------------------------

/**
 * Why core skipped a change: `unplanned` not in the preview; `changed` / `gone` since the preview; `exists` the
 * destination has something the preview did not (never backed up); `new-file` a new file the destination has now
 * (core's `exists` for an add or update); `blocked` a deletion held back because a write of the same sync was
 * skipped (SSH; structured list only); `unchanged` an update the destination already had.
 */
export type SkippedReason = 'unplanned' | 'changed' | 'gone' | 'exists' | 'new-file' | 'blocked' | 'unchanged';

/** Display order of the groups ("not in the preview" first, "already up to date" last). */
const SKIPPED_ORDER: readonly SkippedReason[] = ['unplanned', 'changed', 'gone', 'exists', 'new-file', 'blocked', 'unchanged'];

export interface SkippedItem {
  /** What the sync would have done (absent for new files: always an add). */
  action?: 'add' | 'update' | 'delete';
  path: string;
}

export interface SkippedGroup {
  reason: SkippedReason;
  /** All the changes of this reason (core lists at most 20 of them in the warning, every one in its structured list). */
  count: number;
  /** The ones core listed (from the structured list: all of them, up to SKIPPED_ITEMS_MAX). */
  items: SkippedItem[];
  /** "3 changes skipped (not in the preview)". */
  title: string;
  /** What to do about them, when anything. */
  hint?: string;
}

/** Items shown before "and N more" (the list is expandable to what core listed). */
export const SKIPPED_SHOWN = 8;
/** Items a group keeps from core's structured list (main sends them to the renderer with each history entry). */
export const SKIPPED_ITEMS_MAX = 500;

const VERB = { adding: 'add', updating: 'update', deleting: 'delete' } as const;
const MORE = /, … \((\d+) more in the job log\)$/;

/** Core's list: "adding a, updating b, … (N more in the job log)" (`changes`) or "a, b" (bare paths). */
function parseList(text: string, changes: boolean): { items: SkippedItem[]; more: number } {
  const m = MORE.exec(text);
  const more = m ? Number(m[1]) : 0;
  const body = m ? text.slice(0, m.index) : text;
  if (!changes) return { items: body.split(', ').filter(Boolean).map((path) => ({ path })), more };
  // A path may hold ", ": split only before the next verb.
  const items = body.split(/, (?=(?:adding|updating|deleting) )/).flatMap((part): SkippedItem[] => {
    const v = /^(adding|updating|deleting) (.+)$/s.exec(part);
    return v ? [{ action: VERB[v[1] as keyof typeof VERB], path: v[2]! }] : [];
  });
  return { items, more };
}

const n = (count: number, one: string, many: string) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

const PREVIEW_AGAIN = 'Preview again to include them.';

function titleOf(reason: SkippedReason, count: number): Pick<SkippedGroup, 'title' | 'hint'> {
  switch (reason) {
    case 'unplanned':
      return { title: `${n(count, 'change', 'changes')} skipped (not in the preview)`, hint: `These files changed after the preview, so nothing was done to them. ${PREVIEW_AGAIN}` };
    case 'changed':
      return { title: `${n(count, 'change', 'changes')} skipped (changed since the preview)`, hint: PREVIEW_AGAIN };
    case 'gone':
      return { title: `${n(count, 'change', 'changes')} skipped (file gone since the preview)` };
    case 'exists':
      return { title: `${n(count, 'change', 'changes')} skipped (the destination changed since the preview)`, hint: 'Never backed up, so never overwritten. Preview again to include them.' };
    case 'new-file':
      return { title: `${n(count, 'new file', 'new files')} skipped (already on the destination)`, hint: 'Never backed up, so never overwritten. Preview again to replace them.' };
    case 'blocked':
      return {
        title: `${n(count, 'deletion', 'deletions')} held back (the source changed during the sync)`,
        hint: 'A file this sync would have written was skipped, so deleting these could lose the only copy of a renamed file. Run the sync again once the source has settled.',
      };
    case 'unchanged':
      return { title: `${n(count, 'update', 'updates')} skipped (already up to date)` };
  }
}

function group(reason: SkippedReason, count: number | undefined, list: string, changes: boolean): SkippedGroup {
  const { items, more } = parseList(list, changes);
  return { reason, count: count ?? items.length + more, items, ...titleOf(reason, count ?? items.length + more) };
}

/** One of core's "Skipped …" result / history warnings as a group; undefined for any other warning. */
export function parseSkippedWarning(message: string): SkippedGroup | undefined {
  let m = /^Skipped (\d+) change\(s\) not in the preview \(the files changed since; preview again to include them\): (.+)$/s.exec(message);
  if (m) return group('unplanned', Number(m[1]), m[2]!, true);
  m = /^Skipped (\d+) previewed change\(s\) that changed since the preview \(preview again to include them\): (.+)$/s.exec(message);
  if (m) return group('changed', Number(m[1]), m[2]!, true);
  m = /^Skipped (\d+) change\(s\) whose file is gone since the preview: (.+)$/s.exec(message);
  if (m) return group('gone', Number(m[1]), m[2]!, true);
  m = /^Skipped (\d+) previewed update\(s\) that .+? already had \(same size and time, nothing transferred\): (.+)$/s.exec(message);
  if (m) return group('unchanged', Number(m[1]), m[2]!, true);
  m = /^Skipped (.+): previewed as a new file, but .+ has it now and it was never backed up \(preview again to replace it\)$/s.exec(message);
  if (m) return group('new-file', undefined, m[1]!, false);
  m = /^Skipped (.+): .+? has something there that the preview did not have, never backed up \(preview again\)$/s.exec(message);
  if (m) return group('exists', undefined, m[1]!, true);
  return undefined;
}

/**
 * The changes a sync skipped from core's "Skipped …" warnings (entries written before T110 have no structured
 * list), one group per reason, "not in the preview" first; [] when it skipped none.
 */
export function skippedChanges(warnings: readonly string[] | undefined): SkippedGroup[] {
  return (warnings ?? []).flatMap((w) => parseSkippedWarning(w) ?? []).sort(byReason);
}

const byReason = (a: SkippedGroup, b: SkippedGroup) => SKIPPED_ORDER.indexOf(a.reason) - SKIPPED_ORDER.indexOf(b.reason);

const ACTIONS: ReadonlySet<string> = new Set(['add', 'update', 'delete']);
const CORE_REASONS: ReadonlySet<string> = new Set<SkippedFileChange['reason']>(['unplanned', 'exists', 'gone', 'changed', 'unchanged', 'blocked']);

/** Core's structured list (SyncResult / SyncHistoryEntry `skipped`), its well-formed entries; undefined when absent (an older entry). */
export function structuredSkipped(value: unknown): SkippedFileChange[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (s): s is SkippedFileChange =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as SkippedFileChange).path === 'string' &&
      (s as SkippedFileChange).path.length > 0 &&
      ACTIONS.has((s as SkippedFileChange).action) &&
      CORE_REASONS.has((s as SkippedFileChange).reason),
  );
}

/** Core's reason as a group: its `exists` for an add or update is a new file the destination has now. */
function reasonOf(s: SkippedFileChange): SkippedReason {
  return s.reason === 'exists' && s.action !== 'delete' ? 'new-file' : s.reason;
}

/** The groups of core's structured list (T110): every change, in plain words per reason. */
export function skippedGroupsOf(list: readonly SkippedFileChange[]): SkippedGroup[] {
  const by = new Map<SkippedReason, SkippedFileChange[]>();
  for (const s of list) {
    const reason = reasonOf(s);
    const group = by.get(reason);
    if (group) group.push(s);
    else by.set(reason, [s]);
  }
  return [...by.entries()]
    .map(([reason, changes]): SkippedGroup => {
      // New files are always adds: the row says "New" (as the warnings' bare paths do).
      const items = changes.slice(0, SKIPPED_ITEMS_MAX).map((s): SkippedItem => (reason === 'new-file' ? { path: s.path } : { action: s.action, path: s.path }));
      return { reason, count: changes.length, items, ...titleOf(reason, changes.length) };
    })
    .sort(byReason);
}

/**
 * What a finished pull or push (its result or history entry) skipped: core's structured `skipped` when the
 * entry has it (T110), else its "Skipped …" warnings (older entries); [] when it skipped none.
 */
export function syncSkippedGroups(entry: { skipped?: unknown; warnings?: readonly string[] | undefined }): SkippedGroup[] {
  const list = structuredSkipped(entry.skipped);
  return list ? skippedGroupsOf(list) : skippedChanges(entry.warnings);
}

/** How many changes were skipped in all. */
export function skippedCount(groups: readonly SkippedGroup[]): number {
  return groups.reduce((sum, g) => sum + g.count, 0);
}

/** The list a group shows: at most `shown` items (all core listed when expanded), then "and N more". */
export function skippedList(g: SkippedGroup, shown: number = SKIPPED_SHOWN): { items: SkippedItem[]; more: number } {
  const items = g.items.slice(0, Math.max(0, shown));
  return { items, more: Math.max(0, g.count - items.length) };
}

// ---------------------------------------------------------------------------
// The preview's "remote folder listed empty" warning
// ---------------------------------------------------------------------------

export interface ListedEmptyFolder {
  /** Relative folder ('' for the remote root). */
  path: string;
  /** Local files under it that the sync would delete. */
  deletes: number;
}

/** Core's "Remote folder <path> was listed empty: N local file(s) under it will be DELETED" (or the root's); undefined otherwise. */
export function parseListedEmpty(message: string): ListedEmptyFolder | undefined {
  const folder = /^Remote folder (.+) was listed empty: (\d+) local file\(s\) under it will be DELETED$/s.exec(message);
  if (folder) return { path: folder[1]!, deletes: Number(folder[2]) };
  const root = /^The remote root was listed empty: (\d+) local file\(s\) will be DELETED$/.exec(message);
  return root ? { path: '', deletes: Number(root[1]) } : undefined;
}

export function isListedEmptyWarning(message: string): boolean {
  return parseListedEmpty(message) !== undefined;
}

/** The preview's callout at the top (instead of a line among the warnings): local files would be deleted. */
export interface ListedEmptyView {
  title: string;
  detail: string;
  folders: ListedEmptyFolder[];
  /** Local files that would be deleted under those folders. */
  deletes: number;
}

/** The callout of a plan whose source folder(s) the server listed empty; undefined when it has none. */
export function listedEmptyView(plan: Pick<SyncPlan, 'warnings'>): ListedEmptyView | undefined {
  const folders = plan.warnings.flatMap((w) => parseListedEmpty(w) ?? []);
  if (folders.length === 0) return undefined;
  const deletes = folders.reduce((sum, f) => sum + f.deletes, 0);
  const what = folders.length > 1 ? `${folders.length} folders` : folders[0]!.path || 'the whole site';
  return {
    title: `The server listed ${what} as empty: ${n(deletes, 'local file', 'local files')} would be deleted`,
    detail:
      'An empty listing is usually a server glitch (a timeout or a permission problem), not a folder that was emptied. Check the folder on the server and preview again, or turn off Delete extraneous files to keep your files.',
    folders,
    deletes,
  };
}
