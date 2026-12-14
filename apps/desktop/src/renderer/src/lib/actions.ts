import { databaseBlocker, databaseJobSummary, DB_JOB_PREFIX } from '../../../shared/database';
import { deployModeOf, deployNoun } from '../../../shared/deploy';
import type { DeployResultView, SiteDeployRuns } from '../../../shared/deploy';
import type { RuntimeEditMode } from '../../../shared/runtime-edit';
import { prerequisitesNeedAttention } from '../../../shared/prerequisites';
import { runtimeProblemHint } from '../../../shared/runtime-problem';
import { isUpdatesReport, SITE_UPDATES_JOB_KIND } from '../../../shared/site-updates';
import { sameValue } from '../../../shared/same-value';
import { backupsKept, jobBackups, SHOW_BACKUPS_LABEL } from '../../../shared/sync-backups';
import { backupsRefreshAfter } from '../../../shared/backups-list';
import { isNothingToDo, isSyncResult, nothingToSyncText, syncDirectionOf } from '../../../shared/sync-view';
import { whatsNewVersions } from '../../../shared/release-notes';
import { TEMPLATE_JOB_KIND } from '../../../shared/templates';
import type { AppInfo, JobSnapshot, MenuCommand, ShellTarget, Site, SiteLinkTarget, SyncDirection, ThemeOpenTarget } from '../../../shared/types';
import { describeSuggestedInstalls } from '../../../shared/wpe-suggest';
import type { WpeEnvironmentSuggestion, WpeSuggestionChoice } from '../../../shared/wpe-suggest';
import { api, ApiError, errorMessage, onEvent } from './api';
import { bundledReleaseNotes } from './changelog';
import {
  aboutSheet,
  activeJobForSite,
  addJobEvents,
  getState,
  isBackgroundJob,
  isFavorite,
  isSetUp,
  jobSummary,
  patchStatuses,
  releaseNotesSheet,
  replaceStatuses,
  setState,
  siteIconsOn,
  siteUpdatesSheet,
  toast,
  updateNotesSheet,
  updatesOverviewSheet,
  upsertJob,
} from './store';
import type { Sheet } from './store';

let booted = false;

/** Load everything, then keep it fresh from pushed events. */
export async function bootstrap(): Promise<void> {
  if (booted) return;
  booted = true;
  onEvent((e) => {
    switch (e.type) {
      case 'job-added':
      case 'job-updated':
        upsertJob(e.job);
        if (e.type === 'job-updated') onJobFinished(e.job.id);
        break;
      case 'job-events':
        addJobEvents(e.events);
        break;
      case 'runtime-status':
        setState((s) => ({ statuses: patchStatuses(s.statuses, { [e.siteId]: e.status }) }));
        break;
      // Main asked again (window focus, menu-bar open, a start/stop ended…) and these changed (T68).
      case 'runtime-statuses':
        setState((s) => ({ statuses: patchStatuses(s.statuses, e.statuses) }));
        break;
      case 'runtime-health':
        setState({ health: e.health });
        break;
      case 'sites-changed':
        void refreshSites();
        // An environment added or edited: its server's record may list DB bridges (T109).
        if (getState().selectedSiteId) void loadBridgeLeftovers(getState().selectedSiteId!);
        break;
      case 'history-changed':
        void loadHistory(e.siteId);
        // A sync connected: it removed the bridges an earlier run left, or left one more (T109).
        void loadBridgeLeftovers(e.siteId);
        break;
      case 'theme-changed':
        setState((s) => ({ themes: { ...s.themes, [e.info.siteId]: e.info } }));
        break;
      case 'site-icon-changed':
        void loadSiteIcon(e.siteId, { force: true }).then(() => {
          if (!e.manual) return;
          const name = getState().sites.find((x) => x.id === e.siteId)?.name ?? 'The site';
          toast(
            e.found
              ? { kind: 'success', title: 'Site icon refreshed' }
              : { kind: 'info', title: 'No site icon found', message: `${name} has no WordPress Site Icon, apple-touch-icon or favicon of at least 64 px. Its initials stay.` },
            2600,
          );
        });
        break;
      case 'settings-changed':
        // Site icons turned off: forget the loaded ones (turned on again, they are asked for afresh).
        setState({ settings: e.settings, ...(e.settings.showSiteIcons ? {} : { siteIcons: {} }) });
        break;
      case 'update-status':
        setState({ update: e.status });
        break;
      case 'job-log-saved':
        // A finished job's log was saved (T70): its Show Log buttons appear.
        setState((s) => ({ jobLogs: { ...s.jobLogs, [e.log.jobId]: e.log } }));
        break;
      case 'browser-fallback':
        // Settings › Open sites in names a browser that is not installed (any more): one quiet line.
        toast({ kind: 'info', title: `${e.browser} isn’t installed`, message: 'Opened in the default browser instead.' }, 3600);
        break;
      case 'wp-admin-fallback':
        // T74: WP Admin could not log in by itself (main opened /wp-admin/ instead): one quiet line with the reason.
        toast({ kind: 'info', title: `Opened ${e.siteName}’s WP Admin without logging in`, message: e.reason }, 6400);
        break;
      case 'menu':
        runCommand(e.command, e);
        break;
    }
  });

  // T109: the shown site's leftover DB bridges again when the window comes back (a local file read in main, never a connection).
  window.addEventListener('focus', () => {
    const siteId = getState().selectedSiteId;
    if (siteId) void loadBridgeLeftovers(siteId);
    // T148: back from Terminal or Docker Desktop while the banner or checklist shows a problem: health again now (main's
    // own focus refresh waits 30 s between two). When all is green, nothing more is asked.
    if (prerequisitesNeedAttention(getState().health)) void refreshHealth();
  });

  const [info, settings, sites, replay, setup, update] = await Promise.all([
    api.app.info(),
    api.settings.get(),
    api.sites.list(),
    api.jobs.subscribe(),
    api.setup.states().catch(() => ({})),
    api.update.status().catch(() => undefined),
  ]);
  const jobs = Object.fromEntries(replay.jobs.map((j) => [j.id, j]));
  // A status pushed while this loaded is newer than the one fetched.
  setState({ info, settings, sites, setup, sitesLoaded: true, jobs, ...(update && !getState().update ? { update } : {}) });
  addJobEvents(replay.events);
  offerWhatsNew(info);
  void loadJobLogs();
  if (sites[0] && !getState().selectedSiteId) selectSite(firstSite(sites).id);
  // Shared with the menu-bar item's request in main; kept fresh afterwards by runtime-statuses / runtime-health events.
  // Each on its own (T148): a status list that fails (no DDEV) leaves the states unknown, and health still arrives, so
  // the window loads and says what's missing.
  const [statuses, health] = await Promise.all([api.runtime.statusAll().catch(() => undefined), api.runtime.health().catch(() => undefined)]);
  setState((s) => ({
    ...(statuses ? { statuses: replaceStatuses(s.statuses, statuses) } : {}),
    ...(health && !sameValue(s.health, health) ? { health } : {}),
  }));
}

