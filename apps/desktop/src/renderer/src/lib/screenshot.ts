/*
 * Dev-only screenshot driver (NAVETTE_SCREENSHOT_DIR). The main process calls
 * window.__navetteScreenshot(scene) and captures the window once it resolves.
 *
 * Each scene stages what it needs on screenshot mode's synthetic sites (src/shared/screenshots.ts,
 * added by main whatever the data dir holds): it picks its site by slug, starts or stops it, saves the
 * demo WP Engine references, … and reports ready only once the intended state is on screen. Main resets
 * the demo engines before each theme pass, so both passes stage the same sites. A thrown error counts as
 * not ready. Adding a scene: see the header of src/main/screenshots.ts.
 */
import { adoptedFrom } from '../../../shared/adopt';
import type { AdoptPlan } from '../../../shared/adopt';
import { SHOT_NEW_SITES, SHOT_QUICK_QUERY, SHOT_SITES, shotPathAliases } from '../../../shared/screenshots';
import type { ScreenshotScene, ShotSiteRole } from '../../../shared/screenshots';
import type { SiteBrowserSetting } from '../../../shared/browsers';
import type { JobLogHeader } from '../../../shared/job-logs';
import type { Environment, Site, WpeRefsInput } from '../../../shared/types';
import type { UpdateState, UpdateStatus } from '../../../shared/updates';
import { compareVersions, normalizeReleaseNotes } from '../../../shared/release-notes';
import {
  clearWpeSuggestions,
  importDatabase,
  loadBackups,
  loadBridgeLeftovers,
  loadDeployRuns,
  loadHints,
  loadHistory,
  loadSiteIcon,
  loadSiteUpdates,
  loadWpePrimaryDomains,
  refreshSites,
  selectSite,
} from './actions';
import { api } from './api';
import { bundledReleaseNotes } from './changelog';
import { setPathAliases } from './format';
import { getState, setState, upsertJob, waitForJob } from './store';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await wait(50);
  }
  return false;
}

// rAF stalls while the window is occluded: never wait on it alone.
const frame = () => Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), wait(120)]);
const isRunning = (s: Site) => getState().statuses[s.id]?.state === 'running';
const isProtected = (e: Environment) => e.protected ?? e.name === 'production';
const hasInstall = (e: Environment) => e.host.type !== 'wpengine' || !!e.host.install;
const wpeInstall = (e: Environment) => e.host.type === 'wpengine' && !!e.host.install;

/** The synthetic site of a role (main adds them all before the window loads). */
const shotSite = (role: ShotSiteRole): Site | undefined => getState().sites.find((s) => s.slug === SHOT_SITES[role]);
const planOf = (s: Site): Promise<AdoptPlan | undefined> => api.setup.plan(s.id).catch(() => undefined);
/** Adopt job the setup-progress scene started (site-after-setup shows its outcome). */
let setUpByScene: { siteId: string; jobId: string } | undefined;

/** Click an enabled element in the open sheet. */
function clickIn(selector: string, text?: string): boolean {
  const el = [...document.querySelectorAll<HTMLButtonElement>(`[role="dialog"] ${selector}`)].find((b) => !b.disabled && (text === undefined || b.textContent?.trim() === text));
  el?.click();
  return !!el;
}

const runtimePlan = () => document.querySelector('[data-runtime-plan]')?.getAttribute('data-runtime-plan');

/** Runtime sheet on `mode`, then `pick` (clicks) and wait for the plan of the picked change. */
async function runtimeScene(mode: 'php' | 'database' | 'localUrl', pick: (site: Site) => Promise<boolean>): Promise<Site | undefined> {
  reset();
  // Set up, on MySQL: the demo's MySQL → MariaDB change fails after its snapshot and leaves the site as it was.
  const site = shotSite('runtime');
  if (!site) return undefined;
  await show(site);
  if (!(await ensureRunning(site))) return undefined;
  await openFresh({ kind: 'runtime', siteId: site.id, mode });
  if (!(await waitFor(() => !!document.querySelector('[role="dialog"] [data-runtime-mode]') && !document.querySelector('[role="dialog"] .animate-spin')))) return undefined;
  if (!(await pick(site))) return undefined;
  await wait(50);
  return (await waitFor(() => runtimePlan() === 'ready')) ? site : undefined;
}

/** MariaDB 11.8 (a version this demo DDEV offers on Apple silicon). */
async function pickMariaDb(): Promise<boolean> {
  if (!clickIn('[role="radio"]', 'MariaDB')) return false;
  if (!(await waitFor(() => !!document.querySelector('[role="dialog"] [data-version="11.8"]')))) return false;
  return clickIn('[data-version="11.8"]');
}

function clickButton(label: string): boolean {
  const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === label && !b.disabled);
  button?.click();
  return !!button;
}

/** T78: check the (stopped, SFTP-only) site's updates, as Refresh does, and wait for that check's own report. */
async function checkStoppedSftpSite(site: Site): Promise<boolean> {
  const job = await api.siteUpdates.check(site.id);
  upsertJob(job);
  const done = await Promise.race([waitForJob(job.id), wait(10_000).then(() => undefined)]);
  return done?.status === 'succeeded';
}

/** Fraction of the copy step done in an adopt job (from its file progress events). */
function copyFraction(jobId: string | undefined): number {
  const events = jobId ? getState().jobEvents[jobId] : undefined;
  const last = events?.filter((e) => e.type === 'progress' && e.unit === 'file').at(-1);
  return last && last.type === 'progress' && last.total ? last.current / last.total : 0;
}

const adoptJobOf = (siteId: string) =>
  Object.values(getState().jobs)
    .filter((j) => j.kind === 'site.adopt' && j.meta?.siteId === siteId)
    .sort((a, b) => b.createdAt - a.createdAt)[0];

/** Start the site (demo start job) unless it runs; true once it does. Previews need it running. */
async function ensureRunning(site: Site): Promise<boolean> {
  if (isRunning(site)) return true;
  const job = await api.runtime.start(site.id);
  await Promise.race([waitForJob(job.id), wait(15_000)]);
  return waitFor(() => isRunning(site), 2000);
}

/** Stop the site (demo stop job) if it runs; true once it is stopped. */
async function ensureStopped(site: Site): Promise<boolean> {
  if (!isRunning(site)) return true;
  const job = await api.runtime.stop(site.id);
  await Promise.race([waitForJob(job.id), wait(15_000)]);
  return waitFor(() => !isRunning(site), 2000);
}

async function show(site: Site | undefined): Promise<void> {
  if (!site) return;
  selectSite(site.id);
  await Promise.all([loadHistory(site.id), loadHints(site.id), loadWpePrimaryDomains(site.id), loadSiteIcon(site.id), loadBridgeLeftovers(site.id)]);
  // The theme card loads on its own: wait until it has an answer. The header's site icon (T58), if any, is drawn.
  await waitFor(() => !!document.querySelector('[data-theme-card]:not([data-theme-card="loading"])'), 4000);
  await waitFor(() => getState().siteIcons[site.id] === null || iconsDrawn('main [data-site-icon] img', 1), 2000);
}

/** At least `count` site icons drawn (decoded, not broken) under `selector`. */
function iconsDrawn(selector: string, count: number): boolean {
  const images = [...document.querySelectorAll<HTMLImageElement>(selector)];
  return images.length >= count && images.every((img) => img.complete && img.naturalWidth > 0);
}

/** Demo WP Engine API references (the demo never runs `op`): a typo in the field name is its failure path. */
const WPE_REFS: WpeRefsInput = {
  user: 'op://Private/WP Engine API/username',
  password: 'op://Private/WP Engine API/credential',
  notificationEmail: 'you@example.com',
};
const wpeSection = () => document.querySelector('[data-wpe-api]')?.getAttribute('data-wpe-api');

/** Settings › Hosting with the given references saved, then Test Connection clicked; resolves once the result shows. */
async function wpeTestScene(refs: WpeRefsInput, expect: 'ok' | 'error'): Promise<boolean> {
  reset();
  await api.wpengine.saveRefs(refs);
  await openFresh({ kind: 'settings', tab: 'hosting' });
  if (!(await waitFor(() => wpeSection() === 'op'))) return false;
  await wait(100);
  if (!clickButton('Test Connection')) return false;
  return waitFor(() => !!document.querySelector(`[data-wpe-test="${expect}"]`));
}

/**
 * Studio Pivot's SFTP production in the environment sheet; with `until`, Test Connection clicked and
 * that result scrolled into view.
 */
async function sftpEnvScene(until?: string): Promise<boolean> {
  reset();
  const site = shotSite('sftp');
  const env = site?.environments.find((e) => e.host.type === 'sftp');
  if (!site || !env) return false;
  await show(site);
  await openFresh({ kind: 'env', siteId: site.id, envId: env.id });
  if (!(await waitFor(() => !!document.querySelector('[role="dialog"] input[aria-label="Password reference"]')))) return false;
  if (!until) return true;
  await wait(100);
  if (!clickButton('Test Connection')) return false;
  if (!(await waitFor(() => !!document.querySelector(`[role="dialog"] ${until}`)))) return false;
  document.querySelector(`[role="dialog"] ${until}`)?.scrollIntoView({ block: 'center' });
  await wait(150);
  return true;
}

/**
 * Add Environment on Studio Pivot, FTP chosen (FTPS by default) and its staging typed in (nothing is
 * saved); `then` stages the rest (a click) and names what to wait for, scrolled into view.
 */
async function ftpEnvScene(then?: () => string | undefined): Promise<boolean> {
  reset();
  const site = shotSite('sftp');
  if (!site) return false;
  await show(site);
  await openFresh({ kind: 'env', siteId: site.id });
  if (!(await waitFor(() => clickIn('[role="radio"]', 'FTP')))) return false;
  // The password from 1Password (a new environment starts on Keychain).
  if (!(await waitFor(() => clickIn('[role="radio"]', '1Password')))) return false;
  if (!(await waitFor(() => !!document.querySelector('[role="dialog"] input[aria-label="Password reference"]')))) return false;
  const fields: Array<[string, string]> = [
    ['Host name', 'ftp.studiopivot.example'],
    ['User', 'pivotstaging'],
    ['WordPress root', '/staging'],
    ['Public URL', 'https://staging.studiopivot.example'],
    ['Password reference', 'op://Private/Studio Pivot FTP/password'],
  ];
  if (!fields.every(([label, value]) => typeInto(label, value))) return false;
  if (!(await waitFor(() => !document.querySelector('[role="dialog"] [data-env-problem]')))) return false;
  if (!then) return true;
  await wait(100);
  const until = then();
  if (!until) return false;
  if (!(await waitFor(() => !!document.querySelector(`[role="dialog"] ${until}`)))) return false;
  document.querySelector(`[role="dialog"] ${until}`)?.scrollIntoView({ block: 'center' });
  await wait(150);
  return true;
}

/** Open a sheet as a fresh mount (reset + reopen of the same kind in one tick would reuse the mounted sheet). */
/** The open sheet's "Find on WP Engine…" list has loaded its installs. */
const installListShown = () => waitFor(() => !!document.querySelector('[role="dialog"] [data-wpe-install-list="ready"] [data-wpe-install]'));

async function openFresh(sheet: NonNullable<ReturnType<typeof getState>['sheet']>): Promise<void> {
  await waitFor(() => !document.querySelector('[role="dialog"]'), 1500);
  setState({ sheet });
}

