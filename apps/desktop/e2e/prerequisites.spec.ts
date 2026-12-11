/*
 * What Navette needs on this Mac (T148), over the built app (demo engines, scratch data, background launch). A first
 * launch without DDEV and no site: the status list fails as `ddev list` does, and the window still loads, its empty
 * state showing the checklist: DDEV, Docker Desktop, local HTTPS, each with its status and, for a problem, its plain
 * sentence and command (selectable, Copy), and Navette's SSH key (optional, never a problem). Without Homebrew it says
 * to get it from brew.sh first. The checklist follows main's runtime-health events, goes away when all is green, and
 * asks again when the window comes back while a problem shows. Once there are sites, a problem shows as a banner above
 * the site until all is green: Docker missing links to Docker Desktop, a check that didn't finish says so (and why).
 * Relaunched without DDEV, with sites: the window loads, every site's state unknown, the banner on top.
 * Its own app on scratch data with no site (the synthetic Local install only), launched with demo health problems
 * (NAVETTE_DEMO_HEALTH, NAVETTE_DEMO_SSH_IDENTITY: main reads them on each check). Copy is never clicked: it would
 * write the real clipboard. The links are: a background launch records what it would open and opens nothing.
 */
import { mkdir, rm } from 'node:fs/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { debugState, launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, writeLocalFixture } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

interface Instance {
  app: ElectronApplication;
  page: Page;
  /** On-screen windows, Dock icon and frontmost status of this app's process, sampled since launch. */
  visibility: VisibilityWatch;
}

let scratch: Scratch | undefined;
let current: Instance | undefined;

