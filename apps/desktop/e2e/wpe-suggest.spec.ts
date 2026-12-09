/*
 * WP Engine environments found with the API (T49) over the built app (demo engines, scratch data,
 * background launch): the import wizard preselects a strong match for a Local site without a WP Engine
 * connection, then the site page offers "Found on WP Engine … Add" once that site has no environment
 * (Not Now hides it, kept in the desktop settings). The demo WP Engine API is fictional: nothing reaches
 * the network. Its own app on its own scratch data, like favorites.spec.ts.
 */
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

let scratch: Scratch | undefined;
let electron: ElectronApplication | undefined;
let page: Page | undefined;
let visibility: VisibilityWatch | undefined;

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-wpe-suggest-'));
  await seedScratch(scratch);
  ({ app: electron, page } = await launchApp(scratch));
  const pid = electron.process().pid;
  visibility = new VisibilityWatch(() => (pid ? [pid] : []), 500).start();
});

test.afterAll(async () => {
  try {
    if (visibility) {
      await visibility.tick();
      const report = visibility.report();
      expect(report.findings, formatReport(report)).toEqual([]);
    }
  } finally {
    await visibility?.stop();
    await electron?.close().catch(() => undefined);
    if (scratch) await rm(scratch.root, { recursive: true, force: true });
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring pattern
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || !page) return;
  const file = testInfo.outputPath('window.png');
  await page.screenshot({ path: file, timeout: 5_000 }).catch(() => undefined);
  await testInfo.attach('window', { path: file, contentType: 'image/png' }).catch(() => undefined);
});

function ui(): Page {
  if (!page) throw new Error('the app is not running');
  return page;
}

/** A call through the preload bridge (window.navette), unwrapped. */
async function bridge<T>(method: string, args: unknown[]): Promise<T> {
  const res = await ui().evaluate(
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

interface ShownSite {
  id: string;
  name: string;
  environments: Array<{ id: string; name: string; protected?: boolean; host: { type: string; install?: string; wpeSiteId?: string } }>;
}

const LUMEN = 'Studio Lumen';
const sidebar = (p: Page) => p.getByRole('complementary');
const lumen = async () => (await bridge<ShownSite[]>('sites.list', [])).find((s) => s.name === LUMEN);
const envSummary = (site: ShownSite | undefined) => site?.environments.map((e) => [e.name, e.host.install, e.protected === true]);

test('import from Local: a strong WP Engine match is preselected, with its provenance, and imported', async () => {
  const p = ui();
  await resetUi(p);
  // The demo backend's fictional WP Engine account (op:// references are never resolved in demo).
  await bridge('wpengine.saveRefs', [{ user: 'op://Private/WP Engine API/username', password: 'op://Private/WP Engine API/credential' }]);

  await sidebar(p).getByRole('button', { name: 'Import from Local' }).click();
  const sheet = p.getByRole('dialog', { name: 'Import from Local' });
  const found = sheet.locator('[data-wpe-suggestions="e2eLumen02"]');
  await expect(found).toBeVisible();
  await expect(found).toContainText('From WP Engine API');
  await expect(found).toContainText('Strong match');
  await expect(found.getByRole('checkbox', { name: 'Production studiolumen' })).toHaveAttribute('aria-checked', 'true');
  await expect(found.getByRole('checkbox', { name: 'Staging studiolumenstg' })).toHaveAttribute('aria-checked', 'true');
  // Harbor Bakery has its WP Engine connection from Local: nothing suggested.
  await expect(sheet.locator('[data-wpe-suggestions="e2eHarbor01"]')).toHaveCount(0);
  await expect(sheet.locator('[data-wpe-chosen="studiolumen"]')).toBeVisible();

  // Each suggestion can be removed: staging unchecked, production kept.
  await found.getByRole('checkbox', { name: 'Staging studiolumenstg' }).click();
  await expect(found.getByRole('checkbox', { name: 'Staging studiolumenstg' })).toHaveAttribute('aria-checked', 'false');
  await expect(sheet.locator('[data-wpe-chosen="studiolumenstg"]')).toHaveCount(0);

  await sheet.getByRole('button', { name: 'Import 2 Sites' }).click();
  await expect(sheet.getByText('Imported 2 sites')).toBeVisible();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
  expect(envSummary(await lumen())).toEqual([['production', 'studiolumen', true]]);
});

test('site page without environments: "Found on WP Engine", Not Now kept per site, Add in one click', async () => {
  const p = ui();
  await resetUi(p);
  let site = await lumen();
  expect(site).toBeDefined();
  // Back to no environment (as a site set up from Local without a WP Engine connection would be).
  if (site!.environments.length) await bridge('sites.update', [site!.id, { removeEnvironments: site!.environments.map((e) => e.id) }]);

  await sidebar(p).getByRole('button', { name: new RegExp(`^${LUMEN}`) }).click();
  const main = p.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: LUMEN })).toBeVisible();
  const card = main.locator('[data-wpe-suggestion="ready"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Found on WP Engine: studiolumen (Production), studiolumenstg (Staging)');
  await expect(card).toContainText('From the WP Engine API');

  // Not Now: gone, and stored in the desktop settings for this site only.
  await card.getByRole('button', { name: 'Not Now' }).click();
  await expect(card).toHaveCount(0);
  const settingsFile = path.join(scratch!.dataDir, 'desktop-settings.json');
  const dismissed = async () => (JSON.parse(await readFile(settingsFile, 'utf8')) as { dismissedWpeSuggestions?: string[] }).dismissedWpeSuggestions;
  await expect.poll(dismissed).toEqual([site!.id]);
  await bridge('settings.setWpeSuggestionsDismissed', [site!.id, false]);
  await expect(card).toBeVisible();

  await card.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(main.getByText('No remote environment yet')).toHaveCount(0);
  site = await lumen();
  expect(envSummary(site)).toEqual([
    ['production', 'studiolumen', true],
    ['staging', 'studiolumenstg', false],
  ]);
  expect(site!.environments.every((e) => e.host.type === 'wpengine' && e.host.wpeSiteId === 'demo-wpe-studio-lumen')).toBe(true);
});