function reset(): void {
  setState({ sheet: undefined, quickOpen: false, quickQuery: undefined, activity: { open: false }, toasts: [], updateOverride: undefined, shotHoverSiteId: undefined });
  document.querySelector('main > div.overflow-y-auto')?.scrollTo({ top: 0 });
}

/** The site's setup sheet with its dry run shown. */
async function setupSheet(site: Site): Promise<boolean> {
  await show(site);
  await openFresh({ kind: 'setup', siteId: site.id });
  return waitFor(() => !!document.querySelector('[data-setup-plan="ready"]'));
}

const notSetUp = (site: Site | undefined): site is Site => !!site && getState().setup[site.id] === 'not-set-up';

/** The next minor release after this build's version (the staged update scenes). */
function nextVersion(current: string): string {
  const [major = 0, minor = 0] = current.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  return `${major}.${minor + 1}.0`;
}

/**
 * Stage an update status (store override, cleared by reset()): screenshot mode's updater is disabled
 * and never pushes one, so the staged status stays until the next scene.
 */
function stageUpdate(state: (next: string) => UpdateState, extra: Partial<UpdateStatus> = {}): void {
  const current = getState().info?.version ?? '0.1.0';
  setState({
    updateOverride: { currentVersion: current, enabled: true, autoCheck: true, state: state(nextVersion(current)), ...extra },
  });
}

/** The whats-new scene's "updated from": two released versions before this build's (two versions listed). */
function shotWhatsNewFrom(): string | undefined {
  const current = getState().info?.version ?? '0.1.0';
  const upTo = bundledReleaseNotes().filter((v) => compareVersions(v.version, current) <= 0);
  return (upTo[2] ?? upTo.at(-1))?.version;
}

/** The update-ready-notes scene's release body (as GitHub gives it, checksums included): fictional, fixed. */
const SHOT_RELEASE_BODY = [
  '### Added',
  '- What’s New: the first launch after an update lists every version since the one you had, and **Help › Release Notes** keeps them all.',
  '- Before you restart to update, What’s New shows what the downloaded version brings.',
  '',
  '### Fixed',
  '- `navette status --all` lists sites whose runtime is stopped again.',
  '',
  '### SHA-256',
  '',
  '```',
  '0000000000000000000000000000000000000000000000000000000000000000  Navette-mac-apple-silicon.dmg',
  '```',
].join('\n');

/**
 * T148: the empty state of a first launch (no site in the store; the next scene's refreshSites() brings them back),
 * its checklist showing `until` (main sets the scene's NAVETTE_DEMO_HEALTH / NAVETTE_DEMO_SSH_IDENTITY).
 */
async function firstRunScene(until: () => boolean): Promise<boolean> {
  reset();
  setState({ sites: [], selectedSiteId: undefined });
  return waitFor(() => !!document.querySelector('[data-prerequisites]') && until());
}

const prerequisiteStatus = (id: string) => document.querySelector(`[data-prerequisites] [data-prerequisite="${id}"]`)?.getAttribute('data-status');

/**
 * T148: the main window's banner above a stopped site, showing the problem of `code` (main sets NAVETTE_DEMO_HEALTH),
 * with `inside` in its row when given. Without DDEV or Docker the status list fails: the site's state is then unknown.
 */
async function prerequisiteBannerScene(code: string, inside?: string): Promise<boolean> {
  reset();
  const site = shotSite('stopped');
  if (!site) return false;
  await show(site);
  if (!(await ensureStopped(site))) return false;
  const row = `[data-prerequisite-banner] [data-health-problem="${code}"]`;
  return waitFor(() => !!document.querySelector(inside ? `${row} ${inside}` : row) && document.querySelectorAll('[data-prerequisite-banner] [data-health-problem]').length === 1);
}

