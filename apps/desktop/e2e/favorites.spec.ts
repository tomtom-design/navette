/*
 * Favorite sites (T47) over the built app (demo engines, scratch data, background launch): the header
 * star, the sidebar's Favorites section, Quick Open, the row context menu (built in main, never shown
 * on screen by a background launch), Site › Toggle Favorite (⌘D), and persistence across a relaunch on
 * the same scratch data dir. Its own app on its own scratch data (not the worker fixture smoke.spec.ts
 * shares): the last test closes it and relaunches it.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

interface Instance {
  app: ElectronApplication;
  page: Page;
  /** On-screen windows, Dock icon and frontmost status of this app's process, sampled since launch. */
  visibility: VisibilityWatch;
}

let scratch: Scratch | undefined;
let current: Instance | undefined;

async function launch(s: Scratch): Promise<Instance> {
  const { app, page } = await launchApp(s);
  const pid = app.process().pid;
  return { app, page, visibility: new VisibilityWatch(() => (pid ? [pid] : []), 500).start() };
}

/** Stop the app; fails if it ever showed a window, a Dock icon or became frontmost. */
async function close(i: Instance): Promise<void> {
  try {
    await i.visibility.tick();
    const report = i.visibility.report();
    expect(report.findings, formatReport(report)).toEqual([]);
  } finally {
    await i.visibility.stop();
    await i.app.close().catch(() => undefined);
  }
}

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-favorites-'));
  await seedScratch(scratch);
  current = await launch(scratch);
});

test.afterAll(async () => {
  try {
    if (current) await close(current);
  } finally {
    current = undefined;
    if (scratch) await rm(scratch.root, { recursive: true, force: true });
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring pattern
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || !current) return;
  const file = testInfo.outputPath('window.png');
  await current.page.screenshot({ path: file, timeout: 5_000 }).catch(() => undefined);
  await testInfo.attach('window', { path: file, contentType: 'image/png' }).catch(() => undefined);
});

/** The running instance (beforeAll launched it; the relaunch test replaces it). */
function app(): Instance {
  if (!current) throw new Error('the app is not running');
  return current;
}

const SITE = 'Atelier Nord';
const OTHER = 'Studio Lumen';

const sidebar = (page: Page) => page.getByRole('complementary');
/** A sidebar section (role group, named by its title). */
const section = (page: Page, name: string) => sidebar(page).getByRole('group', { name, exact: true });
const row = (page: Page, name: string) => sidebar(page).getByRole('button', { name, exact: true });
const star = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Favorite', exact: true });

/** A call through the preload bridge (window.navette), unwrapped. */
async function bridge<T>(page: Page, method: string, args: unknown[]): Promise<T> {
  const res = await page.evaluate(
    async ([m, a]) => {
      const [ns, name] = m.split('.') as [string, string];
      const b = (globalThis as unknown as { navette: Record<string, Record<string, (...x: unknown[]) => Promise<unknown>>> }).navette;
      return (await b[ns]![name]!(...a)) as { ok: boolean; value?: unknown; error?: { message: string } };
    },
    [method, args] as [string, unknown[]],
  );
  if (!res.ok) throw new Error(`${method}: ${res.error?.message}`);
  return res.value as T;
}

/** Atelier Nord plus the synthetic Local install's two sites (not set up), no favorites, Atelier Nord shown. */
async function start(page: Page): Promise<void> {
  await resetUi(page);
  const sites = await bridge<Array<{ name: string; id: string }>>(page, 'sites.list', []);
  if (!sites.some((s) => s.name === OTHER)) await bridge(page, 'import.applyLocal', [['e2eHarbor01', 'e2eLumen02']]);
  const settings = await bridge<{ favoriteSites: string[] }>(page, 'settings.get', []);
  for (const id of settings.favoriteSites) await bridge(page, 'settings.setFavorite', [id, false]);
  await expect(row(page, OTHER)).toBeVisible();
  await row(page, SITE).click();
  await expect(page.getByRole('main').getByRole('heading', { level: 1, name: SITE })).toBeVisible();
  await expect(section(page, 'Favorites')).toHaveCount(0);
}

/** Main-process menu item by id (its own click handler: a menu command to the renderer). */
async function clickMenuItem(id: string): Promise<void> {
  const clicked = await app().app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    item?.click();
    return !!item;
  }, id);
  expect(clicked).toBe(true);
}

test('favorites: the header star pins a site at the top; search keeps it first; Quick Open removes it', async () => {
  const { page } = app();
  await start(page);
  await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(star(page)).toHaveAttribute('title', 'Add to Favorites (⌘D)');
  await star(page).click();
  await expect(star(page)).toHaveAttribute('aria-pressed', 'true');

  // Listed once, under Favorites, the first section; its old section (Running) no longer lists it.
  await expect(section(page, 'Favorites').getByRole('button', { name: SITE, exact: true })).toBeVisible();
  await expect(row(page, SITE)).toHaveCount(1);
  await expect(sidebar(page).getByRole('group').first()).toHaveAccessibleName('Favorites');
  await expect(section(page, 'Running')).toHaveCount(0);
  await expect(section(page, 'Not Set Up').getByRole('button')).toHaveCount(2);

  // Search: the matching favorite stays first.
  const search = sidebar(page).getByPlaceholder('Search');
  await search.fill('r');
  await expect(sidebar(page).getByRole('group').first()).toHaveAccessibleName('Favorites');
  await expect(section(page, 'Favorites').locator('[data-site]')).toHaveText([SITE]);
  await search.fill('');

  // Quick Open (File › Quick Open…, ⌘K): the remove command, then the star is off and the section gone.
  await clickMenuItem('quick-open');
  const input = page.getByPlaceholder('Jump to a site or run a command');
  await expect(input).toBeVisible();
  await input.fill('favorites');
  await page.getByRole('button', { name: new RegExp(`^Remove ${SITE} from Favorites`) }).click();
  await expect(input).toBeHidden();
  await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(section(page, 'Favorites')).toHaveCount(0);
  await expect(section(page, 'Running').getByRole('button', { name: SITE, exact: true })).toBeVisible();
});

