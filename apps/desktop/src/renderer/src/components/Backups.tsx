/*
 * A site's backups (T142): the site page's card (how many, their total size, "Backups…") and the Backups sheet. The
 * sheet lists core's inventory (CONTRACTS.md#backups-inventory, read in main: the snapshots listed without starting the
 * site) newest first: date, the kind in plain words, the environment and direction, size and state, what is not normal
 * as text (shared/backups-list.ts). A file or folder that is there has Reveal in Finder, by its id; Show Backups Folder
 * shows the site's folder in Navette's backups. Each row's actions cell has room for Restore and Delete (T143, T144).
 * The list is read again when the sheet opens and after a job that makes or changes backups ends (lib/actions.ts).
 */
import { AlertTriangle, Archive, Database, Folder, FolderOpen, Info, RotateCw } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import {
  BACKUPS_BUTTON_LABEL,
  backupListRows,
  backupsSummary,
  inventoryNotes,
  SHOW_BACKUPS_FOLDER_LABEL,
  snapshotsNote,
} from '../../../shared/backups-list';
import type { BackupFlag, BackupListRow } from '../../../shared/backups-list';
import { BACKUP_REVEAL_LABEL } from '../../../shared/sync-backups';
import type { BackupIcon } from '../../../shared/sync-backups';
import type { Site } from '../../../shared/types';
import { loadBackups, openBackups, revealBackupItem, showBackupsFolder } from '../lib/actions';
import { bytes, plural, relativeTime, tildify } from '../lib/format';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { setState, useStore } from '../lib/store';
import type { BackupsState } from '../lib/store';
import { Badge, Button, CloseButton, cx, Group, Sheet, SheetFooter, Spinner } from './ui';
import type { Tone } from './ui';

const ICONS: Record<BackupIcon, LucideIcon> = { database: Database, archive: Archive, folder: Folder, cloud: Archive };

const FLAG_TONES: Record<BackupFlag, Tone> = { yours: 'accent', 'name-only': 'orange', missing: 'neutral', removed: 'neutral', unknown: 'yellow' };

type Phase = 'loading' | 'error' | 'empty' | 'ready';

/** What the card and the sheet show: a list read before stays on screen while it is read again. */
function phaseOf(state: BackupsState | undefined): Phase {
  if (!state?.value) return state?.error ? 'error' : 'loading';
  return state.value.items.length ? 'ready' : 'empty';
}

/** `Dec 9, 2026, 2:04 PM`. */
function backupDate(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The site page's Backups card: how many, the newest, how many are gone, the total size beside "Backups…". */
export function BackupsCard({ site }: { site: Site }) {
  const state = useStore((s) => s.backups[site.id]);
  useEffect(() => {
    void loadBackups(site.id);
  }, [site.id]);
  const phase = phaseOf(state);
  const summary = state?.value ? backupsSummary(state.value) : undefined;
  const detail =
    phase === 'loading'
      ? 'Reading the backups…'
      : phase === 'error'
        ? `Could not list them: ${state?.error ?? ''}`
        : phase === 'empty'
          ? 'Navette keeps one before each pull and push: what it replaces, on this Mac or on the server.'
          : [plural(summary!.count, 'backup'), summary!.newestAt ? `newest ${relativeTime(summary!.newestAt)}` : undefined, summary!.missing ? `${summary!.missing} missing` : undefined]
              .filter(Boolean)
              .join(' · ');
  return (
    <div className="mt-2" data-backups-card={phase} {...(summary ? { 'data-backups-count': summary.count } : {})}>
      <Group className="flex items-center gap-3 px-3 py-2.5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
          {phase === 'loading' ? <Spinner className="size-[18px] text-accent" /> : <Archive className="size-[18px]" strokeWidth={1.8} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className={cx('truncate text-[13px] font-semibold', phase === 'empty' && 'text-fg-2')}>{phase === 'empty' ? 'No backups yet' : 'Backups'}</div>
          <div className="truncate text-[11.5px] text-fg-2" title={detail}>
            {detail}
          </div>
        </div>
        {summary && summary.count > 0 && (
          <span className="shrink-0 text-[12px] text-fg-2 tabular-nums" title="Their total size on this Mac" data-backups-total>
            {bytes(summary.totalBytes)}
          </span>
        )}
        <Button onClick={() => openBackups(site.id)} title="List this site’s backups: when, what, which environment, size">
          {BACKUPS_BUTTON_LABEL}
        </Button>
      </Group>
    </div>
  );
}

/** The Backups sheet: read again as it opens; read-only (a click outside closes it). */
export function BackupsSheet({ siteId }: { siteId: string }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const close = () => setState({ sheet: undefined });
  useEffect(() => {
    void loadBackups(siteId);
  }, [siteId]);
  if (!site) return null;
  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.backups} width={840} label={`Backups · ${site.name}`}>
      <BackupsPanel siteId={siteId} onDone={close} />
    </Sheet>
  );
}

