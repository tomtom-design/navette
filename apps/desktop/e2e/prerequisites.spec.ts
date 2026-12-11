/*
 * What Navette needs on this Mac (T148), over the built app (demo engines, scratch data, background launch). A first
 * launch with no site shows the empty state's checklist: DDEV, Docker Desktop, local HTTPS and Navette's SSH key, each
 * with its status and, for a problem, its plain sentence and command (selectable, Copy). It follows main's
 * runtime-health events. Once there are sites, a problem shows as a banner above the site until all is green.
 * Its own app on scratch data with no site (the synthetic Local install only), launched with demo health problems
 * (NAVETTE_DEMO_HEALTH, NAVETTE_DEMO_SSH_IDENTITY: main reads them on each check). Copy is never clicked: it would
 * write the real clipboard.
 */
import { mkdir, rm } from 'node:fs/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, writeLocalFixture } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

let scratch: Scratch | undefined;
let electron: ElectronApplication | undefined;
let page: Page | undefined;
let visibility: VisibilityWatch | undefined;

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-prerequisites-'));
  await mkdir(scratch.dataDir, { recursive: true });
  await mkdir(scratch.sitesDir, { recursive: true });
  await writeLocalFixture(scratch);
  ({ app: electron, page } = await launchApp(scratch, { NAVETTE_DEMO_HEALTH: 'docker-stopped,ca-untrusted', NAVETTE_DEMO_SSH_IDENTITY: 'missing' }));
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

/** Main's demo switches (read on each check), in its process.env; null removes one. */
async function setDemo(vars: Record<string, string | null>): Promise<void> {
  await electron!.evaluate((_electron, v) => {
    for (const [k, x] of Object.entries(v)) {
      if (x === null) delete process.env[k];
      else process.env[k] = x;
    }
  }, vars);
}

/**
 * Main's health, asked through the bridge: its number of problems. Main reuses an answer for about 2 s; a fresh one
 * that changed reaches the window as a runtime-health event (the store only learns it that way here).
 */
async function healthProblems(): Promise<number> {
  return ui().evaluate(async () => {
    const b = (globalThis as unknown as { navette: { runtime: { health(): Promise<{ ok: boolean; value?: { problems: unknown[] } }> } } }).navette;
    const res = await b.runtime.health();
    return res.ok && res.value ? res.value.problems.length : -1;
  });
}

const main = (p: Page) => p.getByRole('main');
const checklist = (p: Page) => main(p).getByRole('region', { name: 'Before you start' });
const item = (p: Page, id: string) => checklist(p).locator(`[data-prerequisite="${id}"]`);
const banner = (p: Page) => main(p).getByRole('region', { name: 'Prerequisites' });