/** Health from main once more (Check Again, the window back while a problem shows); every window also gets it as an event. */
export async function refreshHealth(): Promise<void> {
  try {
    const health = await api.runtime.health();
    setState((s) => (sameValue(s.health, health) ? {} : { health }));
  } catch {
    // Kept as it was: the next check, event or Check Again tries again.
  }
}

function firstSite(sites: Site[]): Site {
  return [...sites].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }))[0]!;
}

export async function refreshSites(): Promise<void> {
  const [sites, setup] = await Promise.all([api.sites.list(), api.setup.states().catch(() => getState().setup)]);
  setState((s) => ({
    sites,
    setup,
    selectedSiteId: s.selectedSiteId && sites.some((x) => x.id === s.selectedSiteId) ? s.selectedSiteId : sites[0]?.id,
  }));
  // Main answers the menu-bar item and every window with one request (T68). Failed (T148): the states stay as they were.
  const statuses = await api.runtime.statusAll().catch(() => undefined);
  if (statuses) setState((s) => ({ statuses: replaceStatuses(s.statuses, statuses) }));
}

export function selectSite(id: string): void {
  setState({ selectedSiteId: id });
  void loadHistory(id);
  void loadHints(id);
  void loadWpePrimaryDomains(id);
  void loadBridgeLeftovers(id);
}

/** Saved job logs (T70: Show Log, the Activity drawer's earlier jobs); best effort. Logs saved meanwhile (events) win. */
export async function loadJobLogs(): Promise<void> {
  try {
    const list = await api.logs.list();
    setState((s) => ({ jobLogs: { ...Object.fromEntries(list.map((h) => [h.jobId, h])), ...s.jobLogs } }));
  } catch {
    // Show Log simply does not appear
  }
}

/** The saved log of a job, in the log viewer sheet (Recent Syncs, the Activity drawer). */
export function openJobLog(jobId: string): void {
  setState({ sheet: { kind: 'job-log', jobId }, quickOpen: false });
}

export async function loadHistory(siteId: string): Promise<void> {
  try {
    const entries = await api.sync.history(siteId);
    setState((s) => ({ history: { ...s.history, [siteId]: entries } }));
  } catch {
    // history is best effort
  }
}

/**
 * T141: Reveal in Finder for a sync's backup, by history entry id and index (main finds the path and checks it). One
 * deleted since: the history is read again, so its row says Missing.
 */
export async function revealBackup(siteId: string, historyId: string, index: number): Promise<void> {
  try {
    await api.sync.revealBackup(siteId, historyId, index);
  } catch (err) {
    const gone = err instanceof ApiError && err.code === 'BACKUP_MISSING';
    toast({ kind: 'error', title: gone ? 'Backup not found' : 'Could not show the backup in Finder', message: errorMessage(err) });
    if (gone) await loadHistory(siteId);
  }
}

/** T142: latest backups request per site: an older answer arriving late never replaces a newer one. */
const backupsRequests = new Map<string, number>();

/**
 * T142: the site's backups (core's inventory, read in main: the snapshots listed without starting the site). Asked by
 * the site page's card and the Backups sheet, and again after a job that makes or changes backups ends. A failed read
 * keeps the list read before, with the reason.
 */
export async function loadBackups(siteId: string): Promise<void> {
  const seq = (backupsRequests.get(siteId) ?? 0) + 1;
  backupsRequests.set(siteId, seq);
  setState((s) => ({ backups: { ...s.backups, [siteId]: { ...s.backups[siteId], loading: true } } }));
  try {
    const value = await api.backups.list(siteId);
    if (backupsRequests.get(siteId) !== seq) return;
    setState((s) => ({ backups: { ...s.backups, [siteId]: { loading: false, value } } }));
  } catch (err) {
    if (backupsRequests.get(siteId) !== seq) return;
    setState((s) => {
      const before = s.backups[siteId]?.value;
      return { backups: { ...s.backups, [siteId]: { loading: false, error: errorMessage(err), ...(before ? { value: before } : {}) } } };
    });
  }
}

/** T142: the site's Backups sheet (it reads the list again as it opens). */
export function openBackups(siteId: string): void {
  setState({ sheet: { kind: 'backups', siteId }, quickOpen: false });
}

