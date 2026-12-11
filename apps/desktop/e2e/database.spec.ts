/*
 * Export Database…, Import Database… and Take Snapshot (T147) over the built app (demo engines, scratch data,
 * background launch). A background launch never shows a panel: main answers from its script
 * (globalThis.__navetteFilePanels, src/main/file-panels.ts), cancelled when it is empty, and records what it was
 * asked. The files are in the scratch folder; the demo database never reads or writes them, nor runs DDEV.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, resetUi, test } from './fixtures.ts';
import type { Navette } from './fixtures.ts';
import { debugState } from './lib/app.ts';

const SITE = 'Atelier Nord';

const sidebar = (page: Page) => page.getByRole('complementary');
const main = (page: Page) => page.getByRole('main');
const toolbar = (page: Page, name: string) => main(page).getByRole('button', { name, exact: true }).first();

interface StoreJob {
  id: string;
  kind: string;
  title: string;
  status: string;
  createdAt: number;
  result?: Record<string, unknown>;
  error?: { code?: string; message: string };
  meta?: { siteId?: string };
}

async function dbJobs(page: Page): Promise<StoreJob[]> {
  const state = await debugState<{ jobs: Record<string, StoreJob> }>(page);
  return Object.values(state?.jobs ?? {})
    .filter((j) => j.kind.startsWith('db.'))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** The next panel answers (absolute paths; null: cancelled), and the panels asked so far. */
async function scriptPanels(navette: Navette, answers: Array<string | null>): Promise<void> {
  await navette.app.evaluate((_e, next) => {
    const script = (globalThis as { __navetteFilePanels?: { answers: Array<string | null> } }).__navetteFilePanels!;
    script.answers.splice(0, script.answers.length, ...next);
  }, answers);
}

async function panelsAsked(navette: Navette): Promise<Array<{ kind: string; title: string; defaultPath?: string }>> {
  return navette.app.evaluate(() => (globalThis as { __navetteFilePanels?: { asked: Array<{ kind: string; title: string; defaultPath?: string }> } }).__navetteFilePanels!.asked.slice());
}

async function clickMenuItem(navette: Navette, id: string): Promise<void> {
  const clicked = await navette.app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    item?.click();
    return !!item;
  }, id);
  expect(clicked).toBe(true);
}

async function ensureRuntime(page: Page, want: 'running' | 'stopped'): Promise<void> {
  const [from, to] = want === 'running' ? ['Start', 'Stop'] : ['Stop', 'Start'];
  await expect(toolbar(page, 'Start').or(toolbar(page, 'Stop'))).toBeVisible();
  if (await toolbar(page, from).isVisible()) await toolbar(page, from).click();
  await expect(toolbar(page, to)).toBeVisible({ timeout: 20_000 });
}

async function demoDb(navette: Navette, scenario: string | undefined): Promise<void> {
  await navette.app.evaluate((_e, value) => {
    if (value === undefined) delete process.env.NAVETTE_DEMO_DB;
    else process.env.NAVETTE_DEMO_DB = value;
  }, scenario);
}

test.beforeEach(async ({ page, navette }) => {
  await scriptPanels(navette, []);
  await resetUi(page);
  await sidebar(page).getByRole('button', { name: SITE, exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: SITE })).toBeVisible();
});

test('database: Site › Export Database… starts a stopped site and exports where the save panel said; a cancelled panel does nothing (T147)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  await ensureRuntime(page, 'stopped');
  const before = (await panelsAsked(navette)).length;

  // Cancelled: no job.
  await clickMenuItem(navette, 'site-db-export');
  await expect.poll(async () => (await panelsAsked(navette)).length).toBe(before + 1);
  const [asked] = (await panelsAsked(navette)).slice(-1);
  expect(asked).toMatchObject({ kind: 'save', title: `Export ${SITE}’s Database` });
  expect(asked!.defaultPath).toMatch(/\/Downloads\/atelier-nord-\d{4}-\d{2}-\d{2}\.sql\.gz$/);
  await page.waitForTimeout(300);
  expect(await dbJobs(page)).toEqual([]);

  // Answered: the site starts first, then the export runs as a job (Activity lists it), and its toast names the file.
  const file = path.join(navette.scratch.root, 'exports', 'atelier-nord.sql.gz');
  await scriptPanels(navette, [file]);
  await clickMenuItem(navette, 'site-db-export');
  await expect.poll(async () => (await dbJobs(page)).map((j) => `${j.kind}:${j.status}`), { timeout: 20_000 }).toEqual(['db.export:succeeded']);
  const [job] = await dbJobs(page);
  expect(job).toMatchObject({ title: `Export ${SITE}’s database`, result: { file, fileName: 'atelier-nord.sql.gz', gzip: true, demo: true } });
  await expect(page.getByText('Saved as atelier-nord.sql.gz · Demo backend: nothing was written')).toBeVisible();
  await expect(toolbar(page, 'Stop')).toBeVisible();
  await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
  const activity = page.getByRole('region', { name: 'Activity' });
  await activity.getByRole('button', { name: new RegExp(`^Export ${SITE}’s database`) }).first().click();
  await expect(activity.getByText(/^\d+\s*Export the database$/)).toBeVisible();
});

