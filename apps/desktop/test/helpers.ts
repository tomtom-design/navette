import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SiteRegistry } from '@navette/core';
import type { LocalTarget, Site, SiteInput } from '@navette/core';
import type { SiteSetupState } from '../src/shared/adopt.js';
import { DemoDeploy } from '../src/main/service/demo/deploy.js';
import { DemoNewSite } from '../src/main/service/demo/new-site.js';
import { DemoRuntimeEdit } from '../src/main/service/demo/runtime-edit.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { DemoTemplates } from '../src/main/service/demo/templates.js';
import { DemoSetup } from '../src/main/service/demo/setup.js';
import { DemoFtp } from '../src/main/service/demo/ftp.js';
import { DemoSftp } from '../src/main/service/demo/sftp.js';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { DemoWpe } from '../src/main/service/demo/wpe.js';
import { DemoAdminLogin } from '../src/main/service/demo/admin-login.js';
import { DemoDatabase } from '../src/main/service/demo/database.js';
import { DemoUpdates } from '../src/main/service/demo/updates.js';
import { DemoBackups } from '../src/main/service/demo/backups.js';
import type {
  AdminLoginBackend,
  BackupsBackend,
  DatabaseBackend,
  DeleteSiteBackend,
  DeployBackend,
  FtpBackend,
  NewSiteBackend,
  SftpBackend,
  SyncBackend,
  TemplateBackend,
  UpdatesBackend,
  WpeBackend,
} from '../src/main/service/backends.js';
import type { MenuCommand } from '../src/shared/types.js';
import { createNavetteService } from '../src/main/service/service.js';
import type { ContextMenuItem, NavetteServiceHost } from '../src/main/service/service.js';
import type { FilePanelRequest } from '../src/main/file-panels.js';
import type { ShellAdapter } from '../src/main/service/shell.js';
import type { BrowserCatalog } from '../src/main/service/browsers.js';
import type { HostTools } from '../src/main/service/host-tools.js';
import type { IconFs, IconImageAdapter } from '../src/main/service/site-icon.js';
import type { WpSiteInfo } from '../src/main/service/wp-site-info.js';

export const T_LOCAL_PULL = Date.UTC(2026, 10, 20, 20, 37, 9);

/** What the T80 `wp eval` read (wp-site-info.ts) prints, for fake WP-CLI targets: `template` defaults to `stylesheet`. */
export function wpInfoStdout(info: Partial<WpSiteInfo> = {}): string {
  const stylesheet = info.stylesheet ?? '';
  const template = info.template ?? stylesheet;
  const line = {
    v: 1,
    stylesheet,
    template,
    parent: template && template !== stylesheet ? template : null,
    siteIcon: info.siteIcon ?? 0,
    siteIconFile: info.siteIconFile ?? null,
    home: info.home ?? 'https://example.ddev.site',
  };
  return `${JSON.stringify(line)}\n`;
}

export interface Fixture {
  base: string;
  dataDir: string;
  localDir: string;
  sitesDir: string;
  /** Local site ids. */
  local: { acme: string; beta: string };
}

/** Temp Navette data dir + a tiny synthetic Local install (no real data). */
export async function createFixture(): Promise<Fixture> {
  const base = await mkdtemp(path.join(tmpdir(), 'navette-desktop-'));
  const dataDir = path.join(base, 'Navette');
  const localDir = path.join(base, 'Local');
  const sitesDir = path.join(base, 'LocalSites');
  const local = { acme: 'aaaAAA111', beta: 'bbbBBB222' };
  for (const slug of ['acme', 'beta']) await mkdir(path.join(sitesDir, slug, 'app', 'public'), { recursive: true });
  await mkdir(localDir, { recursive: true });
  const record = (id: string, slug: string, name: string, env?: string) => ({
    id,
    name,
    domain: `${slug}.local`,
    path: path.join(sitesDir, slug),
    phpVersion: '8.2.0',
    database: 'mysql-8.4.0',
    webServer: 'nginx-1.26.1',
    services: {
      php: { name: 'php', version: '8.2.29', role: 'php', type: 'lightning' },
      mysql: { name: 'mysql', version: '8.4.0', role: 'db', type: 'lightning' },
      nginx: { name: 'nginx', version: '1.26.1', role: 'http', type: 'lightning' },
    },
    hostConnections: env
      ? [{ hostId: 'wpe', userId: 'u', accountId: 'acct', remoteSiteId: `wpe-${slug}`, remoteSiteEnv: env, database: true, databaseOnly: false, magicSync: true }]
      : [],
  });
  await writeFile(
    path.join(localDir, 'sites.json'),
    JSON.stringify({ [local.acme]: record(local.acme, 'acme', 'Acme Corp', 'production'), [local.beta]: record(local.beta, 'beta', 'Beta') }),
  );
  await writeFile(
    path.join(localDir, `connect-events-${local.acme}.json`),
    JSON.stringify([{ timestamp: T_LOCAL_PULL, direction: 'pull', environment: 'production', remoteInstallName: 'Acme Corp!' }]),
  );
  return { base, dataDir, localDir, sitesDir, local };
}