/** T142: Reveal in Finder for an item of the Backups sheet, by its id (main finds the file and checks it again). */
export async function revealBackupItem(siteId: string, itemId: string): Promise<void> {
  try {
    await api.backups.reveal(siteId, itemId);
  } catch (err) {
    const gone = err instanceof ApiError && (err.code === 'BACKUP_MISSING' || err.code === 'BACKUP_NOT_FOUND');
    toast({ kind: 'error', title: gone ? 'Backup not found' : 'Could not show the backup in Finder', message: errorMessage(err) });
    if (gone) await loadBackups(siteId);
  }
}

/** T142: Show Backups Folder: the site's folder in Navette's backups, shown in Finder (nothing is created). */
export async function showBackupsFolder(siteId: string): Promise<void> {
  try {
    await api.backups.showFolder(siteId);
  } catch (err) {
    const none = err instanceof ApiError && err.code === 'BACKUP_FOLDER_MISSING';
    toast({ kind: none ? 'info' : 'error', title: none ? 'No backups folder yet' : 'Could not show the backups folder', message: errorMessage(err) });
  }
}

/** Latest request per site: an older answer arriving late never replaces a newer one. */
const runsRequests = new Map<string, number>();

/**
 * GitHub Actions runs of the site's git-deployed environments (Recent Syncs). On demand only: when the
 * site is shown or its deploy settings change, and after a deploy job ends; never polled.
 */
export async function loadDeployRuns(siteId: string): Promise<void> {
  const seq = (runsRequests.get(siteId) ?? 0) + 1;
  runsRequests.set(siteId, seq);
  setState((s) => ({ deployRuns: { ...s.deployRuns, [siteId]: { ...s.deployRuns[siteId], loading: true } } }));
  const done = (patch: { value?: SiteDeployRuns; error?: string }) => {
    if (runsRequests.get(siteId) !== seq) return;
    setState((s) => ({ deployRuns: { ...s.deployRuns, [siteId]: { loading: false, ...patch } } }));
  };
  try {
    done({ value: await api.deploy.runs(siteId) });
  } catch (err) {
    done({ error: errorMessage(err) });
  }
}

export async function loadHints(siteId: string): Promise<void> {
  try {
    const hints = await api.sites.hints(siteId);
    setState((s) => ({ hints: { ...s.hints, [siteId]: hints } }));
  } catch {
    // hints are best effort
  }
}

/**
 * Install → primary domain of this site's own WP Engine environments (T55's Site URL inference). Main
 * reuses its installs cache, so this is cheap to call again when a site is shown; never throws (`{}`
 * when the API isn't configured or the lookup failed).
 */
export async function loadWpePrimaryDomains(siteId: string): Promise<void> {
  try {
    const domains = await api.wpengine.primaryDomains(siteId);
    setState((s) => ({ wpePrimaryDomains: { ...s.wpePrimaryDomains, [siteId]: domains } }));
  } catch {
    // best effort: the card/sheet fall back to the next source
  }
}

/**
 * T109: the DB bridges an earlier run left on the site's SFTP/FTP servers (the environment cards' line). Main reads
 * its local record only (never connects), so this is cheap to ask again after a sync, preview or test, and on focus.
 */
export async function loadBridgeLeftovers(siteId: string): Promise<void> {
  try {
    const leftovers = await api.environments.bridgeLeftovers(siteId);
    setState((s) => (sameValue(s.bridgeLeftovers[siteId], leftovers) ? {} : { bridgeLeftovers: { ...s.bridgeLeftovers, [siteId]: leftovers } }));
  } catch {
    // best effort: no line
  }
}

/** Jobs that connect to an environment's server, and so may remove (or leave) a DB bridge (T109). */
function connectsToServer(kind: string): boolean {
  return kind.startsWith('sync.') || kind.startsWith('sftp.') || kind.startsWith('ftp.');
}

