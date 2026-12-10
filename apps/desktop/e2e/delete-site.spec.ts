/*
 * Delete Site / Remove from Navette (T72) over the built app: demo engines, scratch data, a background launch
 * (never visible). Site › Delete Site… and the header's site menu open the sheet; it lists the steps and
 * keeps its button disabled until the site's name is typed; a Local site not set up gets Remove from Navette
 * (nothing deleted on disk). The demo delete runs through its steps and only hides the site: no folder moves
 * (main's Trash record stays empty) and the scratch files stay. A site whose setup main cannot read (T101:
 * main's answer stubbed for one test) gets only the reason. Its own app: it removes its sites.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, resetUi, test } from './fixtures.ts';
import type { Navette } from './fixtures.ts';
import { formatReport } from './lib/visibility.ts';

const SITE = 'Atelier Nord';
const LOCAL_SITE = 'Studio Lumen';
/** src/main/trash.ts RECORDED_TRASH_GLOBAL (e2e/ does not import app sources). */
const TRASH = '__navetteTrash';

const sidebar = (page: Page) => page.getByRole('complementary');
const row = (page: Page, name: string) => sidebar(page).getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('main').getByRole('heading', { level: 1, name });
const sheet = (page: Page, title: string, site: string) => page.getByRole('dialog', { name: `${title} · ${site}` });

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

/** Main-process app menu item by id (its click sends a menu command to the renderer). */
async function clickMenuItem(navette: Navette, id: string): Promise<void> {
  const clicked = await navette.app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    item?.click();
    return !!item;
  }, id);
  expect(clicked).toBe(true);
}

/** Record the context menus main builds (a background launch never pops one up); returns the last one's labels and a clicker. */
async function recordMenus(navette: Navette) {
  await navette.app.evaluate(({ Menu }) => {
    const g = globalThis as { __e2eMenus?: unknown[]; __e2eBuild?: typeof Menu.buildFromTemplate };
    g.__e2eMenus = [];
    g.__e2eBuild ??= Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = (template) => {
      g.__e2eMenus!.push(template);
      return g.__e2eBuild!(template);
    };
  });
  return {
    last: () =>
      navette.app.evaluate(() => {
        const menus = (globalThis as { __e2eMenus?: Array<Array<{ label?: string; type?: string }>> }).__e2eMenus ?? [];
        return menus.at(-1)?.map((i) => (i.type === 'separator' ? '—' : i.label));
      }),
    click: (label: string) =>
      navette.app.evaluate((_electron, l) => {
        const menus = (globalThis as { __e2eMenus?: Array<Array<{ label?: string; click?: () => void }>> }).__e2eMenus ?? [];
        const item = menus.at(-1)?.find((i) => i.label === l);
        item?.click?.();
        return !!item;
      }, label),
    restore: () =>
      navette.app.evaluate(({ Menu }) => {
        const g = globalThis as { __e2eBuild?: typeof Menu.buildFromTemplate };
        if (g.__e2eBuild) Menu.buildFromTemplate = g.__e2eBuild;
      }),
  };
}

async function showSite(page: Page, name: string): Promise<void> {
  await resetUi(page);
  await row(page, name).click();
  await expect(heading(page, name)).toBeVisible();
}

async function withLocalSites(page: Page): Promise<void> {
  const sites = await bridge<Array<{ name: string }>>(page, 'sites.list', []);
  if (!sites.some((s) => s.name === LOCAL_SITE)) await bridge(page, 'import.applyLocal', [['e2eHarbor01', 'e2eLumen02']]);
  await expect(row(page, LOCAL_SITE)).toBeVisible();
}