const scenes: Record<ScreenshotScene, () => Promise<boolean>> = {
  async site() {
    reset();
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    return ensureRunning(site);
  },
  async 'site-theme'() {
    reset();
    // Both environments deploy the theme with GitHub Actions (their cards offer Deploy Theme).
    const site = await stageCodeDeploy({ production: true, staging: true });
    if (!site) return false;
    await show(site);
    return waitFor(() => !!document.querySelector('[data-theme-card^="teams"]'), 4000);
  },
  async 'site-needs-install'() {
    reset();
    const site = shotSite('needsInstall');
    if (!site) return false;
    await show(site);
    return waitFor(() => !!document.querySelector('[data-find-install]'));
  },
  async 'site-not-set-up'() {
    reset();
    const site = shotSite('notSetUp');
    if (!notSetUp(site)) return false;
    await show(site);
    return waitFor(() => !!document.querySelector('[data-setup-callout="not-set-up"]'));
  },
  async 'setup-plan'() {
    reset();
    const site = shotSite('notSetUp');
    return notSetUp(site) && setupSheet(site);
  },
  async 'setup-folder-taken'() {
    reset();
    // The demo pretends an earlier copy of this site already holds its folder name.
    const site = shotSite('folderTaken');
    if (!notSetUp(site) || !(await planOf(site))?.copy?.destinationExists) return false;
    return setupSheet(site);
  },
  async 'setup-progress'() {
    reset();
    // Set up again in each theme pass (main resets the demo engines in between).
    setUpByScene = undefined;
    const site = shotSite('toSetUp');
    if (!notSetUp(site) || !(await setupSheet(site))) return false;
    await wait(200);
    const id = site.id;
    const previous = adoptJobOf(id)?.id; // the other theme pass's job
    if (!clickButton('Set Up Site')) return false;
    const started = () => {
      const job = adoptJobOf(id);
      return job && job.id !== previous ? job : undefined;
    };
    if (!(await waitFor(() => copyFraction(started()?.id) >= 0.45, 12000))) return false;
    setUpByScene = { siteId: id, jobId: started()!.id };
    return true;
  },
  async 'site-after-setup'() {
    reset();
    const site = shotSite('toSetUp');
    if (!site) return false;
    const id = site.id;
    // Run alone (NAVETTE_SCREENSHOT_ONLY), the setup-progress scene did not set it up: do it here.
    let jobId = setUpByScene?.siteId === id ? setUpByScene.jobId : undefined;
    if (!jobId && notSetUp(site)) jobId = (await api.setup.run(id)).id;
    if (!jobId) return false;
    await waitFor(() => !!getState().jobs[jobId], 2000);
    await Promise.race([waitForJob(jobId), wait(15_000)]);
    await refreshSites();
    const ok = await waitFor(() => {
      const s = getState().sites.find((x) => x.id === id);
      return !!s && !!adoptedFrom(s) && getState().setup[id] === 'set-up';
    });
    await show(getState().sites.find((s) => s.id === id));
    setState({ toasts: [] });
    await wait(150);
    document.querySelector('[data-copied-from]')?.scrollIntoView({ block: 'nearest' });
    return ok && !!document.querySelector('[data-copied-from]');
  },
  async 'push-preview'() {
    reset();
    // With WP Engine API credentials, the preview lists the backup point and cache purge.
    await api.wpengine.saveRefs(WPE_REFS);
    const site = shotSite('showcase');
    const env = site?.environments.find((e) => isProtected(e) && wpeInstall(e));
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'push', envId: env.id, autoPreview: true });
    return waitFor(() => !!document.querySelector('[aria-label="Confirmation phrase"]') || !!document.querySelector('[data-plan-ready]'));
  },
  async 'pull-stopped'() {
    reset();
    // A stopped site with a pullable environment: the sheet offers "Start Site and Pull".
    const site = shotSite('stopped');
    if (!site || !site.environments.some(hasInstall)) return false;
    await show(site);
    if (!(await ensureStopped(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull' });
    return waitFor(() => !!document.querySelector('[data-local-notice="stopped"]'));
  },
  async activity() {
    reset();
    // A real demo job: pull from a non-protected environment, captured mid-flight.
    const target = shotSite('showcase');
    const env = target?.environments.find((e) => !isProtected(e) && wpeInstall(e));
    if (!target || !env) return false;
    await show(target);
    if (!(await ensureRunning(target))) return false;
    // Something to show in the job list too.
    const other = shotSite('sftp');
    if (other && !isRunning(other)) await api.runtime.start(other.id).catch(() => undefined);
    const plan = await api.sync.plan({ siteId: target.id, envId: env.id, direction: 'pull', files: { paths: ['wp-content'] }, db: { mode: 'full' } });
    const job = await api.sync.execute(plan.id, plan.confirmationPhrase ? { confirmation: plan.confirmationPhrase } : undefined);
    setState({ activity: { open: true, jobId: job.id }, toasts: [] });
    const ok = await waitFor(() => (getState().jobEvents[job.id]?.filter((e) => e.type === 'log').length ?? 0) > 26, 12000);
    setState({ toasts: [] });
    return ok;
  },
  async import() {
    reset();
    // WP Engine API not connected: the sites Local gave no environment get the Settings › Hosting hint.
    await api.wpengine.remove().catch(() => undefined);
    await openFresh({ kind: 'import' });
    return waitFor(() => !!document.querySelector('table tbody tr') && !!document.querySelector('[role="dialog"] [data-wpe-hint]'));
  },
  async settings() {
    reset();
    await openFresh({ kind: 'settings', tab: 'general' });
    return waitFor(() => !!document.querySelector('[role="dialog"]'));
  },
  async 'settings-wpe-empty'() {
    reset();
    await api.wpengine.remove().catch(() => undefined);
    await openFresh({ kind: 'settings', tab: 'hosting' });
    return waitFor(() => wpeSection() === 'none');
  },
  'settings-wpe-connected'() {
    return wpeTestScene(WPE_REFS, 'ok');
  },
  'settings-wpe-error'() {
    return wpeTestScene({ ...WPE_REFS, password: 'op://Private/WP Engine API/credentail' }, 'error');
  },
  async 'env-find-install'() {
    reset();
    await api.wpengine.saveRefs(WPE_REFS);
    // WP Engine environments with no install name but a WP Engine site id (from Local).
    const site = shotSite('needsInstall');
    if (!site?.environments.some((e) => e.host.type === 'wpengine' && !e.host.install && !!e.host.wpeSiteId)) return false;
    await show(site);
    if (!(await waitFor(() => !!document.querySelector('[data-find-install]')))) return false;
    document.querySelector<HTMLButtonElement>('[data-find-install]')?.click();
    return installListShown();
  },
  async 'settings-connections'() {
    reset();
    await openFresh({ kind: 'settings', tab: 'connections' });
    return waitFor(() => !!document.querySelector('[data-ssh-identity="ready"]'));
  },
  async 'settings-connections-missing'() {
    reset();
    // Main sets NAVETTE_DEMO_SSH_IDENTITY=missing for this scene.
    await openFresh({ kind: 'settings', tab: 'connections' });
    return waitFor(() => !!document.querySelector('[data-ssh-identity="missing"] [data-ssh-fix]'));
  },
  async 'env-ssh-identity'() {
    reset();
    const site = shotSite('showcase');
    const env = site?.environments.find(wpeInstall);
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'env', siteId: site.id, envId: env.id });
    return waitFor(() => !!document.querySelector('[role="dialog"] [role="switch"]'));
  },
  async 'sync-ssh-key-missing'() {
    reset();
    // Main sets NAVETTE_DEMO_SSH_IDENTITY=missing: the demo preview fails like core's preflight.
    const site = shotSite('showcase');
    const env = site?.environments.find((e) => wpeInstall(e) && !isProtected(e));
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id, autoPreview: true });
    if (!(await waitFor(() => !!document.querySelector('[data-ssh-identity-error] [data-ssh-fix]')))) return false;
    await wait(450); // smooth scroll to the banner
    return true;
  },
  async 'runtime-php'() {
    const site = await runtimeScene('php', (s) => Promise.resolve(clickIn(`[data-version="${s.runtime.php === '8.4' ? '8.3' : '8.4'}"]`)));
    return !!site;
  },
  async 'runtime-database'() {
    return !!(await runtimeScene('database', pickMariaDb));
  },
  async 'runtime-url-admin'() {
    // `<slug>.test`: outside ddev.site, so the plan announces the macOS administrator dialog.
    const site = await runtimeScene('localUrl', (s) => Promise.resolve(clickIn('button', `Use ${s.slug}.test`)));
    return !!site && waitFor(() => !!document.querySelector('[data-runtime-what]'));
  },
  async 'runtime-progress'() {
    const site = await runtimeScene('database', pickMariaDb);
    if (!site) return false;
    await wait(100);
    if (!clickButton('Apply Change')) return false;
    return waitFor(() => !!document.querySelector('[data-runtime-phase="running"] [data-step="start"][data-step-state="active"]'), 15_000);
  },
  async 'runtime-failed'() {
    // The progress scene's change fails while the database imports (demo: a dropped connection); the sheet stays open.
    // Run alone (NAVETTE_SCREENSHOT_ONLY), start that change here.
    if (!document.querySelector('[role="dialog"] [data-runtime-phase]') && !(await scenes['runtime-progress']())) return false;
    return waitFor(() => !!document.querySelector('[data-runtime-phase="failed"]') && !!document.querySelector('[data-runtime-restore]'), 20_000);
  },
  async 'runtime-disabled'() {
    reset();
    const site = shotSite('notSetUp');
    if (!notSetUp(site)) return false;
    await show(site);
    const edit = document.querySelector<HTMLButtonElement>('[data-runtime-edit="php"]');
    edit?.scrollIntoView({ block: 'center' });
    await wait(100);
    return !!edit?.disabled;
  },
  async 'quick-open'() {
    reset();
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    setState({ quickOpen: true, quickQuery: SHOT_QUICK_QUERY });
    return waitFor(() => document.querySelector<HTMLInputElement>('input[placeholder^="Jump to a site"]')?.value === SHOT_QUICK_QUERY);
  },
  async 'new-site-blank'() {
    const { name, locale } = SHOT_NEW_SITES.blank;
    return newSiteScene('blank', [
      ['Name', name],
      ['Language', locale],
    ]);
  },
  async 'new-site-environment'() {
    const { name, install } = SHOT_NEW_SITES.clone;
    // Saved references: the form offers "Find on WP Engine…".
    await api.wpengine.saveRefs(WPE_REFS);
    return newSiteScene('environment', [
      ['Name', name],
      ['Install name', install],
    ]);
  },
  async 'new-site-folder-exists'() {
    // The demo pretends `sandbox` is already in the sites folder: blocker, and the suggested free name.
    return (await newSiteScene('blank', [['Name', SHOT_NEW_SITES.folderTaken.name]], 'blocked')) && waitFor(() => !!document.querySelector('[data-new-site-folder-taken]'));
  },
  async 'new-site-progress'() {
    // Created again in each theme pass (main's demo reset removes the site in between).
    if (!(await scenes['new-site-environment']())) return false;
    await wait(100);
    // Jobs of earlier passes are still in the store: follow only the one this click starts.
    const earlier = new Set(createJobs().map((j) => j.id));
    if (!clickIn('[data-new-site-create]')) return false;
    // The pull's file transfer, about a third done.
    return waitFor(() => pullFraction(earlier) > 0.35, 25_000);
  },
  async 'new-site-success'() {
    // Run alone (NAVETTE_SCREENSHOT_ONLY): create the site here.
    if (!document.querySelector('[role="dialog"] [data-new-site-phase]') && !(await scenes['new-site-progress']())) return false;
    return waitFor(() => !!document.querySelector('[data-new-site-phase="done"]'), 25_000);
  },
  async 'env-code-deploy'() {
    reset();
    // Staging without settings: the sheet offers the deploy the demo detects for it.
    const site = await stageCodeDeploy({ production: true, staging: false });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'env', siteId: site.id, envId: env.id });
    if (!(await waitFor(() => !!document.querySelector('[role="dialog"] [data-code-deploy-candidate]')))) return false;
    document.querySelector('[role="dialog"] [data-code-deploy-section]')?.scrollIntoView({ block: 'end' });
    await wait(100);
    return true;
  },
  async 'deploy-preview'() {
    reset();
    // Protected production: the preview asks for the typed confirmation, as a push does.
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'production');
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'deploy', siteId: site.id, envId: env.id });
    return waitFor(() => !!document.querySelector('[data-deploy-phase="ready"]') && !!document.querySelector('[aria-label="Confirmation phrase"]'));
  },
  async 'deploy-running'() {
    reset();
    // Main sets NAVETTE_DEMO_DEPLOY=run-fails: captured while the deploy job runs (deploy-failed shows its end).
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'deploy', siteId: site.id, envId: env.id });
    if (!(await waitFor(() => !!document.querySelector('[data-deploy-phase="ready"] [data-deploy-commit]')))) return false;
    await wait(100);
    if (!clickIn('[data-deploy-run]')) return false;
    return waitFor(() => !!document.querySelector('[data-deploy-phase="running"] [data-actions-job="deploy"][data-actions-state="active"]'), 15_000);
  },
  async 'deploy-failed'() {
    // The running scene's deploy fails in its GitHub Actions deploy job; the sheet stays open.
    // Run alone (NAVETTE_SCREENSHOT_ONLY), start that deploy here.
    if (!document.querySelector('[role="dialog"] [data-deploy-phase="running"]') && !(await scenes['deploy-running']())) return false;
    return waitFor(() => !!document.querySelector('[data-deploy-phase="failed"][data-deploy-error="DEPLOY_RUN_FAILED"]'), 20_000);
  },
  async 'push-code-excluded'() {
    reset();
    // Staging deploys the theme with GitHub Actions: the push preview leaves it out and says so.
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'push', envId: env.id, autoPreview: true });
    return waitFor(() => !!document.querySelector('[data-plan-ready] [data-code-deployed]'), 10_000);
  },
  async 'redeploy-offer'() {
    reset();
    // Main sets NAVETTE_DEMO_DEPLOY=up-to-date: nothing new on protected production, redeploy behind the typed confirmation.
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'production');
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'deploy', siteId: site.id, envId: env.id });
    return waitFor(() => !!document.querySelector('[data-deploy-phase="ready"] [data-deploy-up-to-date="redeploy"]') && !!document.querySelector('[aria-label="Confirmation phrase"]'));
  },
  async 'redeploy-unavailable'() {
    reset();
    // NAVETTE_DEMO_DEPLOY=up-to-date-no-dispatch: the workflow only runs on push, so no redeploy (one line says why).
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'deploy', siteId: site.id, envId: env.id });
    return waitFor(() => !!document.querySelector('[data-deploy-phase="ready"] [data-redeploy-unavailable="no-dispatch"]'));
  },
  async 'redeploy-running'() {
    reset();
    // NAVETTE_DEMO_DEPLOY=up-to-date: staging redeploys its commit, captured while the run is followed (recent-syncs-deploys lists it).
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    await show(site);
    await openFresh({ kind: 'deploy', siteId: site.id, envId: env.id });
    if (!(await waitFor(() => !!document.querySelector('[data-deploy-phase="ready"] [data-deploy-up-to-date="redeploy"]')))) return false;
    await wait(100);
    if (!clickIn('[data-deploy-redeploy]')) return false;
    return waitFor(() => !!document.querySelector('[data-deploy-phase="running"] [data-actions-job="deploy"][data-actions-state="active"]'), 15_000);
  },
  async 'recent-syncs-deploys'() {
    // Recent Syncs of the theme site: the redeploy above (Navette), the demo's runs started outside Navette, a push.
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    const deployJob = () => Object.values(getState().jobs).find((j) => j.kind === 'site.deploy' && j.meta?.siteId === site.id && j.meta.mode === 'redeploy');
    if (!deployJob()) {
      // Run alone (NAVETTE_SCREENSHOT_ONLY): redeploy staging here.
      const plan = await api.deploy.plan(site.id, env.id);
      await api.deploy.run(plan.id, { redeploy: true });
      if (!(await waitFor(() => !!deployJob()))) return false;
    }
    if ((await waitForJob(deployJob()!.id)).status !== 'succeeded') return false;
    reset();
    await show(site);
    // A files push to staging (the theme stays with GitHub Actions): an ordinary push row.
    if (!(await ensureRunning(site))) return false;
    const plan = await api.sync.plan({ siteId: site.id, envId: env.id, direction: 'push', files: { paths: ['wp-content/uploads'] } });
    const push = await api.sync.execute(plan.id, plan.confirmationPhrase ? { confirmation: plan.confirmationPhrase } : undefined);
    if ((await waitForJob(push.id)).status !== 'succeeded') return false;
    setState({ toasts: [] });
    const rows = (kind: string) => document.querySelectorAll(`[data-recent-syncs] [data-recent-row="${kind}"]`).length;
    if (!(await waitFor(() => rows('deploy') > 0 && rows('run') > 0 && rows('sync') > 0 && !document.querySelector('[data-runs-loading]'), 10_000))) return false;
    // The push's toast (it offers Deploy Theme Too) comes after its job ends: cleared once it is there.
    await waitFor(() => getState().toasts.length > 0, 2000);
    setState({ toasts: [] });
    document.querySelector('[data-recent-syncs]')?.scrollIntoView({ block: 'end' });
    await wait(150);
    return true;
  },
  async about() {
    reset();
    // Over the showcase site, as when About Navette is chosen from the app menu.
    await show(shotSite('showcase'));
    await openFresh({ kind: 'about' });
    return waitFor(() => !!document.querySelector('[data-about-version]')?.textContent?.startsWith('Version') && !!document.querySelector<HTMLImageElement>('[data-about] img')?.complete);
  },
  async 'update-available'() {
    reset();
    // Found by the automatic check, downloading in the background: the sidebar shows its progress.
    await show(shotSite('showcase'));
    stageUpdate((version) => ({ kind: 'downloading', version, percent: 42 }), {
      lastCheck: { at: new Date(Date.now() - 60_000).toISOString(), result: 'available', version: nextVersion(getState().info?.version ?? '0.1.0') },
    });
    return waitFor(() => !!document.querySelector('[data-update-pill="downloading"]'));
  },
  async 'update-ready'() {
    reset();
    // Downloaded: installs on quit, or now from the sidebar (no sync or deploy running).
    await show(shotSite('showcase'));
    stageUpdate((version) => ({ kind: 'ready', version }), { restart: { allowed: true } });
    return waitFor(() => !!document.querySelector('[data-update-pill="ready"]'));
  },
  async 'release-notes'() {
    reset();
    // Help › Release Notes over the showcase site: the bundled CHANGELOG.md, newest first, the installed one marked.
    await show(shotSite('showcase'));
    await openFresh({ kind: 'release-notes' });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-release-notes="ready"] [data-release-version]'));
  },
  async 'whats-new'() {
    reset();
    // The first launch after an update from two versions back. reset() closes it without recording anything.
    await show(shotSite('showcase'));
    const from = shotWhatsNewFrom();
    if (!from) return false;
    await openFresh({ kind: 'whats-new', from });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-whats-new] ~ div [data-release-version]'));
  },
  async 'update-ready-notes'() {
    reset();
    // Downloaded, with its release notes (parsed like electron-updater's), opened from the sidebar's What's New.
    await show(shotSite('showcase'));
    stageUpdate((version) => ({ kind: 'ready', version, notes: normalizeReleaseNotes(SHOT_RELEASE_BODY, { version, date: '2026-12-15' }) }), { restart: { allowed: true } });
    if (!(await waitFor(() => !!document.querySelector('[data-update-notes-link]')))) return false;
    await openFresh({ kind: 'update-notes' });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-update-notes="ready"] [data-release-version]'));
  },
  async 'update-error'() {
    reset();
    // The last check failed (offline): one quiet line in Settings › General, nothing anywhere else.
    const message = 'Couldn’t reach GitHub. Navette tries again later.';
    stageUpdate(() => ({ kind: 'error', code: 'offline', message }), {
      lastCheck: { at: new Date(Date.now() - 2 * 60_000).toISOString(), result: 'error', message },
    });
    await show(shotSite('showcase'));
    await openFresh({ kind: 'settings', tab: 'general' });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-update-state="error"]'));
  },
  'env-sftp'() {
    return sftpEnvScene();
  },
  'env-sftp-test-ok'() {
    // The demo is reset before each theme pass: the first connection trusts the host key.
    return sftpEnvScene('[data-sftp-test="ok"] [data-sftp-fingerprint="new"]');
  },
  'env-sftp-hostkey-changed'() {
    // Main sets NAVETTE_DEMO_SFTP=hostkey-changed: the server presents another key than the pinned one.
    return sftpEnvScene('[data-sftp-hostkey="changed"]');
  },
  'env-ftp'() {
    return ftpEnvScene();
  },
  'env-ftp-plain'() {
    // Unprotected staging: "Plain FTP — not encrypted" shows its opt-in and warning (unchecked).
    return ftpEnvScene(() => (clickIn('[role="radio"]', 'Plain FTP — not encrypted') ? '[data-ftp-plain="opt-in"]' : undefined));
  },
  'env-ftp-untrusted'() {
    // Main sets NAVETTE_DEMO_FTP=self-signed: Test Connection reports the certificate and offers to trust it.
    return ftpEnvScene(() => (clickButton('Test Connection') ? '[data-ftp-cert="untrusted"]' : undefined));
  },
  async 'import-wpe-suggestions'() {
    reset();
    // Connected: strong matches preselected (Théâtre Odyssée, or the e2e seed's Studio Lumen), a possible one and a tie unchecked.
    await api.wpengine.saveRefs(WPE_REFS);
    await openFresh({ kind: 'import' });
    const preselected = () => document.querySelector('[role="dialog"] [data-wpe-suggestions] [role="checkbox"][aria-checked="true"]');
    return waitFor(() => !!preselected() && !document.querySelector('[role="dialog"] [data-wpe-loading]'));
  },
  'site-wpe-suggestion'() {
    return wpeSuggestionScene(true, '[data-wpe-suggestion="ready"]');
  },
  'site-wpe-hint'() {
    return wpeSuggestionScene(false, '[data-wpe-hint]');
  },
  async 'sidebar-favorites'() {
    reset();
    // Two favorites with different rows: running, and stopped with the "needs install name" badge.
    const showcase = shotSite('showcase');
    const needsInstall = shotSite('needsInstall');
    if (!showcase || !needsInstall) return false;
    await setFavorites([showcase.id, needsInstall.id]);
    await show(showcase);
    if (!(await ensureRunning(showcase))) return false;
    const favorites = () => [...document.querySelectorAll('[data-sidebar-section="Favorites"] [data-site]')].map((el) => el.getAttribute('data-site'));
    return waitFor(() => favorites().length === 2 && favorites().includes(showcase.id) && !!document.querySelector('[data-favorite="on"]'));
  },

  async 'site-icon'() {
    reset();
    // Marché Lumière: its docroot's favicon.ico embeds a 16 px PNG (ignored) and a 128 px one (shown).
    const site = shotSite('runtime');
    if (!site) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    return waitFor(() => iconsDrawn('main [data-site-icon="favicon-ico"] img', 1));
  },
  async 'quick-open-icons'() {
    reset();
    // The three sites with an icon run (listed first, then the stopped ones with their status dot only).
    const withIcons = (['theme', 'showcase', 'runtime'] as const).map(shotSite);
    if (withIcons.some((s) => !s)) return false;
    for (const site of withIcons) if (!(await ensureRunning(site!))) return false;
    await Promise.all(withIcons.map((s) => loadSiteIcon(s!.id)));
    await show(shotSite('runtime'));
    setState({ quickOpen: true, quickQuery: '' });
    return waitFor(() => iconsDrawn('[data-quick-open] [data-site-icon] img', 3));
  },

  async 'sidebar-row-hover'() {
    reset();
    // A stopped site shown; the running showcase row (Running section) drawn as hovered: its Stop button shows.
    const shown = shotSite('stopped');
    const showcase = shotSite('showcase');
    if (!shown || !showcase) return false;
    if (!(await ensureRunning(showcase))) return false;
    await show(shown);
    setState({ shotHoverSiteId: showcase.id });
    const stop = () => document.querySelector<HTMLElement>(`[data-sidebar-section="Running"] [data-site-row="${showcase.id}"][data-hover] [data-site-runtime="stop"]`);
    return waitFor(() => {
      const button = stop();
      return !!button && getComputedStyle(button).opacity === '1';
    });
  },
  async 'env-add-find-install'() {
    reset();
    await api.wpengine.saveRefs(WPE_REFS);
    // Production and staging linked to one WP Engine site: Add Environment preselects Development, whose
    // install there is the best match; the other two read "Already added".
    const site = shotSite('runtime');
    if (!site?.environments.some((e) => e.host.type === 'wpengine' && !!e.host.wpeSiteId)) return false;
    await show(site);
    await openFresh({ kind: 'env', siteId: site.id });
    if (!(await waitFor(() => clickIn('[data-find-on-wpe]')))) return false;
    return installListShown();
  },
  async 'settings-browser'() {
    reset();
    // Screenshot mode lists fixture browsers (generic drawn icons, never a real detection): Firefox, a Gecko browser.
    await setSiteBrowser('org.mozilla.firefox');
    await show(shotSite('showcase'));
    await openFresh({ kind: 'settings', tab: 'general' });
    const field = () => document.querySelector<HTMLElement>('[role="dialog"] [data-site-browser="org.mozilla.firefox"]');
    if (!(await waitFor(() => !!field() && iconsDrawn('[role="dialog"] [data-browser-icon]', 1) && !!document.querySelector('[role="dialog"] [data-browser-hint="gecko"]')))) return false;
    // The field's row in the middle of the sheet (General scrolls).
    field()?.scrollIntoView({ block: 'center' });
    return true;
  },
  async 'job-log'() {
    reset();
    // The activity scene's pull of the showcase site (finished by now), or one run here (NAVETTE_SCREENSHOT_ONLY).
    const site = shotSite('showcase');
    const env = site?.environments.find((e) => !isProtected(e) && wpeInstall(e));
    if (!site || !env) return false;
    await show(site);
    if (!latestLog('sync.pull', site, 'succeeded')) {
      if (!(await ensureRunning(site))) return false;
      const plan = await api.sync.plan({ siteId: site.id, envId: env.id, direction: 'pull', files: { paths: ['wp-content'] }, db: { mode: 'full' } });
      const job = await api.sync.execute(plan.id, plan.confirmationPhrase ? { confirmation: plan.confirmationPhrase } : undefined);
      if ((await waitForJob(job.id)).status !== 'succeeded' || !(await waitFor(() => !!getState().jobLogs[job.id], 4000))) return false;
    }
    setState({ toasts: [] });
    await openFresh({ kind: 'job-log', jobId: latestLog('sync.pull', site, 'succeeded')!.jobId });
    if (!(await waitFor(() => !!document.querySelector('[data-job-log="ready"]')))) return false;
    if (!typeInto('Search log', SHOT_LOG_QUERY)) return false;
    const found = await waitFor(() => Number(document.querySelector('[data-log-matches]')?.getAttribute('data-log-matches')) > 0 && !!document.querySelector('[data-log-body] mark'));
    // A hidden window paints late: give the filtered list a moment to reach the captured frame.
    await wait(300);
    return found;
  },
  async 'delete-site'() {
    reset();
    // The showcase site (set up, running): the steps listed, its name typed, Delete Site enabled. Never clicked.
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    await openFresh({ kind: 'delete', siteId: site.id });
    if (!(await waitFor(() => !!document.querySelector('[data-delete-sheet="delete"] ~ [data-delete-plan="ready"] [data-delete-steps]')))) return false;
    if (!typeInto('Confirmation phrase', site.name)) return false;
    return waitFor(() => !!document.querySelector<HTMLButtonElement>('[role="dialog"] [data-delete-confirm]:not(:disabled)'));
  },
  async 'remove-from-navette'() {
    reset();
    // A Local site never set up: Remove from Navette only (its folder is Local's and stays).
    const site = shotSite('notSetUp');
    if (!notSetUp(site)) return false;
    await show(site);
    await openFresh({ kind: 'delete', siteId: site.id });
    return waitFor(() => !!document.querySelector('[data-delete-sheet="remove"] ~ [data-delete-plan="ready"] [data-delete-remove="local"]'));
  },
  async 'settings-runtime'() {
    reset();
    // Node and npm (T94): main's fixture values (a fictional nvm folder), never this Mac's PATH.
    await show(shotSite('showcase'));
    await openFresh({ kind: 'settings', tab: 'runtime' });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-host-tools="ready"] [data-host-tool-dir]'));
  },
  async 'push-nothing-to-do'() {
    reset();
    // Staging deploys the theme with GitHub Actions: Themes without the database leaves nothing to push (T93).
    const site = await stageCodeDeploy({ production: true, staging: true });
    const env = site?.environments.find((e) => e.name === 'staging');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'push', envId: env.id });
    if (!(await waitFor(() => !!document.querySelector('[role="dialog"] button[role="checkbox"][aria-label="Database"]')))) return false;
    if (!clickIn('button[role="checkbox"][aria-label="Database"][aria-checked="true"]')) return false;
    const themes = [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="radio"][name="scope"]')].find((r) => r.closest('label')?.textContent?.trim() === 'Themes');
    if (!themes) return false;
    themes.click();
    if (!(await waitFor(() => themes.checked && !!document.querySelector('[role="dialog"] button[role="checkbox"][aria-label="Database"][aria-checked="false"]')))) return false;
    if (!clickButton('Preview Push')) return false;
    return waitFor(
      () =>
        !!document.querySelector('[data-plan-empty="push"] [data-code-deployed]') &&
        [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].some((b) => b.textContent?.trim() === 'Push to Staging' && b.disabled),
      10_000,
    );
  },
  async 'env-discard-prompt'() {
    // Edit Production on Studio Pivot (SFTP), the host type switched to FTP, then Escape: asked before discarding.
    if (!(await sftpEnvScene())) return false;
    if (!clickIn('[role="radio"]', 'FTP')) return false;
    const ftpChosen = () => [...document.querySelectorAll('[role="dialog"] [role="radio"][aria-checked="true"]')].some((r) => r.textContent?.trim() === 'FTP');
    if (!(await waitFor(ftpChosen))) return false;
    await wait(100);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    return waitFor(() => !!document.querySelector('[role="dialog"] [role="alertdialog"]'));
  },
  async 'env-ftp-suggested-roots'() {
    // Add Environment (FTP) with the account's home as its root: the demo finds WordPress in /public_html below it.
    if (!(await ftpEnvScene())) return false;
    if (!typeInto('WordPress root', '/')) return false;
    await wait(100);
    if (!clickButton('Test Connection')) return false;
    const until = '[role="dialog"] [data-ftp-test="ok"] [data-suggested-root]';
    if (!(await waitFor(() => !!document.querySelector(until)))) return false;
    document.querySelector(until)?.scrollIntoView({ block: 'center' });
    await wait(150);
    return true;
  },
  'env-sftp-op-account'() {
    // Main sets NAVETTE_DEMO_OP=accounts: two 1Password accounts are signed in and the saved reference names neither.
    return sftpEnvScene('[data-sftp-test="op-account"] [data-op-account]');
  },
  async 'env-ftp-secret-account'() {
    // The reference names its 1Password account (?account=studio): the good test says which account answered.
    if (!(await ftpEnvScene())) return false;
    if (!typeInto('Password reference', 'op://Private/Studio Pivot FTP/password?account=studio')) return false;
    await wait(100);
    if (!clickButton('Test Connection')) return false;
    const until = '[role="dialog"] [data-ftp-test="ok"] [data-secret-source="1password"]';
    if (!(await waitFor(() => !!document.querySelector(until)))) return false;
    document.querySelector(until)?.scrollIntoView({ block: 'center' });
    await wait(150);
    return true;
  },
  async 'env-sftp-secret-padded'() {
    // Main sets NAVETTE_DEMO_OP=padded: the 1Password value has spaces around it and the server refuses the login. The host
    // key env-sftp-hostkey-changed left changed is trusted first (the key is checked before the login).
    const site = shotSite('sftp');
    const env = site?.environments.find((e) => e.host.type === 'sftp');
    if (!site || !env) return false;
    await api.environments.trustSftpHostKey(site.id, { envId: env.id }, { confirmed: true }).catch(() => undefined);
    return sftpEnvScene('[data-sftp-test="error"] [data-secret-warning="surrounding-whitespace"]');
  },
  async 'sync-op-account'() {
    reset();
    // Main sets NAVETTE_DEMO_OP=accounts: the pull preview from Studio Pivot's SFTP production offers the accounts.
    const site = shotSite('sftp');
    const env = site?.environments.find((e) => e.host.type === 'sftp');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id, autoPreview: true });
    const until = '[role="dialog"] [data-op-account-choice="accounts"] [data-op-account]';
    if (!(await waitFor(() => !!document.querySelector(until), 10_000))) return false;
    document.querySelector(until)?.scrollIntoView({ block: 'center' });
    await wait(450); // smooth scroll to the box
    return true;
  },
  'sync-www-alias'() {
    // Main sets NAVETTE_DEMO_SYNC_HOME=www: the server's WordPress answers at https://www.studiopivot.example.
    return publicUrlScene('[data-public-url="www-alias"] [data-public-url-use]');
  },
  'sync-site-mismatch'() {
    // Main sets NAVETTE_DEMO_SYNC_HOME=other-site: the root holds staging's WordPress; the database step makes it a blocker.
    return publicUrlScene('[data-public-url="mismatch"][data-blocks="true"] [data-public-url-edit]');
  },
  async 'login-as'() {
    reset();
    // T74: the showcase site runs; the demo lists its fictional administrators (never WP-CLI).
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'login-as', siteId: site.id });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-login-as="ready"] [data-admin-user]'));
  },
  async 'wp-admin-fallback'() {
    reset();
    // T74: main sets NAVETTE_DEMO_ADMIN_LOGIN=fail; WP Admin opens /wp-admin/ (recorded, never opened: screenshot mode
    // is a background launch) and the quiet note says why.
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await api.shell.open({ kind: 'wpAdmin', siteId: site.id });
    return waitFor(() => getState().toasts.some((t) => t.title.includes('without logging in')));
  },
  async 'settings-wp-admin'() {
    reset();
    await show(shotSite('showcase'));
    await openFresh({ kind: 'settings', tab: 'general' });
    const until = '[role="dialog"] [data-wp-admin-auto-login]';
    if (!(await waitFor(() => !!document.querySelector(until)))) return false;
    document.querySelector(until)?.scrollIntoView({ block: 'center' });
    await wait(150);
    return true;
  },
  async 'sync-name-collision'() {
    reset();
    // Main sets NAVETTE_DEMO_SYNC=name-collision: Studio Pivot's SFTP server has names this Mac's disk would merge.
    const site = shotSite('sftp');
    const env = site?.environments.find((e) => e.host.type === 'sftp');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id, autoPreview: true });
    const until = '[role="dialog"] [data-sync-problem="SYNC_NAME_COLLISION"] [data-name-collisions] [data-collision]';
    if (!(await waitFor(() => !!document.querySelector(until), 10_000))) return false;
    document.querySelector(until)?.closest('[data-sync-problem]')?.scrollIntoView({ block: 'end' });
    await wait(450); // smooth scroll to the box
    return true;
  },
  async 'sync-backup-failed'() {
    reset();
    // Main sets NAVETTE_DEMO_SYNC=backup-failed: the pull stops in "Back up destination" on a file it cannot read.
    const run = await skippedOrFailedPull();
    if (!run) return false;
    if ((await waitForJob(run.jobId)).status !== 'failed') return false;
    await clearJobToast();
    return waitFor(() => !!document.querySelector('[data-job-problem="SYNC_BACKUP_FAILED"] [data-backup-failed-file]'));
  },
  async 'sync-skipped'() {
    reset();
    // Main sets NAVETTE_DEMO_SYNC=skipped: files changed after the preview were left out; Activity lists them (opened).
    const run = await skippedOrFailedPull();
    if (!run) return false;
    if ((await waitForJob(run.jobId)).status !== 'succeeded') return false;
    await clearJobToast();
    // The drawer's list (Recent Syncs behind it shows the same pull).
    return openSkipped('section[aria-label="Activity"] [data-skipped-changes]');
  },
  async 'recent-syncs-skipped'() {
    // The skipped pull of the showcase in Recent Syncs (the scene above's, or one run here), its line opened.
    const site = shotSite('showcase');
    if (!site) return false;
    reset();
    await show(site);
    if (!getState().history[site.id]?.some((h) => h.skipped?.length)) {
      const run = await skippedOrFailedPull();
      if (!run || (await waitForJob(run.jobId)).status !== 'succeeded') return false;
      reset();
      await show(site);
      await clearJobToast();
    }
    if (!(await openSkipped('[data-recent-syncs] [data-skipped-changes]'))) return false;
    document.querySelector('[data-recent-syncs]')?.scrollIntoView({ block: 'end' });
    await wait(150);
    return true;
  },
  async 'recent-syncs-backups'() {
    // T141: the runtime site's Recent Syncs (no scene syncs it, so the demo's past pull and push are its newest rows),
    // each row's backups shown: one of every kind, the push's folder of remote files deleted since (Missing).
    reset();
    const site = shotSite('runtime');
    if (!site) return false;
    await show(site);
    const toggles = () => [...document.querySelectorAll<HTMLButtonElement>('[data-recent-syncs] [data-backups-toggle]')];
    if (!(await waitFor(() => toggles().length >= 2))) return false;
    for (const toggle of toggles()) if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    const shown = (sel: string) => !!document.querySelector(`[data-recent-syncs] ${sel}`);
    if (!(await waitFor(() => shown('[data-backup="wpe-backup-point"]') && shown('[data-backup-state="missing"]') && shown('[data-backup="local-db-snapshot"]')))) return false;
    document.querySelector('[data-recent-syncs]')?.scrollIntoView({ block: 'end' });
    await wait(150);
    return true;
  },
  async 'site-backups'() {
    // T142: the same site's Backups sheet: its past syncs' backups plus the demo's leftover archive (name-only), the
    // user's own snapshot (Yours) and a database copy cleanup removed; the push's files folder deleted since (Missing).
    return backupsScene(['[data-backup-state="removed"]', '[data-backup-state="missing"]', '[data-backup-flag="yours"]', '[data-backup-flag="name-only"]', '[data-backup-reveal]']);
  },
  async 'site-backups-unreachable'() {
    // Main sets NAVETTE_DEMO_BACKUPS=snapshots-unreachable: the note, the history's snapshots shown as Unknown.
    return backupsScene(['[data-snapshots-note]', '[data-backup-state="unknown"]']);
  },
  async 'first-run-checklist'() {
    return firstRunScene(
      () => prerequisiteStatus('docker') === 'problem' && prerequisiteStatus('https') === 'problem' && prerequisiteStatus('ssh') === 'optional' && prerequisiteStatus('ddev') === 'ok',
    );
  },
  // All green: the checklist is gone, the empty state alone.
  async 'first-run-ready'() {
    reset();
    setState({ sites: [], selectedSiteId: undefined });
    return waitFor(() => {
      const health = getState().health;
      return !!health && health.problems.length === 0 && !!document.querySelector('main')?.textContent?.includes('Bring your sites over') && !document.querySelector('[data-prerequisites]');
    });
  },
  'prerequisite-ddev-missing': () => prerequisiteBannerScene('DDEV_NOT_INSTALLED'),
  'prerequisite-docker-missing': () => prerequisiteBannerScene('DOCKER_NOT_INSTALLED', '[data-tool-download="docker-desktop"]'),
  'prerequisite-docker-stopped': () => prerequisiteBannerScene('DOCKER_NOT_RUNNING'),
  'prerequisite-mkcert-missing': () => prerequisiteBannerScene('MKCERT_NOT_INSTALLED'),
  'prerequisite-ca-untrusted': () => prerequisiteBannerScene('MKCERT_CA_NOT_TRUSTED'),
  'prerequisite-check-timed-out': () => prerequisiteBannerScene('CHECK_TIMED_OUT'),
  'prerequisite-check-failed': () => prerequisiteBannerScene('CHECK_FAILED', '[data-health-detail]'),
  'prerequisite-homebrew-missing': () => prerequisiteBannerScene('DDEV_NOT_INSTALLED', '[data-tool-download="homebrew"]'),
  async 'sync-listed-empty'() {
    reset();
    // Main sets NAVETTE_DEMO_SYNC=listed-empty: with Delete extraneous files on, the server lists wp-content/uploads/2024 empty.
    const site = shotSite('showcase');
    const env = site?.environments.find((e) => !isProtected(e) && wpeInstall(e));
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id });
    if (!(await waitFor(() => !!deleteSwitch()))) return false;
    if (deleteSwitch()?.getAttribute('aria-checked') !== 'true') deleteSwitch()?.click();
    if (!(await waitFor(() => deleteSwitch()?.getAttribute('aria-checked') === 'true'))) return false;
    if (!clickButton('Preview Pull')) return false;
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-plan-ready] > [data-listed-empty]:first-child'), 10_000);
  },
  async 'settings-templates'() {
    reset();
    // T76: the demo's fictional templates (in memory; main's demo reset restores them before each theme pass).
    await show(shotSite('showcase'));
    await openFresh({ kind: 'settings', tab: 'templates' });
    return waitFor(() => document.querySelectorAll('[role="dialog"] [data-templates="ready"] [data-template-row]').length >= 2);
  },
  async 'settings-template-edit'() {
    if (!(await scenes['settings-templates']())) return false;
    const { templateId } = SHOT_NEW_SITES.template;
    if (!clickIn(`[data-template-row="${templateId}"] button`, 'Edit')) return false;
    if (!(await waitFor(() => !!document.querySelector(`[role="dialog"] [data-template-form="${templateId}"]`)))) return false;
    await wait(100);
    if (!clickButton('Check')) return false;
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-template-check="ok"]'));
  },
  async 'new-site-template'() {
    if (!(await newTemplateSiteScene(SHOT_NEW_SITES.template))) return false;
    // The Theme section (Start from, theme folder and name) in view.
    document.querySelector('[role="dialog"] input[aria-label="Theme name"]')?.scrollIntoView({ block: 'center' });
    await wait(100);
    return true;
  },
  async 'new-site-template-done'() {
    // Created again in each theme pass (main's demo reset removes the site in between).
    if (!(await scenes['new-site-template']())) return false;
    if (!clickIn('[data-new-site-create]')) return false;
    // T115: Left to do is the template's own steps, then its notes (the end of the card in view).
    const until = '[data-new-site-phase="done"] [data-template-card="applied"] [data-template-manual="template"]';
    if (!(await waitFor(() => !!document.querySelector(until) && !!document.querySelector('[data-template-card] [data-template-notes]'), 25_000))) return false;
    document.querySelector('[role="dialog"] [data-template-notes]')?.scrollIntoView({ block: 'end' });
    await wait(150);
    return true;
  },
  async 'new-site-template-failed'() {
    if (!(await newTemplateSiteScene(SHOT_NEW_SITES.templateFailed))) return false;
    if (!clickIn('[data-new-site-create]')) return false;
    const until = '[data-new-site-phase="done"] [data-template-card="failed"][data-template-failed-step="commands"]';
    if (!(await waitFor(() => !!document.querySelector(until), 25_000))) return false;
    document.querySelector('[role="dialog"] [data-template-failure]')?.scrollIntoView({ block: 'center' });
    await wait(150);
    return true;
  },
  async 'site-updates-section'() {
    reset();
    // T78: the showcase's cached report (demo: checked the day before; its development environment timed out).
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    await loadSiteUpdates(site.id);
    const until = 'main [data-updates-section="ready"] [data-updates-locations] [data-location-status="timeout"]';
    if (!(await waitFor(() => !!document.querySelector(until)))) return false;
    document.querySelector('main [data-updates-section]')?.scrollIntoView({ block: 'center' });
    await wait(150);
    return true;
  },
  async 'site-updates'() {
    reset();
    // T78: the same cached report as a table, opened without running anything.
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    await openFresh({ kind: 'site-updates', siteId: site.id });
    return waitFor(
      () =>
        !!document.querySelector('[role="dialog"] [data-updates-table="ready"] th[data-location-status="timeout"] [data-location-reason]') &&
        !!document.querySelector('[role="dialog"] [data-has-update] [data-behind]'),
    );
  },
  async 'site-updates-unavailable'() {
    reset();
    // T78: Studio Pivot stopped, SFTP only: Refresh (demo check) reports both locations unavailable, with their reasons.
    const site = shotSite('sftp');
    if (!site) return false;
    await show(site);
    if (!(await ensureStopped(site))) return false;
    // This pass's cache first (the store still holds the previous theme pass's report).
    await loadSiteUpdates(site.id);
    await openFresh({ kind: 'site-updates', siteId: site.id });
    if (!(await waitFor(() => !!document.querySelector('[role="dialog"] [data-updates-table="ready"]')))) return false;
    // Refresh (what its button does), then wait for that check's own report.
    if (!(await checkStoppedSftpSite(site))) return false;
    const local = '[role="dialog"] [data-updates-table="ready"] th[data-location="local"][data-location-status="unavailable"] [data-location-reason]';
    const remote = '[role="dialog"] [data-updates-table="ready"] th[data-location-status="unavailable"]:not([data-location="local"]) [data-location-reason]';
    return waitFor(() => !!document.querySelector(local) && !!document.querySelector(remote), 10_000);
  },
  async 'updates-overview'() {
    reset();
    // T78: All Sites › Site Updates from every site's cached report (opening it checks nothing). Its own state, whatever
    // ran before: Studio Pivot stopped and checked (nothing could be listed: "1 site could not be checked"), the other
    // sites set up at launch with the demo's check from the day before, the others never checked.
    const sftp = shotSite('sftp');
    if (!sftp || !(await ensureStopped(sftp)) || !(await checkStoppedSftpSite(sftp))) return false;
    await show(shotSite('showcase'));
    await openFresh({ kind: 'updates-overview' });
    return waitFor(() => !!document.querySelector('[role="dialog"] [data-updates-overview="ready"] [data-updates-site]'));
  },
  async 'job-log-failed'() {
    // The runtime-failed scene's change (MySQL → MariaDB fails while importing); run alone, that scene runs first.
    const site = shotSite('runtime');
    if (!site) return false;
    if (!latestLog('site.runtime', site, 'failed') && !(await scenes['runtime-failed']())) return false;
    if (!(await waitFor(() => !!latestLog('site.runtime', site, 'failed'), 4000))) return false;
    reset();
    await show(site);
    await openFresh({ kind: 'job-log', jobId: latestLog('site.runtime', site, 'failed')!.jobId });
    return waitFor(() => !!document.querySelector('[data-job-log="ready"]') && !!document.querySelector('[role="dialog"] [role="alert"]'));
  },
  async 'sync-step-timeout'() {
    reset();
    // Main sets NAVETTE_DEMO_SYNC=step-timeout: Studio Pivot's SFTP server takes the DB bridge but it never answers.
    const site = shotSite('sftp');
    const env = site?.environments.find((e) => e.host.type === 'sftp');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id, autoPreview: true });
    const until = '[role="dialog"] [data-sync-problem="SYNC_STEP_TIMEOUT"]';
    if (!(await waitFor(() => !!document.querySelector(until), 10_000))) return false;
    document.querySelector(until)?.scrollIntoView({ block: 'end' });
    await wait(450); // smooth scroll to the box
    return true;
  },
  async 'job-log-preview'() {
    // The sync-step-timeout scene's failed preview, saved (T109); run alone, that scene runs first.
    const site = shotSite('sftp');
    if (!site) return false;
    if (!latestLog('sync.plan', site, 'failed') && !(await scenes['sync-step-timeout']())) return false;
    if (!(await waitFor(() => !!latestLog('sync.plan', site, 'failed'), 4000))) return false;
    reset();
    await show(site);
    await openFresh({ kind: 'job-log', jobId: latestLog('sync.plan', site, 'failed')!.jobId });
    return waitFor(() => !!document.querySelector('[data-job-log="ready"]') && !!document.querySelector('[role="dialog"] [role="alert"]'));
  },
  'env-ftp-data-unreachable'() {
    // Main sets NAVETTE_DEMO_FTP=data-unreachable: the login works, the passive data ports never answer.
    return ftpEnvScene(() => (clickButton('Test Connection') ? '[data-ftp-test="error"]' : undefined));
  },
  async 'env-ftp-test-log'() {
    // Main sets NAVETTE_DEMO_FTP=data-unreachable: the test fails after the login; its log, once saved, over the sheet.
    const button = '[data-ftp-test="error"] [data-test-log]';
    if (!(await ftpEnvScene(() => (clickButton('Test Connection') ? button : undefined)))) return false;
    if (!clickIn(button)) return false;
    const over = () => document.querySelectorAll('[role="dialog"]').length === 2 && document.querySelector('[role="dialog"][aria-label="Job Log"]');
    return waitFor(() => !!over() && !!document.querySelector('[data-job-log="ready"] [role="alert"]') && !!document.querySelector('[data-log-line="error"]'));
  },
  async 'settings-template-notes'() {
    // T115: Atelier Starter's notes and manual steps (demo fixtures) in its editor.
    if (!(await scenes['settings-templates']())) return false;
    const { templateId } = SHOT_NEW_SITES.template;
    if (!clickIn(`[data-template-row="${templateId}"] button`, 'Edit')) return false;
    const steps = `[role="dialog"] [data-template-form="${templateId}"] [data-template-manual-steps]`;
    if (!(await waitFor(() => Number(document.querySelector(steps)?.getAttribute('data-template-manual-steps')) >= 4))) return false;
    document.querySelector(steps)?.scrollIntoView({ block: 'center' });
    await wait(150);
    return true;
  },
  async 'env-bridge-leftovers'() {
    reset();
    // Main sets NAVETTE_DEMO_SYNC=bridge-leftovers: core's record lists two DB bridges on Studio Pivot's servers.
    const site = shotSite('sftp');
    if (!site) return false;
    await show(site);
    return waitFor(() => !!document.querySelector('main [data-bridge-leftovers]'));
  },
  async 'delete-site-trash-failed'() {
    reset();
    // T117: its own demo site (created here, removed once its PNG is saved). Main sets NAVETTE_DEMO_DELETE=trash-fails,
    // so its delete gets past the simulated DDEV project removal and stops at the Trash. Reopened fresh, the sheet
    // shows the resume banner with Try Again and Remove from Navette, confirmed and both enabled, as it would after
    // the first failure or any time later.
    const { name } = SHOT_NEW_SITES.deleteTrashFailed;
    const site = await createDeleteDemoSite(name);
    if (!site) return false;
    const job = await api.sites.delete(site.id, { confirmName: site.name }).catch(() => undefined);
    if (!job) return false;
    if (!(await waitFor(() => !!getState().jobs[job.id], 2000))) return false;
    const finished = await Promise.race([waitForJob(job.id), wait(20_000).then(() => undefined)]);
    if (finished?.status !== 'failed') return false;
    await show(site);
    await openFresh({ kind: 'delete', siteId: site.id });
    if (!(await waitFor(() => !!document.querySelector('[data-delete-sheet="delete"] ~ [data-delete-plan="ready"] [data-delete-resume="project-removed"]')))) return false;
    if (!typeInto('Confirmation phrase', site.name)) return false;
    // The creation and the failed delete each toast (neither ran behind an open sheet): never captured.
    setState({ toasts: [] });
    return waitFor(
      () =>
        !!document.querySelector<HTMLButtonElement>('[role="dialog"] [data-delete-retry]:not(:disabled)') &&
        !!document.querySelector<HTMLButtonElement>('[role="dialog"] [data-delete-remove-after]:not(:disabled)'),
    );
  },
  async 'sync-delete-mismatch'() {
    reset();
    // T118 (engine T116): main sets NAVETTE_DEMO_SYNC_HOME=other-site, so the staging folder holds production's
    // WordPress. Files only (wp-content), Delete extraneous files on: core refuses the push on any environment.
    const site = await withShotSftpStaging();
    const env = site?.environments.find((e) => e.name === SHOT_SFTP_STAGING.name && e.host.type === 'sftp');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'push', envId: env.id });
    const database = () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[role="checkbox"][aria-label="Database"]');
    if (!(await waitFor(() => !!database() && !!deleteSwitch()))) return false;
    if (database()?.getAttribute('aria-checked') === 'true') database()?.click();
    if (deleteSwitch()?.getAttribute('aria-checked') !== 'true') deleteSwitch()?.click();
    if (!(await waitFor(() => database()?.getAttribute('aria-checked') === 'false' && deleteSwitch()?.getAttribute('aria-checked') === 'true'))) return false;
    if (!clickButton('Preview Push')) return false;
    const until = '[role="dialog"] [data-plan-ready] [data-public-url="mismatch"][data-blocks="true"] [data-public-url-without-deleting]';
    return waitFor(() => !!document.querySelector(until), 10_000);
  },
  async 'sync-import-interrupted'() {
    reset();
    // T118 (engine T116): main sets NAVETTE_DEMO_SYNC=import-interrupted: a database push to the showcase's staging
    // (WP Engine, over SSH) loses its link once the remote import started; its failed job opened in Activity.
    const site = shotSite('showcase');
    const env = site?.environments.find((e) => !isProtected(e) && wpeInstall(e));
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    const plan = await api.sync.plan({ siteId: site.id, envId: env.id, direction: 'push', db: { mode: 'full' } });
    const job = await api.sync.execute(plan.id, plan.confirmationPhrase ? { confirmation: plan.confirmationPhrase } : undefined);
    setState({ activity: { open: true, jobId: job.id }, toasts: [] });
    if ((await waitForJob(job.id)).status !== 'failed') return false;
    await clearJobToast();
    return waitFor(() => !!document.querySelector('section[aria-label="Activity"] [data-job-problem="DB_IMPORT_FAILED"]'));
  },
  async 'sync-name-collision-actions'() {
    // T123: the red panel's two ways out; Skip a Folder… open, the Gravity Forms folder picked (nothing saved).
    const site = await nameCollisionPull();
    if (!site) return false;
    if (!clickIn('[data-skip-folder]')) return false;
    const option = '[role="dialog"] [data-skip-folder-option="wp-content/uploads/gravity_forms/"] input';
    if (!(await waitFor(() => !!document.querySelector(option)))) return false;
    document.querySelector<HTMLInputElement>(option)?.click();
    if (!(await waitFor(() => !!document.querySelector<HTMLButtonElement>('[role="dialog"] [data-skip-folder-save]:not(:disabled)')))) return false;
    document.querySelector('[role="dialog"] [data-skip-folder-chooser]')?.scrollIntoView({ block: 'end' });
    await wait(450); // smooth scroll to the chooser
    return true;
  },
  async 'sync-keep-newest'() {
    // T123: Keep the Newest of Each: the preview lists, per set, the file kept and the ones left out.
    if (!(await nameCollisionPull())) return false;
    if (!clickIn('[data-keep-newest]')) return false;
    if (!(await waitFor(() => !!document.querySelector('[role="dialog"] [data-kept-collisions] [data-collision-group]'), 10_000))) return false;
    await frame();
    return true;
  },
  async 'sync-ignore-list'() {
    // T123: Gravity Forms skipped for the site (as Skip a Folder… does), the remaining set kept newest, the site's
    // ignore list open under "Always excluded".
    const site = shotSite('sftp');
    if (!site) return false;
    await clearIgnoreList(site.id);
    await api.sync.ignoreAdd(site.id, 'wp-content/uploads/gravity_forms/');
    if (!(await nameCollisionPull(false))) return false;
    if (!clickIn('[data-keep-newest]')) return false;
    const toggle = '[role="dialog"] [data-ignore-list="1"] > button';
    if (!(await waitFor(() => !!document.querySelector(toggle), 10_000))) return false;
    document.querySelector<HTMLButtonElement>(toggle)?.click();
    if (!(await waitFor(() => !!document.querySelector('[role="dialog"] [data-ignore-editor] [data-ignore-entry]')))) return false;
    document.querySelector('[role="dialog"] [data-ignore-editor]')?.scrollIntoView({ block: 'center' });
    await wait(450); // smooth scroll to the list
    return true;
  },
  async 'env-ftp-plain-protected'() {
    // T121: an FTP staging being added on Studio Pivot (nothing saved), Protection on, then Plain FTP chosen.
    if (!(await ftpEnvScene())) return false;
    const protection = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[role="switch"]')].find((b) =>
      b.parentElement?.textContent?.includes('typed confirmation before every push'),
    );
    if (!protection) return false;
    if (protection.getAttribute('aria-checked') !== 'true') protection.click();
    if (!(await waitFor(() => protection.getAttribute('aria-checked') === 'true'))) return false;
    if (!clickIn('[role="radio"]', 'Plain FTP — not encrypted')) return false;
    return waitFor(() => !!document.querySelector('[role="dialog"] [role="alertdialog"]') && !!document.querySelector('[role="dialog"] [data-ftp-plain-protected]'));
  },
  async 'sync-plain-ftp'() {
    reset();
    // T121 (engine T120): Studio Pivot's protected plain-FTP environment; the push preview's typed confirmation with
    // "FTP (not encrypted)" in red right above it.
    const site = await withShotPlainFtp();
    const env = site?.environments.find((e) => e.name === SHOT_PLAIN_FTP.name && e.host.type === 'ftp');
    if (!site || !env) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await openFresh({ kind: 'sync', siteId: site.id, direction: 'push', envId: env.id, autoPreview: true });
    return waitFor(
      () =>
        !!document.querySelector('[role="dialog"] [data-plan-ready]') &&
        !!document.querySelector('[role="dialog"] [data-sheet-footer] [data-plain-ftp]') &&
        !!document.querySelector('[role="dialog"] input[aria-label="Confirmation phrase"]'),
      10_000,
    );
  },
  async 'db-import-confirm'() {
    reset();
    // T147: Import Database… on the showcase site; main's open panel answers with the fixture's dump (SCENE_PANELS).
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    await importDatabase(site.id);
    return waitFor(() => !!document.querySelector('[data-db-import-alert] [role="alertdialog"] [data-alert-default]'));
  },
  async 'db-import-restored'() {
    reset();
    // Main sets NAVETTE_DEMO_DB=import-fails: the import stops on an SQL error, the snapshot taken first is restored.
    const site = shotSite('showcase');
    if (!site) return false;
    await show(site);
    if (!(await ensureRunning(site))) return false;
    const choice = await api.database.chooseImport(site.id);
    if (!choice) return false;
    const job = await api.database.import(site.id, choice.id);
    setState({ activity: { open: true, jobId: job.id }, toasts: [] });
    if ((await waitForJob(job.id)).status !== 'failed') return false;
    await clearJobToast();
    return waitFor(() => !!document.querySelector('[data-job-problem="DB_IMPORT_RESTORED"]'));
  },
};

