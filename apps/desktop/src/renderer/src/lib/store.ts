import { useRef, useSyncExternalStore } from 'react';
import type {
  AppHealth,
  AppInfo,
  BackupInventory,
  BridgeLeftoversView,
  JobEvent,
  JobSnapshot,
  RuntimeSiteStatus,
  Settings,
  Site,
  SiteHints,
  SiteThemeInfo,
  SyncDirection,
  SyncHistoryItem,
} from '../../../shared/types';
import type { DatabaseImportChoice } from '../../../shared/database';
import type { SetupStateMap } from '../../../shared/adopt';
import type { JobLogHeader } from '../../../shared/job-logs';
import type { SiteDeployRuns } from '../../../shared/deploy';
import type { RuntimeEditMode } from '../../../shared/runtime-edit';
import type { SiteIconView } from '../../../shared/site-icon';
import type { UpdatesReport } from '../../../shared/site-updates';
import type { UpdateStatus } from '../../../shared/updates';
import type { WpeSiteSuggestionsView } from '../../../shared/wpe-suggest';
import { sameValue } from '../../../shared/same-value';
import { describeSyncResult, isSyncResult } from '../../../shared/sync-view';
import { activeSiteJobs, isBackgroundJob, RETAINED_FINISHED_JOBS, runtimeToggle } from '../../../shared/site-jobs';
import type { RuntimeToggle } from '../../../shared/site-jobs';

export type Sheet =
  | { kind: 'sync'; siteId: string; direction: SyncDirection; envId?: string; autoPreview?: boolean }
  | { kind: 'import' }
  /** Add or edit an environment; `findInstall`: with the WP Engine install list open (the card's "Find on WP Engine…"). */
  | { kind: 'env'; siteId: string; envId?: string; findInstall?: boolean }
  /** Set Up in Navette; `reimport`: re-import Local's database into a site already set up. */
  | { kind: 'setup'; siteId: string; reimport?: boolean }
  /** Change PHP (+ web server), the database or the local URL of a set-up site. */
  | { kind: 'runtime'; siteId: string; mode: RuntimeEditMode }
  /** New site: blank WordPress or a clone of an environment, in the sites folder. */
  | { kind: 'new-site'; mode?: 'blank' | 'environment' }
  /** Git deploy of an environment's code (plan preview, then the job's GitHub Actions run). */
  | { kind: 'deploy'; siteId: string; envId: string }
  | { kind: 'settings'; tab?: 'general' | 'runtime' | 'hosting' | 'connections' | 'templates' }
  /** About Navette; `back`: the Settings sheet it was opened over (closing returns there). */
  | { kind: 'about'; back?: Extract<Sheet, { kind: 'settings' }> }
  /** A finished job's saved log (T70): search, copy, Reveal in Finder. */
  | { kind: 'job-log'; jobId: string }
  /** Delete Site, or Remove from Navette for a site not set up (T72): steps, typed name, then the job. */
  | { kind: 'delete'; siteId: string }
  /** Log In As… (T74): the site's administrators (main lists them); one opens WP Admin logged in as them. */
  | { kind: 'login-as'; siteId: string }
  /** Help › Release Notes (T88): the bundled CHANGELOG.md; `back`: the About or Settings sheet it was opened over. */
  | { kind: 'release-notes'; back?: Extract<Sheet, { kind: 'about' | 'settings' }> }
  /** What's New after an update (T88): the versions after `from` up to the running one (no `from`: the running one's). */
  | { kind: 'whats-new'; from?: string }
  /** The downloaded update's release notes, before Restart to Update (T88); `back`: Settings when opened from there. */
  | { kind: 'update-notes'; back?: Extract<Sheet, { kind: 'settings' }> }
  /** A site's core, plugin and theme updates per location (T78); `back`: the All Sites overview it was opened from. */
  | { kind: 'site-updates'; siteId: string; back?: Extract<Sheet, { kind: 'updates-overview' }> }
  /** All Sites › Site Updates (T78): sites with updates in their cached reports. */
  | { kind: 'updates-overview' }
  /** Import Database… (T147): the file main kept (name and size only), before the import replaces the tables it holds. */
  | { kind: 'db-import'; siteId: string; choice: DatabaseImportChoice }
  /** A site's backups (T142): newest first, Reveal in Finder, Show Backups Folder. */
  | { kind: 'backups'; siteId: string };

