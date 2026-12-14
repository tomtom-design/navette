/*
 * Screenshot mode's own data (NAVETTE_SCREENSHOT_DIR, dev only). Before the window loads, the
 * synthetic sites of src/shared/screenshots.ts (SHOT_SITES) are added to the scratch registry when their
 * slug is missing, with minimal site folders (theme, index.php), and their demo launch states are
 * pinned. Their folders live under a stand-in home in the data dir (SHOT_HOME_DIR: `Sites/<slug>`,
 * Local's `Local Sites/<slug>` and `Library/…`), which captures show as `~` (shotPathAliases). Every
 * scene then finds the site and state it needs on any data dir: empty, the e2e / driver seed, or a
 * copy with other sites. When NAVETTE_LOCAL_DIR is unset, the import wizard reads a
 * synthetic Local install written here too (never the user's real Local data).
 *
 * Refuses the user's real data dir: screenshot mode writes the registry and the WP Engine API
 * settings. Idempotent (existing sites are left as they are).
 */
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { defaultDataDir, isPathInside, SiteRegistry } from '@navette/core';
import type { EnvironmentInput, Runtime, SiteInput } from '@navette/core';
import { SHOT_DB_DUMP, SHOT_HOME_DIR, SHOT_NEW_SITES, SHOT_SITES } from '../shared/screenshots.js';
import type { ShotSiteRole } from '../shared/screenshots.js';
import type { DemoSetupPin } from './service/demo/setup.js';
import { ATELIER_FAVICON_SVG, medalAppleTouchIcon, sunFaviconIco } from './fixture-icons.js';

interface ShotSite {
  role: ShotSiteRole;
  name: string;
  runtime: Runtime;
  environments: EnvironmentInput[];
  /** Imported from Local (its id in the synthetic Local install); otherwise created in Navette. */
  localId?: string;
  running?: boolean;
  setup?: DemoSetupPin;
  /** The site's theme folder (named after the slug) holds agent teams. */
  teams?: boolean;
  /**
   * Its own icon (T58), generated: `apple-touch` (docroot apple-touch-icon.png), `ico` (docroot favicon.ico
   * with an embedded PNG) or `svg` (favicon.svg in its theme folder). The other sites show their initials.
   */
  icon?: 'apple-touch' | 'ico' | 'svg';
}

const ddev = (php: string, db: Runtime['database'], webserver: Runtime['webserver'] = 'nginx-fpm'): Runtime => ({ provider: 'ddev', php, database: db, webserver });
const mysql = { type: 'mysql', version: '8.0' } as const;
const wpe = (name: string, install: string | undefined, wpeSiteId?: string, url?: string): EnvironmentInput => ({
  name,
  ...(url ? { url } : {}),
  host: { type: 'wpengine', ...(install ? { install } : {}), ...(wpeSiteId ? { wpeSiteId } : {}) },
});