/** T142: the runtime site's Backups sheet, read for this scene (main's scene env), once every selector shows in it. */
async function backupsScene(selectors: string[]): Promise<boolean> {
  reset();
  const site = shotSite('runtime');
  if (!site) return false;
  await show(site);
  await loadBackups(site.id);
  await openFresh({ kind: 'backups', siteId: site.id });
  const ready = '[role="dialog"] [data-backups-list="ready"]';
  return waitFor(() => selectors.every((sel) => !!document.querySelector(`${ready} ${sel}`)));
}

/** T123: the demo's in-memory ignore list of a site, emptied (a scene re-run in the same pass starts clean). */
async function clearIgnoreList(siteId: string): Promise<void> {
  const list = await api.sync.ignoreList(siteId);
  for (const e of list.entries) if (e.path !== undefined) await api.sync.ignoreRemove(siteId, e.path);
}

/**
 * T123: a files pull from Studio Pivot's SFTP server (NAVETTE_DEMO_SYNC=name-collision) refused for names this Mac
 * would merge, with its actions shown; `clean` first empties the site's ignore list.
 */
async function nameCollisionPull(clean = true): Promise<Site | undefined> {
  reset();
  const site = shotSite('sftp');
  const env = site?.environments.find((e) => e.host.type === 'sftp');
  if (!site || !env) return undefined;
  if (clean) await clearIgnoreList(site.id);
  await show(site);
  if (!(await ensureRunning(site))) return undefined;
  await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id, autoPreview: true });
  const until = '[role="dialog"] [data-sync-problem="SYNC_NAME_COLLISION"] [data-collision-actions]';
  return (await waitFor(() => !!document.querySelector(until), 10_000)) ? site : undefined;
}