/**
 * A sheet over the open one (T112), which stays mounted underneath, its unsaved edits untouched: a Test Connection's
 * log over the environment sheet. Closing it (Done, Escape, a click outside) returns to that sheet as it was.
 */
export type OverSheet = { kind: 'job-log'; jobId: string };

/**
 * The About sheet to open over `current`: over the window, or over Settings (closing goes back there,
 * on `settingsTab` when given). Undefined while any other sheet is open: About never discards a form
 * or a running job.
 */
export function aboutSheet(current: Sheet | undefined, settingsTab?: Extract<Sheet, { kind: 'settings' }>['tab']): Sheet | undefined {
  if (current && current.kind !== 'settings') return undefined;
  const tab = settingsTab ?? current?.tab;
  return { kind: 'about', ...(current ? { back: { kind: 'settings', ...(tab ? { tab } : {}) } } : {}) };
}

/**
 * Release Notes over `current` (T88): over the window, About or Settings (closing goes back there).
 * Undefined while any other sheet is open: it never discards a form or a running job.
 */
export function releaseNotesSheet(current: Sheet | undefined): Sheet | undefined {
  if (!current) return { kind: 'release-notes' };
  if (current.kind === 'about' || current.kind === 'settings') return { kind: 'release-notes', back: current };
  return current.kind === 'release-notes' ? current : undefined;
}

/** The downloaded update's notes over `current` (T88): over the window or Settings (closing goes back there), never another sheet. */
export function updateNotesSheet(current: Sheet | undefined): Sheet | undefined {
  if (!current) return { kind: 'update-notes' };
  if (current.kind === 'settings') return { kind: 'update-notes', back: current };
  return current.kind === 'update-notes' ? current : undefined;
}

/**
 * A site's Updates sheet over `current` (T78): over the window, over the All Sites overview (closing goes back there,
 * also when it already showed another site's), or in place of another site's sheet. Undefined over any other sheet.
 */
export function siteUpdatesSheet(current: Sheet | undefined, siteId: string): Sheet | undefined {
  if (!current) return { kind: 'site-updates', siteId };
  if (current.kind === 'updates-overview') return { kind: 'site-updates', siteId, back: current };
  if (current.kind === 'site-updates') return { kind: 'site-updates', siteId, ...(current.back ? { back: current.back } : {}) };
  return undefined;
}

/** All Sites › Site Updates over `current` (T78): over the window or in place of an Updates sheet, never another sheet. */
export function updatesOverviewSheet(current: Sheet | undefined): Sheet | undefined {
  if (!current || current.kind === 'site-updates' || current.kind === 'updates-overview') return { kind: 'updates-overview' };
  return undefined;
}

export interface Toast {
  id: number;
  kind: 'error' | 'success' | 'info';
  title: string;
  message?: string;
  /** One button in the toast (e.g. "Deploy Theme Too" after a push); dismisses the toast. */
  action?: { label: string; run: () => void };
}

