/*
 * Sync safety outcomes (T81, shared/sync-safety.ts): the names a sync refused because this Mac's disk would
 * merge them (SYNC_NAME_COLLISION; T123: in full, with Keep the Newest of Each and Skip a Folder… in the sync sheet,
 * and a keep-newest preview's kept and left-out files), the file a backup could not read (SYNC_BACKUP_FAILED), the
 * changes a sync skipped because they were not what the preview showed, or left out as another spelling of a kept
 * name (Activity and Recent Syncs), and the preview's callout when the server listed a source folder as empty (local
 * files would be deleted).
 */
import type { NameCollisionGroup } from '@navette/core';
import { AlertOctagon, AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useState } from 'react';
import { ignoreErrorText, ignorePathProblem, topLevelIgnoreWarning } from '../../../shared/ignore-list';
import { collisionGroupView, keptCollisionsView, SAME_TIME_NOTE, SKIPPED_SHOWN, skippedList } from '../../../shared/sync-safety';
import type { ListedEmptyView, SkippedGroup, SkippedItem, SkipOption, UnusableSkipHint } from '../../../shared/sync-safety';
import type { SyncProblem } from '../../../shared/sync-view';
import { api } from '../lib/api';
import { count } from '../lib/format';
import { Button, cx } from './ui';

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

/** The note of a group whose names look the same (their accents are encoded two ways). */
const ENCODING_ONLY = 'same letters, accents encoded differently';

/**
 * SYNC_NAME_COLLISION: each group on its line, its folder dimmed and the names in bold ("Logo.png / logo.png"). A long
 * line wraps (T123): never cut, so the part that differs stays visible.
 */