export function siteInput(fx: Fixture, slug: string, envs: Site['environments'] = []): SiteInput & { id: string } {
  const root = path.join(fx.sitesDir, slug);
  return {
    id: `site_${slug}`,
    slug,
    name: slug[0]!.toUpperCase() + slug.slice(1),
    root,
    docroot: path.join(root, 'app', 'public'),
    localUrl: `https://${slug}.ddev.site:8443`,
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.4' }, webserver: 'nginx-fpm' },
    environments: envs,
  };
}

export class FakeShell implements ShellAdapter {
  calls: Array<[string, ...string[]]> = [];
  existing = new Set<string>();
  openExternal(url: string): Promise<void> {
    this.calls.push(['openExternal', url]);
    return Promise.resolve();
  }
  /** Bundle ids `open -b` cannot find (T64: a browser removed since it was detected). */
  missingApps = new Set<string>();
  openInBrowser(bundleId: string, url: string): Promise<void> {
    if (this.missingApps.has(bundleId)) return Promise.reject(new Error(`Unable to find application with identifier ${bundleId}`));
    this.calls.push(['openInBrowser', bundleId, url]);
    return Promise.resolve();
  }
  openFolder(dir: string): Promise<void> {
    this.calls.push(['openFolder', dir]);
    return Promise.resolve();
  }
  revealInFinder(p: string): void {
    this.calls.push(['reveal', p]);
  }
  openWithApp(app: string, target: string): Promise<void> {
    this.calls.push(['openWithApp', app, target]);
    return Promise.resolve();
  }
  exists(p: string): boolean {
    return this.existing.has(p) || (!p.endsWith('.app') && p.includes('navette-desktop-'));
  }
  /** Captured, never written: tests must not touch ~/.warp. */
  written = new Map<string, string>();
  writeFile(file: string, content: string): Promise<void> {
    this.calls.push(['writeFile', file]);
    this.written.set(file, content);
    return Promise.resolve();
  }
  openUri(uri: string): Promise<void> {
    this.calls.push(['openUri', uri]);
    return Promise.resolve();
  }
}

export interface ServiceFixture {
  fx: Fixture;
  service: NavetteServiceHost;
  registry: SiteRegistry;
  shell: FakeShell;
  clock: { now: number };
  /** The demo SFTP backend (default): its pins, key changes and Keychain items. */
  sftp: DemoSftp;
  /** The demo FTP backend (default): its certificates, pins and Keychain items. */
  ftp: DemoFtp;
  /** The demo runtime: spy on it, or change a state behind the service (a `ddev stop` in a terminal). */
  runtime: DemoRuntime;
  /** The demo setup states (T74: WP Admin's set-up check). */
  setup: DemoSetup;
}