export interface State {
  info?: AppInfo;
  settings?: Settings;
  health?: AppHealth;
  sites: Site[];
  sitesLoaded: boolean;
  statuses: Record<string, RuntimeSiteStatus>;
  /** Setup state per site ("Not set up" until copied from Local). Missing while unknown. */
  setup: SetupStateMap;
  /**
   * Jobs main still keeps (at most RETAINED_FINISHED_JOBS finished ones). Log lines never replace this
   * map nor a job in it: only status and progress events do (T68).
   */
  jobs: Record<string, JobSnapshot>;
  /** Events per job, ordered by seq: a batch replaces the lists of the jobs it touched, never the others. */
  jobEvents: Record<string, JobEvent[]>;
  history: Record<string, SyncHistoryItem[]>;
  /** Saved job logs by job id (T70): headers from `logs.list`, then `job-log-saved` events. */
  jobLogs: Record<string, JobLogHeader>;
  /** GitHub Actions runs of the site's git-deployed environments (Recent Syncs), loaded on demand. */
  deployRuns: Record<string, DeployRunsState>;
  hints: Record<string, SiteHints>;
  /**
   * WP Engine install → primary domain, for a site's own WP Engine environments only (loaded with the
   * site view, best effort: absent when the API isn't configured or the lookup failed). Feeds
   * `siteUrlOf`'s `wpe-primary-domain` source; never fetched per render.
   */
  wpePrimaryDomains: Record<string, Record<string, string>>;
  /**
   * T109: siteId → envId → the DB bridges left on that SFTP/FTP server (the environment card's line). Read from main's
   * local record (never a connection) when the site is shown, after its syncs, previews and tests, and on window focus.
   */
  bridgeLeftovers: Record<string, Record<string, BridgeLeftoversView>>;
  /** Active theme per site (loaded with the site view). */
  themes: Record<string, SiteThemeInfo>;
  /**
   * The site's own icon (T58), loaded on demand by the header avatar and Quick Open: a data: URL from
   * main's cache, `null` when the site has none. Missing while unknown.
   */
  siteIcons: Record<string, SiteIconView | null>;
  /** WP Engine environment suggestions of sites without environments (loaded with the site view). */
  wpeSuggestions: Record<string, WpeSiteSuggestionsView>;
  /**
   * Each site's last updates report (T78): core's cache as main read it (`null`: never checked), or a finished
   * check's result. Missing while unknown. Loaded by the site page's Updates section, its sheet and the overview.
   */
  siteUpdates: Record<string, UpdatesReport | null>;
  /**
   * Each site's backups (T142, core's inventory), loaded by the site page's Backups card and the Backups sheet, and again
   * after a job that makes or changes backups ends (backupsRefreshAfter). Missing while never asked for.
   */
  backups: Record<string, BackupsState>;
  selectedSiteId?: string;
  search: string;
  sidebarHidden: boolean;
  sheet?: Sheet;
  /** Over `sheet`, which it never replaces (T112); it goes when `sheet` changes or closes. */
  overSheet?: OverSheet;
  /**
   * The open sheet holds edits not saved yet (T100: the environment form sets it) or work in progress (T124: the
   * Pull/Push sheet from the start of its preview to its run). Menu and tray commands that replace sheets
   * (Settings…, Import from Local…, Check for Updates…) then leave it open.
   */
  sheetUnsaved?: boolean;
  quickOpen: boolean;
  /** Prefilled query when the quick switcher opens (screenshots). */
  quickQuery?: string;
  activity: { open: boolean; jobId?: string };
  toasts: Toast[];
  /** Auto-update status pushed by main. */
  update?: UpdateStatus;
  /** Screenshot mode only: a staged update status shown instead of `update` (lib/screenshot.ts). */
  updateOverride?: UpdateStatus;
  /** Screenshot mode only: the sidebar row drawn as hovered (a hidden window has no pointer). */
  shotHoverSiteId?: string;
}

/** T142: a site's backups as last read from main. */
export interface BackupsState {
  /** A read is under way (the list it had stays shown meanwhile). */
  loading: boolean;
  value?: BackupInventory;
  /** The last read failed (a list read before stays). */
  error?: string;
}

export interface DeployRunsState {
  loading: boolean;
  value?: SiteDeployRuns;
  /** The whole request failed (each environment's own problem is in `value`). */
  error?: string;
}

const MAX_EVENTS_PER_JOB = 20_000;

let state: State = {
  sites: [],
  sitesLoaded: false,
  statuses: {},
  setup: {},
  jobs: {},
  jobEvents: {},
  history: {},
  jobLogs: {},
  deployRuns: {},
  hints: {},
  wpePrimaryDomains: {},
  bridgeLeftovers: {},
  themes: {},
  siteIcons: {},
  wpeSuggestions: {},
  siteUpdates: {},
  backups: {},
  search: '',
  sidebarHidden: false,
  quickOpen: false,
  activity: { open: false },
  toasts: [],
};

const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  const next = typeof patch === 'function' ? patch(state) : patch;
  const prevSheet = state.sheet;
  state = { ...state, ...next };
  // A sheet over another one belongs to it (T112): replaced or closed, the sheet below takes it along.
  if (state.overSheet && state.sheet !== prevSheet && !('overSheet' in next)) state = { ...state, overSheet: undefined };
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * Select a slice. The selector returns state references or primitives; one that derives a new object
 * each time passes `isEqual`, and the component re-renders only when that says the value changed.
 */
export function useStore<T>(selector: (s: State) => T, isEqual?: (a: T, b: T) => boolean): T {
  const last = useRef<Snapshot<T> | undefined>(undefined);
  const get = () => (last.current = keepIfEqual(last.current, selector(state), isEqual)).value;
  return useSyncExternalStore(subscribe, get, get);
}

export interface Snapshot<T> {
  readonly value: T;
}