/**
 * T121: Studio Pivot's protected plain-FTP environment (sync-plain-ftp; an old host that only speaks plain FTP). Only
 * that scene shows it: every other scene's prelude removes it (dropShotPlainFtp).
 */
const SHOT_PLAIN_FTP = {
  name: 'legacy',
  protected: true,
  url: 'https://legacy.studiopivot.example',
  host: {
    type: 'ftp',
    host: 'ftp.studiopivot.example',
    user: 'pivotlegacy',
    root: '/public_html',
    security: 'plain',
    allowInsecureFtp: true,
    secretRef: 'op://Private/Studio Pivot FTP/password',
    publicUrl: 'https://legacy.studiopivot.example',
  },
} as const satisfies Omit<Environment, 'id'>;

/** Studio Pivot with its protected plain-FTP environment (added when missing), as the renderer has it. */
async function withShotPlainFtp(): Promise<Site | undefined> {
  const site = shotSite('sftp');
  if (!site) return undefined;
  if (!site.environments.some((e) => e.name === SHOT_PLAIN_FTP.name)) {
    // A new protected plain-FTP environment: confirmed for its server, as the sheet's "Use Plain FTP" does (T127).
    await api.sites.update(site.id, { addEnvironments: [{ ...SHOT_PLAIN_FTP, host: { ...SHOT_PLAIN_FTP.host } }], plainFtpConfirmed: true });
    await refreshSites();
  }
  return shotSite('sftp');
}

