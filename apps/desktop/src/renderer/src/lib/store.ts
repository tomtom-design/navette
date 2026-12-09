import { useSyncExternalStore } from 'react';
import type {
  AppInfo,
  JobEvent,
  JobSnapshot,
  RuntimeHealth,
  RuntimeSiteStatus,
  Settings,
  Site,
  SiteHints,
  SiteThemeInfo,
  SyncDirection,
  SyncHistoryItem,
} from '../../../shared/types';
import type { SetupStateMap } from '../../../shared/adopt';
import type { SiteDeployRuns } from '../../../shared/deploy';
import type { RuntimeEditMode } from '../../../shared/runtime-edit';
import type { SiteIconView } from '../../../shared/site-icon';
import type { UpdateStatus } from '../../../shared/updates';
import type { WpeSiteSuggestionsView } from '../../../shared/wpe-suggest';
import { describeSyncResult, isSyncResult } from '../../../shared/sync-view';
import { isBackgroundJob } from '../../../shared/site-jobs';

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
  | { kind: 'settings'; tab?: 'general' | 'runtime' | 'hosting' | 'connections' }
  /** About Navette; `back`: the Settings sheet it was opened over (closing returns there). */
  | { kind: 'about'; back?: Extract<Sheet, { kind: 'settings' }> };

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
  health?: RuntimeHealth;
  sites: Site[];
  sitesLoaded: boolean;
  statuses: Record<string, RuntimeSiteStatus>;
  /** Setup state per site ("Not set up" until copied from Local). Missing while unknown. */
  setup: SetupStateMap;
  jobs: Record<string, JobSnapshot>;
  /** Events per job, ordered by seq. */
  jobEvents: Record<string, JobEvent[]>;
  history: Record<string, SyncHistoryItem[]>;
  /** GitHub Actions runs of the site's git-deployed environments (Recent Syncs), loaded on demand. */
  deployRuns: Record<string, DeployRunsState>;
  hints: Record<string, SiteHints>;
  /**
   * WP Engine install → primary domain, for a site's own WP Engine environments only (loaded with the
   * site view, best effort: absent when the API isn't configured or the lookup failed). Feeds
   * `siteUrlOf`'s `wpe-primary-domain` source; never fetched per render.
   */
  wpePrimaryDomains: Record<string, Record<string, string>>;
  /** Active theme per site (loaded with the site view). */
  themes: Record<string, SiteThemeInfo>;
  /**
   * The site's own icon (T58), loaded on demand by the header avatar and Quick Open: a data: URL from
   * main's cache, `null` when the site has none. Missing while unknown.
   */
  siteIcons: Record<string, SiteIconView | null>;
  /** WP Engine environment suggestions of sites without environments (loaded with the site view). */
  wpeSuggestions: Record<string, WpeSiteSuggestionsView>;
  selectedSiteId?: string;
  search: string;
  sidebarHidden: boolean;
  sheet?: Sheet;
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
  deployRuns: {},
  hints: {},
  wpePrimaryDomains: {},
  themes: {},
  siteIcons: {},
  wpeSuggestions: {},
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
  state = { ...state, ...next };
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Select a slice; the selector must return state references or primitives (no new objects). */
export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state),
  );
}

// ---------------------------------------------------------------------------
// Reducers for pushed events
// ---------------------------------------------------------------------------

export function upsertJob(job: JobSnapshot): void {
  setState((s) => {
    const prev = s.jobs[job.id];
    // Never let an older snapshot overwrite a newer one.
    if (prev && prev.lastSeq > job.lastSeq) return {};
    return { jobs: { ...s.jobs, [job.id]: job } };
  });
}

export function addJobEvents(events: JobEvent[]): void {
  if (events.length === 0) return;
  setState((s) => {
    const jobEvents = { ...s.jobEvents };
    const jobs = { ...s.jobs };
    for (const e of events) {
      const list = jobEvents[e.jobId] ?? [];
      const last = list[list.length - 1];
      if (last && e.seq <= last.seq) {
        if (list.some((x) => x.seq === e.seq)) continue; // duplicate from replay
        const merged = [...list, e].sort((a, b) => a.seq - b.seq);
        jobEvents[e.jobId] = merged;
      } else {
        const next = list.length >= MAX_EVENTS_PER_JOB ? list.slice(-MAX_EVENTS_PER_JOB + 1) : list.slice();
        next.push(e);
        jobEvents[e.jobId] = next;
      }
      const job = jobs[e.jobId];
      if (job) {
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
        } else if (e.type === 'progress') {
          const progress: JobSnapshot['progress'] = { current: e.current };
          if (e.total !== undefined) progress.total = e.total;
          if (e.unit) progress.unit = e.unit;
          if (e.message) progress.message = e.message;
          jobs[e.jobId] = { ...job, progress, lastSeq: Math.max(job.lastSeq, e.seq) };
        }
      }
    }
    return { jobEvents, jobs };
  });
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

/** FTP environments offered (main launched with NAVETTE_EXPERIMENTAL_FTP=1, T63). Off until app info says otherwise. */
export function ftpOn(s: Pick<State, 'info'>): boolean {
  return s.info?.experimentalFtp === true;
}

/** The running/queued job touching a site, if any (runtime jobs first). */
export function activeJobForSite(s: State, siteId: string, kindPrefix?: string): JobSnapshot | undefined {
  let found: JobSnapshot | undefined;
  for (const job of Object.values(s.jobs)) {
    if (!isActive(job) || job.meta?.siteId !== siteId) continue;
    if (kindPrefix && !job.kind.startsWith(kindPrefix)) continue;
    if (isBackgroundJob(job)) continue;
    if (!found || job.createdAt > found.createdAt) found = job;
  }
  return found;
}
