/*
 * Sync safety outcomes (T81, shared/sync-safety.ts): the names a sync refused because this Mac's disk would
 * merge them (SYNC_NAME_COLLISION), the file a backup could not read (SYNC_BACKUP_FAILED), the changes a sync
 * skipped because they were not what the preview showed (Activity and Recent Syncs), and the preview's callout
 * when the server listed a source folder as empty (local files would be deleted).
 */
import { AlertOctagon, AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { collisionGroupView, SKIPPED_SHOWN, skippedList } from '../../../shared/sync-safety';
import type { ListedEmptyView, SkippedGroup, SkippedItem } from '../../../shared/sync-safety';
import type { SyncProblem } from '../../../shared/sync-view';
import { count } from '../lib/format';
import { cx } from './ui';

/** Groups of colliding names shown before "and N more". */
const COLLISIONS_SHOWN = 6;

/** A sync problem has more to show under its fix: the colliding names, or the file that couldn't be backed up. */
export function hasProblemDetails(problem: SyncProblem | undefined): boolean {
  return !!problem?.collisions?.length || !!problem?.file;
}

/** What a sync problem shows under its fix (ProblemBox children); nothing for other problems. */
export function SyncProblemDetails({ problem }: { problem: SyncProblem }) {
  if (problem.collisions?.length) return <NameCollisionList groups={problem.collisions} />;
  if (problem.file) {
    return (
      <div className="selectable rounded-[6px] bg-card/70 px-2.5 py-1.5 font-mono text-[11.5px] break-all text-fg shadow-[var(--card-shadow)]" data-backup-failed-file>
        {problem.file}
      </div>
    );
  }
  return null;
}

/** SYNC_NAME_COLLISION: each group on its line, its folder dimmed and the names in bold ("Logo.png / logo.png"). */
export function NameCollisionList({ groups }: { groups: string[][] }) {
  const [all, setAll] = useState(false);
  const shown = all ? groups : groups.slice(0, COLLISIONS_SHOWN);
  return (
    <div className="rounded-[6px] bg-card/70 px-2.5 py-1.5 shadow-[var(--card-shadow)]" data-name-collisions={groups.length}>
      <div className="scroll-thin max-h-[180px] overflow-y-auto">
        {shown.map((g) => {
          const v = collisionGroupView(g);
          return (
            <div key={g.join('\0')} className="selectable truncate py-[1px] font-mono text-[11.5px] leading-[18px]" title={g.join('\n')} data-collision>
              {v.folder && <span className="text-fg-2">{v.folder}</span>}
              <span className="font-semibold text-fg">{v.text}</span>
            </div>
          );
        })}
      </div>
      {groups.length > shown.length && (
        <button type="button" className="mt-0.5 text-[12px] text-accent hover:underline" onClick={() => setAll(true)}>
          and {count(groups.length - shown.length)} more
        </button>
      )}
    </div>
  );
}

const ACTION_LABEL = {
  add: { label: 'New', cls: 'text-green' },
  update: { label: 'Changed', cls: 'text-accent' },
  delete: { label: 'Deleted', cls: 'text-red' },
} as const;

/**
 * The changes a finished sync skipped, one expandable group per reason ("3 changes skipped (not in the
 * preview)"): `box` in Activity (a yellow box per group), `inline` under a Recent Syncs row.
 */
export function SkippedChanges({ groups, variant = 'box', className }: { groups: SkippedGroup[]; variant?: 'box' | 'inline'; className?: string }) {
  if (groups.length === 0) return null;
  return (
    <div className={cx(variant === 'box' ? 'space-y-1.5' : 'space-y-0.5', className)} data-skipped-changes>
      {groups.map((g) => (
        <SkippedGroupRow key={g.reason} group={g} variant={variant} />
      ))}
    </div>
  );
}

function SkippedGroupRow({ group, variant }: { group: SkippedGroup; variant: 'box' | 'inline' }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const list = skippedList(group, all ? group.items.length : SKIPPED_SHOWN);
  const box = variant === 'box';
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className={cx(box ? 'rounded-[8px] bg-yellow-soft px-3 py-2 text-[12.5px] leading-snug' : 'text-[11.5px]')} data-skipped-group={group.reason}>
      <button
        type="button"
        className={cx('flex w-full min-w-0 items-center gap-1.5 text-left', box ? 'text-fg' : 'text-fg-2 hover:text-fg')}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Chevron className={cx('shrink-0 text-fg-3', box ? 'size-3.5' : 'size-3')} strokeWidth={2.2} />
        <AlertTriangle className={cx('shrink-0 text-yellow', box ? 'size-3.5' : 'size-3')} strokeWidth={2.2} />
        <span className={cx('min-w-0 truncate', box && 'font-semibold')}>{group.title}</span>
      </button>
      {open && (
        <div className={cx(box ? 'mt-1 pl-[42px]' : 'mt-0.5 pb-1 pl-[34px]')} data-skipped-list>
          {group.hint && <div className={cx('mb-1 text-fg-2', box ? 'text-[12px]' : 'text-[11.5px]')}>{group.hint}</div>}
          <div className={cx('scroll-thin overflow-y-auto', box ? 'max-h-[164px]' : 'max-h-[200px]')}>
            {list.items.map((item, i) => (
              <SkippedRow key={`${i}:${item.path}`} item={item} />
            ))}
          </div>
          {list.more > 0 &&
            (group.items.length > list.items.length ? (
              <button type="button" className="h-[20px] text-[12px] text-accent hover:underline" onClick={() => setAll(true)} data-skipped-more={list.more}>
                and {count(list.more)} more
              </button>
            ) : (
              <div className="h-[20px] text-[11.5px] leading-[20px] text-fg-2" data-skipped-more={list.more}>
                and {count(list.more)} more (listed in the log)
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/** One skipped change: what it would have done, then its path (in a narrow column the folder gives way, never the name). */
function SkippedRow({ item }: { item: SkippedItem }) {
  const meta = ACTION_LABEL[item.action ?? 'add'];
  const cut = item.path.replace(/\/+$/, '').lastIndexOf('/') + 1;
  return (
    <div className="flex h-[20px] min-w-0 items-center gap-2">
      <span className={cx('w-[52px] shrink-0 text-[11px] font-medium', meta.cls)}>{meta.label}</span>
      <span className="selectable flex min-w-0 flex-1 font-mono text-[11.5px]" title={item.path} data-skipped-path>
        {cut > 0 && <span className="min-w-0 truncate text-fg-2">{item.path.slice(0, cut)}</span>}
        <span className="max-w-full shrink-0 truncate text-fg">{item.path.slice(cut)}</span>
      </span>
    </div>
  );
}

/**
 * The preview's callout when the server listed a source folder as empty (core's "Remote folder … was listed
 * empty: N local file(s) … will be DELETED"): at the top, in red, never a line among the warnings.
 */
export function ListedEmptyCallout({ view, className }: { view: ListedEmptyView; className?: string }) {
  return (
    <div
      className={cx('rounded-[8px] border border-red-dot/45 bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)}
      role="alert"
      data-listed-empty={view.deletes}
    >
      <div className="flex items-start gap-2.5">
        <AlertOctagon className="mt-px size-4 shrink-0 text-red" strokeWidth={2.2} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-fg">{view.title}</div>
          {view.folders.length > 1 && (
            <div className="mt-1 space-y-[1px]">
              {view.folders.map((f) => (
                <div key={f.path} className="flex min-w-0 items-center gap-2 font-mono text-[11.5px]">
                  <span className="selectable min-w-0 truncate text-fg" title={f.path}>
                    {f.path || '(the whole site)'}
                  </span>
                  <span className="shrink-0 font-sans text-[11px] text-fg-2">{count(f.deletes)} to delete</span>
                </div>
              ))}
            </div>
          )}
          <div className="mt-1 text-fg">{view.detail}</div>
        </div>
      </div>
    </div>
  );
}