/** In sidebar (name) order. */
const SITES: ShotSite[] = [
  {
    role: 'theme',
    name: 'Atelier Nord',
    // Same site as scripts/seed-demo-site.js (the e2e / driver seed): either one may have added it.
    runtime: ddev('8.3', mysql),
    environments: [
      wpe('production', 'ateliernord', undefined, 'https://ateliernord.example'),
      wpe('staging', 'ateliernordstg', undefined, 'https://ateliernordstg.wpenginepowered.com'),
    ],
    running: true,
    teams: true,
    icon: 'svg',
  },
  {
    role: 'stopped',
    name: 'Cabinet Tremblay',
    runtime: ddev('8.3', { type: 'mariadb', version: '10.11' }, 'apache-fpm'),
    environments: [
      {
        name: 'production',
        url: 'https://cabinet-tremblay.example',
        host: { type: 'ssh', host: 'web1.cabinet-tremblay.example', user: 'deploy', root: '/var/www/cabinet-tremblay/public' },
      },
    ],
  },
  {
    role: 'notSetUp',
    name: 'Café du Port',
    localId: 'shotCafePort01',
    runtime: ddev('8.2', mysql),
    environments: [wpe('production', 'cafeduport', 'wpe-cafe-du-port', 'https://cafeduport.example'), wpe('staging', 'cafeduportstg', 'wpe-cafe-du-port')],
    setup: { state: 'not-set-up' },
  },
  {
    role: 'showcase',
    name: 'Club Sportif Laval',
    localId: 'shotClubSportif01',
    runtime: ddev('8.2', mysql),
    environments: [
      // Its URL was read from the server at a sync (T56/T82): the Edit sheet (env-ssh-identity) shows that note.
      { ...wpe('production', 'clubsportif', 'wpe-club-sportif', 'https://clubsportiflaval.example'), urlSource: 'sync' },
      wpe('staging', 'clubsportifstg', 'wpe-club-sportif', 'https://clubsportifstg.wpenginepowered.com'),
      wpe('development', 'clubsportifdev', 'wpe-club-sportif', 'https://clubsportifdev.wpenginepowered.com'),
    ],
    running: true,
    setup: { state: 'set-up' },
    icon: 'apple-touch',
  },
  {
    role: 'wpeSuggest',
    name: 'Ferme Lavoie',
    // Created in Navette, no environment yet: the demo WP Engine API lists fermelavoie, fermelavoiestg and fermelavoiedev.
    runtime: ddev('8.3', mysql),
    environments: [],
  },
  {
    role: 'folderTaken',
    name: 'Fondation Horizon',
    localId: 'shotHorizon01',
    runtime: ddev('8.2', mysql),
    environments: [wpe('production', 'fondhorizon', 'wpe-fondation-horizon', 'https://fondationhorizon.example')],
    setup: { state: 'not-set-up', folderTaken: true },
  },
  {
    role: 'needsInstall',
    name: 'Galerie Boréale',
    localId: 'shotGalerie01',
    runtime: ddev('8.1', mysql),
    environments: [wpe('production', undefined, 'wpe-galerie-boreale', 'https://galerieboreale.example'), wpe('staging', undefined, 'wpe-galerie-boreale')],
    setup: { state: 'set-up' },
  },
  {
    role: 'runtime',
    name: 'Marché Lumière',
    localId: 'shotMarche01',
    runtime: ddev('8.2', mysql),
    environments: [
      wpe('production', 'marchelumiere', 'wpe-marche-lumiere', 'https://marchelumiere.example'),
      wpe('staging', 'marchelumstg', 'wpe-marche-lumiere'),
    ],
    running: true,
    setup: { state: 'set-up' },
    icon: 'ico',
  },
  {
    role: 'toSetUp',
    name: 'Sports Nautiques Nord',
    localId: 'shotNautique01',
    runtime: ddev('8.2', mysql),
    environments: [wpe('production', 'nautiquesnord', 'wpe-sports-nautiques', 'https://sportsnautiquesnord.example')],
    setup: { state: 'not-set-up' },
  },
  {
    role: 'sftp',
    name: 'Studio Pivot',
    runtime: ddev('8.3', mysql),
    environments: [
      {
        name: 'production',
        url: 'https://studiopivot.example',
        host: {
          type: 'sftp',
          host: 'sftp.studiopivot.example',
          user: 'studiopivot',
          root: '/htdocs',
          secretRef: 'op://Private/Studio Pivot SFTP/password',
          publicUrl: 'https://studiopivot.example',
        },
      },
    ],
  },
];

/**
 * Local sites the synthetic Local install lists besides the imported ones (the wizard offers them). Those
 * without a WP Engine connection get suggestions from the demo WP Engine API (service/demo/wpe.ts): Théâtre
 * Odyssée a strong match, Boulangerie Soleil a possible one, Librairie Phare a tie.
 */
const LOCAL_ONLY = [
  { id: 'shotPatisserie01', name: 'Pâtisserie Mireille', slug: 'patisserie-mireille', wpe: true },
  { id: 'shotOdyssee01', name: 'Théâtre Odyssée', slug: 'theatre-odyssee', wpe: false },
  { id: 'shotBoulangerie01', name: 'Boulangerie Soleil', slug: 'boulangerie-soleil', wpe: false },
  { id: 'shotLibrairie01', name: 'Librairie Phare', slug: 'librairie-phare', wpe: false },
];

