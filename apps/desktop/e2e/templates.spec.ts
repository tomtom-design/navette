/*
 * Site templates (T76) over the built app: demo engines (fictional templates in memory, never git nor a
 * command), scratch data, a background launch (never visible). Settings › Templates lists the demo's
 * templates; a new one is added (Check finds its theme path, then reports a missing one) and saved. New Site
 * starts from it (theme folder and name follow the site's name), shows the template's steps after the site's,
 * and ends on the result card (what was done, what is left). The demo's yarn template stops at its commands
 * step: the card quotes the PATH reason and links to Settings › Runtime › Node and npm. Its own app (it creates
 * sites).
 */
import { rm } from 'node:fs/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

let scratch: Scratch | undefined;
let app: ElectronApplication | undefined;
let page: Page;
let visibility: VisibilityWatch | undefined;

const sidebar = () => page.getByRole('complementary');

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-templates-'));
  await seedScratch(scratch);
  ({ app, page } = await launchApp(scratch));
  const pid = app.process().pid;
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
    await app?.close().catch(() => undefined);
    if (scratch) await rm(scratch.root, { recursive: true, force: true });
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires the destructuring pattern
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || !app) return;
  const file = testInfo.outputPath('window.png');
  await page.screenshot({ path: file, timeout: 5_000 }).catch(() => undefined);
  await testInfo.attach('window', { path: file, contentType: 'image/png' }).catch(() => undefined);
});

test('settings › templates: the demo templates, add one, Check it, save it', async () => {
  await sidebar().getByRole('button', { name: 'Settings (⌘,)' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: 'Templates', exact: true }).click();
  const list = settings.locator('[data-templates="ready"]');
  await expect(list.locator('[data-template-row]')).toHaveCount(2);
  await expect(list.locator('[data-template-row="atelier-starter"]')).toContainText('Atelier Starter');

  await settings.getByRole('button', { name: 'Add Template…' }).click();
  const form = settings.locator('[data-template-form="new"]');
  await form.getByRole('textbox', { name: 'Template name' }).fill('Bluebird Starter');
  await form.getByRole('textbox', { name: 'Repository URL' }).fill('git@github.com:example-studio/bluebird-starter.git');
  await form.getByRole('textbox', { name: 'Branch' }).fill('main');
  await form.getByRole('textbox', { name: 'Theme path' }).fill('src/theme');
  await expect(form.getByRole('textbox', { name: 'Commands' })).toHaveValue('npm install\nnpm run build');

  // Check: the demo finds a theme path under wp-content/themes/ (or `.`), and reports any other one plainly.
  await form.getByRole('button', { name: 'Check', exact: true }).click();
  const check = form.locator('[data-template-check]');
  await expect(check).toHaveAttribute('data-template-check', 'error');
  await expect(check).toHaveAttribute('data-template-check-code', 'TEMPLATE_THEME_NOT_FOUND');
  await expect(check).toContainText('The repository has no folder at this theme path.');
  await form.getByRole('textbox', { name: 'Theme path' }).fill('wp-content/themes/bluebird');
  await expect(check).toHaveCount(0); // a result is about the path it checked
  await form.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(check).toHaveAttribute('data-template-check', 'ok');
  await expect(check).toContainText('Found wp-content/themes/bluebird in git@github.com:example-studio/bluebird-starter.git (branch main)');

  await form.getByRole('textbox', { name: 'Plugins to activate' }).fill('starter-blocks');
  await form.getByRole('button', { name: 'Save Template' }).click();
  await expect(list.locator('[data-template-row]')).toHaveCount(3);
  await expect(list.locator('[data-template-row="bluebird-starter"]')).toContainText('npm install · npm run build');

  // Edit keeps the id; Cancel leaves it as saved.
  await list.getByRole('button', { name: 'Edit Bluebird Starter' }).click();
  await expect(settings.locator('[data-template-form="bluebird-starter"]').getByRole('textbox', { name: 'Theme path' })).toHaveValue('wp-content/themes/bluebird');
  await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(list.locator('[data-template-row]')).toHaveCount(3);
  await resetUi(page);
});

