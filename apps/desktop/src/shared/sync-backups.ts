/*
 * T141: the backups a Navette pull or push made before writing anything, as Recent Syncs and Activity show them
 * (pure: shared by the renderer and the tests). A file or folder in Navette's backups folder gets Reveal in Finder
 * (main finds it by history entry id and index, never by a path from here) unless it was deleted since; a DDEV snapshot
 * shows its name and a WP Engine backup point its id, as text, each with core's description.
 */
import { isSyncResult } from './sync-view.js';
import type { JobSnapshot, SyncBackupItem, SyncHistoryItem } from './types.js';

export const BACKUP_REVEAL_LABEL = 'Reveal in Finder';
export const BACKUP_MISSING_LABEL = 'Missing';
/** Hover text of a missing backup. */
export const BACKUP_MISSING_HINT = 'No longer in Navette’s backups folder: it was moved or deleted.';

export type BackupIcon = 'database' | 'archive' | 'folder' | 'cloud';

export interface BackupRowView {
  /** Its index in the entry's backups (what Reveal sends). */
  index: number;
  kind: string;
  icon: BackupIcon;
  /** Core's description ("Local database before the pull"). */
  title: string;
  /** What names it: the file or folder's name, the snapshot's name, the backup point's id ("ID 48213977"). */
  detail?: string;
  /** Hover text of the detail: the full path, or how to use the name. */
  hint?: string;
  /** `reveal`: Reveal in Finder; `missing`: deleted since (no Reveal); `none`: text only. */
  action: 'reveal' | 'missing' | 'none';
}

const ICONS: Record<string, BackupIcon> = {
  'local-db-snapshot': 'database',
  'remote-db': 'database',
  'local-files': 'archive',
  'remote-files': 'folder',
  'wpe-backup-point': 'cloud',
};

/** The last part of a path (a folder's trailing slash left out). */
function baseName(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

function rowOf(b: SyncBackupItem, index: number): BackupRowView {
  const icon = ICONS[b.kind] ?? (b.path !== undefined ? 'archive' : 'database');
  const base = { index, kind: b.kind, icon, title: b.description };
  if (b.path !== undefined) {
    const action = b.state === 'missing' ? 'missing' : b.state === 'elsewhere' ? 'none' : 'reveal';
    return { ...base, detail: baseName(b.path), hint: b.path, action };
  }
  if (b.kind === 'wpe-backup-point' && b.name !== undefined) {
    return { ...base, detail: `ID ${b.name}`, hint: 'Restore it from the WP Engine User Portal › Backup points', action: 'none' };
  }
  if (b.kind === 'local-db-snapshot' && b.name !== undefined) {
    return { ...base, detail: b.name, hint: `DDEV snapshot: ddev snapshot restore ${b.name}`, action: 'none' };
  }
  return { ...base, ...(b.name !== undefined ? { detail: b.name } : {}), action: 'none' };
}

/** One row per backup, in the entry's order. */
export function backupRows(items: readonly SyncBackupItem[]): BackupRowView[] {
  return items.map(rowOf);
}

/** "1 backup", "3 backups". */
export function backupsCount(n: number): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'backup' : 'backups'}`;
}

/** T168: the button of a finished pull or push's toast that opens Activity on it (its backups listed). */
export const SHOW_BACKUPS_LABEL = 'Show Backups';

/** T168: what a finished pull or push's toast says of its backups: "1 backup kept", "3 backups kept". */
export function backupsKept(n: number): string {
  return `${backupsCount(n)} kept`;
}

/**
 * The backups a finished pull or push made, for Activity: its history row's (found by job id, with each file's state;
 * a failed sync keeps those it made), else its result's (just made: not checked yet, Reveal offered and checked by
 * main). Undefined for other jobs, an unfinished one, or a sync that backed up nothing.
 */
export function jobBackups(job: JobSnapshot, history: readonly SyncHistoryItem[] | undefined): { historyId: string; items: SyncBackupItem[] } | undefined {
  if (job.kind !== 'sync.pull' && job.kind !== 'sync.push') return undefined;
  if (job.status === 'queued' || job.status === 'running') return undefined;
  const row = history?.find((h) => h.source === 'navette' && h.jobId === job.id);
  if (row?.backups?.length) return { historyId: row.id, items: row.backups };
  if (job.status !== 'succeeded' || !isSyncResult(job.result) || job.result.backups.length === 0) return undefined;
  const items = job.result.backups.map((b) => ({
    kind: b.kind,
    description: b.description,
    ...(b.path !== undefined ? { path: b.path } : {}),
    ...(b.name !== undefined ? { name: b.name } : {}),
  }));
  return { historyId: job.result.historyId, items };
}