/** What useStore hands React: `prev` itself while `isEqual` finds nothing changed (React re-renders on a new snapshot only). */
export function keepIfEqual<T>(prev: Snapshot<T> | undefined, next: T, isEqual?: (a: T, b: T) => boolean): Snapshot<T> {
  if (prev && (Object.is(prev.value, next) || (isEqual?.(prev.value, next) ?? false))) return prev;
  return { value: next };
}

// ---------------------------------------------------------------------------
// Reducers for pushed events
// ---------------------------------------------------------------------------

/**
 * Finished jobs evicted (main dropped them too): a late event or snapshot of one is ignored, so its log
 * never comes back. Bounded: the oldest ids are forgotten first.
 */
const evicted = new Set<string>();
const MAX_EVICTED_IDS = 4 * RETAINED_FINISHED_JOBS;

function rememberEvicted(id: string): void {
  evicted.add(id);
  for (const old of evicted) {
    if (evicted.size <= MAX_EVICTED_IDS) break;
    evicted.delete(old);
  }
}

/**
 * Keep at most `max` finished jobs (like main's job manager), with their events: the ones that ended
 * first go (a job that just ended always stays). Returns the same maps when nothing goes.
 */
export function pruneFinishedJobs(
  maps: Pick<State, 'jobs' | 'jobEvents'>,
  max = RETAINED_FINISHED_JOBS,
): Pick<State, 'jobs' | 'jobEvents'> {
  const finished = Object.values(maps.jobs).filter((j) => !isActive(j));
  const excess = finished.length - max;
  if (excess <= 0) return maps;
  const endedAt = (j: JobSnapshot) => j.endedAt ?? j.createdAt;
  finished.sort((a, b) => endedAt(a) - endedAt(b) || a.createdAt - b.createdAt);
  const jobs = { ...maps.jobs };
  const jobEvents = { ...maps.jobEvents };
  for (const job of finished.slice(0, excess)) {
    delete jobs[job.id];
    delete jobEvents[job.id];
    rememberEvicted(job.id);
  }
  return { jobs, jobEvents };
}

export function upsertJob(job: JobSnapshot): void {
  if (evicted.has(job.id)) return;
  setState((s) => {
    const prev = s.jobs[job.id];
    // Never let an older snapshot overwrite a newer one.
    if (prev && prev.lastSeq > job.lastSeq) return {};
    const next = { jobs: { ...s.jobs, [job.id]: job }, jobEvents: s.jobEvents };
    return isActive(job) ? next : pruneFinishedJobs(next);
  });
}

const NO_EVENTS: JobEvent[] = [];

/**
 * Append a batch of pushed (or replayed) events. Only the lists of the jobs in the batch are replaced;
 * the job map and its snapshots change only for status and progress events, so a burst of log lines
 * re-renders the log being shown and nothing else (T68).
 */
export function addJobEvents(events: JobEvent[]): void {
  if (events.length === 0) return;
  setState((s) => {
    const jobEvents = { ...s.jobEvents };
    let jobs = s.jobs;
    let ended = false;
    /** Lists copied in this batch (appended to in place afterwards). */
    const owned = new Set<string>();
    const own = (jobId: string): JobEvent[] => {
      if (!owned.has(jobId)) {
        jobEvents[jobId] = (jobEvents[jobId] ?? NO_EVENTS).slice();
        owned.add(jobId);
      }
      return jobEvents[jobId]!;
    };
    for (const e of events) {
      if (evicted.has(e.jobId)) continue;
      const current = jobEvents[e.jobId] ?? NO_EVENTS;
      const last = current[current.length - 1];
      if (last && e.seq <= last.seq) {
        if (current.some((x) => x.seq === e.seq)) continue; // duplicate from replay
        const list = own(e.jobId);
        list.push(e);
        list.sort((a, b) => a.seq - b.seq);
      } else {
        own(e.jobId).push(e);
      }
      if (e.type !== 'status' && e.type !== 'progress') continue;
      const job = jobs[e.jobId];
      if (!job) continue;
      if (jobs === s.jobs) jobs = { ...s.jobs };
      if (e.type === 'status') {
        jobs[e.jobId] = {
          ...job,
          status: e.status,
          lastSeq: Math.max(job.lastSeq, e.seq),
          ...(e.status === 'running' && !job.startedAt ? { startedAt: e.ts } : {}),
          ...(e.status !== 'running' && e.status !== 'queued' ? { endedAt: e.ts } : {}),
          ...(e.error ? { error: e.error } : {}),
          ...(e.result !== undefined ? { result: e.result } : {}),
        };
        if (e.status !== 'running' && e.status !== 'queued') ended = true;
      } else {
        const progress: JobSnapshot['progress'] = { current: e.current };
        if (e.total !== undefined) progress.total = e.total;
        if (e.unit) progress.unit = e.unit;
        if (e.message) progress.message = e.message;
        jobs[e.jobId] = { ...job, progress, lastSeq: Math.max(job.lastSeq, e.seq) };
      }
    }
    for (const id of owned) {
      const list = jobEvents[id]!;
      if (list.length > MAX_EVENTS_PER_JOB) jobEvents[id] = list.slice(-MAX_EVENTS_PER_JOB);
    }
    return ended ? pruneFinishedJobs({ jobs, jobEvents }) : { jobs, jobEvents };
  });
}