test('database: Import Database… confirms naming the site (Cancel by default), snapshots, imports; a failed import is restored (T147)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  await ensureRuntime(page, 'running');
  const dump = path.join(navette.scratch.root, 'dumps', 'atelier-nord-backup.sql');
  await mkdir(path.dirname(dump), { recursive: true });
  await writeFile(dump, '-- e2e stand-in: the demo never reads it\n');
  const importButton = main(page).getByRole('button', { name: 'Import…', exact: true });
  const alert = page.getByRole('alertdialog', { name: `Replace ${SITE}’s database?` });
  const jobsBefore = (await dbJobs(page)).length;

  // The site page's Import…: main's open panel, then the alert; Cancel has the focus, Escape cancels.
  await scriptPanels(navette, [dump]);
  await importButton.click();
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('atelier-nord-backup.sql');
  await expect(alert).toContainText(`replaces everything in ${SITE}’s local database`);
  await expect(alert).toContainText('takes a snapshot before importing, and restores it if the import fails');
  await expect(alert.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(alert).toBeHidden();
  expect(await dbJobs(page)).toHaveLength(jobsBefore);
  expect((await panelsAsked(navette)).at(-1)).toMatchObject({ kind: 'open', title: `Import a Database into ${SITE}` });

  // Confirmed: a snapshot first, then the import.
  await scriptPanels(navette, [dump]);
  await importButton.click();
  await alert.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(alert).toBeHidden();
  await expect
    .poll(async () => (await dbJobs(page)).filter((j) => j.kind === 'db.import').map((j) => j.status), { timeout: 20_000 })
    .toEqual(['succeeded']);
  const imported = (await dbJobs(page)).find((j) => j.kind === 'db.import')!;
  expect(imported.title).toBe(`Import atelier-nord-backup.sql into ${SITE}`);
  expect(imported.result?.snapshot).toMatch(/^navette-\d{14}-pre-import$/);
  await expect(page.getByText(`Imported atelier-nord-backup.sql. The snapshot taken before it is kept: ${String(imported.result?.snapshot)}`, { exact: false })).toBeVisible();

  // The import fails (NAVETTE_DEMO_DB=import-fails): the snapshot is restored, and Activity says so.
  try {
    await demoDb(navette, 'import-fails');
    await scriptPanels(navette, [dump]);
    await importButton.click();
    await alert.getByRole('button', { name: 'Import', exact: true }).click();
    await expect
      .poll(async () => (await dbJobs(page)).filter((j) => j.kind === 'db.import').map((j) => j.status), { timeout: 20_000 })
      .toEqual(['succeeded', 'failed']);
    const failed = (await dbJobs(page)).filter((j) => j.kind === 'db.import')[1]!;
    expect(failed.error?.code).toBe('DB_IMPORT_RESTORED');
    expect(failed.error?.message).toMatch(new RegExp(`Navette restored the snapshot taken before it \\(navette-\\d{14}-pre-import\\), so ${SITE}’s database is as it was\\.$`));
    await expect(page.getByText(`Import atelier-nord-backup.sql into ${SITE} failed`)).toBeVisible();
    await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
    const activity = page.getByRole('region', { name: 'Activity' });
    await activity.getByRole('button', { name: new RegExp(`^Import atelier-nord-backup\\.sql into ${SITE}`) }).first().click();
    const problem = activity.locator('[data-job-problem="DB_IMPORT_RESTORED"]');
    await expect(problem).toContainText('Import failed: the database was restored');
    await expect(activity.getByText(/^\d+\s*Restore the snapshot$/)).toBeVisible();
  } finally {
    await demoDb(navette, undefined);
  }
});

test('database: Take Snapshot from the site page names it like the CLI; the buttons wait for the site’s other job (T147)', async ({ page }) => {
  test.setTimeout(60_000);
  await ensureRuntime(page, 'running');
  const snapshots = async () => (await dbJobs(page)).filter((j) => j.kind === 'db.snapshot');
  const before = (await snapshots()).length;
  const button = main(page).getByRole('button', { name: 'Take Snapshot', exact: true });
  await button.click();
  // While it runs, the card shows it and the three buttons wait (the site's job key keeps them apart anyway).
  await expect(main(page).locator('[data-database-card="busy"]')).toBeVisible();
  await expect(button).toBeDisabled();
  await expect.poll(async () => (await snapshots()).map((j) => j.status).slice(before), { timeout: 20_000 }).toEqual(['succeeded']);
  const job = (await snapshots()).at(-1)!;
  expect(job.title).toBe(`Snapshot ${SITE}’s database`);
  expect(job.result?.snapshot).toMatch(/^navette-\d{14}$/);
  await expect(main(page).locator('[data-database-card="ready"]')).toBeVisible();
  await expect(button).toBeEnabled();
  // The renderer can't hand main a path.
  const res = await page.evaluate(async () => {
    const b = (globalThis as unknown as { navette: { database: { export: (...a: unknown[]) => Promise<{ ok: boolean; error?: { code?: string } }> } } }).navette;
    return b.database.export('site_x', '/tmp/x.sql');
  });
  expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  await resetUi(page);
});