export function NameCollisionList({ groups }: { groups: string[][] }) {
  const [all, setAll] = useState(false);
  const shown = all ? groups : groups.slice(0, COLLISIONS_SHOWN);
  return (
    <div className="rounded-[6px] bg-card/70 px-2.5 py-1.5 shadow-[var(--card-shadow)]" data-name-collisions={groups.length}>
      <div className="scroll-thin max-h-[180px] overflow-y-auto">
        {shown.map((g) => {
          const v = collisionGroupView(g);
          return (
            <div
              key={g.join('\0')}
              className="selectable py-[1px] font-mono text-[11.5px] leading-[17px] [overflow-wrap:anywhere]"
              title={g.join('\n')}
              data-collision
              {...(v.encodingOnly ? { 'data-encoding-only': '' } : {})}
            >
              {v.folder && <span className="text-fg-2">{v.folder}</span>}
              <span className="font-semibold text-fg">{v.text}</span>
              {v.encodingOnly && <span className="ml-1.5 font-sans text-[11px] text-fg-2">({ENCODING_ONLY})</span>}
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

/**
 * The sync sheet's ways out of SYNC_NAME_COLLISION (T123), under the list: Keep the Newest of Each (a pull of files
 * only: `onKeepNewest` previews again with collisions keep-newest) and Skip a Folder…, which lists the folders holding
 * groups of files and the colliding folders themselves (shared/sync-safety.ts skipOptions) and adds the chosen one to
 * the site's ignore list (`onSkipped`: the sheet previews again). Nothing on the server changes either way. The options
 * come from core's details (the error's or the plan's), never typed. `hint` (T127): the folders that can't be listed
 * (T129: why, each, and what to do instead).
 */
export function NameCollisionActions({
  siteId,
  options,
  resolvable,
  disabled,
  onKeepNewest,
  onSkipped,
  hint,
  className,
}: {
  siteId: string;
  options: readonly SkipOption[];
  /** Offer Keep the Newest of Each. */
  resolvable: boolean;
  disabled?: boolean;
  onKeepNewest?: () => void;
  onSkipped: () => void;
  /** T127: why some folders are not listed (shared/sync-safety.ts unusableSkipHint). */
  hint?: UnusableSkipHint | undefined;
  className?: string;
}) {
  const [choosing, setChoosing] = useState(false);
  if (!(resolvable && onKeepNewest) && options.length === 0 && !hint) return null;
  return (
    <div className={cx('mt-2', className)} data-collision-actions>
      <div className="flex flex-wrap items-center gap-2">
        {resolvable && onKeepNewest && (
          <Button
            size="sm"
            disabled={disabled}
            onClick={onKeepNewest}
            title="Preview again: the newest file of each set is pulled (same time: the first by name), the others are left out and listed. Nothing on the server changes."
            data-keep-newest
          >
            Keep the Newest of Each
          </Button>
        )}
        {options.length > 0 && (
          <Button
            size="sm"
            disabled={disabled}
            aria-expanded={choosing}
            onClick={() => setChoosing(!choosing)}
            title="Choose a folder that every pull and push of this site leaves out"
            data-skip-folder
          >
            Skip a Folder…
          </Button>
        )}
      </div>
      {hint && (
        // T129: one block per folder. T130: each suggested .navette-ignore line is its own selectable monospace
        // element (whitespace-pre-wrap), not folded into the sentence, so a run of spaces or a trailing escaped
        // space stays exactly as typed and can be copied.
        <div className="mt-1.5 text-[11.5px] leading-snug text-fg-2" data-skip-folder-hint>
          {hint.map((block, i) => (
            <div key={i} className={cx('break-words', i > 0 && 'mt-1')}>
              {block.text}
              {block.lines?.map((line, j) => (
                <Fragment key={j}>
                  {'\n'}
                  <code
                    className="selectable mt-0.5 block whitespace-pre-wrap break-all font-mono text-[11px] text-fg"
                    data-skip-folder-hint-line
                  >
                    {line}
                  </code>
                </Fragment>
              ))}
            </div>
          ))}
        </div>
      )}
      {choosing && options.length > 0 && (
        <SkipFolderChooser
          siteId={siteId}
          options={options}
          disabled={disabled}
          onCancel={() => setChoosing(false)}
          onSkipped={() => {
            setChoosing(false);
            onSkipped();
          }}
        />
      )}
    </div>
  );
}

/**
 * Skip a Folder…: one of the options, then "Always Skip This Folder for This Site". The pick is kept by its label (T127):
 * the options are rebuilt on every render of the sheet, so the radio stays checked, and a pick the current options no
 * longer hold saves nothing. A set at the top of the site folder (`topLevel`) says what it costs and needs a confirmation.
 */
function SkipFolderChooser({
  siteId,
  options,
  disabled,
  onCancel,
  onSkipped,
}: {
  siteId: string;
  options: readonly SkipOption[];
  disabled?: boolean | undefined;
  onCancel: () => void;
  onSkipped: () => void;
}) {
  const [pickedLabel, setPickedLabel] = useState<string>();
  /** The top-level pick whose cost the user confirmed (by label). */
  const [confirmedTop, setConfirmedTop] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const picked = options.find((o) => o.label === pickedLabel);
  const topConfirmed = !!picked?.topLevel && confirmedTop === picked.label;
  const ready = !!picked && (!picked.topLevel || topConfirmed);
  const pick = (label: string) => {
    setPickedLabel(label);
    setError(undefined);
  };
  const save = async () => {
    if (!picked || !ready || saving) return;
    // Never sent when core would refuse it (skipOptions lists none such): said in plain words, nothing written.
    const problem = picked.rules.map((r) => ignorePathProblem(r)).find(Boolean);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(undefined);
    let added = 0;
    let current = '';
    try {
      // Relative paths only: main checks each is inside the site (and that a top-level one was confirmed), core writes the line.
      for (const rule of picked.rules) {
        current = rule;
        await api.sync.ignoreAdd(siteId, rule, picked.topLevel ? { topLevel: true } : undefined);
        added += 1;
      }
    } catch (err) {
      setError(ignoreErrorText(err, current));
      setSaving(false);
      // Part of a colliding folder's names were added: the list changed, so the sheet previews again.
      if (added > 0) onSkipped();
      return;
    }
    setSaving(false);
    onSkipped();
  };
  return (
    <div className="mt-2 rounded-[6px] bg-card/70 px-2.5 py-2 shadow-[var(--card-shadow)]" data-skip-folder-chooser>
      <div className="text-[12px] font-semibold text-fg">Skip a folder for this site</div>
      <div className="mt-0.5 text-[11.5px] leading-snug text-fg-2">
        Navette adds it to this site’s ignore list (.navette-ignore in the site folder): every pull and push leaves it out until you remove it. Nothing on the
        server changes.
      </div>
      <div role="radiogroup" aria-label="Folder to skip" className="scroll-thin mt-1.5 max-h-[168px] overflow-y-auto">
        {options.map((o) => (
          <label key={o.label} className="flex cursor-default items-start gap-2 rounded-[5px] px-1 py-[3px] hover:bg-fill" data-skip-folder-option={o.label}>
            <input
              type="radio"
              name={`skip-folder-${siteId}`}
              checked={o.label === pickedLabel}
              disabled={disabled || saving}
              onChange={() => pick(o.label)}
              className="mt-[2px] size-3.5 shrink-0 accent-[var(--accent)]"
            />
            <span className="selectable min-w-0 flex-1 font-mono text-[11.5px] leading-[17px] text-fg [overflow-wrap:anywhere]">{o.label}</span>
            <span className="shrink-0 text-[11px] leading-[17px] text-fg-2">{o.note}</span>
          </label>
        ))}
      </div>
      {picked?.topLevel && (
        // T127: a colliding folder at the top of the site (WP-Content / wp-content): every later pull and push would leave all of it out.
        <div className="mt-1.5 rounded-[6px] bg-yellow-soft px-2.5 py-1.5 text-[11.5px] leading-snug" data-skip-folder-top-level>
          <div className="flex items-start gap-1.5 text-fg">
            <AlertTriangle className="mt-px size-3.5 shrink-0 text-yellow" strokeWidth={2.2} />
            <span>{topLevelIgnoreWarning(picked.label, true)}</span>
          </div>
          <label className="mt-1 flex cursor-default items-center gap-1.5 pl-5 text-fg">
            <input
              type="checkbox"
              checked={topConfirmed}
              disabled={disabled || saving}
              onChange={(ev) => setConfirmedTop(ev.target.checked ? picked.label : undefined)}
              className="size-3.5 shrink-0 accent-[var(--accent)]"
            />
            Leave it out of every pull and push anyway
          </label>
        </div>
      )}
      {error && (
        <div className="selectable mt-1 text-[11.5px] break-words text-red" role="alert" data-skip-folder-error>
          {error}
        </div>
      )}
      <div className="mt-2 flex items-center justify-end gap-2">
        <Button size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!ready || disabled} loading={saving} onClick={() => void save()} data-skip-folder-save>
          Always Skip This Folder for This Site
        </Button>
      </div>
    </div>
  );
}

/** Groups a keep-newest preview lists before "Show all". */
const KEPT_SHOWN = 6;

/**
 * A keep-newest preview's groups (T123): per set, its folder, the file kept and the ones left out, in full (long names
 * wrap, never cut). A set whose names look the same says its accents are encoded differently; one whose files have the
 * same time says the first by name was kept (T127; T129: the group's `tie`, engine T128, else `sameTime`: core's tie
 * lines for a plan without it, keptSameTimeFallback).
 */
export function KeptCollisionList({ groups, sameTime }: { groups: readonly NameCollisionGroup[]; sameTime?: ReadonlySet<string> }) {
  const views = keptCollisionsView(groups, sameTime);
  const [all, setAll] = useState(false);
  const shown = all ? views : views.slice(0, KEPT_SHOWN);
  return (
    <div className="py-1" data-kept-collisions={views.length}>
      {shown.map((v) => (
        <div key={v.paths.join('\0')} className="border-t border-sep px-3.5 py-1.5 first:border-t-0" data-collision-group>
          {v.folder && <div className="selectable mb-0.5 font-mono text-[11px] leading-[16px] text-fg-2 [overflow-wrap:anywhere]">{v.folder}</div>}
          <KeptRow label="Kept" name={v.kept} kept />
          {v.leftOut.map((name) => (
            <KeptRow key={name} label="Left out" name={name} />
          ))}
          {v.encodingOnly && <div className="mt-0.5 pl-[62px] text-[11px] text-fg-2">Same letters: only the accents are encoded differently.</div>}
          {v.sameTime && (
            <div className="mt-0.5 pl-[62px] text-[11px] text-fg-2" data-collision-same-time>
              {SAME_TIME_NOTE}
            </div>
          )}
        </div>
      ))}
      {views.length > shown.length && (
        <button type="button" className="mx-3.5 h-[22px] text-[12px] text-accent hover:underline" onClick={() => setAll(true)}>
          Show all {count(views.length)}
        </button>
      )}
    </div>
  );
}

function KeptRow({ label, name, kept }: { label: string; name: string; kept?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-2" {...(kept ? { 'data-collision-kept': name } : { 'data-collision-left-out': name })}>
      <span className={cx('w-[54px] shrink-0 text-[11px] leading-[17px] font-medium', kept ? 'text-green' : 'text-fg-2')}>{label}</span>
      <span className={cx('selectable min-w-0 flex-1 font-mono text-[11.5px] leading-[17px] [overflow-wrap:anywhere]', kept ? 'font-semibold text-fg' : 'text-fg-2')}>{name}</span>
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
  if (item.kept !== undefined) return <LeftOutRow item={item as SkippedItem & { kept: string }} />;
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
 * A file a keep-newest pull left out (T123): its path in full (it wraps, so the name that differs stays visible), then
 * the file kept in its place (its name when in the same folder).
 */
function LeftOutRow({ item }: { item: SkippedItem & { kept: string } }) {
  const cut = item.path.lastIndexOf('/') + 1;
  const folder = item.path.slice(0, cut);
  const kept = folder && item.kept.startsWith(folder) ? item.kept.slice(folder.length) : item.kept;
  return (
    <div className="flex min-w-0 items-start gap-2 py-[2px]" data-skipped-left-out>
      <span className="w-[52px] shrink-0 text-[11px] leading-[17px] font-medium text-fg-2">Left out</span>
      <span className="min-w-0 flex-1">
        <span className="selectable block font-mono text-[11.5px] leading-[17px] [overflow-wrap:anywhere]" title={item.path} data-skipped-path>
          {folder && <span className="text-fg-2">{folder}</span>}
          <span className="text-fg">{item.path.slice(cut)}</span>
        </span>
        <span className="block text-[11px] leading-[15px] text-fg-2" data-skipped-kept={item.kept}>
          Kept instead: <span className="selectable font-mono text-fg [overflow-wrap:anywhere]">{kept}</span>
        </span>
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
