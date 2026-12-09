/*
 * Auto-update (T38): the state machine between electron-updater and the app. No Electron import:
 * the real updater sits behind UpdaterAdapter (src/main/updater-electron.ts), tests use a fake.
 *
 * - Enabled only for a packaged release build launched by a person: never unpackaged, demo,
 *   screenshot or background (NAVETTE_BACKGROUND) launches, nor a build without an update feed
 *   (`updateGate`). A disabled controller never creates the adapter, so it never touches the network.
 * - Automatic checks ~30 s after launch, then every 6 h (Settings › "Check for updates automatically");
 *   "Check for Updates…" / Check Now work either way. An available update downloads in the background.
 * - "Restart to Update" is refused while a sync, deploy, setup, runtime, new-site or import job runs;
 *   otherwise the update installs when the app quits (autoInstallOnAppQuit). Both wait for the quit
 *   guard (src/main/quit-guard.ts, T67): main hands this controller a guarded quitAndInstall.
 * - Errors become one quiet line (`mapUpdateError`), never a dialog.
 */
import { NavetteError, TERMINAL_JOB_STATUSES } from '@navette/core';
import type { JobSnapshot } from '@navette/core';
import type { BackendKind } from '../../shared/types.js';
import { normalizeReleaseNotes } from '../../shared/release-notes.js';
import { blocksUpdateRestart, UPDATE_DISABLED_MESSAGES, UPDATE_DISABLED_ORDER, versionLabel } from '../../shared/updates.js';
import type { UpdateDisabledReason, UpdateErrorCode, UpdateLastCheck, UpdateState, UpdateStatus } from '../../shared/updates.js';

/** What the updater reports, normalized (electron-updater's events, or a fake's). */
export type UpdaterEvent =
  | { type: 'checking' }
  | { type: 'available'; version: string }
  | { type: 'not-available' }
  | { type: 'progress'; percent: number }
  /** `releaseNotes` / `releaseDate`: electron-updater's, as given (T88: normalized here into plain-text notes). */
  | { type: 'downloaded'; version: string; releaseNotes?: unknown; releaseDate?: unknown }
  | { type: 'error'; error: unknown };

/** The updater itself: electron-updater's autoUpdater in the app, a fake in tests. */
export interface UpdaterAdapter {
  /** Ask the feed; an available update then downloads on its own (autoDownload). Results arrive as events. */
  checkForUpdates(): Promise<unknown>;
  /** Quit, install the downloaded update and relaunch. */
  quitAndInstall(): void;
  onEvent(listener: (event: UpdaterEvent) => void): () => void;
}

export const FIRST_CHECK_DELAY_MS = 30_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60_000;

export interface UpdateGateInput {
  isPackaged: boolean;
  backend: BackendKind;
  /** NAVETTE_SCREENSHOT_DIR (dev only). */
  screenshot: boolean;
  /** NAVETTE_BACKGROUND=1 (agent and test launches). */
  background: boolean;
  /** electron-builder wrote the feed (Contents/Resources/app-update.yml): release builds only. */
  hasFeed: boolean;
}

/** Why this launch must not update itself; empty = enabled. */
export function updateGate(input: UpdateGateInput): UpdateDisabledReason[] {
  const reasons: UpdateDisabledReason[] = [];
  if (input.screenshot) reasons.push('screenshot');
  if (input.backend === 'demo') reasons.push('demo');
  if (input.background) reasons.push('background');
  if (!input.isPackaged) reasons.push('unpackaged');
  else if (!input.hasFeed) reasons.push('no-feed');
  return sortReasons(reasons);
}

function sortReasons(reasons: readonly UpdateDisabledReason[]): UpdateDisabledReason[] {
  return UPDATE_DISABLED_ORDER.filter((r) => reasons.includes(r));
}

const ERROR_MESSAGES: Record<UpdateErrorCode, string> = {
  offline: 'Couldn’t reach GitHub. Navette tries again later.',
  'rate-limited': 'GitHub is limiting requests right now. Navette tries again later.',
  'bad-signature': 'The update didn’t pass the signature check, so it wasn’t installed.',
  'no-release': 'No published release to update from yet.',
  'download-failed': 'The update download failed. Navette tries again later.',
  unknown: 'Couldn’t check for updates. Navette tries again later.',
};

