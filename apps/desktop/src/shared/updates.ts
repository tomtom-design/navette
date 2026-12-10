/*
 * Auto-update (T38): what main's update controller (src/main/service/updater.ts) reports to the
 * renderer and the app menu. Dependency-free: shared by main, preload types and the renderer.
 */
import type { ReleaseVersion } from './release-notes.js';

/** Why the updater is off for this launch (several may hold; the first one is shown). */
export type UpdateDisabledReason = 'screenshot' | 'demo' | 'background' | 'unpackaged' | 'no-feed';

/** Display order of the reasons (the most specific first). */
export const UPDATE_DISABLED_ORDER: readonly UpdateDisabledReason[] = ['screenshot', 'demo', 'background', 'unpackaged', 'no-feed'];

export const UPDATE_DISABLED_MESSAGES: Record<UpdateDisabledReason, string> = {
  screenshot: 'Updates are off while Navette captures screenshots.',
  demo: 'Updates are off in demo mode.',
  background: 'Updates are off in background (agent and test) launches.',
  unpackaged: 'Updates are off in development builds.',
  'no-feed': 'This build has no update feed: updates come with release builds.',
};

/** A failed check or download, as one quiet line. */
export type UpdateErrorCode = 'offline' | 'rate-limited' | 'bad-signature' | 'no-release' | 'download-failed' | 'unknown';

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'available'; version: string }
  | { kind: 'downloading'; version: string; percent: number }
  /**
   * Downloaded: installs on quit, or now with "Restart to Update". `notes` (T88): its release notes from
   * electron-updater (every release after the running one, newest first), as plain text; absent when the
   * feed gave none (the What's New sheet then links to the GitHub release page).
   */
  | { kind: 'ready'; version: string; notes?: ReleaseVersion[] }
  | { kind: 'up-to-date' }
  | { kind: 'error'; code: UpdateErrorCode; message: string };

export interface UpdateLastCheck {
  /** ISO date. */
  at: string;
  result: 'up-to-date' | 'available' | 'error';
  /** The newer version found (`available`). */
  version?: string;
  /** The quiet error line (`error`). */
  message?: string;
}

export interface UpdateStatus {
  currentVersion: string;
  /** False when this launch never checks (see `disabled`). */
  enabled: boolean;
  disabled?: { reasons: UpdateDisabledReason[]; message: string };
  /** Settings › "Check for updates automatically" (launch + every 6 h); manual checks work either way. */
  autoCheck: boolean;
  state: UpdateState;
  /** This session's last check (not persisted). */
  lastCheck?: UpdateLastCheck;
  /** Set while an update is ready: whether "Restart to Update" may run now, and why not. */
  restart?: { allowed: boolean; reason?: string };
}

/**
 * Jobs a restart for an update must never interrupt: syncs, deploys, Set Up in Navette (adopt),
 * runtime start/stop/changes, new sites (and their templates) and imports. Read-only lookups (WP Engine API) do not count.
 */
export function blocksUpdateRestart(kind: string): boolean {
  return (
    kind.startsWith('sync.') ||
    kind.startsWith('runtime.') ||
    kind.startsWith('deploy.') ||
    kind.startsWith('import.') ||
    kind === 'site.deploy' ||
    kind === 'site.adopt' ||
    kind === 'site.runtime' ||
    kind === 'site.create' ||
    kind === 'site.template'
  );
}

/** `v1.2.3` (versions are reported without the `v`). */
export function versionLabel(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}
