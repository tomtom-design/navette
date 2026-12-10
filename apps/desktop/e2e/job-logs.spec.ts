/*
 * Saved job logs (T70) over the built app (demo engines, scratch data, background launch): a demo pull is
 * saved under <dataDir>/logs/jobs; Recent Syncs' Show Log opens the log viewer, whose search filters and
 * highlights; Copy and Reveal in Finder run in main, which a background launch records instead
 * (globalThis.__navetteEffects, src/main/desktop-effects.ts): the clipboard and Finder are never touched.
 * After a relaunch on the same data the Activity drawer lists the pull under "Earlier" with its saved lines;
 * a deleted log shows its plain note. Its own app on its own scratch data (the last test relaunches it).
 */
import { readdir, rm, stat } from 'node:fs/promises';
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
  visibility: VisibilityWatch;
}

/** src/main/desktop-effects.ts RECORDED_EFFECTS_GLOBAL (e2e/ does not import app sources). */
const EFFECTS = '__navetteEffects';
type Effect = { via: 'reveal'; path: string } | { via: 'clipboard'; chars: number; text: string };

const SITE = 'Atelier Nord';
let scratch: Scratch | undefined;
let current: Instance | undefined;
/** The pull the first test ran (the relaunch test finds it again). */
let pull: { id: string; title: string } | undefined;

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

function app(): Instance {
  if (!current) throw new Error('the app is not running');
  return current;
}

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-job-logs-'));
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

const main = (page: Page) => page.getByRole('main');
const toolbar = (page: Page, name: string) => main(page).getByRole('button', { name, exact: true }).first();
const recentSyncs = (page: Page) => main(page).locator('[data-recent-syncs]');
const viewer = (page: Page) => page.getByRole('dialog', { name: 'Job Log' });
const startsWith = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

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

async function effects(a: ElectronApplication): Promise<Effect[]> {
  return a.evaluate((_electron, g) => [...((globalThis as unknown as Record<string, Effect[] | undefined>)[g] ?? [])], EFFECTS);
}

async function openSite(page: Page): Promise<void> {
  await resetUi(page);
  await page.getByRole('complementary').getByRole('button', { name: SITE, exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: SITE })).toBeVisible();
}

async function logFiles(): Promise<string[]> {
  return (await readdir(path.join(scratch!.dataDir, 'logs', 'jobs'))).filter((f) => f.endsWith('.log'));
}