test('first launch with no site: the empty state lists each prerequisite with its status, Navette’s SSH key included (T148)', async () => {
  const p = ui();
  await expect(main(p).getByText('Bring your sites over')).toBeVisible();
  await expect(checklist(p)).toBeVisible();

  await expect(item(p, 'ddev')).toHaveAttribute('data-status', 'ok');
  await expect(item(p, 'ddev')).toContainText('v1.25.6 (demo)');
  // Docker: a plain sentence (open Docker Desktop), no command.
  await expect(item(p, 'docker')).toHaveAttribute('data-status', 'problem');
  await expect(item(p, 'docker')).toContainText('Not running');
  await expect(item(p, 'docker')).toContainText('Open Docker Desktop and wait until it says it’s running.');
  await expect(item(p, 'docker').locator('code')).toHaveCount(0);
  // The local CA: core's command without its note, selectable, with Copy (never clicked: the real clipboard).
  await expect(item(p, 'https')).toHaveAttribute('data-status', 'problem');
  await expect(item(p, 'https')).toContainText('Not trusted yet');
  const command = item(p, 'https').locator('code');
  await expect(command).toHaveText('/opt/homebrew/bin/mkcert -install');
  await expect(command).toHaveClass(/\bselectable\b/);
  await expect(item(p, 'https').getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
  // Settings › Connections' data: the key isn't exported yet.
  await expect(item(p, 'ssh')).toHaveAttribute('data-status', 'problem');
  await expect(item(p, 'ssh')).toContainText('Public key missing');
  // The checklist says it all here: no banner on top of it.
  await expect(banner(p)).toHaveCount(0);

  await item(p, 'ssh').getByRole('button', { name: 'Open Connections Settings' }).click();
  const settings = p.getByRole('dialog', { name: 'Settings' });
  await expect(settings.locator('[data-ssh-identity="missing"]')).toBeVisible();
  await settings.getByRole('button', { name: 'Done' }).click();
  await resetUi(p);
});

test('the checklist follows runtime-health events both ways; Check Again asks for the SSH key again (T148)', async () => {
  const p = ui();
  await resetUi(p);
  await setDemo({ NAVETTE_DEMO_HEALTH: null, NAVETTE_DEMO_SSH_IDENTITY: null });
  await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(0);
  for (const id of ['ddev', 'docker', 'https']) await expect(item(p, id)).toHaveAttribute('data-status', 'ok');
  await expect(item(p, 'docker')).toContainText('Running');
  await expect(item(p, 'https')).toContainText('Trusted');
  await expect(checklist(p).locator('code')).toHaveCount(0);

  // The key is asked again on focus, after a sheet, or with Check Again (a background window never gets focus).
  await expect(item(p, 'ssh')).toHaveAttribute('data-status', 'problem');
  await checklist(p).getByRole('button', { name: 'Check Again' }).click();
  await expect(item(p, 'ssh')).toHaveAttribute('data-status', 'ok');
  await expect(item(p, 'ssh')).toContainText('Ready');

  // And back: Docker stopped in the meantime.
  await setDemo({ NAVETTE_DEMO_HEALTH: 'docker-stopped' });
  try {
    await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(1);
    await expect(item(p, 'docker')).toHaveAttribute('data-status', 'problem');
    await expect(item(p, 'docker')).toContainText('Not running');
  } finally {
    await setDemo({ NAVETTE_DEMO_HEALTH: null });
  }
  await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(0);
  await expect(item(p, 'docker')).toHaveAttribute('data-status', 'ok');
});

test('with sites: a health problem shows a banner above the site, with its sentence and command, until all is green (T148)', async () => {
  const p = ui();
  await resetUi(p);
  // Sites from the synthetic Local install, through the empty state's own button.
  await main(p).getByRole('button', { name: 'Import from Local…' }).click();
  const sheet = p.getByRole('dialog', { name: 'Import from Local' });
  await sheet.getByRole('button', { name: 'Import 2 Sites' }).click();
  await expect(sheet.getByText('Imported 2 sites')).toBeVisible();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
  await expect(main(p).getByRole('heading', { level: 1 })).toBeVisible();
  await expect(checklist(p)).toHaveCount(0);
  await expect(banner(p)).toHaveCount(0);

  await setDemo({ NAVETTE_DEMO_HEALTH: 'ddev-missing,mkcert-missing' });
  try {
    await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(2);
    await expect(banner(p)).toBeVisible();
    const ddev = banner(p).locator('[data-health-problem="DDEV_NOT_INSTALLED"]');
    await expect(ddev).toContainText('DDEV isn’t installed');
    await expect(ddev).toContainText('Navette runs your sites with DDEV. Install it with Homebrew in Terminal.');
    await expect(ddev.locator('code')).toHaveText('brew install ddev/ddev/ddev');
    await expect(ddev.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
    await expect(banner(p).locator('[data-health-problem="MKCERT_NOT_INSTALLED"] code')).toHaveText('brew install mkcert');

    // Check Again: Docker stopped instead, a sentence and no command.
    await setDemo({ NAVETTE_DEMO_HEALTH: 'docker-stopped' });
    const docker = banner(p).locator('[data-health-problem="DOCKER_NOT_RUNNING"]');
    await expect(async () => {
      await banner(p).getByRole('button', { name: 'Check Again' }).click();
      await expect(docker).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(docker).toContainText('Open Docker Desktop');
    await expect(banner(p).locator('[data-health-problem]')).toHaveCount(1);
    await expect(banner(p).locator('code')).toHaveCount(0);
  } finally {
    await setDemo({ NAVETTE_DEMO_HEALTH: null });
  }
  // All green: the banner goes (a runtime-health event).
  await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(0);
  await expect(banner(p)).toHaveCount(0);
});