test('Site › Delete Site…: the steps listed, the button disabled until the site’s name is typed; Cancel changes nothing', async ({ navette, page }) => {
  await showSite(page, SITE);
  await clickMenuItem(navette, 'site-delete');
  const dialog = sheet(page, 'Delete Site', SITE);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-delete-plan="ready"]')).toBeVisible();
  // What happens, in order; the export's name; what is kept.
  await expect(dialog.locator('[data-delete-step]')).toHaveCount(5);
  const steps = dialog.locator('[data-delete-step]');
  expect(await Promise.all([0, 1, 2, 3, 4].map((i) => steps.nth(i).getAttribute('data-delete-step')))).toEqual([
    'export',
    'stop',
    'remove-ddev',
    'trash',
    'forget',
  ]);
  await expect(dialog.locator('[data-delete-step="export"]')).toContainText('navette-final-<date>.sql.gz');
  await expect(dialog.locator('[data-delete-step="remove-ddev"]')).toContainText('database volume');
  await expect(dialog.locator('[data-delete-step="trash"]')).toContainText('Move the site folder to the Trash');
  await expect(dialog).toContainText('backups and sync history of this site stay');
  await expect(dialog).toContainText('Demo: nothing is deleted');

  // Typed confirmation: only the exact name enables the destructive button.
  const button = dialog.getByRole('button', { name: 'Delete Site', exact: true });
  const field = dialog.getByLabel('Confirmation phrase');
  await expect(button).toBeDisabled();
  await field.fill('Atelier');
  await expect(button).toBeDisabled();
  await field.fill('atelier nord');
  await expect(button).toBeDisabled();
  await field.fill(SITE);
  await expect(button).toBeEnabled();

  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(row(page, SITE)).toBeVisible();
  expect(page.isClosed()).toBe(false);
});

test('the header’s site menu (and a row’s) ends with Delete Site…, which opens the sheet of that site', async ({ navette, page }) => {
  await showSite(page, SITE);
  const menus = await recordMenus(navette);
  try {
    await page.getByRole('main').getByRole('button', { name: 'Site menu', exact: true }).click();
    await expect.poll(async () => (await menus.last())?.slice(-2)).toEqual(['—', 'Delete Site…']);
    expect(await menus.click('Delete Site…')).toBe(true);
    await expect(sheet(page, 'Delete Site', SITE)).toBeVisible();
  } finally {
    await menus.restore();
  }
  await resetUi(page);
});

/** Main's `sites.deletePlan` answer replaced by `plan` until the returned restore runs (its IPC handler swapped in main). */
async function stubDeletePlan(navette: Navette, plan: unknown): Promise<() => Promise<void>> {
  const channel = 'navette:sites.deletePlan';
  await navette.app.evaluate(
    ({ ipcMain }, [ch, value]) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<string, unknown> })._invokeHandlers;
      const original = handlers?.get(ch);
      if (typeof original !== 'function') throw new Error(`no handler to restore for ${ch}`);
      (globalThis as Record<string, unknown>).__e2eDeletePlan = original;
      ipcMain.removeHandler(ch);
      ipcMain.handle(ch, () => ({ ok: true, value }));
    },
    [channel, plan] as const,
  );
  return () =>
    navette.app.evaluate(({ ipcMain }, ch) => {
      const original = (globalThis as Record<string, unknown>).__e2eDeletePlan as Parameters<typeof ipcMain.handle>[1];
      ipcMain.removeHandler(ch);
      ipcMain.handle(ch, original);
    }, channel);
}