/** A pushed job update: once the job has ended, its toast and what it changed (exported for test/sync-backups-toast.test.tsx). */
export function onJobFinished(jobId: string): void {
  const job = getState().jobs[jobId];
  if (!job || job.status === 'queued' || job.status === 'running') return;
  const siteId = typeof job.meta?.siteId === 'string' ? job.meta.siteId : undefined;
  // Previews, table lists and connection tests included (background jobs).
  if (siteId && connectsToServer(job.kind)) void loadBridgeLeftovers(siteId);
  // T142: a pull or push, a database job, a runtime change or a backups job made or changed backups: the site's list again
  // (only once something showed it: the site page's card or the Backups sheet).
  if (siteId && backupsRefreshAfter(job.kind) && getState().backups[siteId]) void loadBackups(siteId);
  if (isBackgroundJob(job)) return;
  const s = getState();
  // A deploy (or redeploy) started a GitHub Actions run: Recent Syncs lists it.
  if (job.kind === 'site.deploy' && siteId) void loadDeployRuns(siteId);
  // T78: a finished check is the site's report now (its result; else main's cache, unchanged by a cancel).
  if (job.kind === SITE_UPDATES_JOB_KIND && siteId) {
    if (job.status === 'succeeded' && isUpdatesReport(job.result)) {
      const report = job.result;
      setState((st) => ({ siteUpdates: { ...st.siteUpdates, [siteId]: report } }));
    } else void loadSiteUpdates(siteId);
    // The site page's section and the sheet show the outcome; a failed check (not a location: the whole job) still says so.
    if (job.status !== 'failed') return;
  }
  if (job.kind === 'site.adopt' && s.sheet?.kind === 'setup' && s.sheet.siteId === siteId) return; // the sheet shows the outcome
  if (job.kind === 'site.runtime' && s.sheet?.kind === 'runtime' && s.sheet.siteId === siteId) return;
  if (job.kind === 'site.create' && s.sheet?.kind === 'new-site') return; // the sheet shows the outcome
  if (job.kind === TEMPLATE_JOB_KIND && s.sheet?.kind === 'new-site') return; // T76: so does its template's
  if (job.kind === 'site.deploy' && s.sheet?.kind === 'deploy' && s.sheet.siteId === siteId) return; // the sheet shows the outcome
  if (job.kind === 'site.deploy' && job.status === 'succeeded') {
    const r = job.result as DeployResultView | undefined;
    const verb = deployModeOf(job) === 'redeploy' ? 'redeployed' : 'deployed';
    toast({ kind: 'success', title: job.title, message: `GitHub Actions ${verb} ${r?.pushedSha.slice(0, 7) ?? 'the commit'}${r?.demo ? ' · Demo backend: nothing was pushed' : ''}` });
    return;
  }
  if (job.kind === 'site.create' && job.status === 'succeeded') {
    const url = (job.result as { url?: unknown } | undefined)?.url;
    toast({ kind: 'success', title: job.title, ...(typeof url === 'string' ? { message: `Running at ${url.replace(/^https?:\/\//, '')}` } : {}) });
    return;
  }
  if (job.kind === TEMPLATE_JOB_KIND && job.status === 'succeeded') {
    toast({ kind: 'success', title: job.title, message: 'Template applied' });
    return;
  }
  if (job.kind === 'site.runtime' && job.status === 'succeeded') {
    toast({ kind: 'success', title: job.title });
    return;
  }
  // T147: where the export went, the snapshot an import took first, the snapshot's name.
  const dbSummary = job.status === 'succeeded' ? databaseJobSummary(job) : undefined;
  if (dbSummary) {
    toast({ kind: 'success', title: job.title, message: dbSummary }, 8000);
    return;
  }
  if (job.kind === 'site.adopt' && job.status === 'succeeded') {
    const url = (job.result as { url?: unknown } | undefined)?.url;
    toast({ kind: 'success', title: job.title, ...(typeof url === 'string' ? { message: `Running at ${url.replace(/^https?:\/\//, '')}` } : {}) });
    return;
  }
  if (isNothingToDo(job)) {
    // The destination already matched (T93, SYNC_NOTHING_TO_DO): nothing ran, an outcome rather than a failure.
    const envName = s.sites.find((x) => x.id === siteId)?.environments.find((e) => e.id === job.meta?.envId)?.name;
    toast({ kind: 'info', title: job.title, message: `${nothingToSyncText(syncDirectionOf(job.kind), envName)}.` });
  } else if (job.status === 'failed') {
    // Docker down (T79): what to do rather than DDEV's words.
    const failure: ToastInput = { kind: 'error', title: `${job.title} failed`, message: runtimeProblemHint(job.error?.code) ?? job.error?.message ?? 'See Activity for details.' };
    // T168: a failed pull or push keeps the backups it made (its history row's).
    if (syncDirectionOf(job.kind)) void keptBackups(job, siteId).then((kept) => toast(withKeptBackups(failure, kept, job.id), 8000));
    else toast(failure, 8000);
  } else if (job.status === 'cancelled') {
    // T168: a pull or push cancelled while Activity is closed says what it backed up before it stopped (nothing: no toast).
    if (syncDirectionOf(job.kind) && !s.activity.open) {
      void keptBackups(job, siteId).then((kept) => {
        if (kept) toast(withKeptBackups({ kind: 'info', title: `${job.title} cancelled` }, kept, job.id), 8000);
      });
    }
  } else if (job.status === 'succeeded' && job.kind.startsWith('sync.')) {
    const summary = jobSummary(getState(), job);
    // A push to an environment whose code GitHub deploys left that code out: offer its deploy.
    const env = job.kind === 'sync.push' && isSyncResult(job.result) ? s.sites.find((x) => x.id === siteId)?.environments.find((e) => e.id === job.meta?.envId) : undefined;
    const cd = env?.codeDeploy;
    const deployOffer =
      siteId && env && cd ? { action: { label: `Deploy ${deployNoun(cd.paths)} Too`, run: () => openDeploy(siteId, env.id) } } : {};
    // T168: its result lists its backups (the store's history has no row for it yet).
    const kept = jobBackups(job, siteId ? s.history[siteId] : undefined)?.items.length ?? 0;
    toast(withKeptBackups({ kind: 'success', title: job.title, ...(summary ? { message: summary } : {}), ...deployOffer }, kept, job.id), cd ? 15_000 : kept ? 8000 : undefined);
  }
}

type ToastInput = Parameters<typeof toast>[0];

/**
 * T168: how many backups a finished pull or push kept: its result's, else its history row's (a failed or cancelled one
 * has no result), read again when the store has no row for it yet (main announces the row once the job has ended).
 */
async function keptBackups(job: JobSnapshot, siteId: string | undefined): Promise<number> {
  const count = () => jobBackups(job, siteId ? getState().history[siteId] : undefined)?.items.length ?? 0;
  if (!siteId || count() > 0) return count();
  await loadHistory(siteId);
  return count();
}

/**
 * T168: a finished pull or push's toast says how many backups it kept ("2 backups kept") and offers Show Backups
 * (Activity on the job, which lists them), unless another offer (Deploy Theme Too) has its one button.
 */
function withKeptBackups(t: ToastInput, kept: number, jobId: string): ToastInput {
  if (kept === 0) return t;
  return {
    ...t,
    message: t.message ? `${t.message} · ${backupsKept(kept)}` : backupsKept(kept),
    ...(t.action ? {} : { action: { label: SHOW_BACKUPS_LABEL, run: () => openActivity(jobId) } }),
  };
}

// ---------------------------------------------------------------------------
// Site actions
// ---------------------------------------------------------------------------