/** Removes the environment sync-plain-ftp added to Studio Pivot (any other scene; nothing when absent). */
async function dropShotPlainFtp(): Promise<void> {
  const site = shotSite('sftp');
  const env = site?.environments.find((e) => e.name === SHOT_PLAIN_FTP.name && e.host.type === 'ftp' && e.host.user === SHOT_PLAIN_FTP.host.user);
  if (!site || !env) return;
  await api.sites.update(site.id, { removeEnvironments: [env.id] });
  await refreshSites();
}

/**
 * T118: Studio Pivot's unprotected SFTP staging (sync-delete-mismatch). Only that scene shows it: every other scene's
 * prelude removes it (dropShotSftpStaging), so no other capture, nor the next theme pass, lists it.
 */
const SHOT_SFTP_STAGING = {
  name: 'staging',
  url: 'https://staging.studiopivot.example',
  host: {
    type: 'sftp',
    host: 'sftp.studiopivot.example',
    user: 'pivotstaging',
    root: '/staging',
    secretRef: 'op://Private/Studio Pivot SFTP/password',
    publicUrl: 'https://staging.studiopivot.example',
  },
} as const satisfies Omit<Environment, 'id'>;

/** Studio Pivot with its SFTP staging (added when missing), as the renderer has it. */
async function withShotSftpStaging(): Promise<Site | undefined> {
  const site = shotSite('sftp');
  if (!site) return undefined;
  if (!site.environments.some((e) => e.name === SHOT_SFTP_STAGING.name)) {
    await api.sites.update(site.id, { addEnvironments: [{ ...SHOT_SFTP_STAGING, host: { ...SHOT_SFTP_STAGING.host } }] });
    await refreshSites();
  }
  return shotSite('sftp');
}