export interface ScreenshotFixture {
  /** Demo launch states by site id (createBackends' demoInitial). */
  demo: { running: string[]; setup: Record<string, DemoSetupPin> };
  /** Set when the synthetic Local install is used (NAVETTE_LOCAL_DIR was unset). */
  localDir?: string;
  localLogsDir?: string;
  /** Sites added by this run (slugs). */
  added: string[];
  /** Stand-in home holding the synthetic sites' folders (`<dataDir>/SHOT_HOME_DIR`). */
  home: string;
}

/** Throws unless `dataDir` is a scratch folder (outside the user's real Navette data). */
export function assertScreenshotDataDir(dataDir: string, home?: string): void {
  const real = defaultDataDir({}, home);
  if (isPathInside(path.resolve(dataDir), real)) {
    throw new Error(
      `screenshot mode refuses the real Navette data (${real}): it writes the registry and the WP Engine API settings. Set NAVETTE_DATA_DIR to a scratch folder.`,
    );
  }
}

const slugOf = (role: ShotSiteRole): string => SHOT_SITES[role];

/**
 * Add the missing synthetic sites to the registry in `dataDir` and write their folders under the
 * stand-in home `<dataDir>/screenshot-fixture/home`. `localDirSet`: NAVETTE_LOCAL_DIR is set (its Local
 * install is used as is).
 */
export async function stageScreenshotFixture(opts: { dataDir: string; localDirSet: boolean; home?: string; now?: () => Date }): Promise<ScreenshotFixture> {
  assertScreenshotDataDir(opts.dataDir, opts.home);
  const shotHome = path.join(opts.dataDir, SHOT_HOME_DIR);
  // Local's default sites folder; sites created in Navette sit in ~/Sites.
  const localSites = path.join(shotHome, 'Local Sites');
  const registry = new SiteRegistry({ dataDir: opts.dataDir });
  const importedAt = (opts.now?.() ?? new Date()).toISOString();
  const fixture: ScreenshotFixture = { demo: { running: [], setup: {} }, added: [], home: shotHome };

  // Sites a New Site scene created in an interrupted run (the demo reset removes them otherwise).
  for (const slug of [
    SHOT_NEW_SITES.blank.slug,
    SHOT_NEW_SITES.clone.slug,
    SHOT_NEW_SITES.template.slug,
    SHOT_NEW_SITES.templateFailed.slug,
    SHOT_NEW_SITES.deleteTrashFailed.slug,
  ])
    await registry.removeSite(slug).catch(() => undefined);

  for (const shot of SITES) {
    const slug = slugOf(shot.role);
    let site = await registry.getSite(slug);
    if (!site) {
      const root = shot.localId ? path.join(localSites, slug) : path.join(shotHome, 'Sites', slug);
      await writeSiteFolder(root, slug, shot);
      const input: SiteInput = {
        slug,
        name: shot.name,
        root,
        docroot: path.join(root, 'app', 'public'),
        localUrl: `https://${slug}.ddev.site:8443`,
        runtime: shot.runtime,
        environments: shot.environments,
        ...(shot.localId ? { importedFrom: { tool: 'local', localSiteId: shot.localId, localDomain: `${slug}.local`, importedAt } } : {}),
      };
      site = await registry.addSite(input);
      fixture.added.push(slug);
    }
    // Icons are generated files: written when missing, and only into the fixture's own folders (a site
    // the e2e seed added brings its own icon).
    if (shot.icon && isPathInside(site.root, shotHome)) await writeSiteIcon(site.root, slug, shot.icon);
    if (shot.running) fixture.demo.running.push(site.id);
    if (shot.setup) fixture.demo.setup[site.id] = shot.setup;
  }

  // T147: the dump Import Database…'s scenes choose (the demo never reads it; main checks it is a file).
  const dump = path.join(shotHome, SHOT_DB_DUMP);
  await mkdir(path.dirname(dump), { recursive: true });
  // T173: gzip, as its .sql.gz name says (main checks it before the snapshot, and T179 reads it through gunzip after it);
  // the demo never imports it.
  await writeFile(dump, gzipSync('-- Navette screenshot fixture: a stand-in for a database export (never imported).\n'));

  if (!opts.localDirSet) {
    fixture.localDir = path.join(shotHome, 'Library', 'Application Support', 'Local');
    fixture.localLogsDir = path.join(shotHome, 'Library', 'Logs');
    await writeLocalInstall(fixture.localDir, fixture.localLogsDir, localSites);
  }
  return fixture;
}