test('Add Environment: Find on WP Engine lists this site’s installs first, fills the form, and the card shows the install (T60)', async () => {
  const p = ui();
  await resetUi(p);
  let site = await lumen();
  expect(envSummary(site)).toEqual([
    ['production', 'studiolumen', true],
    ['staging', 'studiolumenstg', false],
  ]);
  // Staging to add again: Add Environment preselects it.
  await bridge('sites.update', [site!.id, { removeEnvironments: site!.environments.filter((e) => e.name === 'staging').map((e) => e.id) }]);

  await sidebar(p).getByRole('button', { name: new RegExp(`^${LUMEN}`) }).click();
  const main = p.getByRole('main');
  await main.getByRole('button', { name: 'Add Environment' }).first().click();
  const sheet = p.getByRole('dialog', { name: 'Add environment' });
  await expect(sheet.getByRole('radio', { name: 'Staging' })).toBeChecked();
  await expect(sheet.getByRole('radio', { name: 'WP Engine' })).toBeChecked();
  await sheet.getByRole('button', { name: 'Find on WP Engine…' }).click();

  const list = sheet.locator('[data-wpe-install-list="ready"]');
  await expect(list).toBeVisible();
  // This site's WP Engine site first: production already added (not offered), staging the best match.
  await expect(list.locator('[data-wpe-install]').first()).toHaveAttribute('data-wpe-install', 'studiolumen');
  await expect(list.locator('[data-wpe-install="studiolumen"]')).toBeDisabled();
  await expect(list.locator('[data-wpe-install="studiolumen"]')).toContainText('Already added');
  await expect(list.locator('[data-wpe-install="studiolumen"]').getByTitle('Already added as production')).toBeVisible();
  await expect(list.locator('[data-wpe-install="studiolumenstg"]')).toContainText('Best match');
  // Other WP Engine sites follow (the demo API's fictional ones).
  await expect(list.locator('[data-wpe-install="fermelavoie"]')).toBeEnabled();

  // Filtered locally; Enter picks the only match (and doesn't submit the form).
  await list.getByRole('textbox', { name: 'Filter installs' }).fill('lumenstg');
  await expect(list.locator('[data-wpe-install]')).toHaveCount(1);
  await list.getByRole('textbox', { name: 'Filter installs' }).press('Enter');
  await expect(list).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('textbox', { name: 'Install name' })).toHaveValue('studiolumenstg');
  await expect(sheet.getByRole('radio', { name: 'Staging' })).toBeChecked();
  await expect(sheet.getByRole('textbox', { name: 'Site URL' })).toHaveValue('https://studiolumenstg.wpenginepowered.com');
  await expect(sheet.getByText('Primary domain from the WP Engine API')).toBeVisible();

  await sheet.getByRole('button', { name: 'Add Environment' }).click();
  await expect(sheet).toBeHidden();
  await expect(main.getByText('studiolumenstg', { exact: true })).toBeVisible();
  site = await lumen();
  expect(envSummary(site)).toEqual([
    ['production', 'studiolumen', true],
    ['staging', 'studiolumenstg', false],
  ]);
  expect(site!.environments.every((e) => e.host.type === 'wpengine' && e.host.wpeSiteId === 'demo-wpe-studio-lumen')).toBe(true);
});