/** Open "Set Up in Navette" (or the database re-import of a site already set up). */
export function openSetup(siteId: string, opts: { reimport?: boolean } = {}): void {
  setState({ sheet: { kind: 'setup', siteId, ...(opts.reimport ? { reimport: true } : {}) }, quickOpen: false });
}

/** Open the New Site sheet (a sheet already open stays: ⌘N never discards a form or a running job). */
export function openNewSite(mode?: 'blank' | 'environment'): void {
  if (getState().sheet) return;
  setState({ sheet: { kind: 'new-site', ...(mode ? { mode } : {}) }, quickOpen: false });
}

/** Settings › Check Now. A failed check is not an error here: it shows as the quiet status line (pushed by main). */
export async function checkForUpdates(): Promise<void> {
  try {
    await api.update.check();
  } catch (err) {
    toast({ kind: 'error', title: 'Could not check for updates', message: errorMessage(err) });
  }
}

/** "Restart to Update": main refuses while a sync, deploy, setup or runtime job runs (the button says why). */
export async function restartToUpdate(): Promise<void> {
  try {
    await api.update.restart();
  } catch (err) {
    toast({ kind: 'info', title: 'Restart later', message: errorMessage(err) });
  }
}

/** Open About Navette over the window or over Settings (see aboutSheet); any other sheet stays. */
export function openAbout(settingsTab?: Extract<Sheet, { kind: 'settings' }>['tab']): void {
  const sheet = aboutSheet(getState().sheet, settingsTab);
  if (sheet) setState({ sheet, quickOpen: false });
}

/** Help › Release Notes, About's link (T88): over the window, About or Settings (closing goes back there). */
export function openReleaseNotes(): void {
  const sheet = releaseNotesSheet(getState().sheet);
  if (sheet) setState({ sheet, quickOpen: false });
}

/** "What's New" of a downloaded update (T88: sidebar pill, Settings › General, the app menu). */
export function openUpdateNotes(): void {
  const sheet = updateNotesSheet(getState().sheet);
  if (sheet) setState({ sheet, quickOpen: false });
}

// ---------------------------------------------------------------------------
// Site updates (T78): read-only reports of core, plugin and theme updates
// ---------------------------------------------------------------------------

/** The site's last updates report from main's cache (nothing runs); `null` when never checked. Best effort. */
export async function loadSiteUpdates(siteId: string): Promise<void> {
  try {
    const report = await api.siteUpdates.cached(siteId);
    setState((s) => ({ siteUpdates: { ...s.siteUpdates, [siteId]: report } }));
  } catch {
    // the section stays as it was (the site was removed meanwhile)
  }
}

/** Every site's cached report (the overview): sites main has none for are `null`. Cache files only, no network. */
export async function loadUpdatesOverview(): Promise<void> {
  const reports = await api.siteUpdates.overview();
  setState((s) => ({ siteUpdates: { ...Object.fromEntries(s.sites.map((x) => [x.id, null])), ...reports } }));
}

/** Refresh / Check Now: queue the read-only check (a running one is shown instead). */
export async function checkSiteUpdates(siteId: string): Promise<void> {
  try {
    upsertJob(await api.siteUpdates.check(siteId));
  } catch (err) {
    toast({ kind: 'error', title: 'Could not check for updates', message: errorMessage(err) });
  }
}

/** A site's Updates sheet (site page, the overview's rows): over the overview (closing goes back), never another sheet. */
export function openSiteUpdates(siteId: string): void {
  const sheet = siteUpdatesSheet(getState().sheet, siteId);
  if (sheet) setState({ sheet, quickOpen: false });
}

/** Window › Site Updates, the menu-bar item's All Sites › Site Updates… (T78): over the window or an Updates sheet only. */
export function openUpdatesOverview(): void {
  const sheet = updatesOverviewSheet(getState().sheet);
  if (sheet) setState({ sheet, quickOpen: false });
}

/**
 * What main offers at launch (T88): after an update, "What's New in Navette <v>" with every version since the
 * one last seen (dismissing it records this one); after a fresh install, one welcome line (main already
 * recorded the version). Nothing to list (the bundled changelog has no entry in range): recorded silently.
 */
function offerWhatsNew(info: AppInfo): void {
  const offer = info.whatsNew;
  if (!offer || info.screenshotMode) return;
  if (offer.kind === 'welcome') {
    toast(
      {
        kind: 'info',
        title: `Welcome to Navette ${info.version}`,
        message: 'What’s new in each version is in Help › Release Notes.',
        action: { label: 'Release Notes', run: openReleaseNotes },
      },
      12_000,
    );
    void api.app.dismissWhatsNew().catch(() => undefined);
    return;
  }
  if (whatsNewVersions(bundledReleaseNotes(), info.version, offer.from).length === 0) {
    void api.app.dismissWhatsNew().catch(() => undefined);
    return;
  }
  // A sheet already open (a menu command won the race): offered again at the next launch.
  if (getState().sheet) return;
  setState({ sheet: { kind: 'whats-new', ...(offer.from ? { from: offer.from } : {}) }, quickOpen: false });
}

/** What's New dismissed (T88): the sheet closes, and main records the running version as seen (once). */
export function dismissWhatsNew(): void {
  if (getState().sheet?.kind === 'whats-new') setState({ sheet: undefined });
  void api.app.dismissWhatsNew().catch((err: unknown) => console.warn('[navette] could not record the version seen', err));
}

/** Open "Change PHP / Database / Local URL" on the given part. */
export function openRuntimeEdit(siteId: string, mode: RuntimeEditMode): void {
  setState({ sheet: { kind: 'runtime', siteId, mode }, quickOpen: false });
}

