/*
 * Playwright fixtures: one built Navette app per spec file (worker scope) on fresh scratch data
 * (seeded Atelier Nord + synthetic Local install), demo engines only, launched in the background
 * (NAVETTE_BACKGROUND=1) and watched for visibility from launch to teardown. A failed test gets a
 * window screenshot attached; a failed worker is replaced by a fresh app.
 */
import { rm } from 'node:fs/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test as base } from '@playwright/test';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { VisibilityWatch } from './lib/visibility.ts';

export interface Navette {
  app: ElectronApplication;
  page: Page;
  scratch: Scratch;
  /** On-screen windows, Dock icon and frontmost status of the app's process, sampled since launch. */
  visibility: VisibilityWatch;
}

export const test = base.extend<{ page: Page }, { navette: Navette }>({
  navette: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring pattern
    async ({}, use) => {
      const scratch = scratchLayout(await createScratchRoot());
      await seedScratch(scratch);
      const { app, page } = await launchApp(scratch);
      const pid = app.process().pid;
      const visibility = new VisibilityWatch(() => (pid ? [pid] : []), 500).start();
      try {
        await use({ app, page, scratch, visibility });
      } finally {
        await visibility.stop();
        await app.close().catch(() => undefined);
        await rm(scratch.root, { recursive: true, force: true });
      }
    },
    { scope: 'worker', timeout: 60_000 },
  ],
  page: async ({ navette }, use, testInfo) => {
    await use(navette.page);
    if (testInfo.status !== testInfo.expectedStatus) {
      const file = testInfo.outputPath('window.png');
      await navette.page.screenshot({ path: file, timeout: 5_000 }).catch(() => undefined);
      await testInfo.attach('window', { path: file, contentType: 'image/png' }).catch(() => undefined);
    }
  },
});

export { expect };

/**
 * Close any open sheet (Escape; a form with unsaved edits asks "Discard changes?": Discard; a sheet at work that
 * ignores Escape, T124's Pull/Push preview: its X) and the activity drawer, so each test starts from the plain window.
 */
export async function resetUi(page: Page): Promise<void> {
  for (let i = 0; i < 4 && (await page.getByRole('dialog').count()) > 0; i++) {
    const discard = page.getByRole('alertdialog', { name: 'Discard changes?' });
    if (await discard.isVisible()) await discard.getByRole('button', { name: 'Discard' }).click();
    else {
      const top = page.getByRole('dialog').last();
      const label = await top.getAttribute('aria-label');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
      const ignored = !(await discard.isVisible()) && (await page.getByRole('dialog').count()) > 0 && (await top.getAttribute('aria-label')) === label;
      if (ignored) await top.getByRole('button', { name: 'Close', exact: true }).first().click({ timeout: 5_000 });
    }
    await page.waitForTimeout(150);
  }
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const activity = page.getByRole('region', { name: 'Activity' });
  if (await activity.isVisible()) await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
  await expect(activity).toBeHidden();
}
