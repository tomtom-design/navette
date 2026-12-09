/*
 * Release notes in the app (T88) over the built app (demo engines, scratch data, background launch):
 * - a scripted "updated from 0.1.4" state (desktop-settings.json, and NAVETTE_BACKGROUND_WHATS_NEW=1 so this
 *   background launch offers What's New) shows "What's New in Navette <v>" with every version after 0.1.4 up
 *   to the running one; Continue records the running version, and a relaunch on the same data shows nothing;
 * - Help › Release Notes lists the bundled CHANGELOG.md newest first, the running version marked, no
 *   Unreleased; its GitHub link goes through the `releasePage` target (recorded, never opened); About links to it;
 * - a downloaded update (its status pushed to the window, the updater itself stays off) offers What's New with
 *   its notes, and without notes a link to its GitHub release page.
 * Its own app on its own scratch data (the last test relaunches it).
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { parseChangelog, whatsNewVersions } from '../src/shared/release-notes.ts';
import { launchApp } from './lib/app.ts';
import { APP_DIR, createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

interface Instance {
  app: ElectronApplication;
  page: Page;
  visibility: VisibilityWatch;
}

/** src/main/launch-mode.ts NAVETTE_BACKGROUND_WHATS_NEW_ENV (e2e/ does not import main sources). */
const WHATS_NEW_ENV = { NAVETTE_BACKGROUND_WHATS_NEW: '1' };
const FROM = '0.1.4';

let scratch: Scratch | undefined;
let current: Instance | undefined;

async function launch(s: Scratch): Promise<Instance> {
  const { app, page } = await launchApp(s, WHATS_NEW_ENV);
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

function running(): Instance {
  if (!current) throw new Error('the app is not running');
  return current;
}

const settingsFile = () => path.join(scratch!.dataDir, 'desktop-settings.json');
const lastSeen = async () => (JSON.parse(await readFile(settingsFile(), 'utf8')) as { lastSeenVersion?: unknown }).lastSeenVersion;
const appVersion = async () => (JSON.parse(await readFile(path.join(APP_DIR, 'package.json'), 'utf8')) as { version: string }).version;
const changelog = async () => parseChangelog(await readFile(path.join(APP_DIR, '..', '..', 'CHANGELOG.md'), 'utf8'));

/** The versions a sheet lists, in order. */
async function listed(sheet: ReturnType<Page['getByRole']>): Promise<Array<string | null>> {
  const sections = sheet.locator('[data-release-version]');
  const out: Array<string | null> = [];
  for (let i = 0; i < (await sections.count()); i++) out.push(await sections.nth(i).getAttribute('data-release-version'));
  return out;
}

/** Every URL main was asked to open since the last call (a background launch records them, url-opener.ts). */
async function takeOpens(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => ((globalThis as { __navetteOpens?: Array<{ url: string }> }).__navetteOpens ?? []).splice(0).map((o) => o.url));
}

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-release-notes-'));
  await seedScratch(scratch);
  // As left by Navette 0.1.4 (its settings had no lastSeenVersion; recorded here as an update from it).
  await writeFile(settingsFile(), JSON.stringify({ theme: 'system', lastSeenVersion: FROM }, null, 2) + '\n');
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
  if (!current) return;
  if (testInfo.status !== testInfo.expectedStatus) {
    const file = testInfo.outputPath('window.png');
    await current.page.screenshot({ path: file, timeout: 5_000 }).catch(() => undefined);
    await testInfo.attach('window', { path: file, contentType: 'image/png' }).catch(() => undefined);
  }
  // The next test starts from the plain window (a sheet left open would refuse About and the menu commands).
  for (let i = 0; i < 4 && (await current.page.getByRole('dialog').count()) > 0; i++) {
    await current.page.keyboard.press('Escape');
    await current.page.waitForTimeout(150);
  }
});

test('updated from 0.1.4: What’s New lists every version since, newest first, and Continue records this one', async () => {
  const { page } = running();
  const version = await appVersion();
  const expected = whatsNewVersions(await changelog(), version, FROM).map((v) => v.version);
  expect(expected.length).toBeGreaterThan(0);
  const sheet = page.getByRole('dialog', { name: `What’s New in Navette ${version}` });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(`Updated from ${FROM}`)).toBeVisible();
  await expect(sheet.locator('[data-release-version]')).toHaveCount(expected.length);
  expect(await listed(sheet)).toEqual(expected);
  await expect(sheet.locator(`[data-release-version="${FROM}"]`)).toHaveCount(0);
  // Not recorded until dismissed.
  expect(await lastSeen()).toBe(FROM);
  await sheet.getByRole('button', { name: 'Continue' }).click();
  await expect(sheet).toBeHidden();
  await expect.poll(lastSeen).toBe(version);
});