/** Service wired to the demo backend at speed 0 (instant) over a temp registry. */
export async function createTestService(
  opts: {
    speed?: number;
    sites?: (fx: Fixture) => SiteInput[];
    /** Gives the demo runtime a WP-CLI target for running sites (like the real DdevRuntime). */
    localTarget?: (site: Site) => LocalTarget;
    /** Site ids running from the start (default none; previews need the site running). */
    running?: string[];
    /** Demo setup states by site id (default: Local imports not set up, other sites set up). */
    setup?: Record<string, SiteSetupState>;
    /** Native folder picker stand-in (settings.chooseSitesRoot). */
    chooseFolder?: (opts: { title: string; defaultPath?: string }) => Promise<string | undefined>;
    /** WP Engine API backend (default: the demo one, which never runs op/security nor calls WP Engine). */
    wpe?: (registry: SiteRegistry) => WpeBackend;
    /** New-site backend (default: the demo one, which never touches the disk, DDEV or a server). */
    newSite?: (runtime: DemoRuntime) => NewSiteBackend;
    /** Git deploy backend (default: the demo one, which never runs git or gh). */
    deploy?: () => DeployBackend;
    /** SFTP backend (default: the demo one, which never connects nor runs `security`). */
    sftp?: (demo: DemoSftp) => SftpBackend;
    /** Process env the demo SFTP backend reads (NAVETTE_DEMO_SFTP); default empty. */
    sftpEnv?: NodeJS.ProcessEnv;
    /** FTP backend (default: the demo one, which never connects nor runs `security`). */
    ftp?: (demo: DemoFtp) => FtpBackend;
    /** Process env the demo FTP backend reads (NAVETTE_DEMO_FTP); default empty. */
    ftpEnv?: NodeJS.ProcessEnv;
    /** Process env the demo sync backend reads (NAVETTE_DEMO_SYNC_HOME); default empty. */
    syncEnv?: NodeJS.ProcessEnv;
    /** Sync backend (default: the demo one, which never connects); e.g. a spy around it (T125: discards). */
    sync?: (demo: DemoSync) => SyncBackend;
    /** T141: the demo sync gets the fixture's data dir (past syncs, stand-in backup files), as in the app. Default: none. */
    demoSyncDataDir?: boolean;
    /** Native context menu stand-in (sites.showMenu, shell.showOpenInMenu). */
    popupMenu?: (items: ContextMenuItem[]) => void;
    /** Installed browsers (T64; default: none detected). */
    browsers?: BrowserCatalog;
    /** Site icons (T58): image codec stand-in (main: nativeImage) and file access. */
    siteIconImage?: IconImageAdapter;
    siteIconFs?: IconFs;
    /** Monotonic clock of the runtime states' shared answer and refresh throttle (T68). Default: performance.now. */
    runtimeClock?: () => number;
    /** Saved job logs' Copy (T70): main's clipboard stand-in. */
    clipboard?: { writeText(text: string): void };
    /**
     * Saved job logs (T70): `{}` saves them in `<dataDir>/logs/jobs` (or `dir`). Default: none saved, so tests that remove
     * their fixture right after a job never race a log being written into it.
     */
    jobLogs?: { dir?: string; log?: (line: string) => void };
    /** Delete Site (T72): its backend (default none: Delete Site unavailable, Remove from Navette works), main's Trash and menu command. */
    deleteSite?: (registry: SiteRegistry) => DeleteSiteBackend;
    trashItem?: (folder: string) => Promise<void>;
    siteCommand?: (command: MenuCommand, siteId: string) => void;
    /** Host command PATH and Settings › Runtime › Node and npm (T94; default: the process PATH fallback, no login shell). */
    hostTools?: HostTools;
    /** WP Admin login (T74): its backend (default: the demo one, which never runs WP-CLI); `null`: none. */
    adminLogin?: ((deps: { runtime: DemoRuntime; setup: DemoSetup }) => AdminLoginBackend) | null;
    /** Process env the demo WP Admin login reads (NAVETTE_DEMO_ADMIN_LOGIN); default empty. */
    adminLoginEnv?: NodeJS.ProcessEnv;
    /** Site templates (T76): their backend (default: the demo one, in memory, which never runs git or a command); `null`: none. */
    templates?: TemplateBackend | null;
    /** Updates report (T78): its backend (default: the demo one, which never runs WP-CLI nor connects); `null`: none. */
    updates?: ((deps: { runtime: DemoRuntime; setup: DemoSetup }) => UpdatesBackend) | null;
    /** Database export, import and snapshot (T147): its backend (default: the demo one, which never touches a file or DDEV); `null`: none. */
    database?: ((deps: { runtime: DemoRuntime }) => DatabaseBackend) | null;
    /** Process env the demo database backend reads (NAVETTE_DEMO_DB); default empty. */
    databaseEnv?: NodeJS.ProcessEnv;
    /** Export / Import Database… panels (T147, main: the save and open panels); resolves undefined when cancelled. */
    chooseDatabaseFile?: (request: FilePanelRequest) => Promise<string | undefined>;
    /** T148: whether Homebrew is installed (main: a file check); default none, so health is core's answer as it is. */
    homebrew?: () => Promise<boolean>;
    /**
     * T142: the backups list's backend (default: the demo one over the service's sync backend, which invents backups only
     * with demoSyncDataDir, a scratch data dir); `null`: none.
     */
    backups?: ((deps: { dataDir: string; sync: SyncBackend }) => BackupsBackend) | null;
    /** Process env the demo backups read (NAVETTE_DEMO_BACKUPS); default empty. */
    backupsEnv?: NodeJS.ProcessEnv;
  } = {},
): Promise<ServiceFixture> {
  const fx = await createFixture();
  const registry = new SiteRegistry({ dataDir: fx.dataDir });
  if (opts.sites) await registry.addSites(opts.sites(fx));
  const shell = new FakeShell();
  const clock = { now: Date.UTC(2026, 11, 7, 12, 0, 0) };
  const speed = opts.speed ?? 0;
  const runtime = Object.assign(
    new DemoRuntime({ listSites: () => registry.listSites(), speed, initiallyRunning: opts.running ?? [] }),
    opts.localTarget ? { localTarget: opts.localTarget } : {},
  );
  const sftp = new DemoSftp({ speed, env: opts.sftpEnv ?? {} });
  const ftp = new DemoFtp({ speed, env: opts.ftpEnv ?? {} });
  const setup = new DemoSetup({ listSites: () => registry.listSites(), runtime, speed, initial: opts.setup ?? {}, now: () => clock.now, home: path.join(fx.base, 'home') });
  // Wired like select.ts: a preview of a stopped site fails with SYNC_LOCAL_UNAVAILABLE.
  const sync = (opts.sync ?? ((demo: DemoSync) => demo))(
    new DemoSync({
      speed,
      now: () => clock.now,
      env: opts.syncEnv ?? {},
      ...(opts.demoSyncDataDir ? { dataDir: fx.dataDir, home: path.join(fx.base, 'home') } : {}),
      localStatus: (site) => runtime.status(site),
      sftpPreflight: (env) => sftp.preflight(env),
      ftpPreflight: (env) => ftp.preflight(env),
    }),
  );
  const backups =
    opts.backups === null
      ? undefined
      : opts.backups
        ? opts.backups({ dataDir: fx.dataDir, sync })
        : new DemoBackups({
            sync,
            now: () => clock.now,
            env: opts.backupsEnv ?? {},
            ...(opts.demoSyncDataDir ? { dataDir: fx.dataDir, home: path.join(fx.base, 'home') } : {}),
          });
  const service = createNavetteService({
    dataDir: fx.dataDir,
    backends: {
      kind: 'demo',
      runtime,
      sync,
      setup,
      runtimeEdit: new DemoRuntimeEdit({ listSites: () => registry.listSites(), runtime, setupState: (site) => setup.state(site), speed, now: () => clock.now }),
      wpe: opts.wpe ? opts.wpe(registry) : new DemoWpe({ listSites: () => registry.listSites(), speed }),
      newSite: opts.newSite ? opts.newSite(runtime) : new DemoNewSite({ runtime, speed }),
      deploy: opts.deploy ? opts.deploy() : new DemoDeploy({ speed }),
      sftp: opts.sftp ? opts.sftp(sftp) : sftp,
      ftp: opts.ftp ? opts.ftp(ftp) : ftp,
      ...(opts.deleteSite ? { deleteSite: opts.deleteSite(registry) } : {}),
      ...(opts.templates === null ? {} : { templates: opts.templates ?? new DemoTemplates({ speed }) }),
      ...(opts.adminLogin === null
        ? {}
        : {
            adminLogin: opts.adminLogin
              ? opts.adminLogin({ runtime, setup })
              : new DemoAdminLogin({ runtime, setupState: (site) => setup.state(site), speed, env: opts.adminLoginEnv ?? {}, now: () => clock.now }),
          }),
      ...(opts.updates === null
        ? {}
        : {
            updates: opts.updates ? opts.updates({ runtime, setup }) : new DemoUpdates({ runtime, setupState: (site) => setup.state(site), speed, now: () => clock.now }),
          }),
      ...(opts.database === null ? {} : { database: opts.database ? opts.database({ runtime }) : new DemoDatabase({ runtime, speed, env: opts.databaseEnv ?? {} }) }),
      ...(opts.homebrew ? { homebrew: opts.homebrew } : {}),
      ...(backups ? { backups } : {}),
    },
    shell,
    local: { dataDir: fx.localDir, logsDir: false },
    app: { name: 'Navette', version: '0.0.0-test', electron: '', isDev: true, screenshotMode: false },
    now: () => clock.now,
    home: path.join(fx.base, 'home'),
    ...(opts.chooseFolder ? { chooseFolder: opts.chooseFolder } : {}),
    ...(opts.chooseDatabaseFile ? { chooseDatabaseFile: opts.chooseDatabaseFile } : {}),
    ...(opts.popupMenu ? { popupMenu: opts.popupMenu } : {}),
    ...(opts.siteIconImage ? { siteIconImage: opts.siteIconImage } : {}),
    ...(opts.siteIconFs ? { siteIconFs: opts.siteIconFs } : {}),
    ...(opts.browsers ? { browsers: opts.browsers } : {}),
    ...(opts.runtimeClock ? { runtimeClock: opts.runtimeClock } : {}),
    ...(opts.clipboard ? { clipboard: opts.clipboard } : {}),
    ...(opts.trashItem ? { trashItem: opts.trashItem } : {}),
    ...(opts.siteCommand ? { siteCommand: opts.siteCommand } : {}),
    ...(opts.hostTools ? { hostTools: opts.hostTools } : {}),
    jobLogs: opts.jobLogs ?? false,
  });
  return { fx, service, registry, shell, clock, sftp, ftp, runtime, setup };
}

export function wpeEnv(id: string, name: string, install?: string, extra: Partial<Site['environments'][number]> = {}): Site['environments'][number] {
  return { id, name, host: { type: 'wpengine', ...(install ? { install } : {}) }, ...extra };
}
