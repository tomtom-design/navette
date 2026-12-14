/*
 * Export Database…, Import Database… and Take Snapshot (T147) over the built app (demo engines, scratch data,
 * background launch). A background launch never shows a panel: main answers from its script
 * (globalThis.__navetteFilePanels, src/main/file-panels.ts), cancelled when it is empty, and records what it was
 * asked. The files are in the scratch folder; the demo database never imports or writes them, nor runs DDEV (T173:
 * main checks an import's file before the snapshot, with either backend; T179: and after it, reading a .sql.gz through).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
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
  const alert = page.getByRole('alertdialog', { name: `Import into ${SITE}’s database?` });
  const jobsBefore = (await dbJobs(page)).length;

  // The site page's Import…: main's open panel, then the alert; Cancel has the focus, Escape cancels.
  await scriptPanels(navette, [dump]);
  await importButton.click();
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('atelier-nord-backup.sql');
  // T173: what core's import does (`ddev import-db --no-drop`): the file's tables replace the same tables, others stay.
  await expect(alert).toContainText(`replaces the tables it contains in ${SITE}’s local database; tables that aren’t in the file are kept.`);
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
    await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
    await expect(activity).toBeHidden();

    // T173: a .sql.gz that isn't gzip stops at the check, before any snapshot: nothing to restore, nothing touched.
    const broken = path.join(navette.scratch.root, 'dumps', 'atelier-nord-broken.sql.gz');
    await writeFile(broken, '-- e2e: plain SQL, although the name says gzip\n');
    await scriptPanels(navette, [broken]);
    await importButton.click();
    await alert.getByRole('button', { name: 'Import', exact: true }).click();
    await expect
      .poll(async () => (await dbJobs(page)).filter((j) => j.kind === 'db.import').map((j) => j.status), { timeout: 20_000 })
      .toEqual(['succeeded', 'failed', 'failed']);
    const untouched = (await dbJobs(page)).filter((j) => j.kind === 'db.import')[2]!;
    expect(untouched.error).toMatchObject({
      code: 'DB_FILE_INVALID',
      message: `atelier-nord-broken.sql.gz is not a gzip file, so nothing was imported: ${SITE}’s database was not touched.`,
    });
    await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
    await activity.getByRole('button', { name: new RegExp(`^Import atelier-nord-broken\\.sql\\.gz into ${SITE}`) }).first().click();
    await expect(activity.locator('[data-job-problem="DB_FILE_INVALID"]')).toContainText('Import stopped: the database was not touched');
    await expect(activity.getByText(/^\d+\s*Check atelier-nord-broken\.sql\.gz$/)).toBeVisible();
    await expect(activity.getByText(/^\d+\s*(Take a snapshot|Restore the snapshot)$/)).toHaveCount(0);
    await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
    await expect(activity).toBeHidden();

    // T179: a .sql.gz cut short behind a good gzip header passes that check; the second one, once the snapshot is
    // taken, reads it through gunzip and stops before the import: the snapshot is not restored, nothing was touched.
    const whole = gzipSync(`-- e2e stand-in\n${'INSERT INTO wp_options VALUES (1);\n'.repeat(2000)}`);
    const cut = path.join(navette.scratch.root, 'dumps', 'atelier-nord-cut.sql.gz');
    await writeFile(cut, whole.subarray(0, Math.floor(whole.length / 2)));
    await scriptPanels(navette, [cut]);
    await importButton.click();
    await alert.getByRole('button', { name: 'Import', exact: true }).click();
    await expect
      .poll(async () => (await dbJobs(page)).filter((j) => j.kind === 'db.import').map((j) => j.status), { timeout: 20_000 })
      .toEqual(['succeeded', 'failed', 'failed', 'failed']);
    const cutJob = (await dbJobs(page)).filter((j) => j.kind === 'db.import')[3]!;
    expect(cutJob.error).toMatchObject({
      code: 'DB_FILE_INVALID',
      message: `atelier-nord-cut.sql.gz is cut short or damaged (gzip: unexpected end of file), so nothing was imported: ${SITE}’s database was not touched.`,
    });
    await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
    await activity.getByRole('button', { name: new RegExp(`^Import atelier-nord-cut\\.sql\\.gz into ${SITE}`) }).first().click();
    await expect(activity.locator('[data-job-problem="DB_FILE_INVALID"]')).toContainText('Import stopped: the database was not touched');
    await expect(activity.getByText(/^\d+\s*Take a snapshot$/)).toBeVisible();
    await expect(activity.getByText(/^\d+\s*Check atelier-nord-cut\.sql\.gz again$/)).toBeVisible();
    await expect(activity.getByText(/^\d+\s*(Import atelier-nord-cut\.sql\.gz|Restore the snapshot)$/)).toHaveCount(0);
  } finally {
    await demoDb(navette, undefined);
  }
});

test('database: a restore of local backups reads “Restored local backup” in Recent Syncs; the staging card still says when it was pulled (T173)', async ({ page }) => {
  // The demo's past history on scratch data: a pull from staging two days ago, then a restore of its backups a day ago.
  const recent = main(page).locator('[data-recent-syncs]');
  const restore = recent.locator('[data-recent-row="restore"]');
  await expect(restore).toHaveCount(1);
  await expect(restore).toContainText('Restored local backup');
  // T179: what it restored, never what its backups were taken before (core can't tell a restore of a restore yet).
  await expect(restore).toContainText('Database + Files');
  await expect(restore).not.toContainText('Taken before');
  await expect(recent).not.toContainText('Pulled from Local');
  const pulled = recent.locator('[data-recent-row="sync"]').filter({ hasText: 'Pulled from Staging' });
  await expect(pulled).toHaveCount(1);
  const site = (await debugState<{ sites: Array<{ name: string; environments: Array<{ id: string; name: string }> }> }>(page))!.sites.find((s) => s.name === SITE)!;
  const staging = site.environments.find((e) => e.name === 'staging')!;
  const card = main(page).locator(`[data-env-card="${staging.id}"] [data-env-last]`);
  // The pull's time, not the restore's.
  const pullWhen = (await pulled.locator('span[title]').last().textContent())!.trim();
  await expect(card).toHaveText(`Pulled ${pullWhen}`);
  expect((await restore.locator('span[title]').last().textContent())!.trim()).not.toBe(pullWhen);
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
