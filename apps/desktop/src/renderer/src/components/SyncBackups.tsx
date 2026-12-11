/*
 * T141: the backups a Navette pull or push made before writing anything (shared/sync-backups.ts). Recent Syncs shows a
 * row's backups on demand (two lines each: the narrow column), Activity those of a finished sync (one line each). A file
 * or folder still in Navette's backups folder has Reveal in Finder, by history entry id and index (main finds the path
 * and checks it); one deleted since says Missing; a DDEV snapshot shows its name and a WP Engine backup point its id.
 */
import { Archive, Cloud, Database, Folder, ShieldCheck } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { BACKUP_MISSING_HINT, BACKUP_MISSING_LABEL, BACKUP_REVEAL_LABEL, backupRows, backupsCount } from '../../../shared/sync-backups';
import type { BackupIcon, BackupRowView } from '../../../shared/sync-backups';
import type { SyncBackupItem, SyncDirection } from '../../../shared/types';
import { revealBackup } from '../lib/actions';
import { tildify } from '../lib/format';
import { Badge, cx } from './ui';

const ICONS: Record<BackupIcon, LucideIcon> = { database: Database, archive: Archive, folder: Folder, cloud: Cloud };

interface ListProps {
  siteId: string;
  /** The history entry the backups belong to (what Reveal sends, with the index). */
  historyId: string;
  items: readonly SyncBackupItem[];
  /** `stacked`: name under the description (Recent Syncs' narrow column); `line`: one line each (Activity). */
  layout?: 'stacked' | 'line';
  className?: string;
}

export function BackupList({ siteId, historyId, items, layout = 'stacked', className }: ListProps) {
  return (
    <div className={cx('min-w-0', layout === 'stacked' ? 'space-y-1' : 'space-y-0.5', className)} data-backup-list={historyId}>
      {backupRows(items).map((row) => (
        <BackupRow key={row.index} row={row} layout={layout} onReveal={() => void revealBackup(siteId, historyId, row.index)} />
      ))}
    </div>
  );
}

function BackupRow({ row, layout, onReveal }: { row: BackupRowView; layout: 'stacked' | 'line'; onReveal: () => void }) {
  const Icon = ICONS[row.icon];
  const state = row.action === 'reveal' ? 'present' : row.action === 'missing' ? 'missing' : 'text';
  const detail = row.detail && (
    <span className={cx('selectable font-mono text-[11px]', row.action === 'missing' ? 'text-fg-3 line-through decoration-fg-3/60' : 'text-fg-2')} title={row.hint && row.action !== 'none' ? tildify(row.hint) : row.hint}>
      {row.detail}
    </span>
  );
  const action =
    row.action === 'reveal' ? (
      <button type="button" className="shrink-0 text-[11.5px] text-accent hover:underline" onClick={onReveal} title={row.hint ? tildify(row.hint) : undefined} data-backup-reveal={row.index}>
        {BACKUP_REVEAL_LABEL}
      </button>
    ) : row.action === 'missing' ? (
      <span className="shrink-0" title={BACKUP_MISSING_HINT}>
        <Badge>{BACKUP_MISSING_LABEL}</Badge>
      </span>
    ) : null;
  if (layout === 'line') {
    return (
      <div className="flex h-[22px] min-w-0 items-center gap-2" data-backup-index={row.index} data-backup={row.kind} data-backup-state={state}>
        <Icon className="size-3.5 shrink-0 text-fg-3" strokeWidth={2} />
        <span className="min-w-0 flex-1 truncate">
          <span className="text-fg">{row.title}</span>
          {detail && <span className="text-fg-3"> · </span>}
          {detail}
        </span>
        {action}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 items-start gap-2" data-backup-index={row.index} data-backup={row.kind} data-backup-state={state}>
      <Icon className="mt-[2px] size-3 shrink-0 text-fg-3" strokeWidth={2.2} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-fg-2" title={row.title}>
            {row.title}
          </span>
          {action}
        </div>
        {detail && <div className="truncate leading-[16px]">{detail}</div>}
      </div>
    </div>
  );
}

/** Activity: the backups a finished pull or push made (failed ones keep those they made). */
export function SyncBackupsBox({ direction, className, ...list }: Omit<ListProps, 'layout'> & { direction: SyncDirection | undefined }) {
  return (
    <div className={cx('rounded-[8px] bg-green-soft px-3 py-2 text-[12.5px] leading-snug', className)} data-sync-backups>
      <div className="flex min-w-0 items-center gap-1.5 font-semibold">
        <ShieldCheck className="size-3.5 shrink-0 text-green" strokeWidth={2.2} />
        <span className="truncate">
          {backupsCount(list.items.length)} made before the {direction ?? 'sync'}
        </span>
      </div>
      <BackupList {...list} layout="line" className="mt-1 pl-5" />
    </div>
  );
}