test('Help › Release Notes: the bundled CHANGELOG.md newest first, this version marked, its GitHub link recorded', async () => {
  const { app, page } = running();
  const version = await appVersion();
  const versions = (await changelog()).map((v) => v.version);
  await takeOpens(app);
  const label = await app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('release-notes');
    item?.click();
    return item?.label;
  });
  expect(label).toBe('Release Notes');
  const sheet = page.getByRole('dialog', { name: 'Release Notes' });
  await expect(sheet).toBeVisible();
  expect(await listed(sheet)).toEqual(versions);
  await expect(sheet.locator(`[data-release-version="${version}"]`).getByText('Installed', { exact: true })).toBeVisible();
  await expect(sheet.getByText('Unreleased')).toHaveCount(0);
  await expect(sheet.getByRole('heading', { name: `Navette ${versions[0]}` })).toBeVisible();
  // Plain text: no element from the notes is a live link.
  await expect(sheet.locator('[data-release-version] a')).toHaveCount(0);
  await sheet.getByRole('link', { name: 'All Releases on GitHub' }).click();
  await expect.poll(() => takeOpens(app)).toEqual(['https://github.com/tomtom-design/navette/releases']);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
});

test('About › Release Notes opens over About; closing it comes back to About', async () => {
  const { app, page } = running();
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('about')?.click();
  });
  const about = page.getByRole('dialog', { name: 'About Navette' });
  await expect(about).toBeVisible();
  await about.getByRole('link', { name: 'Release Notes' }).click();
  const notes = page.getByRole('dialog', { name: 'Release Notes' });
  await expect(notes).toBeVisible();
  await notes.getByRole('button', { name: 'Done' }).click();
  await expect(notes).toBeHidden();
  await expect(about).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(about).toBeHidden();
});

test('a downloaded update: What’s New shows its notes; without notes, a link to its GitHub release', async () => {
  const { app, page } = running();
  // main's real status (the updater is off in this launch: demo, background, unpackaged), restored at the end.
  type Bridge = { navette: { update: { status(): Promise<{ ok: true; value: unknown }> } } };
  const before = (await page.evaluate(() => (globalThis as unknown as Bridge).navette.update.status())).value as Record<string, unknown>;
  const push = (status: unknown) =>
    app.evaluate(({ BrowserWindow }, s: unknown) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send('navette:event', { type: 'update-status', status: s });
    }, status);
  const ready = (notes?: unknown) => ({
    ...before,
    enabled: true,
    state: { kind: 'ready', version: '9.8.0', ...(notes ? { notes } : {}) },
    restart: { allowed: false, reason: 'Wait for “Pull” to finish.' },
  });
  try {
    await takeOpens(app);
    await push(ready([{ version: '9.8.0', date: '2026-12-15', sections: [{ title: 'Fixed', blocks: [{ kind: 'bullets', items: ['Faster `pull` with **care** <b>as text</b>'] }] }] }]));
    await page.locator('[data-update-notes-link]').click();
    const sheet = page.getByRole('dialog', { name: 'What’s New in Navette 9.8.0' });
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('[data-release-version="9.8.0"] li')).toHaveText('Faster pull with care <b>as text</b>');
    await expect(sheet.locator('li code')).toHaveText('pull');
    await expect(sheet.locator('li strong')).toHaveText('care');
    await expect(sheet.locator('li b')).toHaveCount(0);
    // A job blocks the restart: the reason shows and Restart to Update is disabled.
    await expect(sheet.getByText('Wait for “Pull” to finish.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Restart to Update' })).toBeDisabled();
    await sheet.getByRole('button', { name: 'Later' }).click();
    await expect(sheet).toBeHidden();

    // No notes: the release page of that version, through the fixed repository.
    await push(ready());
    await page.locator('[data-update-notes-link]').click();
    await expect(sheet.locator('[data-update-notes="missing"]')).toBeVisible();
    await sheet.getByRole('link', { name: 'View Navette 9.8.0 on GitHub' }).click();
    await expect.poll(() => takeOpens(app)).toEqual(['https://github.com/tomtom-design/navette/releases/tag/v9.8.0']);
    // The update is no longer ready (main pushed its real status): the sheet closes on its own.
    await push(before);
    await expect(sheet).toBeHidden();
  } finally {
    await push(before);
  }
});

test('relaunched on the same data: no What’s New (dismissed once), the version stays recorded', async () => {
  test.setTimeout(60_000);
  const version = await appVersion();
  // Recorded by the first test's Continue (this app instance's data).
  expect(await lastSeen()).toBe(version);
  await close(running());
  current = undefined;
  current = await launch(scratch!);
  const { page } = current;
  // The launch decision is in AppInfo before the window renders anything.
  const offer = await page.evaluate(() => (globalThis as { __navetteDebug?: { state(): { info?: { whatsNew?: unknown } } } }).__navetteDebug?.state().info?.whatsNew);
  expect(offer).toBeUndefined();
  await page.waitForTimeout(500);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await lastSeen()).toBe(version);
});