/** The sheet's content: header, list (or its loading, empty or failed state), footer. */
export function BackupsPanel({ siteId, onDone }: { siteId: string; onDone: () => void }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const state = useStore((s) => s.backups[siteId]);
  const environments = site?.environments;
  const envNames = useMemo(() => Object.fromEntries((environments ?? []).map((e) => [e.id, e.name])), [environments]);
  const inv = state?.value;
  const rows = useMemo(() => (inv ? backupListRows(inv, envNames) : []), [inv, envNames]);
  if (!site) return null;
  const phase = phaseOf(state);
  const summary = inv ? backupsSummary(inv) : undefined;
  const note = inv ? snapshotsNote(inv) : undefined;
  const notes = inv ? inventoryNotes(inv) : [];
  const sub = summary ? (summary.count ? `${plural(summary.count, 'backup')} · ${bytes(summary.totalBytes)}` : 'No backups yet') : phase === 'error' ? 'Could not list the backups' : 'Reading…';

  return (
    <>
      <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 pt-4 pb-4">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
          <Archive className="size-[18px]" strokeWidth={1.9} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] leading-tight font-semibold">Backups</div>
          <div className="truncate text-[12.5px] text-fg-2">
            {site.name} · {sub}
          </div>
        </div>
        {state?.loading && inv && <Spinner className="size-3.5" />}
        <Button icon={FolderOpen} onClick={() => void showBackupsFolder(siteId)} title="Show this site’s folder in Navette’s backups, in Finder" data-backups-folder>
          {SHOW_BACKUPS_FOLDER_LABEL}
        </Button>
        <CloseButton onClick={onDone} />
      </div>

      <div className="scroll-thin min-h-[200px] flex-1 overflow-auto" data-backups-list={phase}>
        {phase === 'loading' ? (
          <div className="flex items-center gap-2.5 px-5 py-6 text-[13px] text-fg-2">
            <Spinner className="size-4" />
            Reading the backups…
          </div>
        ) : phase === 'error' ? (
          <div className="flex flex-col items-center gap-2 px-8 py-10 text-center">
            <AlertTriangle className="size-6 text-orange" strokeWidth={1.7} />
            <div className="text-[13px] font-medium">Could not list the backups</div>
            <div className="selectable max-w-[460px] text-[12.5px] break-words text-fg-2">{state?.error}</div>
            <Button className="mt-2" icon={RotateCw} onClick={() => void loadBackups(siteId)}>
              Try Again
            </Button>
          </div>
        ) : (
          <div className="px-5 pt-3 pb-4">
            {note && (
              <div className="mb-3 flex items-start gap-2 rounded-[8px] bg-yellow-soft px-3 py-2 text-[12.5px] leading-snug" data-snapshots-note>
                <Info className="mt-px size-3.5 shrink-0 text-yellow" strokeWidth={2.2} />
                <span>{note}</span>
              </div>
            )}
            {phase === 'empty' ? (
              <div className="flex flex-col items-center gap-2 px-8 py-8 text-center">
                <Archive className="size-6 text-fg-3" strokeWidth={1.7} />
                <div className="text-[13px] font-medium">No backups yet</div>
                <div className="max-w-[460px] text-[12.5px] text-fg-2">
                  Before each pull, Navette keeps a snapshot of {site.name}’s local database and an archive of the local files it replaces. Before each
                  push, a copy of the server’s database and of the files it replaces. They are listed here.
                </div>
              </div>
            ) : (
              <Group>
                <div className="grid grid-cols-[18px_minmax(0,1fr)_156px_68px_148px] items-center gap-x-3 border-b border-sep bg-group/60 px-3.5 py-1 text-[11px] font-medium text-fg-3">
                  <span />
                  <span>Backup</span>
                  <span>Date</span>
                  <span className="text-right">Size</span>
                  <span />
                </div>
                {rows.map((row) => (
                  <BackupItemRow key={row.id} row={row} siteId={siteId} />
                ))}
              </Group>
            )}
            {notes.length > 0 && (
              <ul className="mt-3 space-y-0.5 text-[11.5px] text-fg-3" data-backups-notes>
                {notes.map((n) => (
                  <li key={n} className="selectable">
                    {n}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <SheetFooter left={summary && summary.count > 0 ? <span data-backups-total>{bytes(summary.totalBytes)} on this Mac</span> : undefined}>
        <Button variant="primary" onClick={onDone} data-autofocus>
          Done
        </Button>
      </SheetFooter>
    </>
  );
}

function BackupItemRow({ row, siteId }: { row: BackupListRow; siteId: string }) {
  const Icon = ICONS[row.icon];
  const gone = row.state === 'missing' || row.state === 'removed';
  return (
    <div
      className="grid min-h-[46px] grid-cols-[18px_minmax(0,1fr)_156px_68px_148px] items-center gap-x-3 border-b border-sep px-3.5 py-1.5 last:border-b-0"
      data-backup-row={row.id}
      data-backup-kind={row.kind}
      data-backup-state={row.state}
    >
      <Icon className={cx('size-4', gone ? 'text-fg-3' : 'text-fg-2')} strokeWidth={1.8} />
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cx('truncate text-[13px] font-medium', gone && 'text-fg-2')}>{row.title}</span>
          {row.flags.map((f) => (
            <span key={f.flag} title={f.hint} className="inline-flex shrink-0" data-backup-flag={f.flag}>
              <Badge tone={FLAG_TONES[f.flag]}>{f.label}</Badge>
            </span>
          ))}
        </div>
        <div className="flex min-w-0 items-center gap-1 text-[11.5px] text-fg-2">
          <span className="shrink-0" title={row.contextHint}>
            {row.context}
          </span>
          {row.name && (
            <>
              <span className="shrink-0 text-fg-3">·</span>
              <span
                className={cx('selectable truncate font-mono text-[11px]', gone ? 'text-fg-3 line-through decoration-fg-3/60' : 'text-fg-3')}
                title={row.nameHint ? tildify(row.nameHint) : undefined}
              >
                {row.name}
              </span>
            </>
          )}
        </div>
      </div>
      <span className="truncate text-[12px] text-fg-2" title={relativeTime(row.at)}>
        {backupDate(row.at)}
      </span>
      <span className={cx('text-right text-[12px] tabular-nums', row.sizeBytes !== undefined ? 'text-fg-2' : 'text-fg-3')}>
        {row.sizeBytes !== undefined ? bytes(row.sizeBytes) : '—'}
      </span>
      {/* T143 and T144 add Restore and Delete here. */}
      <div className="flex min-w-0 items-center justify-end gap-2" data-backup-actions>
        {row.reveal && (
          <button
            type="button"
            className="shrink-0 text-[12px] text-accent hover:underline"
            onClick={() => void revealBackupItem(siteId, row.id)}
            title={row.nameHint ? tildify(row.nameHint) : undefined}
            data-backup-reveal={row.id}
          >
            {BACKUP_REVEAL_LABEL}
          </button>
        )}
      </div>
    </div>
  );
}