/** `prev` with `patch` applied; `prev` itself when every state in `patch` is already there (nothing re-renders). */
export function patchStatuses(prev: State['statuses'], patch: State['statuses']): State['statuses'] {
  let next: State['statuses'] | undefined;
  for (const [id, status] of Object.entries(patch)) {
    if (sameValue(prev[id], status)) continue;
    next ??= { ...prev };
    next[id] = status;
  }
  return next ?? prev;
}

/** A full `statusAll` answer, keeping the objects of states that did not change (and `prev` itself when none did). */
export function replaceStatuses(prev: State['statuses'], all: State['statuses']): State['statuses'] {
  const ids = Object.keys(all);
  if (ids.length === Object.keys(prev).length && ids.every((id) => id in prev && sameValue(prev[id], all[id]))) return prev;
  const next: State['statuses'] = {};
  for (const id of ids) next[id] = prev[id] && sameValue(prev[id], all[id]) ? prev[id] : all[id]!;
  return next;
}

let toastId = 0;
export function toast(t: Omit<Toast, 'id'>, ttlMs = 5200): void {
  const id = ++toastId;
  setState((s) => ({ toasts: [...s.toasts.slice(-3), { ...t, id }] }));
  if (ttlMs > 0) setTimeout(() => dismissToast(id), ttlMs);
}

