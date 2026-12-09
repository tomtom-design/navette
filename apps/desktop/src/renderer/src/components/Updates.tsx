/*
 * Auto-update in the window (T38): a quiet pill at the bottom of the sidebar while an update
 * downloads or waits for a restart, and the status block of Settings › General. Errors are one
 * line in Settings, never a dialog. Main owns the state (src/main/service/updater.ts). Once an update
 * is ready, both offer its release notes (T88: What's New, components/ReleaseNotes.tsx).
 */
import { AlertCircle, ArrowDownToLine, CheckCircle2, RotateCw } from 'lucide-react';
import type { UpdateStatus } from '../../../shared/updates';
import { versionLabel } from '../../../shared/updates';
import { checkForUpdates, openUpdateNotes, restartToUpdate } from '../lib/actions';
import { relativeTime } from '../lib/format';
import { updateStatus, useStore } from '../lib/store';
import { Button, cx, Spinner } from './ui';

function ProgressBar({ percent, className }: { percent: number; className?: string }) {
  return (
    <div className={cx('h-[3px] overflow-hidden rounded-full bg-fill-strong', className)} role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${percent}%` }} />
    </div>
  );
}

/** Sidebar, above its footer: the download in progress, then "Restart to Update to vX.Y.Z". Nothing otherwise. */
export function UpdatePill() {
  const status = useStore(updateStatus);
  const s = status?.state;
  if (!status || !s) return null;
  if (s.kind === 'available' || s.kind === 'downloading') {
    const percent = s.kind === 'downloading' ? s.percent : 0;
    return (
      <div className="mx-2.5 mb-2 rounded-[8px] bg-fill px-2.5 py-2" data-update-pill="downloading" title={`Downloading Navette ${versionLabel(s.version)} in the background: it installs when you quit.`}>
        <div className="flex items-center gap-2 text-[12px] text-fg-2">
          <ArrowDownToLine className="size-[13px] shrink-0 text-accent" strokeWidth={2.1} />
          <span className="min-w-0 flex-1 truncate">Downloading {versionLabel(s.version)}</span>
          <span className="tabular text-[11.5px] text-fg-3">{percent}%</span>
        </div>
        <ProgressBar percent={percent} className="mt-1.5" />
      </div>
    );
  }
  if (s.kind !== 'ready') return null;
  const allowed = status.restart?.allowed ?? false;
  const reason = status.restart?.reason;
  return (
    <div className="mx-2.5 mb-2" data-update-pill="ready">
      <button
        type="button"
        disabled={!allowed}
        onClick={() => void restartToUpdate()}
        title={reason ?? 'Quit Navette, install the update and open it again'}
        className="flex h-[30px] w-full items-center gap-2 rounded-[8px] bg-accent-soft px-2.5 text-left text-[12.5px] font-medium text-accent transition-[filter] enabled:hover:brightness-95 disabled:opacity-60 dark:enabled:hover:brightness-125"
      >
        <RotateCw className="size-[13px] shrink-0" strokeWidth={2.2} />
        <span className="min-w-0 flex-1 truncate">Restart to Update to {versionLabel(s.version)}</span>
      </button>
      {/* T88: what the update brings, before restarting. */}
      <button type="button" onClick={openUpdateNotes} className="mt-1 rounded-[3px] px-1 text-[11.5px] font-medium text-accent hover:underline" data-update-notes-link>
        What’s New in {versionLabel(s.version)}
      </button>
      {!allowed && reason && <div className="mt-0.5 px-1 text-[11px] leading-snug text-fg-3">{reason}</div>}
    </div>
  );
}

/** One line: what the updater last did (or why it is off). */
function statusLine(status: UpdateStatus): { icon?: 'spin' | 'ok' | 'warn' | 'down'; text: string } {
  if (!status.enabled) return { text: status.disabled?.message ?? 'Updates are off for this build.' };
  const s = status.state;
  switch (s.kind) {
    case 'checking':
      return { icon: 'spin', text: 'Checking for updates…' };
    case 'available':
      return { icon: 'down', text: `${versionLabel(s.version)} is available: downloading…` };
    case 'downloading':
      return { icon: 'down', text: `Downloading ${versionLabel(s.version)}… ${s.percent}%` };
    case 'ready':
      return { icon: 'ok', text: `${versionLabel(s.version)} is ready: it installs when you quit Navette.` };
    case 'up-to-date':
      return { icon: 'ok', text: 'Navette is up to date.' };
    case 'error':
      return { icon: 'warn', text: s.message };
    case 'idle':
      return { text: status.autoCheck ? 'Not checked yet: the first check runs shortly after launch.' : 'Not checked yet.' };
  }
}

/** Settings › General › Updates: current version, last check and its result, Check Now / Restart to Update. */
export function UpdatesPanel() {
  const status = useStore(updateStatus);
  if (!status) return null;
  const s = status.state;
  const line = statusLine(status);
  const busy = s.kind === 'checking' || s.kind === 'available' || s.kind === 'downloading';
  return (
    <div className="rounded-[8px] bg-fill px-3 py-2.5" data-update-state={status.enabled ? s.kind : 'disabled'}>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px]">
            Navette <span className="tabular">{status.currentVersion}</span>
          </div>
          <div className={cx('mt-0.5 flex items-start gap-1.5 text-[12px] leading-snug', s.kind === 'error' && status.enabled ? 'text-fg-2' : 'text-fg-3')} data-update-line>
            {line.icon === 'spin' && <Spinner className="mt-px size-3 shrink-0" />}
            {line.icon === 'ok' && <CheckCircle2 className="mt-px size-3.5 shrink-0 text-green" strokeWidth={2.1} />}
            {line.icon === 'warn' && <AlertCircle className="mt-px size-3.5 shrink-0 text-orange" strokeWidth={2.1} />}
            {line.icon === 'down' && <ArrowDownToLine className="mt-px size-3.5 shrink-0 text-accent" strokeWidth={2.1} />}
            <span className="min-w-0">{line.text}</span>
          </div>
          {status.enabled && status.lastCheck && s.kind !== 'checking' && (
            <div className="mt-0.5 text-[11.5px] text-fg-3" data-update-last-check={status.lastCheck.result}>
              Last checked {relativeTime(status.lastCheck.at)}
            </div>
          )}
        </div>
        {s.kind === 'ready' && status.enabled ? (
          <>
            <Button onClick={openUpdateNotes}>What’s New</Button>
            <Button variant="primary" onClick={() => void restartToUpdate()} disabled={!status.restart?.allowed} title={status.restart?.reason}>
              Restart to Update
            </Button>
          </>
        ) : (
          <Button onClick={() => void checkForUpdates()} disabled={!status.enabled || busy} title={status.disabled?.message}>
            Check Now
          </Button>
        )}
      </div>
      {s.kind === 'downloading' && status.enabled && <ProgressBar percent={s.percent} className="mt-2" />}
      {s.kind === 'ready' && status.enabled && !status.restart?.allowed && status.restart?.reason && (
        <div className="mt-1.5 text-[11.5px] leading-snug text-fg-3">{status.restart.reason}</div>
      )}
    </div>
  );
}