export async function loadSetupStates(): Promise<void> {
  try {
    setState({ setup: await api.setup.states() });
  } catch {
    // best effort: unknown states count as set up (the engine refuses a start that cannot work)
  }
}

export async function toggleRuntime(siteId: string): Promise<void> {
  const s = getState();
  if (activeJobForSite(s, siteId, 'runtime.') || activeJobForSite(s, siteId, 'site.')) return;
  // A Local site that was never copied cannot start: ⌘R opens the setup instead.
  if (!isSetUp(s, siteId)) {
    openSetup(siteId);
    return;
  }
  const running = s.statuses[siteId]?.state === 'running';
  try {
    await (running ? api.runtime.stop(siteId) : api.runtime.start(siteId));
  } catch (err) {
    toast({ kind: 'error', title: running ? 'Could not stop the site' : 'Could not start the site', message: errorMessage(err) });
  }
}

export async function restartRuntime(siteId: string): Promise<void> {
  if (!isSetUp(getState(), siteId)) return;
  try {
    await api.runtime.restart(siteId);
  } catch (err) {
    toast({ kind: 'error', title: 'Could not restart the site', message: errorMessage(err) });
  }
}

/** Icon requests in flight, per site (the header and Quick Open may ask at once), and the latest one's token. */
const iconRequests = new Map<string, Promise<void>>();
const latestIcon = new Map<string, object>();

/**
 * The site's own icon (T58), from main's cache: once per site unless `force` (main says it changed).
 * Nothing is asked while Settings › Show site icons is off. Never throws (no icon: the initials stay).
 */
export function loadSiteIcon(siteId: string, opts: { force?: boolean } = {}): Promise<void> {
  const s = getState();
  if (!siteIconsOn(s) || (!opts.force && siteId in s.siteIcons)) return Promise.resolve();
  const pending = iconRequests.get(siteId);
  if (pending && !opts.force) return pending;
  // Only the latest request per site lands (a forced reload wins over an older one still in flight).
  const token = {};
  const request = api.sites
    .icon(siteId)
    .catch(() => null)
    .then((icon) => {
      if (latestIcon.get(siteId) === token) setState((st) => ({ siteIcons: { ...st.siteIcons, [siteId]: icon } }));
    })
    .finally(() => {
      if (latestIcon.get(siteId) === token) {
        latestIcon.delete(siteId);
        iconRequests.delete(siteId);
      }
    });
  latestIcon.set(siteId, token);
  iconRequests.set(siteId, request);
  return request;
}

/** Active theme of a site and what its buttons launch (main asks WordPress when the site runs). */
export async function loadTheme(siteId: string): Promise<void> {
  try {
    const info = await api.sites.theme(siteId);
    setState((s) => ({ themes: { ...s.themes, [siteId]: info } }));
  } catch {
    // best effort: the theme card shows its empty state
  }
}

export async function openTheme(siteId: string, target: ThemeOpenTarget): Promise<void> {
  try {
    await api.shell.openTheme(siteId, { target });
  } catch (err) {
    toast({ kind: 'error', title: target === 'finder' ? 'Could not open the theme folder' : 'Could not open the terminal', message: errorMessage(err) });
  }
}

export async function openShell(target: ShellTarget): Promise<void> {
  try {
    await api.shell.open(target);
  } catch (err) {
    toast({ kind: 'error', title: 'Could not open', message: errorMessage(err) });
  }
}

/** Right-click or ⌥-click on a site link or WP Admin (T64, T74): main checks it and shows the native "Open in ▸" menu. */
export function showOpenInMenu(target: SiteLinkTarget): void {
  void api.shell.showOpenInMenu(target).catch((err: unknown) => toast({ kind: 'error', title: 'Could not open', message: errorMessage(err) }));
}

/**
 * Handlers of a site link (Open Site, WP Admin, the header URL, environment URLs): a click opens it in the
 * browser of Settings › Open sites in; ⌥-click or right-click shows "Open in ▸" for a one-off choice.
 * `target` is read at click time (undefined: nothing to open).
 */
export function siteLinkHandlers(target: () => SiteLinkTarget | undefined): {
  onClick: (e: { altKey: boolean }) => void;
  onContextMenu: (e: { preventDefault: () => void }) => void;
} {
  return {
    onClick: (e) => {
      const t = target();
      if (!t) return;
      if (e.altKey) showOpenInMenu(t);
      else void openShell(t);
    },
    onContextMenu: (e) => {
      e.preventDefault();
      const t = target();
      if (t) showOpenInMenu(t);
    },
  };
}

export function siteUrl(siteId: string, path = '/'): string | undefined {
  const s = getState();
  const site = s.sites.find((x) => x.id === siteId);
  if (!site) return undefined;
  const base = s.statuses[siteId]?.url ?? site.localUrl;
  return new URL(path, base).toString();
}

export function openSync(siteId: string, direction: SyncDirection, envId?: string): void {
  setState({ sheet: { kind: 'sync', siteId, direction, ...(envId ? { envId } : {}) }, quickOpen: false });
}

/**
 * WP Admin (T74): main builds the URL (a one-time login on a running site set up in Navette while Settings › General ›
 * "Log in to WP Admin automatically" is on; /wp-admin/ otherwise), in the browser of Settings › Open sites in.
 * `user`: Log In As…, a login main listed.
 */
export function openWpAdmin(siteId: string, user?: string): Promise<void> {
  return openShell({ kind: 'wpAdmin', siteId, ...(user !== undefined ? { user } : {}) });
}

/** Log In As… (T74, a site's context menu): its sheet, unless another sheet is open. */
export function openLoginAs(siteId: string): void {
  if (getState().sheet) return;
  setState({ sheet: { kind: 'login-as', siteId }, quickOpen: false });
}