export function dismissToast(id: number): void {
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

/** Main saved (and announced) this job's log (T70): its Show Log buttons show; hidden otherwise (T112: a test without one). */
export function hasSavedLog(s: Pick<State, 'jobLogs'>, jobId: string | undefined): boolean {
  return !!jobId && Object.hasOwn(s.jobLogs, jobId);
}

/**
 * A job's saved log over the open sheet (T112: Show Log in a Test Connection result), which stays as it is underneath;
 * without a sheet, the log viewer itself.
 */
export function openLogOverSheet(jobId: string): void {
  setState((s) => (s.sheet ? { overSheet: { kind: 'job-log', jobId } } : { sheet: { kind: 'job-log', jobId }, quickOpen: false }));
}

/** Close the sheet over the open one: back to that sheet, untouched. */
export function closeOverSheet(): void {
  setState({ overSheet: undefined });
}

/** The update status to show (a screenshot scene's staged one wins). */
export function updateStatus(s: Pick<State, 'update' | 'updateOverride'>): UpdateStatus | undefined {
  return s.updateOverride ?? s.update;
}

/** One-line outcome of a finished sync job ("Pulled 12 files, 20 tables from staging"). */
export function jobSummary(s: Pick<State, 'sites'>, job: JobSnapshot): string | undefined {
  if (job.status !== 'succeeded' || !isSyncResult(job.result)) return undefined;
  const r = job.result;
  const envName = s.sites.find((x) => x.id === r.siteId)?.environments.find((e) => e.id === r.envId)?.name;
  return describeSyncResult(r, envName);
}

/** Background jobs (previews, lookups, connection tests): shared with main's row context menu (shared/site-jobs.ts). */
export { isBackgroundJob };

export function isActive(job: JobSnapshot | undefined): boolean {
  return !!job && (job.status === 'queued' || job.status === 'running');
}

/**
 * Resolves with a job's snapshot once it has finished (succeeded / failed / cancelled), as pushed
 * job events update the store: no polling. Rejects with the signal's reason when aborted.
 */
export function waitForJob(jobId: string, signal?: AbortSignal): Promise<JobSnapshot> {
  return new Promise((resolve, reject) => {
    const finished = () => {
      const job = state.jobs[jobId];
      return job && !isActive(job) ? job : undefined;
    };
    const done = finished();
    if (done) return resolve(done);
    if (signal?.aborted) return reject(signal.reason as Error);
    const cleanup = () => {
      listeners.delete(onUpdate);
      signal?.removeEventListener('abort', onAbort);
    };
    const onUpdate = () => {
      const job = finished();
      if (!job) return;
      cleanup();
      resolve(job);
    };
    const onAbort = () => {
      cleanup();
      reject(signal!.reason as Error);
    };
    listeners.add(onUpdate);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The site is a favorite (pinned at the top of the sidebar, first in Quick Open). */
export function isFavorite(s: Pick<State, 'settings'>, siteId: string): boolean {
  return s.settings?.favoriteSites.includes(siteId) ?? false;
}

/** True once the site may run (a Local import must be copied first). Unknown counts as set up. */
export function isSetUp(s: Pick<State, 'setup'>, siteId: string): boolean {
  const state = s.setup[siteId];
  return state === undefined || state === 'set-up';
}

/** Settings › Show site icons (on until the settings say otherwise). */
export function siteIconsOn(s: Pick<State, 'settings'>): boolean {
  return s.settings?.showSiteIcons ?? true;
}

/** Queued and running jobs per site, built once per job map (log lines keep the map: no rebuild). */
const activeBySite = new WeakMap<State['jobs'], Map<string, JobSnapshot[]>>();

function activeJobsOf(jobs: State['jobs'], siteId: string): readonly JobSnapshot[] {
  let index = activeBySite.get(jobs);
  if (!index) {
    index = new Map();
    for (const job of Object.values(jobs)) {
      const id = job.meta?.siteId;
      if (typeof id !== 'string' || !isActive(job)) continue;
      const list = index.get(id);
      if (list) list.push(job);
      else index.set(id, [job]);
    }
    activeBySite.set(jobs, index);
  }
  return index.get(siteId) ?? NO_JOBS;
}

const NO_JOBS: JobSnapshot[] = [];

/** The running/queued job touching a site, if any (runtime jobs first). */
export function activeJobForSite(s: State, siteId: string, kindPrefix?: string): JobSnapshot | undefined {
  let found: JobSnapshot | undefined;
  for (const job of activeJobsOf(s.jobs, siteId)) {
    if (kindPrefix && !job.kind.startsWith(kindPrefix)) continue;
    if (isBackgroundJob(job)) continue;
    if (!found || job.createdAt > found.createdAt) found = job;
  }
  return found;
}

/** Queued and running foreground jobs (the Activity button's badge). */
export function foregroundJobCount(s: Pick<State, 'jobs'>): number {
  let n = 0;
  for (const job of Object.values(s.jobs)) if (isActive(job) && !isBackgroundJob(job)) n++;
  return n;
}

export type SiteRowState = 'running' | 'stopped' | 'busy' | 'error';

/** A sidebar row's dot: busy while the site starts, stops, is set up or edited; else its runtime state. */
export function siteRowState(s: State, siteId: string): SiteRowState {
  if (activeJobForSite(s, siteId, 'runtime.') || activeJobForSite(s, siteId, 'site.adopt') || activeJobForSite(s, siteId, 'site.runtime')) return 'busy';
  const st = s.statuses[siteId]?.state;
  if (st === 'running') return 'running';
  if (st === 'unhealthy') return 'error';
  return 'stopped';
}

/** A sidebar row's Start/Stop button (a new object each time: compare with `sameToggle`). */
export function siteRowToggle(s: State, siteId: string): RuntimeToggle {
  return runtimeToggle({ setup: s.setup[siteId], state: s.statuses[siteId]?.state, jobs: activeSiteJobs(activeJobsOf(s.jobs, siteId), siteId) });
}

/** Same button: kind, verb and blocking job title (what the row shows). */
export function sameToggle(a: RuntimeToggle, b: RuntimeToggle): boolean {
  if (a.kind === 'none' || b.kind === 'none') return a.kind === b.kind;
  if (a.kind === 'busy' || b.kind === 'busy') return a.kind === 'busy' && b.kind === 'busy' && a.verb === b.verb;
  return a.kind === b.kind && a.blockedBy === b.blockedBy;
}
