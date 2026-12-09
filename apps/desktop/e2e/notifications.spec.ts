/*
 * Job notifications (T71) over the built app (demo engines, scratch data, background launch). A background
 * launch never shows a macOS notification: main records each one (globalThis.__navetteNotifications,
 * src/main/notifier.ts) with a scripted focus (its window is never focused, so every job ends "in the
 * background") and a click, which takes the real path: main → the renderer's `job.show` command.
 * A demo pull's notification selects its site; a failed job's opens its saved log (T70); a job that ended
 * while "focused", with Settings › General › Notifications off, or cancelled, records nothing.
 * Its own app on its own scratch data.
 */
import { rm } from 'node:fs/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

/** src/main/notifier.ts NOTIFICATIONS_GLOBAL (e2e/ does not import app sources). */
const NOTIFICATIONS = '__navetteNotifications';
interface Recorded {
  jobId: string;
  siteId?: string;
  outcome: 'succeeded' | 'attention' | 'failed';
  title: string;
  body: string;
  openLog: boolean;
}

const SITE = 'Atelier Nord';
const OTHER = 'Harbor Bakery';
const TOGGLE = 'Notify when long jobs finish in the background';

let scratch: Scratch | undefined;
let electron: ElectronApplication | undefined;
let page: Page | undefined;
let visibility: VisibilityWatch | undefined;