// ---------------------------------------------------------------------------
// Database (T147): main shows the panels and keeps the paths; the renderer names the site
// ---------------------------------------------------------------------------

/** Why the site's database actions are unavailable now (a tooltip on the site page, a toast from the menu). */
export function databaseBlockerOf(s: ReturnType<typeof getState>, siteId: string): string | undefined {
  return databaseBlocker(s.setup[siteId], activeJobForSite(s, siteId));
}

/** From the menu: say why it can't run (the site page's buttons are disabled instead). */
function databaseRefused(siteId: string, title: string): boolean {
  const s = getState();
  const why = databaseBlockerOf(s, siteId);
  if (!why) return false;
  toast({ kind: 'info', title, message: why });
  return true;
}

/** Export Database…: main's save panel, then the job (Activity; the site starts first when stopped). Cancel: nothing. */
export async function exportDatabase(siteId: string): Promise<void> {
  if (getState().sheet || databaseRefused(siteId, 'Can’t export the database now')) return;
  try {
    await api.database.export(siteId);
  } catch (err) {
    toast({ kind: 'error', title: 'Could not export the database', message: errorMessage(err) });
  }
}

/** Import Database…: main's open panel, then the confirmation naming the site (Cancel is the default). */
export async function importDatabase(siteId: string): Promise<void> {
  if (getState().sheet || databaseRefused(siteId, 'Can’t import a database now')) return;
  try {
    const choice = await api.database.chooseImport(siteId);
    // A sheet opened meanwhile (the panel is modal to the window, the menu bar's item is not): it stays.
    if (!choice || getState().sheet) return;
    setState({ sheet: { kind: 'db-import', siteId, choice }, quickOpen: false });
  } catch (err) {
    toast({ kind: 'error', title: 'Could not import a database', message: errorMessage(err) });
  }
}

/** The confirmation's Import: a snapshot first, then the import, restored when it fails (the job's toast says so). */
export async function confirmDatabaseImport(siteId: string, choiceId: string): Promise<void> {
  const sheet = getState().sheet;
  if (sheet?.kind === 'db-import' && sheet.siteId === siteId) setState({ sheet: undefined });
  try {
    await api.database.import(siteId, choiceId);
  } catch (err) {
    toast({ kind: 'error', title: 'Could not import the database', message: errorMessage(err) });
  }
}

/** Take Snapshot: a restorable snapshot in the site's .ddev/db_snapshots (the site starts first when stopped). */
export async function takeSnapshot(siteId: string): Promise<void> {
  if (getState().sheet || databaseRefused(siteId, 'Can’t take a snapshot now')) return;
  try {
    await api.database.snapshot(siteId);
  } catch (err) {
    toast({ kind: 'error', title: 'Could not take a snapshot', message: errorMessage(err) });
  }
}

/** The site's running or queued database job (the site page's card shows its progress). */
export function activeDatabaseJob(s: ReturnType<typeof getState>, siteId: string) {
  return activeJobForSite(s, siteId, DB_JOB_PREFIX);
}

/** Delete Site… / Remove from Navette… (T72; main picks which): its sheet, unless another sheet is open. */
export function openDeleteSite(siteId: string): void {
  if (getState().sheet) return;
  setState({ sheet: { kind: 'delete', siteId }, quickOpen: false });
}

/** Open the Deploy sheet of an environment with code deploy settings (a sheet already open stays). */
export function openDeploy(siteId: string, envId: string): void {
  if (getState().sheet) return;
  setState({ sheet: { kind: 'deploy', siteId, envId }, quickOpen: false });
}

/** Add a site to the favorites or remove it (main checks the site; settings-changed updates every window). */
export async function setFavorite(siteId: string, favorite: boolean): Promise<void> {
  try {
    setState({ settings: await api.settings.setFavorite(siteId, favorite) });
  } catch (err) {
    toast({ kind: 'error', title: favorite ? 'Could not add to Favorites' : 'Could not remove from Favorites', message: errorMessage(err) });
  }
}

/** Latest request per site: an older answer arriving late never replaces a newer one. */
const suggestRequests = new Map<string, number>();

/**
 * WP Engine suggestions of a site without environments (site page card). Main reuses the API's install
 * list for a few minutes, so showing the site again is cheap; never throws (the status says why not).
 */
export async function loadWpeSuggestions(siteId: string): Promise<void> {
  const seq = (suggestRequests.get(siteId) ?? 0) + 1;
  suggestRequests.set(siteId, seq);
  try {
    const view = await api.wpengine.suggest(siteId);
    if (suggestRequests.get(siteId) === seq) setState((s) => ({ wpeSuggestions: { ...s.wpeSuggestions, [siteId]: view } }));
  } catch {
    // best effort (the site was removed meanwhile)
  }
}

/** Forget every loaded suggestion (WP Engine API credentials changed): site pages ask again. */
export function clearWpeSuggestions(): void {
  suggestRequests.clear();
  setState({ wpeSuggestions: {} });
}

/** "Not Now" on the "Found on WP Engine" card (kept per site in the settings), or show it again. */
export async function setWpeSuggestionsDismissed(siteId: string, dismissed: boolean): Promise<void> {
  try {
    setState({ settings: await api.settings.setWpeSuggestionsDismissed(siteId, dismissed) });
  } catch (err) {
    toast({ kind: 'error', title: 'Could not hide the suggestion', message: errorMessage(err) });
  }
}