const OFFLINE_RE =
  /net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|ADDRESS_UNREACHABLE|CONNECTION_(REFUSED|RESET|CLOSED|ABORTED|FAILED|TIMED_OUT)|TIMED_OUT|PROXY_CONNECTION_FAILED)/;
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN']);
const NO_RELEASE_CODES = new Set(['ERR_UPDATER_LATEST_VERSION_NOT_FOUND', 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', 'ERR_UPDATER_NO_PUBLISHED_VERSIONS', 'ERR_UPDATER_ASSET_NOT_FOUND']);
const DOWNLOAD_CODES = new Set(['ERR_CHECKSUM_MISMATCH', 'ERR_UPDATER_ZIP_FILE_NOT_FOUND', 'ERR_UPDATER_INVALID_UPDATE_INFO']);

function field(err: unknown, key: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}

/**
 * An updater error as one quiet line. `downloading`: the error came after an update was found (an
 * unknown error then means the download failed). Squirrel.Mac refuses an update whose signature
 * does not match the running app's (always the case for ad hoc builds): `bad-signature`.
 */
export function mapUpdateError(err: unknown, opts: { downloading?: boolean } = {}): { code: UpdateErrorCode; message: string } {
  const message = field(err, 'message');
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : typeof message === 'string' ? message : '';
  const rawCode = field(err, 'code');
  const code = typeof rawCode === 'string' ? rawCode : '';
  const status = Number(field(err, 'statusCode') ?? NaN);
  let mapped: UpdateErrorCode = opts.downloading ? 'download-failed' : 'unknown';
  if (/code ?signature|did not pass validation|code requirement|not signed|SQRLCodeSignature/i.test(text)) mapped = 'bad-signature';
  else if (status === 429 || /rate.?limit/i.test(text)) mapped = 'rate-limited';
  else if (OFFLINE_RE.test(text) || OFFLINE_CODES.has(code)) mapped = 'offline';
  else if (NO_RELEASE_CODES.has(code) || status === 404) mapped = 'no-release';
  else if (DOWNLOAD_CODES.has(code) || /checksum mismatch/i.test(text)) mapped = 'download-failed';
  return { code: mapped, message: ERROR_MESSAGES[mapped] };
}

/** The jobs a restart would interrupt, and the line that says so. */
export function restartCheck(jobs: JobSnapshot[]): { allowed: boolean; reason?: string } {
  const blocking = jobs.filter((j) => !TERMINAL_JOB_STATUSES.has(j.status) && blocksUpdateRestart(j.kind));
  if (blocking.length === 0) return { allowed: true };
  const first = blocking[0]!;
  const more = blocking.length - 1;
  const others = more ? ` and ${more} more job${more === 1 ? '' : 's'}` : '';
  return { allowed: false, reason: `Wait for “${first.title}”${others} to finish.` };
}

export interface UpdateControllerOptions {
  currentVersion: string;
  /** The updater; absent (or any `disabledReasons`) = disabled for this launch. */
  adapter?: UpdaterAdapter;
  disabledReasons?: UpdateDisabledReason[];
  /** Every job the hub knows (running ones block "Restart to Update"). */
  runningJobs: () => JobSnapshot[];
  /** Status changes (pushed to the renderer and the app menu). */
  onStatus?: (status: UpdateStatus) => void;
  /** One line per notable step (main: console, `[navette] …`). */
  log?: (line: string) => void;
  now?: () => number;
  firstCheckDelayMs?: number;
  intervalMs?: number;
}

export class UpdateController {
  private readonly adapter: UpdaterAdapter | undefined;
  private readonly reasons: UpdateDisabledReason[];
  private readonly now: () => number;
  private state: UpdateState = { kind: 'idle' };
  private lastCheck: UpdateLastCheck | undefined;
  private autoCheck = true;
  private started = false;
  private firstTimer: ReturnType<typeof setTimeout> | undefined;
  private everyTimer: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: (() => void) | undefined;
  /** Restart allowed/reason last pushed (jobs change often; push only when this changes). */
  private restartKey = '';

  constructor(private readonly opts: UpdateControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.reasons = sortReasons(opts.disabledReasons ?? []);
    if (!opts.adapter && this.reasons.length === 0) this.reasons.push('unpackaged');
    this.adapter = this.reasons.length === 0 ? opts.adapter : undefined;
    this.unsubscribe = this.adapter?.onEvent((e) => this.onEvent(e));
  }

  get enabled(): boolean {
    return !!this.adapter;
  }

  status(): UpdateStatus {
    const s = this.state;
    return {
      currentVersion: this.opts.currentVersion,
      enabled: this.enabled,
      ...(this.enabled ? {} : { disabled: { reasons: [...this.reasons], message: UPDATE_DISABLED_MESSAGES[this.reasons[0]!] } }),
      autoCheck: this.autoCheck,
      state: { ...s },
      ...(this.lastCheck ? { lastCheck: { ...this.lastCheck } } : {}),
      ...(s.kind === 'ready' ? { restart: restartCheck(this.opts.runningJobs()) } : {}),
    };
  }

  /** Once at launch, with the saved "Check for updates automatically" setting. */
  start(autoCheck: boolean): void {
    this.autoCheck = autoCheck;
    this.started = true;
    if (!this.enabled) {
      this.log(`updater disabled: ${this.reasons.join(', ')}`);
      return;
    }
    this.log(`updater enabled: Navette ${this.opts.currentVersion}, automatic checks ${autoCheck ? 'on' : 'off'}`);
    this.schedule();
  }

  /** Settings toggle: (re)arms or stops the automatic checks. */
  setAutoCheck(on: boolean): void {
    if (on === this.autoCheck) return;
    this.autoCheck = on;
    if (this.started) this.schedule();
    this.emit();
  }

  /** Ask the feed now (Check Now, "Check for Updates…", and the timers). Never throws for a failed check. */
  async check(): Promise<UpdateStatus> {
    const adapter = this.adapter;
    if (!adapter) throw new NavetteError('UPDATES_DISABLED', UPDATE_DISABLED_MESSAGES[this.reasons[0]!]);
    // Already checking, downloading or ready: nothing new to ask.
    if (['checking', 'available', 'downloading', 'ready'].includes(this.state.kind)) return this.status();
    this.set({ kind: 'checking' });
    try {
      await adapter.checkForUpdates();
    } catch (err) {
      // electron-updater also emits the error as an event: report it once.
      if (this.state.kind === 'checking') this.fail(err);
    }
    // No answer either way (an inactive updater resolves with null).
    if (this.state.kind === 'checking') this.set({ kind: 'idle' });
    return this.status();
  }

  /** "Restart to Update": quit, install and relaunch, unless a job must not be interrupted. */
  restart(): UpdateStatus {
    const s = this.state;
    if (!this.adapter || s.kind !== 'ready') throw new NavetteError('UPDATE_NOT_READY', 'No update is ready to install yet.');
    const check = restartCheck(this.opts.runningJobs());
    if (!check.allowed) throw new NavetteError('UPDATE_RESTART_BLOCKED', check.reason ?? 'A job is still running.');
    this.log(`restarting to install ${versionLabel(s.version)}`);
    this.adapter.quitAndInstall();
    return this.status();
  }

  /** A job was added or changed: the restart affordance may have to change. */
  jobsChanged(): void {
    if (this.state.kind !== 'ready') return;
    const r = restartCheck(this.opts.runningJobs());
    const key = `${r.allowed}:${r.reason ?? ''}`;
    if (key === this.restartKey) return;
    this.emit();
  }

  dispose(): void {
    this.clearTimers();
    this.unsubscribe?.();
  }

  private schedule(): void {
    this.clearTimers();
    if (!this.enabled || !this.autoCheck) return;
    const auto = () => {
      // Downloading or downloaded already: the next check would find the same version.
      if (this.state.kind === 'downloading' || this.state.kind === 'ready' || this.state.kind === 'available') return;
      void this.check().catch(() => undefined);
    };
    this.firstTimer = setTimeout(auto, this.opts.firstCheckDelayMs ?? FIRST_CHECK_DELAY_MS);
    this.everyTimer = setInterval(auto, this.opts.intervalMs ?? CHECK_INTERVAL_MS);
  }

  private clearTimers(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.everyTimer) clearInterval(this.everyTimer);
    this.firstTimer = undefined;
    this.everyTimer = undefined;
  }

  private onEvent(e: UpdaterEvent): void {
    const at = new Date(this.now()).toISOString();
    switch (e.type) {
      case 'checking':
        if (this.state.kind !== 'checking') this.set({ kind: 'checking' });
        return;
      case 'available':
        this.lastCheck = { at, result: 'available', version: e.version };
        this.set({ kind: 'available', version: e.version });
        this.log(`update ${versionLabel(e.version)} available: downloading`);
        return;
      case 'not-available':
        this.lastCheck = { at, result: 'up-to-date' };
        this.set({ kind: 'up-to-date' });
        return;
      case 'progress': {
        const s = this.state;
        const version = s.kind === 'available' || s.kind === 'downloading' ? s.version : undefined;
        if (version === undefined) return;
        const percent = Math.max(0, Math.min(100, Math.floor(e.percent)));
        // Progress events are dense: push whole percents only.
        if (s.kind === 'downloading' && s.percent === percent) return;
        this.set({ kind: 'downloading', version, percent });
        return;
      }
      case 'downloaded': {
        // Its release notes (T88): the GitHub release body(ies), parsed into plain text; none → the sheet links to GitHub.
        const notes = normalizeReleaseNotes(e.releaseNotes, { version: e.version, date: e.releaseDate });
        this.set({ kind: 'ready', version: e.version, ...(notes.length ? { notes } : {}) });
        this.log(`update ${versionLabel(e.version)} downloaded: installs on quit`);
        if (!notes.length) this.log(`update ${versionLabel(e.version)}: no release notes (What’s New links to its GitHub release)`);
        return;
      }
      case 'error':
        this.fail(e.error);
        return;
    }
  }

  private fail(err: unknown): void {
    const downloading = ['available', 'downloading', 'ready'].includes(this.state.kind);
    const { code, message } = mapUpdateError(err, { downloading });
    this.lastCheck = { at: new Date(this.now()).toISOString(), result: 'error', message };
    this.set({ kind: 'error', code, message });
    this.log(`update ${downloading ? 'download' : 'check'} failed (${code}): ${err instanceof Error ? err.message : String(err)}`);
  }

  private set(state: UpdateState): void {
    this.state = state;
    this.emit();
  }

  private emit(): void {
    const status = this.status();
    this.restartKey = status.restart ? `${status.restart.allowed}:${status.restart.reason ?? ''}` : '';
    this.opts.onStatus?.(status);
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }
}