test('favorites: the row context menu (main) and Site › Toggle Favorite (⌘D); Quick Open lists favorites first', async () => {
  const { page, app: electron } = app();
  await start(page);
  // Record the menus main builds (a background launch never pops one up on screen).
  await electron.evaluate(({ Menu }) => {
    const g = globalThis as { __e2eMenus?: unknown[]; __e2eBuild?: typeof Menu.buildFromTemplate };
    g.__e2eMenus = [];
    g.__e2eBuild ??= Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = (template) => {
      g.__e2eMenus!.push(template);
      return g.__e2eBuild!(template);
    };
  });
  const lastMenu = () =>
    electron.evaluate(() => {
      const menus = (globalThis as { __e2eMenus?: Array<Array<{ label?: string; type?: string }>> }).__e2eMenus ?? [];
      return menus.at(-1)?.map((i) => (i.type === 'separator' ? '—' : i.label));
    });
  const clickLastMenu = (label: string) =>
    electron.evaluate((_electron, l) => {
      const menus = (globalThis as { __e2eMenus?: Array<Array<{ label?: string; click?: () => void }>> }).__e2eMenus ?? [];
      const item = menus.at(-1)?.find((i) => i.label === l);
      item?.click?.();
      return !!item;
    }, label);
  try {
    // Right click on a row: main builds the menu from the site id alone; its item acts in main.
    await row(page, OTHER).click({ button: 'right' });
    await expect.poll(lastMenu).toEqual(['Add to Favorites', '—', 'Refresh Site Icon', '—', 'Remove from Navette…']);
    expect(await clickLastMenu('Add to Favorites')).toBe(true);
    await expect(section(page, 'Favorites').getByRole('button', { name: OTHER, exact: true })).toBeVisible();
    await expect(section(page, 'Not Set Up').getByRole('button')).toHaveCount(1);
    // Right click on a row does not change the selection.
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name: SITE })).toBeVisible();

    // Quick Open with no query: the favorite first (before the current, running site).
    await clickMenuItem('quick-open');
    const input = page.getByPlaceholder('Jump to a site or run a command');
    await expect(input).toBeVisible();
    await expect(page.locator('[data-quick-open]').getByRole('button').first()).toHaveAccessibleName(new RegExp(`^${OTHER}`));
    await input.press('Escape');
    await expect(input).toBeHidden();

    await row(page, OTHER).click({ button: 'right' });
    await expect.poll(lastMenu).toEqual(['Remove from Favorites', '—', 'Refresh Site Icon', '—', 'Remove from Navette…']);
    expect(await clickLastMenu('Remove from Favorites')).toBe(true);
    await expect(section(page, 'Favorites')).toHaveCount(0);
  } finally {
    await electron.evaluate(({ Menu }) => {
      const g = globalThis as { __e2eBuild?: typeof Menu.buildFromTemplate };
      if (g.__e2eBuild) Menu.buildFromTemplate = g.__e2eBuild;
    });
  }

  // Site › Toggle Favorite (⌘D) acts on the selected site, both ways.
  await clickMenuItem('site-favorite');
  await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(section(page, 'Favorites').getByRole('button', { name: SITE, exact: true })).toBeVisible();
  await clickMenuItem('site-favorite');
  await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(section(page, 'Favorites')).toHaveCount(0);
});

test('favorites: kept across a relaunch on the same data; ids of removed sites pruned; never visible', async () => {
  test.setTimeout(60_000);
  const first = app();
  await start(first.page);
  await star(first.page).click();
  await expect(star(first.page)).toHaveAttribute('aria-pressed', 'true');
  const settingsFile = path.join(scratch!.dataDir, 'desktop-settings.json');
  const favorites = async () => (JSON.parse(await readFile(settingsFile, 'utf8')) as { favoriteSites: string[] }).favoriteSites;
  const [atelier] = await favorites();
  expect(atelier).toMatch(/^site_/);

  // Quit (the first app stayed out of sight for every test above).
  current = undefined;
  await close(first);

  // A site removed while Navette was closed (e.g. with the CLI) leaves its id behind.
  const stored = JSON.parse(await readFile(settingsFile, 'utf8')) as Record<string, unknown>;
  await writeFile(settingsFile, JSON.stringify({ ...stored, favoriteSites: [atelier, 'site_removed0001'] }, null, 2));

  current = await launch(scratch!);
  const { page } = current;
  await expect(section(page, 'Favorites').locator('[data-site]')).toHaveText([SITE]);
  await expect.poll(favorites).toEqual([atelier]);
  await row(page, SITE).click();
  await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
});