/** "Found on WP Engine › Add": main checks the choice against the suggestion it computes again, then adds them. */
export async function addSuggestedEnvironments(siteId: string, choice: WpeSuggestionChoice, environments: readonly WpeEnvironmentSuggestion[]): Promise<boolean> {
  try {
    const site = await api.sites.addSuggestedEnvironments(siteId, choice);
    setState((s) => ({ sites: s.sites.map((x) => (x.id === site.id ? site : x)) }));
    void loadHints(siteId);
    const production = environments.some((e) => e.environment === 'production');
    toast({ kind: 'success', title: `Added ${describeSuggestedInstalls(environments)}`, message: production ? 'Production is protected: pushes ask for a typed confirmation.' : undefined }, 3200);
    return true;
  } catch (err) {
    toast({ kind: 'error', title: 'Could not add the WP Engine environments', message: errorMessage(err) });
    void loadWpeSuggestions(siteId);
    return false;
  }
}

/** The header star, Quick Open and Site › Toggle Favorite (⌘D). */
export function toggleFavorite(siteId: string): Promise<void> {
  return setFavorite(siteId, !isFavorite(getState(), siteId));
}

/** Sidebar row context menu: main shows it natively (the renderer sends only the site id). */
export function showSiteMenu(siteId: string): void {
  void api.sites.showMenu(siteId).catch(() => undefined);
}

export function openActivity(jobId?: string): void {
  setState((s) => ({ activity: { open: true, jobId: jobId ?? s.activity.jobId } }));
}

// ---------------------------------------------------------------------------
// Menu commands
// ---------------------------------------------------------------------------

/**
 * A menu, menu-bar or keyboard command. `target`: what main named with it (a job notification's site and
 * the job whose log to open, T71).
 */
export function runCommand(command: MenuCommand, target: { siteId?: string; logJobId?: string } = {}): void {
  if (command === 'job.show') {
    showNotifiedJob(target);
    return;
  }
  const s = getState();
  const siteId = s.selectedSiteId;
  // Commands that open over Settings or About (or replace Settings) get through; their own openers refuse other sheets.
  // A sheet with unsaved edits stays (T100: never replaced, its edits never silently lost).
  const overSheets: MenuCommand[] = ['settings.open', 'import.local', 'about.open', 'updates.show', 'release-notes.open', 'update-notes.open', 'site-updates.overview'];
  if (s.sheet && (s.sheetUnsaved || !overSheets.includes(command))) return;
  switch (command) {
    case 'quick-open':
      setState({ quickOpen: !s.quickOpen });
      return;
    case 'activity.toggle':
      setState({ activity: { ...s.activity, open: !s.activity.open } });
      return;
    case 'sidebar.toggle':
      setState({ sidebarHidden: !s.sidebarHidden });
      return;
    case 'import.local':
      setState({ sheet: { kind: 'import' }, quickOpen: false });
      return;
    case 'site.new':
      openNewSite();
      return;
    case 'settings.open':
      setState({ sheet: { kind: 'settings' }, quickOpen: false });
      return;
    case 'about.open':
      openAbout();
      return;
    case 'updates.show':
      // Check for Updates… (main runs the check): its progress and result show in Settings › General.
      setState({ sheet: { kind: 'settings', tab: 'general' }, quickOpen: false });
      return;
    case 'site.delete': {
      // T72: a site's context menu names its site (the selection may be another one); Site › Delete Site… the selected one.
      const id = target.siteId ?? siteId;
      if (id && s.sites.some((x) => x.id === id)) openDeleteSite(id);
      return;
    }
    case 'site.login-as': {
      // T74: a site's context menu names its site (the selection may be another one).
      const id = target.siteId ?? siteId;
      if (id && s.sites.some((x) => x.id === id)) openLoginAs(id);
      return;
    }
    case 'release-notes.open':
      openReleaseNotes();
      return;
    case 'update-notes.open':
      openUpdateNotes();
      return;
    case 'site-updates.overview':
      openUpdatesOverview();
      return;
  }
  if (!siteId) return;
  switch (command) {
    case 'site.toggle':
      void toggleRuntime(siteId);
      return;
    case 'site.restart':
      void restartRuntime(siteId);
      return;
    case 'site.pull':
      openSync(siteId, 'pull');
      return;
    case 'site.push':
      openSync(siteId, 'push');
      return;
    case 'site.open': {
      const url = siteUrl(siteId);
      if (url) void openShell({ kind: 'url', siteId, url });
      return;
    }
    case 'site.admin':
      // T74: main builds the URL (one-time login or /wp-admin/).
      void openWpAdmin(siteId);
      return;
    case 'site.reveal':
      void openShell({ kind: 'reveal', siteId });
      return;
    case 'site.editor':
      void openShell({ kind: 'editor', siteId });
      return;
    case 'site.favorite':
      void toggleFavorite(siteId);
      return;
    case 'site.db-export':
      void exportDatabase(siteId);
      return;
    case 'site.db-import':
      void importDatabase(siteId);
      return;
    case 'site.db-snapshot':
      void takeSnapshot(siteId);
      return;
  }
}

/**
 * A job notification was clicked (T71; main has shown and focused the window): select its site and open the
 * saved log of a job that failed or needs attention. A sheet already open (a form, a running job's own
 * sheet) stays: the log is also in Activity and Recent Syncs. Before the sites have loaded, the site is
 * selected anyway (bootstrap keeps a selection).
 */
function showNotifiedJob(target: { siteId?: string; logJobId?: string }): void {
  const s = getState();
  const { siteId, logJobId } = target;
  if (siteId && s.selectedSiteId !== siteId && (!s.sitesLoaded || s.sites.some((x) => x.id === siteId))) selectSite(siteId);
  if (logJobId && (!s.sheet || s.sheet.kind === 'job-log')) openJobLog(logJobId);
  else if (s.quickOpen) setState({ quickOpen: false });
}