async function launch(s: Scratch, env: Record<string, string>): Promise<Instance> {
  const { app, page } = await launchApp(s, env);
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

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-prerequisites-'));
  await mkdir(scratch.dataDir, { recursive: true });
  await mkdir(scratch.sitesDir, { recursive: true });
  await writeLocalFixture(scratch);
  // The ticket's case: no DDEV (so `ddev list` fails), Docker stopped, the local CA not trusted, no Homebrew, no key.
  current = await launch(scratch, { NAVETTE_DEMO_HEALTH: 'ddev-missing,docker-stopped,ca-untrusted,homebrew-missing', NAVETTE_DEMO_SSH_IDENTITY: 'missing' });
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

function app(): Instance {
  if (!current) throw new Error('the app is not running');
  return current;
}

/** Main's demo switches (read on each check), in its process.env; null removes one. */
async function setDemo(vars: Record<string, string | null>): Promise<void> {
  await app().app.evaluate((_electron, v) => {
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
  return app().page.evaluate(async () => {
    const b = (globalThis as unknown as { navette: { runtime: { health(): Promise<{ ok: boolean; value?: { problems: unknown[] } }> } } }).navette;
    const res = await b.runtime.health();
    return res.ok && res.value ? res.value.problems.length : -1;
  });
}

/** The URLs main would have opened (a background launch records them, opens none). */
async function opened(): Promise<string[]> {
  const recorded = await app().app.evaluate(() => (globalThis as { __navetteOpens?: Array<{ url: string }> }).__navetteOpens ?? []);
  return recorded.map((o) => o.url);
}

const main = (p: Page) => p.getByRole('main');
const checklist = (p: Page) => main(p).getByRole('region', { name: 'Before you start' });
const item = (p: Page, id: string) => checklist(p).locator(`[data-prerequisite="${id}"]`);
const banner = (p: Page) => main(p).getByRole('region', { name: 'Prerequisites' });
const problem = (p: Page, code: string) => banner(p).locator(`[data-health-problem="${code}"]`);

test('first launch without DDEV and no site: the window loads, the empty state lists each prerequisite with its status (T148)', async () => {
  const p = app().page;
  await expect(main(p).getByText('Bring your sites over')).toBeVisible();
  await expect(checklist(p)).toBeVisible();
  await expect(p.getByText('Navette could not load')).toHaveCount(0);

  // DDEV: its command, and Homebrew first (brew.sh, a page main opens).
  await expect(item(p, 'ddev')).toHaveAttribute('data-status', 'problem');
  await expect(item(p, 'ddev')).toContainText('Not installed');
  await expect(item(p, 'ddev').locator('code')).toHaveText('brew install ddev/ddev/ddev');
  await expect(item(p, 'ddev')).toContainText('Homebrew');
  const brew = item(p, 'ddev').getByRole('link', { name: 'brew.sh' });
  await expect(brew).toBeVisible();
  await brew.click();
  await expect.poll(opened).toContain('https://brew.sh/');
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
  // Navette's SSH key isn't exported: optional (a user's own agent or ~/.ssh/config works too), neutral words.
  await expect(item(p, 'ssh')).toHaveAttribute('data-status', 'optional');
  await expect(item(p, 'ssh')).toContainText('Not set up');
  // The checklist says it all here: no banner on top of it.
  await expect(banner(p)).toHaveCount(0);

  await item(p, 'ssh').getByRole('button', { name: 'Open Connections Settings' }).click();
  const settings = p.getByRole('dialog', { name: 'Settings' });
  await expect(settings.locator('[data-ssh-identity="missing"]')).toBeVisible();
  await settings.getByRole('button', { name: 'Done' }).click();
  await resetUi(p);
});

test('the checklist follows runtime-health events, goes away when all is green, and asks again when the window comes back (T148)', async () => {
  const p = app().page;
  await resetUi(p);
  // The key is asked again on focus, after a sheet, or with Check Again (a background window never gets focus).
  await setDemo({ NAVETTE_DEMO_HEALTH: 'docker-stopped', NAVETTE_DEMO_SSH_IDENTITY: null });
  await expect(async () => {
    await checklist(p).getByRole('button', { name: 'Check Again' }).click();
    await expect(item(p, 'ssh')).toHaveAttribute('data-status', 'ok', { timeout: 1_000 });
    await expect(item(p, 'ddev')).toHaveAttribute('data-status', 'ok', { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(item(p, 'ssh')).toContainText('Ready');
  await expect(item(p, 'docker')).toHaveAttribute('data-status', 'problem');

  // All green (a runtime-health event): the checklist goes, the empty state stays.
  await setDemo({ NAVETTE_DEMO_HEALTH: null });
  await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(0);
  await expect(checklist(p)).toHaveCount(0);
  await expect(main(p).getByText('Bring your sites over')).toBeVisible();

  // And back: Docker stopped in the meantime.
  await setDemo({ NAVETTE_DEMO_HEALTH: 'docker-stopped' });
  await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(1);
  await expect(item(p, 'docker')).toHaveAttribute('data-status', 'problem');
  await expect(item(p, 'docker')).toContainText('Not running');
  await expect(item(p, 'https')).toHaveAttribute('data-status', 'ok');

  // Docker started meanwhile, nothing asks main: the window coming back (focus) asks, and the checklist goes.
  await setDemo({ NAVETTE_DEMO_HEALTH: null });
  await expect(async () => {
    // The renderer's window (this file is checked without the DOM types).
    await p.evaluate(() => {
      (globalThis as unknown as { dispatchEvent(e: Event): boolean }).dispatchEvent(new Event('focus'));
    });
    await expect(checklist(p)).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
});

test('with sites: a health problem shows a banner above the site, with its sentence, command or link, until all is green (T148)', async () => {
  const p = app().page;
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

  /** Main's demo health switched, then Check Again until `code`'s row is the only one. */
  const show = async (flags: string, code: string) => {
    await setDemo({ NAVETTE_DEMO_HEALTH: flags });
    await expect(async () => {
      await banner(p).getByRole('button', { name: 'Check Again' }).click();
      await expect(problem(p, code)).toBeVisible({ timeout: 1_000 });
      await expect(banner(p).locator('[data-health-problem]')).toHaveCount(1, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    return problem(p, code);
  };

  await setDemo({ NAVETTE_DEMO_HEALTH: 'ddev-missing,mkcert-missing' });
  try {
    await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(2);
    await expect(banner(p)).toBeVisible();
    const ddev = problem(p, 'DDEV_NOT_INSTALLED');
    await expect(ddev).toContainText('DDEV isn’t installed');
    await expect(ddev).toContainText('Navette runs your sites with DDEV. Install it with Homebrew in Terminal.');
    await expect(ddev.locator('code')).toHaveText('brew install ddev/ddev/ddev');
    await expect(ddev.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
    // Homebrew is there here: no brew.sh note.
    await expect(ddev.locator('[data-tool-download]')).toHaveCount(0);
    await expect(problem(p, 'MKCERT_NOT_INSTALLED').locator('code')).toHaveText('brew install mkcert');
    // The site page is still there under it.
    await expect(main(p).getByRole('heading', { level: 1 })).toBeVisible();

    // Docker stopped: a sentence and no command.
    const stopped = await show('docker-stopped', 'DOCKER_NOT_RUNNING');
    await expect(stopped).toContainText('Open Docker Desktop');
    await expect(banner(p).locator('code')).toHaveCount(0);

    // Docker missing: a sentence and where to get it (a page main opens), never a command.
    const missing = await show('docker-missing', 'DOCKER_NOT_INSTALLED');
    await expect(missing).toContainText('Install Docker Desktop');
    await expect(missing.locator('code')).toHaveCount(0);
    await missing.getByRole('link', { name: 'Get Docker Desktop' }).click();
    await expect.poll(opened).toContain('https://www.docker.com/products/docker-desktop/');

    // A check that didn't finish: said so, no "not installed", no command; a failed one gives core's reason.
    const timedOut = await show('docker-check-timeout', 'CHECK_TIMED_OUT');
    await expect(timedOut).toContainText('Navette couldn’t check Docker');
    await expect(timedOut).not.toContainText('isn’t installed');
    await expect(timedOut.locator('code')).toHaveCount(0);
    const failed = await show('mkcert-check-failed', 'CHECK_FAILED');
    await expect(failed).toContainText('Navette couldn’t check mkcert');
    await expect(failed.locator('[data-health-detail]')).toHaveText('Command failed (exit code 1): /opt/homebrew/bin/mkcert -CAROOT');
    await expect(failed.locator('code')).toHaveCount(0);
  } finally {
    await setDemo({ NAVETTE_DEMO_HEALTH: null });
  }
  // All green: the banner goes (a runtime-health event).
  await expect.poll(healthProblems, { timeout: 10_000, intervals: [500] }).toBe(0);
  await expect(banner(p)).toHaveCount(0);
});

test('relaunched without DDEV, with sites: the window loads, every site’s state unknown, the banner on top (T148)', async () => {
  test.setTimeout(60_000);
  const first = app();
  current = undefined;
  await close(first);
  current = await launch(scratch!, { NAVETTE_DEMO_HEALTH: 'ddev-missing' });
  const p = current.page;
  await expect(problem(p, 'DDEV_NOT_INSTALLED')).toBeVisible();
  await expect(main(p).getByRole('heading', { level: 1 })).toBeVisible();
  await expect(p.getByText('Navette could not load')).toHaveCount(0);
  await expect(problem(p, 'DDEV_NOT_INSTALLED').locator('code')).toHaveText('brew install ddev/ddev/ddev');
  // `ddev list` can't run: no site is said to be running or stopped.
  await expect
    .poll(async () => {
      const state = await debugState<{ sites: Array<{ id: string }>; statuses: Record<string, { state: string }> }>(p);
      return state ? state.sites.map((s) => state.statuses[s.id]?.state ?? 'none') : [];
    })
    .toEqual(['unknown', 'unknown']);
});