test('a demo pull’s saved log: Show Log in Recent Syncs, search, Copy and Reveal in Finder recorded, never done (T70)', async () => {
  test.setTimeout(60_000);
  const { app: electron, page } = app();
  await openSite(page);
  // A pull needs the site running (demo start job).
  if (await toolbar(page, 'Start').isVisible()) await toolbar(page, 'Start').click();
  await expect(toolbar(page, 'Stop')).toBeVisible({ timeout: 20_000 });

  const site = (await bridge<Array<{ id: string; name: string; environments: Array<{ id: string; name: string }> }>>(page, 'sites.list', [])).find((s) => s.name === SITE)!;
  const staging = site.environments.find((e) => e.name === 'staging')!;
  const plan = await bridge<{ id: string }>(page, 'sync.plan', [{ siteId: site.id, envId: staging.id, direction: 'pull', files: { paths: ['wp-content'] } }]);
  const job = await bridge<{ id: string; title: string }>(page, 'sync.execute', [plan.id]);
  pull = job;
  await expect
    .poll(async () => (await bridge<Array<{ id: string; status: string }>>(page, 'jobs.list', [])).find((j) => j.id === job.id)?.status, { timeout: 30_000 })
    .toBe('succeeded');

  // Saved as <YYYYMMDD-HHMMSS>-atelier-nord-pull-<job id>.log, mode 0600 in a 0700 folder; its preview too (T109).
  const pullLog = new RegExp(`^\\d{8}-\\d{6}-atelier-nord-pull-${job.id}\\.log$`);
  await expect.poll(async () => (await logFiles()).sort()).toEqual([expect.stringMatching(/^\d{8}-\d{6}-atelier-nord-preview-job_\w+\.log$/), expect.stringMatching(pullLog)]);
  const file = (await logFiles()).find((f) => pullLog.test(f));
  expect((await stat(path.join(scratch!.dataDir, 'logs', 'jobs', file!))).mode & 0o777).toBe(0o600);
  expect((await stat(path.join(scratch!.dataDir, 'logs', 'jobs'))).mode & 0o777).toBe(0o700);

  // Recent Syncs' row of that pull opens the viewer.
  const show = recentSyncs(page).locator(`[data-show-log="${job.id}"]`);
  await expect(show).toHaveAccessibleName('Show Log');
  await show.click();
  const sheet = viewer(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-job-log="ready"]')).toBeAttached();
  await expect(sheet.getByText(job.title, { exact: true })).toBeVisible();
  await expect(sheet.getByText(/^Atelier Nord · Staging · Finished /)).toBeVisible();
  await expect(sheet.locator('[data-log-line]').last()).toHaveText(/Finished$/);

  // Search: filters to the matching lines and highlights them; ⌘F focuses it, Escape clears it first.
  const search = sheet.getByRole('searchbox', { name: 'Search log' });
  await search.fill('uploads');
  await expect(sheet.getByText(/^\d+ matching lines?$/)).toBeVisible();
  const marks = sheet.locator('[data-log-body] mark');
  await expect(marks.first()).toHaveText('uploads');
  const shown = await sheet.locator('[data-log-line]').count();
  expect(shown).toBe(await marks.count());
  await sheet.getByRole('radio', { name: 'All Lines' }).click();
  await expect.poll(() => sheet.locator('[data-log-line]').count()).toBeGreaterThan(shown);
  await sheet.getByRole('radio', { name: 'Matches' }).click();
  await sheet.locator('[data-log-body]').click();
  await page.keyboard.press('Meta+f');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(sheet).toBeVisible();
  await search.fill('rsync');
  await expect(sheet.locator('[data-log-body] mark').first()).toHaveText('rsync');

  // Copy All: main reads the whole file; a background launch records it instead of writing the clipboard.
  const before = (await effects(electron)).length;
  await sheet.getByRole('button', { name: 'Copy All' }).click();
  await expect(page.getByText('Log copied')).toBeVisible();
  const copied = (await effects(electron)).slice(before);
  expect(copied).toEqual([{ via: 'clipboard', chars: expect.any(Number), text: expect.stringContaining('Navette job log') }]);
  expect(copied[0]!.via === 'clipboard' && copied[0]!.text).toContain(`Job:         ${job.id}`);

  // Copy Selection: the text selected in the log.
  await sheet.locator('[data-log-line]').first().evaluate((el) => {
    const g = globalThis as unknown as {
      document: { createRange(): { selectNodeContents(n: unknown): void } };
      getSelection(): { removeAllRanges(): void; addRange(r: unknown): void } | null;
    };
    const range = g.document.createRange();
    range.selectNodeContents(el);
    const sel = g.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  await sheet.getByRole('button', { name: 'Copy Selection' }).click();
  await expect(page.getByText('Selection copied')).toBeVisible();
  const selection = (await effects(electron)).at(-1);
  expect(selection).toMatchObject({ via: 'clipboard', text: expect.stringContaining('rsync') });
  expect(selection!.via === 'clipboard' && selection!.chars).toBeLessThan(500);

  // Reveal in Finder: main reveals the file it maps the job id to (recorded, Finder never shows).
  await sheet.getByRole('button', { name: 'Reveal in Finder' }).click();
  await expect.poll(async () => (await effects(electron)).at(-1)).toEqual({ via: 'reveal', path: path.join(scratch!.dataDir, 'logs', 'jobs', file!) });

  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();

  // The Activity drawer's finished pull offers Show Log too.
  await page.getByRole('complementary').getByRole('button', { name: 'Activity (⌘J)' }).click();
  const activity = page.getByRole('region', { name: 'Activity' });
  await activity.getByRole('button', { name: startsWith(job.title) }).first().click();
  await activity.getByRole('button', { name: 'Show Log', exact: true }).click();
  await expect(viewer(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer(page)).toBeHidden();
  await resetUi(page);
});

test('after a relaunch: the pull is under Earlier in Activity, its log opens; a deleted log shows its note (T70)', async () => {
  test.setTimeout(60_000);
  expect(pull).toBeDefined();
  const first = app();
  current = undefined;
  await close(first);

  current = await launch(scratch!);
  const { page } = current;
  await openSite(page);
  await page.getByRole('complementary').getByRole('button', { name: 'Activity (⌘J)' }).click();
  const activity = page.getByRole('region', { name: 'Activity' });
  const earlier = activity.getByRole('group', { name: 'Earlier' });
  await expect(earlier.getByRole('button', { name: startsWith(pull!.title) })).toBeVisible();
  // Its preview's log is saved but, having succeeded, not listed (a failed one would be: T109).
  await expect(earlier.getByRole('button')).toHaveCount(1);
  await earlier.getByRole('button').first().click();
  await expect(activity.getByText(/^Finished · /)).toBeVisible();
  await expect(activity.getByText(/Finished$/).last()).toBeVisible(); // its saved lines, in the drawer
  await activity.getByRole('button', { name: 'Show Log', exact: true }).click();
  const sheet = viewer(page);
  await expect(sheet.locator('[data-job-log="ready"]')).toBeAttached();
  await expect(sheet.getByText(pull!.title, { exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();

  // Deleted behind Navette's back (the demo's own sync history does not outlive a launch: the drawer's entry
  // stands in for Recent Syncs' row): the viewer says so plainly, and the entry goes.
  for (const f of await logFiles()) await rm(path.join(scratch!.dataDir, 'logs', 'jobs', f));
  await activity.getByRole('button', { name: 'Show Log', exact: true }).click();
  await expect(sheet.getByText('This log is no longer available.')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Reveal in Finder' })).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: /^Copy/ })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
  await expect(earlier).toHaveCount(0);
  await resetUi(page);
});
