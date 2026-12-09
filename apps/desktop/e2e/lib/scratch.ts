/*
 * Scratch data for the e2e suite and the agent driver: a throwaway Navette data dir with the
 * synthetic "Atelier Nord" site (scripts/seed-demo-site.js) and a synthetic Local install for the
 * import wizard. Never the real data: every path is checked against the user's real folders.
 *
 * Runs under Playwright's loader and plain `node` (type stripping): erasable TypeScript only, and
 * relative imports keep their .ts extension.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { backgroundExecutable } from './background-app.ts';

const execFileAsync = promisify(execFile);

/** apps/desktop */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** electron-vite build output loaded by `electron <APP_DIR>` (package.json main). */
export const MAIN_BUNDLE = path.join(APP_DIR, 'dist', 'main', 'index.js');
const SEED_SCRIPT = path.join(APP_DIR, 'scripts', 'seed-demo-site.js');
const CORE_DIST = path.resolve(APP_DIR, '..', '..', 'packages', 'core', 'dist', 'index.js');

/** Folders that hold the user's real data or checkouts: scratch data must stay out of them. */
export function protectedDirs(home: string = homedir()): string[] {
  return [
    path.join(home, 'Library', 'Application Support', 'Navette'),
    path.join(home, 'Library', 'Application Support', 'Local'),
    path.join(home, 'LocalSites'),
    path.join(home, 'navette-stable'),
    path.join(home, '.ssh'),
  ];
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Throws unless `dir` is a scratch location (outside every protected folder). */
export function assertScratchDir(dir: string): string {
  const abs = path.resolve(dir);
  const hit = protectedDirs().find((p) => inside(abs, p));
  if (hit) throw new Error(`refusing ${abs}: inside ${hit} (real data). Use a scratch folder (default: the OS temp dir).`);
  return abs;
}

export interface Scratch {
  root: string;
  /** NAVETTE_DATA_DIR (registry, settings, Chromium profile). */
  dataDir: string;
  /** Site folders of the seeded registry sites. */
  sitesDir: string;
  /** NAVETTE_LOCAL_DIR: synthetic Local app data (sites.json). */
  localDir: string;
  /** NAVETTE_LOCAL_LOGS_DIR */
  localLogsDir: string;
  /** Folders of the synthetic Local sites. */
  localSitesDir: string;
}

export function scratchLayout(root: string): Scratch {
  const abs = assertScratchDir(root);
  return {
    root: abs,
    dataDir: path.join(abs, 'data'),
    sitesDir: path.join(abs, 'sites'),
    localDir: path.join(abs, 'local', 'Local'),
    localLogsDir: path.join(abs, 'local', 'Logs'),
    localSitesDir: path.join(abs, 'local', 'sites'),
  };
}

/** A new empty scratch root under the OS temp dir (or under `parent`). */
export async function createScratchRoot(prefix = 'navette-e2e-', parent: string = tmpdir()): Promise<string> {
  await mkdir(parent, { recursive: true });
  return assertScratchDir(await mkdtemp(path.join(assertScratchDir(parent), prefix)));
}

/** Synthetic Local sites offered by the import wizard (names are stable test targets). */
export const LOCAL_FIXTURE_SITES = [
  { id: 'e2eHarbor01', name: 'Harbor Bakery', slug: 'harbor-bakery', wpe: true },
  { id: 'e2eLumen02', name: 'Studio Lumen', slug: 'studio-lumen', wpe: false },
] as const;

async function writeLocalFixture(s: Scratch): Promise<void> {
  await mkdir(s.localDir, { recursive: true });
  await mkdir(s.localLogsDir, { recursive: true });
  const records: Record<string, unknown> = {};
  for (const site of LOCAL_FIXTURE_SITES) {
    const root = path.join(s.localSitesDir, site.slug);
    const theme = path.join(root, 'app', 'public', 'wp-content', 'themes', site.slug);
    await mkdir(theme, { recursive: true });
    await writeFile(path.join(theme, 'style.css'), `/*\nTheme Name: ${site.name}\nAuthor: Navette e2e\nVersion: 1.0.0\n*/\n`);
    await writeFile(path.join(root, 'app', 'public', 'index.php'), '<?php\n// Synthetic e2e site.\n');
    records[site.id] = {
      id: site.id,
      name: site.name,
      domain: `${site.slug}.local`,
      path: root,
      phpVersion: '8.2.27',
      database: 'mysql-8.0.35',
      webServer: 'nginx-1.26.1',
      multiSite: '',
      services: {
        php: { name: 'php', version: '8.2.27', role: 'php', type: 'lightning' },
        mysql: { name: 'mysql', version: '8.0.35', role: 'db', type: 'lightning' },
        nginx: { name: 'nginx', version: '1.26.1', role: 'http', type: 'lightning' },
      },
      hostConnections: site.wpe ? [{ hostId: 'wpe', remoteSiteId: `wpe-${site.slug}`, remoteSiteEnv: 'production' }] : null,
    };
  }
  await writeFile(path.join(s.localDir, 'sites.json'), JSON.stringify(records, null, 2) + '\n');

  // One past push to production in Local's log and connect events, so the importer resolves the
  // WP Engine install name of Harbor Bakery (as with a real Local install).
  const harbor = LOCAL_FIXTURE_SITES[0];
  const harborRoot = path.join(s.localSitesDir, harbor.slug);
  const pushedAt = Date.UTC(2026, 10, 2, 15, 0, 0);
  const install = 'harborbakery';
  const logLine = JSON.stringify({
    class: 'RsyncService',
    level: 'debug',
    thread: 'main',
    timestamp: new Date(pushedAt - 2 * 60_000).toISOString(),
    message: `Running rsync with following args: '-avz', '${harborRoot}/app/public/', 'local+rsync+${install}@${install}.ssh.wpengine.net:/sites/${install}/'`,
  });
  await writeFile(path.join(s.localLogsDir, 'local-lightning.log'), logLine + '\n');
  await writeFile(
    path.join(s.localDir, `connect-events-${harbor.id}.json`),
    JSON.stringify([{ timestamp: pushedAt, direction: 'push', environment: 'production', remoteInstallName: harbor.name }]) + '\n',
  );
}

/**
 * Seed a scratch root: Atelier Nord in the registry (via scripts/seed-demo-site.js, which needs
 * packages/core/dist) and the synthetic Local install. Idempotent.
 */
export async function seedScratch(s: Scratch): Promise<void> {
  if (!existsSync(CORE_DIST)) {
    throw new Error(`missing ${CORE_DIST}: build core first (pnpm --filter @navette/core build)`);
  }
  await mkdir(s.dataDir, { recursive: true });
  await mkdir(s.sitesDir, { recursive: true });
  await execFileAsync(process.execPath, [SEED_SCRIPT, s.sitesDir], {
    cwd: APP_DIR,
    env: { ...process.env, NAVETTE_DATA_DIR: s.dataDir },
  });
  await writeLocalFixture(s);
}

/**
 * Variables the app must not inherit from the caller's shell (they would change what it runs).
 * NAVETTE_EXPERIMENTAL_FTP too (T63): FTP is off unless a test or the driver passes it in `extra`.
 */
const STRIPPED_ENV = ['NAVETTE_DEBUG_PORT', 'NAVETTE_SCREENSHOT_DIR', 'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'NAVETTE_BACKEND', 'NAVETTE_EXPERIMENTAL_FTP'];

/**
 * Environment for an app instance on scratch data, demo engines only, launched in the background
 * (NAVETTE_BACKGROUND=1: no window on screen, no focus change, no Dock or menu-bar icon).
 */
export function appEnv(s: Scratch, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !STRIPPED_ENV.includes(k)) env[k] = v;
  return {
    ...env,
    NAVETTE_DATA_DIR: s.dataDir,
    NAVETTE_LOCAL_DIR: s.localDir,
    NAVETTE_LOCAL_LOGS_DIR: s.localLogsDir,
    NAVETTE_BACKEND: 'demo',
    NAVETTE_BACKGROUND: '1',
    ...extra,
  };
}

/**
 * The Electron binary installed by the `electron` package (`install-electron` fetches it), run from
 * its LSUIElement clone (background-app.ts) so an agent launch never shows a Dock icon.
 */
export function electronBinary(): string {
  const require = createRequire(path.join(APP_DIR, 'package.json'));
  const bin = require('electron') as unknown;
  if (typeof bin !== 'string' || !existsSync(bin)) {
    throw new Error('Electron binary missing: run `pnpm --filter desktop exec install-electron`');
  }
  return backgroundExecutable(bin);
}

/** Throws unless the app was built (`pnpm --filter desktop build`). */
export function assertBuilt(): void {
  if (!existsSync(MAIN_BUNDLE)) throw new Error(`missing ${MAIN_BUNDLE}: run \`pnpm --filter desktop build\` first`);
}
