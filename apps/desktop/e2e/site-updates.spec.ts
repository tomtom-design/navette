/*
 * Updates report (T78, engine T77) over the built app (demo engines, scratch data, background launch): the site page's
 * Updates section and sheet show the cached report on open without running anything; Refresh runs the read-only check
 * (a `site.updates` job) and the sheet shows the new report; Window › Site Updates lists the site, and a click opens its
 * sheet over the overview (Escape goes back). The demo's plugins and themes are fictional; nothing reaches a server.
 */
import type { Page } from '@playwright/test';
import { expect, resetUi, test } from './fixtures.ts';
import { debugState } from './lib/app.ts';

const SITE = 'Atelier Nord';

const sidebar = (page: Page) => page.getByRole('complementary');
const main = (page: Page) => page.getByRole('main');

interface StoreJobs {
  jobs: Record<string, { kind: string; status: string; meta?: { siteId?: string } }>;
}

async function updateJobs(page: Page): Promise<Array<{ kind: string; status: string }>> {
  const state = await debugState<StoreJobs>(page);
  return Object.values(state?.jobs ?? {}).filter((j) => j.kind === 'site.updates');
}

test.beforeEach(async ({ page }) => {
  await resetUi(page);
  await sidebar(page).getByRole('button', { name: SITE, exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: SITE })).toBeVisible();
});

test('updates: the cached report shows on open (nothing runs), Refresh checks again, the overview lists the site (demo, T78)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  // Site page: the last check (demo: the day before), one pill per location; opening it ran nothing.
  const section = main(page).locator('[data-updates-section="ready"]');
  await expect(main(page).getByRole('heading', { name: 'Updates', exact: true })).toBeVisible();
  await expect(section).toBeVisible();
  await expect(section.getByText(/^Checked yesterday/)).toBeVisible();
  await expect(section.locator('[data-location="local"]')).toBeVisible();
  await expect(section.locator('[data-location-status]')).toHaveCount(3);
  expect(await updateJobs(page)).toEqual([]);

  // The sheet: the same cached report as a table (Local, Production, Staging: the environments' names), still nothing run.
  await section.getByRole('button', { name: 'Show Updates…' }).click();
  const sheet = page.getByRole('dialog', { name: `Updates · ${SITE}` });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-updates-table="ready"]')).toBeVisible();
  await expect(sheet.getByRole('columnheader', { name: /^Local/ })).toBeVisible();
  await expect(sheet.getByRole('columnheader', { name: /^Production/ })).toBeVisible();
  await expect(sheet.getByRole('columnheader', { name: /^Staging/ })).toBeVisible();
  await expect(sheet.getByText(/· Checked yesterday$/)).toBeVisible();
  await expect(sheet.locator('[data-has-update]').first()).toBeVisible();
  await expect(sheet.locator('[data-differs]').first()).toBeVisible();
  // Read-only: no button in it updates anything.
  await expect(sheet.getByRole('button', { name: /^Update/ })).toHaveCount(0);
  expect(await updateJobs(page)).toEqual([]);

  // Refresh: the read-only check runs as a job; the sheet then shows its report.
  await sheet.getByRole('button', { name: 'Refresh' }).click();
  await expect.poll(async () => (await updateJobs(page)).map((j) => j.status), { timeout: 20_000 }).toEqual(['succeeded']);
  await expect(sheet.getByText(/· Checked just now$/)).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
  await expect(section.getByText(/^Checked just now/)).toBeVisible();

  // Window › Site Updates (the menu item's own click handler): the overview lists the site from its cached report.
  const clicked = await navette.app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('site-updates');
    item?.click();
    return item?.label;
  });
  expect(clicked).toBe('Site Updates');
  const overview = page.getByRole('dialog', { name: 'Site Updates' });
  await expect(overview).toBeVisible();
  const row = overview.getByRole('button', { name: new RegExp(`^${SITE}: \\d+ updates?$`) });
  await expect(row).toBeVisible();
  // A click opens the site's sheet over the overview; Escape goes back to it.
  await row.click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(/· Checked just now$/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(overview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(overview).toBeHidden();
  // Only the one Refresh ran a check.
  expect((await updateJobs(page)).length).toBe(1);
});