test('a site whose setup main cannot read: the sheet gives the reason and offers neither Delete nor Remove (T101)', async ({ navette, page }) => {
  await showSite(page, SITE);
  const site = (await bridge<Array<{ id: string; name: string; root: string }>>(page, 'sites.list', [])).find((s) => s.name === SITE)!;
  // As the service answers for an unreadable folder (its side: test/delete-site.test.ts).
  const reason = `The site folder ${site.root} cannot be read (permission denied). Navette cannot tell whether ${SITE} is set up, so it offers neither Delete nor Remove from Navette: reconnect its disk or fix the folder, then try again.`;
  const restore = await stubDeletePlan(navette, { siteId: site.id, siteName: SITE, mode: 'unknown', steps: [], root: site.root, refusal: { rule: 'setup-unknown', message: reason } });
  try {
    await clickMenuItem(navette, 'site-delete');
    const dialog = sheet(page, 'Delete Site', SITE);
    await expect(dialog.locator('[data-delete-plan="ready"]')).toBeVisible();
    await expect(dialog.locator('[data-delete-sheet="unknown"]')).toContainText('Navette cannot tell whether it is set up');
    await expect(dialog.locator('[data-delete-refusal="setup-unknown"]')).toContainText('cannot be read (permission denied)');
    await expect(dialog.locator('[data-delete-unknown]')).toContainText('Nothing was changed');
    await expect(dialog.locator('[data-delete-step]')).toHaveCount(0);
    await expect(dialog.getByLabel('Confirmation phrase')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Delete Site', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Remove from Navette', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(dialog).toBeHidden();
    await expect(row(page, SITE)).toBeVisible();
  } finally {
    await restore();
  }
  // Main's own answer again.
  expect(await bridge<{ mode: string }>(page, 'sites.deletePlan', [site.id])).toMatchObject({ mode: 'delete' });
});

test('a Local site not set up: Remove from Navette… (nothing deleted on disk), then it leaves the list', async ({ navette, page }) => {
  await showSite(page, SITE);
  await withLocalSites(page);
  const menus = await recordMenus(navette);
  try {
    // Right click on its row: the item acts on that row's site, not the one shown.
    await row(page, LOCAL_SITE).click({ button: 'right' });
    await expect.poll(async () => (await menus.last())?.slice(-2)).toEqual(['—', 'Remove from Navette…']);
    expect(await menus.click('Remove from Navette…')).toBe(true);
  } finally {
    await menus.restore();
  }
  const dialog = sheet(page, 'Remove from Navette', LOCAL_SITE);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-delete-remove="local"]')).toContainText('Nothing is deleted on disk');
  await expect(dialog.locator('[data-delete-remove="local"]')).toContainText('it still lives in Local');
  await expect(dialog.locator('[data-delete-step]')).toHaveCount(0);
  const button = dialog.getByRole('button', { name: 'Remove from Navette', exact: true });
  await expect(button).toBeDisabled();
  await dialog.getByLabel('Confirmation phrase').fill(LOCAL_SITE);
  await button.click();
  await expect(dialog.locator('[data-delete-phase="done"]')).toContainText(`${LOCAL_SITE} was removed from Navette`);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(row(page, LOCAL_SITE)).toHaveCount(0);
  // Local's folder is still there.
  await expect(stat(path.join(navette.scratch.localSitesDir, 'studio-lumen'))).resolves.toBeTruthy();
});

test('the demo delete runs its steps and only hides the site: no Trash, no file touched; never visible', async ({ navette, page }) => {
  await showSite(page, SITE);
  await clickMenuItem(navette, 'site-delete');
  const dialog = sheet(page, 'Delete Site', SITE);
  await expect(dialog.locator('[data-delete-plan="ready"]')).toBeVisible();
  await dialog.getByLabel('Confirmation phrase').fill(SITE);
  await dialog.getByLabel('Confirmation phrase').press('Enter');
  const done = dialog.locator('[data-delete-phase="done"]');
  await expect(done).toBeVisible({ timeout: 30_000 });
  await expect(done).toContainText(`${SITE} was moved to the Trash`);
  await expect(done.locator('[data-delete-export]')).toContainText(/navette-final-\d{8}-\d{6}\.sql\.gz/);
  await expect(done.locator('[data-step-state="done"]')).toHaveCount(6);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(row(page, SITE)).toHaveCount(0);

  // Demo: main's Trash was never asked; the scratch site folder is where it was.
  expect(await navette.app.evaluate((_electron, g) => (globalThis as unknown as Record<string, unknown[] | undefined>)[g] ?? [], TRASH)).toEqual([]);
  await expect(stat(path.join(navette.scratch.sitesDir, 'atelier-nord'))).resolves.toBeTruthy();

  await navette.visibility.tick();
  const report = navette.visibility.report();
  expect(report.findings, formatReport(report)).toEqual([]);
});