/** Removes the SFTP staging sync-delete-mismatch added to Studio Pivot (any other scene; nothing when absent). */
async function dropShotSftpStaging(): Promise<void> {
  const site = shotSite('sftp');
  const env = site?.environments.find((e) => e.name === SHOT_SFTP_STAGING.name && e.host.type === 'sftp' && e.host.user === SHOT_SFTP_STAGING.host.user);
  if (!site || !env) return;
  await api.sites.update(site.id, { removeEnvironments: [env.id] });
  await refreshSites();
}

/** T117: a blank demo site made to delete right away (delete-site-trash-failed owns it; nothing else uses it). */
async function createDeleteDemoSite(name: string): Promise<Site | undefined> {
  const plan = await api.sites.planNew({ name, source: { kind: 'blank', admin: { user: 'admin', email: 'you@example.com' } } }).catch(() => undefined);
  if (!plan || plan.blockers.length > 0) return undefined;
  const job = await api.sites.create(plan.id, { adminPassword: 'navette-demo-only' }).catch(() => undefined);
  if (!job) return undefined;
  if (!(await waitFor(() => !!getState().jobs[job.id], 2000))) return undefined;
  const done = await Promise.race([waitForJob(job.id), wait(30_000).then(() => undefined)]);
  if (done?.status !== 'succeeded') return undefined;
  await refreshSites();
  return getState().sites.find((s) => s.name === name);
}