/** Site folder with one theme named after the slug (the folder-based guess picks it). */
async function writeSiteFolder(root: string, slug: string, shot: ShotSite): Promise<void> {
  const docroot = path.join(root, 'app', 'public');
  const theme = path.join(docroot, 'wp-content', 'themes', slug);
  await mkdir(theme, { recursive: true });
  await writeFile(path.join(theme, 'style.css'), `/*\nTheme Name: ${shot.name}\nAuthor: Navette screenshots\nVersion: 1.0.0\n*/\n`);
  await writeFile(path.join(theme, 'functions.php'), '<?php\n// Synthetic screenshot theme.\n');
  if (shot.teams) {
    await mkdir(path.join(theme, '.teams', '.state', 'sessions'), { recursive: true });
    await writeFile(path.join(theme, '.teams', 'teams.json'), JSON.stringify({ teams: ['manager', 'front', 'back'] }, null, 2) + '\n');
    await writeFile(path.join(theme, '.teams', '.state', 'run.json'), JSON.stringify({ id: 'demo-run', started: '2026-12-06T15:00:00Z' }) + '\n');
    const twenty = path.join(docroot, 'wp-content', 'themes', 'twentytwentyfive');
    await mkdir(twenty, { recursive: true });
    await writeFile(path.join(twenty, 'style.css'), '/*\nTheme Name: Twenty Twenty-Five\n*/\n');
  }
  await writeFile(path.join(docroot, 'index.php'), '<?php\n// Synthetic screenshot site.\n');
}

/** The site's generated icon (T58), unless the file is already there. */
async function writeSiteIcon(root: string, slug: string, icon: NonNullable<ShotSite['icon']>): Promise<void> {
  const docroot = path.join(root, 'app', 'public');
  const [file, content] =
    icon === 'apple-touch'
      ? [path.join(docroot, 'apple-touch-icon.png'), medalAppleTouchIcon()]
      : icon === 'ico'
        ? [path.join(docroot, 'favicon.ico'), sunFaviconIco()]
        : [path.join(docroot, 'wp-content', 'themes', slug, 'favicon.svg'), ATELIER_FAVICON_SVG];
  if (await access(file).then(() => true, () => false)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** Local's sites.json (the imported synthetic sites plus two not imported yet) and an empty log. */
async function writeLocalInstall(localDir: string, logsDir: string, localSites: string): Promise<void> {
  await mkdir(localDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  const records: Record<string, unknown> = {};
  const entries = [
    ...SITES.flatMap((s) =>
      s.localId ? [{ id: s.localId, name: s.name, slug: slugOf(s.role), wpe: s.environments.some((e) => e.host.type === 'wpengine'), php: s.runtime.php }] : [],
    ),
    ...LOCAL_ONLY.map((s) => ({ ...s, php: '8.2' })),
  ];
  for (const site of entries) {
    const root = path.join(localSites, site.slug);
    if (LOCAL_ONLY.some((l) => l.id === site.id)) {
      await mkdir(path.join(root, 'app', 'public'), { recursive: true });
      await writeFile(path.join(root, 'app', 'public', 'index.php'), '<?php\n// Synthetic Local site.\n');
    }
    const php = `${site.php}.27`;
    records[site.id] = {
      id: site.id,
      name: site.name,
      domain: `${site.slug}.local`,
      path: root,
      phpVersion: php,
      database: 'mysql-8.0.35',
      webServer: 'nginx-1.26.1',
      multiSite: '',
      services: {
        php: { name: 'php', version: php, role: 'php', type: 'lightning' },
        mysql: { name: 'mysql', version: '8.0.35', role: 'db', type: 'lightning' },
        nginx: { name: 'nginx', version: '1.26.1', role: 'http', type: 'lightning' },
      },
      hostConnections: site.wpe ? [{ hostId: 'wpe', remoteSiteId: `wpe-${site.slug}`, remoteSiteEnv: 'production' }] : null,
    };
  }
  await writeFile(path.join(localDir, 'sites.json'), JSON.stringify(records, null, 2) + '\n');
  // Present but empty: install names come from the registry, without a "no Local log files" warning.
  await writeFile(path.join(logsDir, 'local-lightning.log'), '');
}