test('new site from a template: theme from the site, the steps, then the result card', async () => {
  await sidebar().getByRole('button', { name: 'New Site… (⌘N)' }).click();
  const sheet = page.getByRole('dialog', { name: 'New Site' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Bluebird Pottery');
  const startFrom = sheet.getByRole('combobox', { name: 'Start from' });
  await expect(startFrom).toHaveValue('');
  await expect(startFrom.locator('option')).toHaveText(['Blank WordPress', 'Atelier Starter', 'Classic Theme (Yarn)', 'Bluebird Starter']);
  await startFrom.selectOption('bluebird-starter');
  await expect(sheet.getByRole('textbox', { name: 'Theme folder' })).toHaveValue('bluebird-pottery');
  await expect(sheet.getByRole('textbox', { name: 'Theme name' })).toHaveValue('Bluebird Pottery');
  await expect(sheet.locator('[data-new-site-template="bluebird-starter"]')).toContainText('Bluebird Starter template');
  await expect(sheet.getByText('Run the template commands')).toBeVisible(); // the plan's steps include the template's

  const create = sheet.getByRole('button', { name: 'Create Site' });
  await expect(create).toBeEnabled();
  await create.click();
  // After the site's steps, the template's own job: its steps by id.
  await expect(sheet.locator('[data-template-steps] [data-template-step="clone"]')).toBeVisible({ timeout: 30_000 });

  const card = sheet.locator('[data-template-card="applied"]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(sheet.getByText('Bluebird Pottery is ready')).toBeVisible();
  await expect(card).toContainText('Bluebird Starter template applied');
  await expect(card.locator('[data-template-done]')).toContainText('Run the template commands');
  await expect(card.locator('[data-template-done]')).toContainText('Activate the theme and plugins');
  await expect(card.locator('[data-template-skipped]')).toHaveText('Skipped by the template: apply the replacements.');
  await expect(card.locator('[data-template-manual]')).toContainText('Enter the license keys of the premium plugins the template copied, in WP Admin.');
  await expect(card.locator('[data-template-manual]')).toContainText('Add a remote to the theme’s new git repository');
  await sheet.getByRole('button', { name: 'Show in Navette' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('main').getByRole('heading', { level: 1, name: 'Bluebird Pottery' })).toBeVisible();
});

test('a template whose commands step fails: the PATH reason, the site kept, a link to Node and npm', async () => {
  await sidebar().getByRole('button', { name: 'New Site… (⌘N)' }).click();
  const sheet = page.getByRole('dialog', { name: 'New Site' });
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Verger Rouge');
  await sheet.getByRole('combobox', { name: 'Start from' }).selectOption('classic-yarn');
  await expect(sheet.locator('[data-new-site-template="classic-yarn"]')).toBeVisible();
  await sheet.getByRole('button', { name: 'Create Site' }).click();

  const card = sheet.locator('[data-template-card="failed"]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveAttribute('data-template-failed-step', 'commands');
  await expect(sheet.getByText('Verger Rouge is ready; its template stopped')).toBeVisible();
  await expect(card).toContainText('Classic Theme (Yarn) template stopped at “Run the template commands”');
  await expect(card.locator('[data-template-failure]')).toContainText('yarn is not installed (not found on PATH');
  await expect(card.locator('[data-template-not-run]')).toContainText('activate the theme and plugins');
  await expect(card.locator('[data-template-manual]')).toContainText('Run yarn install, then yarn build in the theme folder.');
  await expect(sidebar().getByRole('button', { name: /^Verger Rouge/ })).toBeVisible();

  await card.getByRole('button', { name: 'Check Node and npm…' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings.locator('[data-host-tools]')).toBeVisible();
  await resetUi(page);
});