/**
 * Pull preview (files and database) from Studio Pivot's SFTP production, its public URL as the fixture has it, until
 * `until` (the box for the site the DB bridge found) shows.
 */
async function publicUrlScene(until: string): Promise<boolean> {
  reset();
  const site = shotSite('sftp');
  const env = site?.environments.find((e) => e.host.type === 'sftp');
  if (!site || !env || env.host.type !== 'sftp') return false;
  // A driver session may have clicked "Use https://www.…" on this scratch data: back to the fixture's URLs.
  const fixtureUrl = 'https://studiopivot.example';
  if (env.host.publicUrl !== fixtureUrl || env.url !== fixtureUrl) {
    await api.sites.update(site.id, { updateEnvironments: [{ id: env.id, patch: { host: { ...env.host, publicUrl: fixtureUrl }, url: fixtureUrl } }] });
    await refreshSites();
  }
  await show(site);
  if (!(await ensureRunning(site))) return false;
  await openFresh({ kind: 'sync', siteId: site.id, direction: 'pull', envId: env.id, autoPreview: true });
  const box = `[role="dialog"] [data-plan-ready] ${until}`;
  return waitFor(() => !!document.querySelector(box), 10_000);
}

/**
 * A files pull of the showcase's unprotected WP Engine environment (uploads and themes), its job selected in Activity;
 * the scene's NAVETTE_DEMO_SYNC makes it skip changes or fail its backup.
 */
async function skippedOrFailedPull(): Promise<{ jobId: string } | undefined> {
  const site = shotSite('showcase');
  const env = site?.environments.find((e) => !isProtected(e) && wpeInstall(e));
  if (!site || !env) return undefined;
  await show(site);
  if (!(await ensureRunning(site))) return undefined;
  const plan = await api.sync.plan({ siteId: site.id, envId: env.id, direction: 'pull', files: { paths: ['wp-content/uploads', 'wp-content/themes'] } });
  const job = await api.sync.execute(plan.id, plan.confirmationPhrase ? { confirmation: plan.confirmationPhrase } : undefined);
  setState({ activity: { open: true, jobId: job.id }, toasts: [] });
  return { jobId: job.id };
}

/** The finished pull's toast comes just after its job ends: cleared once it is there. */
async function clearJobToast(): Promise<void> {
  await waitFor(() => getState().toasts.length > 0, 1500);
  setState({ toasts: [] });
}

/** Opens the "not in the preview" line of the skipped changes under `root`; true once its list shows. */
async function openSkipped(root: string): Promise<boolean> {
  const line = `${root} [data-skipped-group="unplanned"]`;
  if (!(await waitFor(() => !!document.querySelector(`${line} button[aria-expanded]`)))) return false;
  document.querySelector<HTMLButtonElement>(`${line} button[aria-expanded="false"]`)?.click();
  return waitFor(() => !!document.querySelector(`${line} [data-skipped-list] [data-skipped-path]`));
}

/** The sync sheet's Delete extraneous files switch. */
function deleteSwitch(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[role="switch"]')].find((b) => b.parentElement?.textContent?.includes('Delete extraneous files'));
}

/** What the job-log scene searches for (the pull's rsync lines). */
const SHOT_LOG_QUERY = 'uploads';

/** The newest saved log (T70) of a job kind on a site, with that outcome. */
function latestLog(kind: string, site: Site, status: 'succeeded' | 'failed'): JobLogHeader | undefined {
  return Object.values(getState().jobLogs)
    .filter((h) => h.kind === kind && h.site === site.name && h.status === status)
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
}

/** Settings › Open sites in (T64): only its own scene sets a browser. */
async function setSiteBrowser(siteBrowser: SiteBrowserSetting): Promise<void> {
  if (getState().settings?.siteBrowser !== siteBrowser) setState({ settings: await api.settings.update({ siteBrowser }) });
}

/**
 * Ferme Lavoie (no environment) with the WP Engine API connected (its "Found on WP Engine" card) or not
 * (the Settings hint); never dismissed for the scene.
 */
async function wpeSuggestionScene(connected: boolean, until: string): Promise<boolean> {
  reset();
  const site = shotSite('wpeSuggest');
  if (!site || site.environments.length > 0) return false;
  if (connected) await api.wpengine.saveRefs(WPE_REFS);
  else await api.wpengine.remove().catch(() => undefined);
  if (getState().settings?.dismissedWpeSuggestions.includes(site.id)) setState({ settings: await api.settings.setWpeSuggestionsDismissed(site.id, false) });
  clearWpeSuggestions();
  await show(site);
  return waitFor(() => !!document.querySelector(`main ${until}`));
}

/** Exactly these favorites (main's settings, then the store): the favorites scene sets two, every other scene none. */
async function setFavorites(ids: string[]): Promise<void> {
  const current = getState().settings?.favoriteSites ?? [];
  for (const id of current) if (!ids.includes(id)) setState({ settings: await api.settings.setFavorite(id, false) });
  for (const id of ids) if (!current.includes(id)) setState({ settings: await api.settings.setFavorite(id, true) });
}

/**
 * Save (or clear) the code deploy settings of the theme site's environments, from the demo's detection,
 * and resolve with the site once the renderer has them.
 */
async function stageCodeDeploy(want: Record<'production' | 'staging', boolean>): Promise<Site | undefined> {
  const site = shotSite('theme');
  if (!site) return undefined;
  const detection = await api.deploy.detect(site.id);
  const updates = site.environments.flatMap((env) => {
    if (env.name !== 'production' && env.name !== 'staging') return [];
    const codeDeploy = want[env.name] ? detection.candidates.find((c) => c.envId === env.id && c.codeDeploy)?.codeDeploy : undefined;
    if (want[env.name] && !codeDeploy) return [];
    return [{ id: env.id, patch: { codeDeploy } }];
  });
  if (updates.length !== 2) return undefined;
  await api.sites.update(site.id, { updateEnvironments: updates });
  // Recent Syncs as main has them now (the demo reset before each theme pass drops the deploys of the previous one).
  await Promise.all([refreshSites(), loadHistory(site.id), loadDeployRuns(site.id)]);
  const fresh = shotSite('theme');
  const ok = fresh?.environments.every((e) => (e.name === 'production' || e.name === 'staging' ? !!e.codeDeploy === want[e.name] : true));
  return ok ? fresh : undefined;
}

/** Type into a field of the open sheet (React reads the native value setter + input event). */
function typeInto(label: string, value: string): boolean {
  const input = document.querySelector<HTMLInputElement>(`[role="dialog"] input[aria-label="${label}"]`);
  if (!input) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

/** New Site sheet on `mode`, fields typed, until its plan shows (`ready`, or `blocked` for a blocker scene). */
async function newSiteScene(mode: 'blank' | 'environment', fields: Array<[string, string]>, expect: 'ready' | 'blocked' = 'ready'): Promise<boolean> {
  reset();
  // Behind the sheet: the showcase site, as when New Site… is chosen from the menu.
  await show(shotSite('showcase'));
  await openFresh({ kind: 'new-site', mode });
  if (!(await waitFor(() => !!document.querySelector('[role="dialog"] input[aria-label="Name"]')))) return false;
  // The runtime choices arrive first (PHP / database popups filled).
  if (!(await waitFor(() => !!document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="PHP version"]')?.value))) return false;
  for (const [label, value] of fields) if (!typeInto(label, value)) return false;
  document.querySelector<HTMLElement>('[role="dialog"] input[aria-label="Name"]')?.blur();
  return waitFor(() => document.querySelector('[data-new-site-plan]')?.getAttribute('data-new-site-plan') === expect);
}

const createJobs = () => Object.values(getState().jobs).filter((j) => j.kind === 'site.create');

/** Pick a `<select>` option in the open sheet by its value (React listens to `change`). */
function selectIn(label: string, value: string): boolean {
  const select = document.querySelector<HTMLSelectElement>(`[role="dialog"] select[aria-label="${label}"]`);
  if (!select || ![...select.options].some((o) => o.value === value)) return false;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

/** New Site (blank) named `name`, starting from the demo template `templateId`, until its plan shows the template. */
async function newTemplateSiteScene({ name, templateId }: { name: string; templateId: string }): Promise<boolean> {
  if (!(await newSiteScene('blank', [['Name', name]]))) return false;
  if (!(await waitFor(() => !!document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="Start from"]:not(:disabled)')))) return false;
  if (!selectIn('Start from', templateId)) return false;
  return waitFor(
    () => document.querySelector('[data-new-site-plan]')?.getAttribute('data-new-site-plan') === 'ready' && !!document.querySelector(`[data-new-site-template="${templateId}"]`),
  );
}

/** Fraction of the pull's file transfer in the site.create job started after `earlier` (byte progress events). */
function pullFraction(earlier: Set<string>): number {
  const job = createJobs().find((j) => !earlier.has(j.id));
  const last = job ? getState().jobEvents[job.id]?.filter((e) => e.type === 'progress' && e.unit === 'bytes').at(-1) : undefined;
  return last && last.type === 'progress' && last.total ? last.current / last.total : 0;
}

export function installScreenshotDriver(): void {
  const info = getState().info;
  if (!info?.screenshotMode) return;
  // Captures show the stand-in home and data folder (`~/Sites/…`), never the scratch path.
  setPathAliases(shotPathAliases(info.dataDir));
  document.documentElement.dataset.capture = '';
  window.__navetteScreenshot = async (scene: string) => {
    const run = (scenes as Partial<Record<string, () => Promise<boolean>>>)[scene];
    if (!run) return false;
    let ok = false;
    try {
      // Main may have reset the demo engines (new theme pass): start from fresh sites, setup states and statuses.
      await refreshSites();
      // T148: health as main has it for this scene (it drops its kept answer when a scene's env is set or restored).
      setState({ health: await api.runtime.health() });
      // Favorites persist in the scratch settings: only their own scene shows some.
      if (scene !== 'sidebar-favorites') await setFavorites([]);
      if (scene !== 'settings-browser') await setSiteBrowser('system');
      // T74: WP Admin logs in by itself in every scene (a driver session may have turned it off on this scratch data).
      if (getState().settings?.wpAdminAutoLogin === false) setState({ settings: await api.settings.update({ wpAdminAutoLogin: true }) });
      // T118: Studio Pivot's SFTP staging belongs to its own scene only.
      if (scene !== 'sync-delete-mismatch') await dropShotSftpStaging();
      // T121: so does its protected plain-FTP environment.
      if (scene !== 'sync-plain-ftp') await dropShotPlainFtp();
      ok = await run();
    } catch (err) {
      console.error(`[screenshots] scene ${scene} failed`, err);
    }
    await frame();
    await wait(120);
    return ok;
  };
}