test.beforeAll(async () => {
  test.setTimeout(60_000);
  scratch = scratchLayout(await createScratchRoot('navette-e2e-notifications-'));
  await seedScratch(scratch);
  ({ app: electron, page } = await launchApp(scratch));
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

function ui(): { electron: ElectronApplication; page: Page } {
  if (!electron || !page) throw new Error('the app is not running');
  return { electron, page };
}

const main = (p: Page) => p.getByRole('main');
const heading = (p: Page, name: string) => main(p).getByRole('heading', { level: 1, name });
const sidebarRow = (p: Page, name: string) => p.getByRole('complementary').getByRole('button', { name, exact: true });
const toolbar = (p: Page, name: string) => main(p).getByRole('button', { name, exact: true }).first();

/** A call through the preload bridge (window.navette), unwrapped. */
async function bridge<T>(p: Page, method: string, args: unknown[]): Promise<T> {
  const res = await p.evaluate(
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

async function recorded(): Promise<Recorded[]> {
  return ui().electron.evaluate((_e, g) => [...((globalThis as unknown as Record<string, { recorded: Recorded[] } | undefined>)[g]?.recorded ?? [])], NOTIFICATIONS);
}

async function setFocused(focused: boolean): Promise<void> {
  await ui().electron.evaluate((_e, [g, f]) => (globalThis as unknown as Record<string, { setFocused(f: boolean): void }>)[g]!.setFocused(f), [NOTIFICATIONS, focused] as const);
}

/** Click the recorded notification of `jobId`, as macOS would (main's click handler). */
async function click(jobId: string): Promise<void> {
  const clicked = await ui().electron.evaluate((_e, [g, id]) => (globalThis as unknown as Record<string, { click(id: string): boolean }>)[g]!.click(id), [NOTIFICATIONS, jobId] as const);
  expect(clicked).toBe(true);
}

async function jobStatus(p: Page, id: string): Promise<string | undefined> {
  return (await bridge<Array<{ id: string; status: string }>>(p, 'jobs.list', [])).find((j) => j.id === id)?.status;
}

async function site(p: Page): Promise<{ id: string; environments: Array<{ id: string; name: string }> }> {
  return (await bridge<Array<{ id: string; name: string; environments: Array<{ id: string; name: string }> }>>(p, 'sites.list', [])).find((s) => s.name === SITE)!;
}

/** A setup of a site already set up: a job that fails at once (ADOPT_ALREADY_SET_UP). */
async function failingSetup(p: Page): Promise<string> {
  const job = await bridge<{ id: string }>(p, 'setup.run', [(await site(p)).id]);
  await expect.poll(() => jobStatus(p, job.id)).toBe('failed');
  return job.id;
}

/** Nothing recorded since `count` once the notifier had time to answer (it reads the settings and the registry first). */
async function expectNoneSince(count: number): Promise<void> {
  await ui().page.waitForTimeout(500);
  expect(await recorded()).toHaveLength(count);
}

test('a demo pull that ends in the background: recorded (site, outcome), never shown; its click selects the site (T71)', async () => {
  test.setTimeout(60_000);
  const { page: p } = ui();
  await resetUi(p);
  const sites = await bridge<Array<{ name: string }>>(p, 'sites.list', []);
  if (!sites.some((s) => s.name === OTHER)) await bridge(p, 'import.applyLocal', [['e2eHarbor01']]);
  await expect(sidebarRow(p, OTHER)).toBeVisible();
  await sidebarRow(p, SITE).click();
  await expect(heading(p, SITE)).toBeVisible();
  // A pull needs the site running (demo start job: a start that succeeded never notifies).
  if (await toolbar(p, 'Start').isVisible()) await toolbar(p, 'Start').click();
  await expect(toolbar(p, 'Stop')).toBeVisible({ timeout: 20_000 });
  expect(await recorded()).toEqual([]);

  const s = await site(p);
  const staging = s.environments.find((e) => e.name === 'staging')!;
  const plan = await bridge<{ id: string }>(p, 'sync.plan', [{ siteId: s.id, envId: staging.id, direction: 'pull', files: { paths: ['wp-content'] } }]);
  const job = await bridge<{ id: string }>(p, 'sync.execute', [plan.id]);
  // Meanwhile the user looks at another site.
  await sidebarRow(p, OTHER).click();
  await expect(heading(p, OTHER)).toBeVisible();
  await expect.poll(() => jobStatus(p, job.id), { timeout: 30_000 }).toBe('succeeded');

  await expect.poll(recorded).toEqual([
    {
      jobId: job.id,
      siteId: s.id,
      outcome: 'succeeded',
      title: SITE,
      body: expect.stringMatching(/^Pulled staging into Local in (under a second|\d+ s|\d+ min( \d+ s)?)\.$/) as unknown as string,
      openLog: false,
    },
  ]);

  await click(job.id);
  await expect(heading(p, SITE)).toBeVisible();
  await expect(p.getByRole('dialog')).toHaveCount(0); // a pull that succeeded opens no log
});

test('a failed job’s click opens its log; focused, the setting off and a cancelled job record nothing (T71)', async () => {
  test.setTimeout(60_000);
  const { page: p } = ui();
  await resetUi(p);
  let count = (await recorded()).length;

  // Ended while a window had focus (scripted): the window's own toast says it.
  await setFocused(true);
  await failingSetup(p);
  await setFocused(false);
  await expectNoneSince(count);

  // Settings › General › Notifications off (saved), then on again.
  await p.getByRole('complementary').getByRole('button', { name: 'Settings (⌘,)' }).click();
  const settings = p.getByRole('dialog', { name: 'Settings' });
  const toggle = settings.getByRole('switch', { name: TOGGLE });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect((await bridge<{ notifyBackgroundJobs: boolean }>(p, 'settings.get', [])).notifyBackgroundJobs).toBe(false);
  await failingSetup(p);
  await expectNoneSince(count);
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect((await bridge<{ notifyBackgroundJobs: boolean }>(p, 'settings.get', [])).notifyBackgroundJobs).toBe(true);
  await resetUi(p);

  // Cancelled by the user.
  const s = await site(p);
  const staging = s.environments.find((e) => e.name === 'staging')!;
  const plan = await bridge<{ id: string }>(p, 'sync.plan', [{ siteId: s.id, envId: staging.id, direction: 'pull', files: { paths: ['wp-content'] } }]);
  const pull = await bridge<{ id: string }>(p, 'sync.execute', [plan.id]);
  await bridge(p, 'jobs.cancel', [pull.id]);
  await expect.poll(() => jobStatus(p, pull.id)).toBe('cancelled');
  await expectNoneSince(count);

  // Failed in the background, while the user looks at another site: the click selects its site and opens its log.
  await sidebarRow(p, OTHER).click();
  await expect(heading(p, OTHER)).toBeVisible();
  const failed = await failingSetup(p);
  await expect.poll(async () => (await recorded()).length).toBe(count + 1);
  const n = (await recorded()).at(-1)!;
  count += 1;
  expect(n).toEqual({ jobId: failed, siteId: s.id, outcome: 'failed', title: SITE, body: expect.stringMatching(/^Setup failed: atelier-nord is already set up\b.*\.$/) as unknown as string, openLog: true });
  for (const leak of ['://', '/Users/', '/private/']) expect(n.body).not.toContain(leak);

  await click(failed);
  await expect(heading(p, SITE)).toBeVisible();
  const viewer = p.getByRole('dialog', { name: 'Job Log' });
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('[data-job-log="ready"]')).toBeAttached();
  await expect(viewer.getByText(`Set up ${SITE} in Navette`, { exact: true })).toBeVisible();
  await viewer.getByRole('button', { name: 'Done' }).click();
  await expect(viewer).toBeHidden();
  expect(await recorded()).toHaveLength(count);
  await resetUi(p);
});
