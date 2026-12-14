/*
 * Smoke suite over the built app (demo engines, scratch data). Targets roles and accessible names
 * only; each test sets up the state it needs, so tests can run alone (`-g`).
 */
import { realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, resetUi, test } from './fixtures.ts';
import type { Navette } from './fixtures.ts';
import { debugState } from './lib/app.ts';
import { formatReport } from './lib/visibility.ts';

const SITE = 'Atelier Nord';

const sidebar = (page: Page) => page.getByRole('complementary');
const main = (page: Page) => page.getByRole('main');
/** Header toolbar buttons come first in the main region (environment cards repeat Pull/Push). */
const toolbar = (page: Page, name: string) => main(page).getByRole('button', { name, exact: true }).first();

async function openSite(page: Page): Promise<void> {
  await resetUi(page);
  // Exact: the row's own Start/Stop button is named "Start Atelier Nord" / "Stop Atelier Nord".
  await sidebar(page).getByRole('button', { name: SITE, exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: SITE })).toBeVisible();
}

/** Bring the site's runtime to the wanted state through the toolbar (demo start/stop jobs). */
async function ensureRuntime(page: Page, want: 'running' | 'stopped'): Promise<void> {
  const [from, to] = want === 'running' ? ['Start', 'Stop'] : ['Stop', 'Start'];
  await expect(toolbar(page, 'Start').or(toolbar(page, 'Stop'))).toBeVisible();
  if (await toolbar(page, from).isVisible()) await toolbar(page, from).click();
  await expect(toolbar(page, to)).toBeVisible({ timeout: 20_000 });
}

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

/** A plan as the scripted handler rewrites it: Set Up's (copy.destination) or New Site's (root). */
type PlanTemplate = Record<string, unknown> & { root?: string; copy?: Record<string, unknown> & { destination: string } };
type PlanChannel = 'navette:setup.plan' | 'navette:sites.planNew';

/**
 * Plan requests answered in main (webContents.ipc wins over ipcMain), after `latencyMs`: each
 * request's folder name is recorded; a name ending in -taken gets the "folder exists" blocker,
 * -boom an error, any other the template plan moved to that folder.
 */
async function scriptPlans(navette: Navette, channel: PlanChannel, template: PlanTemplate, latencyMs: number): Promise<void> {
  await navette.app.evaluate(
    ({ BrowserWindow }, s) => {
      const calls: string[] = [];
      (globalThis as { __e2ePlanCalls?: string[] }).__e2ePlanCalls = calls;
      BrowserWindow.getAllWindows()[0]!.webContents.ipc.handle(s.channel, async (_event, ...args: unknown[]) => {
        const setup = s.channel === 'navette:setup.plan';
        const folder = String((args[setup ? 1 : 0] as { folderName?: string } | undefined)?.folderName);
        calls.push(folder);
        await new Promise((r) => setTimeout(r, s.latencyMs));
        if (folder.endsWith('-boom')) return { ok: false, error: { name: 'NavetteError', code: 'E2E_PLAN_FAILED', message: `cannot plan ${folder} (e2e)` } };
        const t = s.template;
        const at = setup ? t.copy!.destination : t.root!;
        const dest = `${at.slice(0, at.lastIndexOf('/'))}/${folder}`;
        const taken = folder.endsWith('-taken');
        const blockers = taken ? [`${dest} already exists: use another folder name, e.g. ${folder}-2`] : [];
        const suggested = taken ? { suggestedFolderName: `${folder}-2` } : {};
        const value = setup
          ? { ...t, approot: dest, blockers, copy: { ...t.copy, destination: dest, destinationExists: taken, ...suggested } }
          : { ...t, root: dest, blockers, ...suggested };
        return { ok: true, value };
      });
    },
    { channel, template, latencyMs },
  );
}

async function unscriptPlans(navette: Navette, channel: PlanChannel): Promise<void> {
  await navette.app.evaluate(({ BrowserWindow }, ch) => BrowserWindow.getAllWindows()[0]?.webContents.ipc.removeHandler(ch), channel);
}

/** Folder names of the plan requests answered by scriptPlans, oldest first (`clear` empties the list). */
async function planCalls(navette: Navette, clear = false): Promise<string[]> {
  return navette.app.evaluate((_electron, empty) => {
    const calls = (globalThis as { __e2ePlanCalls?: string[] }).__e2ePlanCalls ?? [];
    return empty ? calls.splice(0) : [...calls];
  }, clear);
}

/** The parts of an <input> the checks read (e2e/ has no DOM lib). */
interface InputLike {
  dataset: Record<string, string | undefined>;
  selectionStart: number | null;
  selectionEnd: number | null;
}

/** The same input element (marked before typing), enabled, focused, holding `value`, caret at its end. */
async function expectFieldKept(field: Locator, value: string): Promise<void> {
  await expect(field).toBeFocused();
  await expect(field).toBeEditable();
  await expect(field).toHaveValue(value);
  const state = await field.evaluate((el) => {
    const input = el as unknown as InputLike;
    return [input.dataset.e2eNode, input.selectionStart, input.selectionEnd];
  });
  expect(state).toEqual(['kept', value.length, value.length]);
}

/**
 * T46: types `text` at the end of the folder name, quickly (25 ms a key). Focus and caret stay in
 * the same field while the check is pending and after its answer (`answered` shows); exactly one
 * plan request goes out, with the whole name, once typing pauses.
 */
async function typeFolderName(page: Page, navette: Navette, sheet: Locator, text: string, answered?: Locator): Promise<void> {
  const field = sheet.getByRole('textbox', { name: 'Folder name' });
  const value = (await field.inputValue()) + text;
  await field.evaluate((el) => {
    (el as unknown as InputLike).dataset.e2eNode = 'kept'; // a re-mounted input would come back without it
  });
  await field.focus();
  await field.press('End');
  await planCalls(navette, true);
  await page.keyboard.type(text, { delay: 25 });
  const checking = sheet.getByText('Checking…').first();
  await expect(checking).toBeVisible(); // pending: shown next to the field, which stays as it is
  await expectFieldKept(field, value);
  await expect.poll(() => planCalls(navette)).toEqual([value]);
  await expect(checking).toBeHidden();
  if (answered) await expect(answered).toBeVisible();
  await expectFieldKept(field, value);
  await page.waitForTimeout(600); // longer than the debounce: nothing else goes out
  expect(await planCalls(navette)).toEqual([value]);
  await expectFieldKept(field, value);
}

test.beforeEach(async ({ page }) => {
  await openSite(page);
});

test('runs on scratch data with demo engines', async ({ page, navette }) => {
  const state = await debugState<{ info: { dataDir: string; backend: string; isDev: boolean } }>(page);
  expect(state?.info).toMatchObject({ dataDir: navette.scratch.dataDir, backend: 'demo', isDev: true });
  await expect(page.getByText('Demo: nothing is real')).toBeVisible();
  await expect.poll(() => page.title()).toBe('Navette (demo)');
});

test('site view shows the site and its environments', async ({ page }) => {
  const view = main(page);
  await expect(view.getByRole('heading', { name: 'Environments' })).toBeVisible();
  await expect(view.getByRole('button', { name: 'ateliernord.example' })).toBeVisible();
  await expect(view.getByRole('button', { name: 'ateliernordstg.wpenginepowered.com' })).toBeVisible();
  await expect(view.getByText('Protected')).toBeVisible();
  await expect(view.getByRole('heading', { name: 'Recent Syncs' })).toBeVisible();
});

test('theme card shows the active theme and its agent teams', async ({ page }) => {
  // Never clicked: these open Finder / Warp on the host.
  await expect(main(page).getByText('Active theme')).toBeVisible();
  await expect(main(page).getByRole('button', { name: 'Theme Folder' })).toBeVisible();
  await expect(main(page).getByRole('button', { name: 'Teams (resume) in Warp' })).toBeVisible();
});

test('push preview requires the typed confirmation for production', async ({ page }) => {
  await ensureRuntime(page, 'running');
  await toolbar(page, 'Push').click();
  const sheet = page.getByRole('dialog', { name: `Push ${SITE}` });
  await sheet.getByRole('button', { name: /^Production/ }).click();
  await sheet.getByRole('button', { name: 'Preview Push' }).click();

  const phrase = sheet.getByRole('textbox', { name: 'Confirmation phrase' });
  const push = sheet.getByRole('button', { name: 'Push to Production' });
  await expect(phrase).toBeVisible();
  await expect(sheet.getByText('The production database will be REPLACED')).toBeVisible();
  await expect(push).toBeDisabled();
  await phrase.fill('ateliernord-typo');
  await expect(push).toBeDisabled();
  await phrase.fill('ateliernord');
  await expect(push).toBeEnabled();

  await push.click();
  await expect(sheet).toBeHidden();
  const activity = page.getByRole('region', { name: 'Activity' });
  await expect(activity.getByRole('button', { name: /^Push Local → production/ })).toBeVisible();
});

test('start-then-pull: a stopped site starts, then the preview is built', async ({ page }) => {
  await ensureRuntime(page, 'stopped');
  await toolbar(page, 'Pull').click();
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  await expect(sheet.getByText(`${SITE} is stopped`)).toBeVisible();
  await sheet.getByRole('button', { name: 'Start Site and Pull' }).click();

  // While the site starts (T124): Escape leaves the sheet; its X says what closing would do.
  await expect(sheet.getByText('The preview is built as soon as the site is running.')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Close', exact: true })).toHaveAttribute('title', 'Close without pulling. The site keeps starting (see Activity).');
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();

  // The site starts (demo job), then the preview replaces the start progress.
  await expect(sheet.getByRole('button', { name: /^Pull from / })).toBeEnabled({ timeout: 25_000 });
  await expect(sheet.getByRole('button', { name: /^Show all \d+ tables$/ })).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).first().click();
  await expect(sheet).toBeHidden();
  await expect(toolbar(page, 'Stop')).toBeVisible();
});

test('pull sheet: a click outside never closes it, Escape only on its first screen; a shown preview closes with X only (T124)', async ({ page, navette }) => {
  await ensureRuntime(page, 'running');
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  const close = sheet.getByRole('button', { name: 'Close', exact: true });

  // First screen, nothing in progress: a click on the dimmed window leaves it, Escape closes it.
  await toolbar(page, 'Pull').click();
  await expect(sheet.getByRole('button', { name: 'Preview Pull' })).toBeVisible();
  await page.mouse.click(8, 400);
  await page.waitForTimeout(200);
  await expect(sheet).toBeVisible();
  await expect(close).toHaveAttribute('title', 'Close');
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  // A preview shown: a click outside, Escape and Settings… (menu) all leave it as it is.
  await toolbar(page, 'Pull').click();
  await sheet.getByRole('button', { name: /^Staging/ }).click();
  await sheet.getByRole('button', { name: 'Preview Pull' }).click();
  const pull = sheet.getByRole('button', { name: 'Pull from Staging' });
  await expect(pull).toBeEnabled();
  await page.mouse.click(8, 400);
  await page.keyboard.press('Escape');
  await navette.app.evaluate(({ Menu }) => {
    type Item = { label: string; click: () => void; submenu?: { items: Item[] } | null };
    const find = (items: Item[]): Item | undefined => items.map((i) => (i.label === 'Settings…' ? i : find(i.submenu?.items ?? []))).find(Boolean);
    find((Menu.getApplicationMenu()?.items ?? []) as unknown as Item[])?.click();
  });
  await page.waitForTimeout(300);
  await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(pull).toBeEnabled();

  // X says what it does, and closes it.
  await expect(close).toHaveAttribute('title', 'Close without pulling.');
  await close.click();
  await expect(sheet).toBeHidden();
});

test('closing the sheet or Back while the preview is built stops it in main: Activity lists it as cancelled, nothing notified (demo, T125)', async ({ page, navette }) => {
  await ensureRuntime(page, 'running');
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  const close = sheet.getByRole('button', { name: 'Close', exact: true });
  type Job = { id: string; kind: string; status: string };
  const previews = async () => (await bridge<Job[]>(page, 'jobs.list', [])).filter((j) => j.kind === 'sync.plan');
  const before = new Set((await previews()).map((j) => j.id));
  const newPreviews = async () => (await previews()).filter((j) => !before.has(j.id));
  const demoSync = (mode: string | undefined) =>
    navette.app.evaluate((_electron, m) => {
      if (m === undefined) delete process.env.NAVETTE_DEMO_SYNC;
      else process.env.NAVETTE_DEMO_SYNC = m;
    }, mode);
  /** Open the sheet on staging and start a preview that waits on the (demo) server until it is cancelled. */
  const startPreview = async () => {
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Staging/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    await expect(sheet.getByText('Building preview…')).toBeVisible();
    await expect(sheet.getByText(/\(demo: slow server\)$/)).toBeVisible(); // main's plan job is running
  };
  try {
    await demoSync('slow-plan');

    // X while it is built: says it stops the preview, and does.
    await startPreview();
    await expect(close).toHaveAttribute('title', 'Close and stop the preview. Nothing is pulled.');
    await expect(sheet.getByRole('button', { name: 'Back', exact: true })).toHaveAttribute('title', 'Back to the options. The preview stops.');
    await close.click();
    await expect(sheet).toBeHidden();
    await expect.poll(async () => (await newPreviews()).map((j) => j.status)).toEqual(['cancelled']);

    // Activity lists the stopped preview as cancelled.
    await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
    const activity = page.getByRole('region', { name: 'Activity' });
    await activity.getByRole('button', { name: /^Preview pull from staging/i }).first().click();
    await expect(activity.getByText(/^Cancelled · /)).toBeVisible();
    await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
    await expect(activity).toBeHidden();

    // Back while it is built: the options again, and that preview stopped too.
    await startPreview();
    await sheet.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(sheet.getByRole('button', { name: 'Preview Pull' })).toBeVisible();
    await expect.poll(async () => (await newPreviews()).map((j) => j.status)).toEqual(['cancelled', 'cancelled']);
    await close.click();
    await expect(sheet).toBeHidden();

    // No notification for either (T71 skips cancelled jobs).
    const ids = (await newPreviews()).map((j) => j.id);
    const notified = await navette.app.evaluate(() =>
      ((globalThis as { __navetteNotifications?: { recorded: Array<{ jobId: string }> } }).__navetteNotifications?.recorded ?? []).map((n) => n.jobId),
    );
    expect(notified.filter((id) => ids.includes(id))).toEqual([]);
  } finally {
    await demoSync(undefined);
  }
});

test('nothing to push: the empty preview says so and Push stays disabled; run anyway, it ends as a neutral outcome (T93)', async ({ page }) => {
  await ensureRuntime(page, 'running');
  await toolbar(page, 'Push').click();
  const sheet = page.getByRole('dialog', { name: `Push ${SITE}` });
  await sheet.getByRole('button', { name: /^Staging/ }).click();
  // Files only, in a folder where the demo site has no change.
  const db = sheet.getByRole('checkbox', { name: 'Database' });
  await db.click();
  await expect(db).toHaveAttribute('aria-checked', 'false');
  await sheet.getByRole('radio', { name: 'Custom paths…' }).check();
  await sheet.getByPlaceholder(/my-theme/).fill('wp-content/mu-plugins');
  await sheet.getByRole('button', { name: 'Preview Push' }).click();

  await expect(sheet.getByText('Nothing to push: staging already matches for wp-content/mu-plugins', { exact: true })).toBeVisible();
  await expect(sheet.getByText('Not included', { exact: true })).toBeVisible();
  // Core's own warning line is not repeated under the sentence.
  await expect(sheet.getByText('Nothing to push: staging already matches', { exact: true })).toHaveCount(0);
  const push = sheet.getByRole('button', { name: 'Push to Staging' });
  await expect(push).toBeDisabled();
  await expect(sheet.locator('span[title="Nothing to push: staging already matches"]')).toContainText('Push to Staging');
  await sheet.getByRole('button', { name: 'Close' }).first().click();
  await expect(sheet).toBeHidden();

  // The same plan run anyway (core refuses it before anything): Activity shows it neutral, not as a failure.
  const sites = await bridge<Array<{ id: string; name: string; environments: Array<{ id: string; name: string }> }>>(page, 'sites.list', []);
  const site = sites.find((s) => s.name === SITE)!;
  const envId = site.environments.find((e) => e.name === 'staging')!.id;
  const plan = await bridge<{ id: string; planEmpty?: boolean }>(page, 'sync.plan', [{ siteId: site.id, envId, direction: 'push', files: { paths: ['wp-content/mu-plugins'] } }]);
  expect(plan.planEmpty).toBe(true);
  await bridge(page, 'sync.execute', [plan.id]);
  await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
  const activity = page.getByRole('region', { name: 'Activity' });
  await activity.getByRole('button', { name: /^Push Local → staging/ }).first().click();
  await expect(activity.getByRole('status').filter({ hasText: 'Nothing to push: staging already matches' })).toBeVisible();
  await expect(activity.getByText(/^Nothing changed/)).toBeVisible();
  await expect(activity.getByRole('alert')).toHaveCount(0);
  await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
  await expect(activity).toBeHidden();
});

test('activity drawer lists jobs with their log', async ({ page }) => {
  await ensureRuntime(page, 'running');
  await toolbar(page, 'Restart (⌥⌘R)').click();
  await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
  const activity = page.getByRole('region', { name: 'Activity' });
  await expect(activity).toBeVisible();
  await expect(activity.getByRole('radio', { name: 'All' })).toBeChecked();
  await expect(activity.getByRole('button', { name: /Restart.*Atelier Nord/ }).first()).toBeVisible();
  await expect(activity.getByRole('button', { name: 'Copy Log' })).toBeVisible();
  await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
  await expect(activity).toBeHidden();
});

test('import wizard lists the synthetic Local sites and imports them', async ({ page }) => {
  await sidebar(page).getByRole('button', { name: 'Import from Local' }).click();
  const sheet = page.getByRole('dialog', { name: 'Import from Local' });
  const harbor = sheet.getByRole('row', { name: /^Harbor Bakery / });
  await expect(harbor).toBeVisible();
  await expect(harbor.getByRole('cell', { name: /harborbakery/ })).toBeVisible(); // install from Local's logs
  await expect(sheet.getByRole('row', { name: /^Studio Lumen / })).toBeVisible();

  await sheet.getByRole('button', { name: 'Import 2 Sites' }).click();
  await expect(sheet.getByText('Imported 2 sites')).toBeVisible();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
  await expect(sidebar(page).getByRole('button', { name: /^Harbor Bakery/ })).toBeVisible();
  await expect(sidebar(page).getByRole('button', { name: /^Studio Lumen/ })).toBeVisible();
});

test('settings: tabs, appearance and the scratch data folder', async ({ page, navette }) => {
  await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
  const sheet = page.getByRole('dialog', { name: 'Settings' });
  await expect(sheet.getByText(navette.scratch.dataDir)).toBeVisible();

  await sheet.getByRole('radio', { name: 'Dark', exact: true }).click();
  await expect(sheet.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();
  await sheet.getByRole('radio', { name: 'Auto', exact: true }).click();
  await expect(sheet.getByRole('radio', { name: 'Auto', exact: true })).toBeChecked();

  for (const tab of ['Runtime', 'Hosting', 'General']) {
    await sheet.getByRole('button', { name: tab, exact: true }).click();
    if (tab !== 'Runtime') continue;
    // T94: Node and npm from the host command PATH. A background launch never asks the login shell (fallback), Read Again neither.
    const nodeRow = sheet.locator('[data-host-tools="ready"]');
    await expect(nodeRow).toHaveAttribute('data-host-tools-source', 'fallback');
    await expect(nodeRow.locator('[data-host-tools-note]')).toContainText('not read in a background launch');
    await nodeRow.getByRole('button', { name: 'Read Again' }).click();
    await expect(nodeRow).toHaveAttribute('data-host-tools-source', 'fallback');
    await expect(nodeRow.getByRole('button', { name: 'Read Again' })).toBeEnabled();
  }
  await expect(sheet.getByRole('radio', { name: 'Auto', exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
});

test('settings › connections: Navette SSH key status and the per-environment identity toggle', async ({ page }) => {
  await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  // Hosting points to the Connections tab (never click "Choose Public Key…": it opens a native dialog).
  await settings.getByRole('button', { name: 'Hosting', exact: true }).click();
  await settings.getByRole('button', { name: 'Connections', exact: true }).last().click();
  await expect(settings.getByText('Navette SSH Key')).toBeVisible();
  await expect(settings.getByText('Ready', { exact: true })).toBeVisible();
  await expect(settings.getByText('~/.navette/ssh/wpengine.pub')).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Choose Public Key…' })).toBeVisible();
  await settings.getByRole('button', { name: 'Done' }).click();
  await expect(settings).toBeHidden();

  // Staging (WP Engine): Navette's key by default; the toggle is saved on the environment.
  const editStaging = async () => {
    await main(page).getByRole('button', { name: 'Edit environment' }).nth(1).click();
    return page.getByRole('dialog', { name: 'Edit environment' });
  };
  let sheet = await editStaging();
  const toggle = sheet.getByRole('switch', { name: 'Use my ~/.ssh/config instead' });
  await expect(toggle).not.toBeChecked();
  await expect(sheet.getByText(/Connects with Navette’s own key/)).toBeVisible();
  await toggle.click();
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toBeHidden();

  sheet = await editStaging();
  await expect(sheet.getByRole('switch', { name: 'Use my ~/.ssh/config instead' })).toBeChecked();
  await expect(sheet.getByText(/Connects like ssh in Terminal/)).toBeVisible();
  // Back to Navette's key (leave the shared app state as found).
  await sheet.getByRole('switch', { name: 'Use my ~/.ssh/config instead' }).click();
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toBeHidden();
});

test('SFTP environment: added with a Keychain password, connection tested, a changed host key trusted (demo)', async ({ page, navette }) => {
  await main(page).getByRole('button', { name: 'Add Environment' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Add environment' });
  await expect(sheet.getByRole('radio', { name: 'Development' })).toBeChecked();
  await sheet.getByRole('radio', { name: 'SFTP only' }).click();
  await sheet.getByRole('textbox', { name: 'Host name' }).fill('files.ateliernord.example');
  await sheet.getByRole('textbox', { name: 'User' }).fill('ateliernord');
  await sheet.getByRole('textbox', { name: 'WordPress root' }).fill('/var/www/ateliernord');
  // Plain http is refused until allowed (unprotected environments only).
  await sheet.getByRole('textbox', { name: 'Public URL' }).fill('http://dev.ateliernord.example');
  await expect(sheet.getByText('Use an https:// public URL, or allow insecure HTTP for this environment.')).toBeVisible();
  await expect(sheet.getByRole('checkbox', { name: /Allow insecure HTTP/ })).toBeVisible();
  await sheet.getByRole('textbox', { name: 'Public URL' }).fill('https://dev.ateliernord.example');
  await expect(sheet.getByRole('checkbox', { name: /Allow insecure HTTP/ })).toHaveCount(0);
  await sheet.getByRole('radio', { name: 'Keychain' }).click();
  await sheet.getByLabel('Password', { exact: true }).fill('demo-only-password');

  const testButton = sheet.getByRole('button', { name: 'Test Connection' });
  await testButton.click();
  const ok = sheet.locator('[data-sftp-test="ok"]');
  await expect(ok).toContainText('Host key trusted on this first connection');
  await expect(ok).toContainText('/var/www/ateliernord looks like WordPress');
  const firstKey = await ok.locator('[data-sftp-fingerprint]').textContent();

  // The server presents another key (demo switch, read by main on each connection).
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_SFTP = 'hostkey-changed';
  });
  try {
    await testButton.click();
    const warning = sheet.locator('[data-sftp-hostkey="changed"]');
    await expect(warning).toContainText('The server’s identity changed');
    await expect(warning.locator('[data-fingerprint="expected"]')).toHaveText(firstKey ?? '');
    const newKey = (await warning.locator('[data-fingerprint="actual"]').textContent()) ?? '';
    expect(newKey).toMatch(/^SHA256:/);
    expect(newKey).not.toBe(firstKey);
    await warning.getByRole('button', { name: 'Trust the New Key…' }).click();
    await warning.getByRole('button', { name: 'Trust New Key' }).click();
    await expect(ok.locator('[data-sftp-fingerprint="new"]')).toHaveText(newKey);
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_SFTP;
    });
  }

  // A good test of a form not saved yet says so, with its button at hand (T100).
  const unsaved = ok.locator('[data-env-unsaved]');
  await expect(unsaved).toContainText('Not saved yet');
  await unsaved.getByRole('button', { name: 'Add Environment' }).click();
  await expect(sheet).toBeHidden();
  await expect(main(page).getByText('files.ateliernord.example')).toBeVisible();

  // Leave the shared app state as found.
  await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
  const edit = page.getByRole('dialog', { name: 'Edit environment' });
  await expect(edit.getByLabel('Password', { exact: true })).toHaveAttribute('placeholder', 'Saved in Keychain');
  await edit.getByRole('button', { name: 'Remove Environment' }).click();
  await edit.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(main(page).getByText('files.ateliernord.example')).toHaveCount(0);
});

test('FTP environment: FTPS by default, connection tested, an untrusted certificate trusted, plain FTP opted in, confirmed on a protected environment (demo, T121)', async ({ page, navette }) => {
  await openSite(page);
  await main(page).getByRole('button', { name: 'Add Environment' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Add environment' });
  // Scoped to the sheet's own primary button: a test result's "Not saved yet" also offers "Add Environment".
  const footer = sheet.locator('[data-sheet-footer]');
  await expect(sheet.getByRole('radio', { name: 'Development' })).toBeChecked();
  await sheet.getByRole('radio', { name: 'FTP', exact: true }).click();
  await expect(sheet.getByRole('radio', { name: 'FTPS (TLS)' })).toBeChecked();
  await expect(sheet.getByRole('textbox', { name: 'Port' })).toHaveAttribute('placeholder', '21');
  await sheet.getByRole('textbox', { name: 'Host name' }).fill('ftp.ateliernord.example');
  await sheet.getByRole('textbox', { name: 'User' }).fill('ateliernord');
  await sheet.getByRole('textbox', { name: 'WordPress root' }).fill('/public_html');
  await sheet.getByRole('textbox', { name: 'Public URL' }).fill('https://dev.ateliernord.example');
  await sheet.getByRole('radio', { name: 'Keychain' }).click();
  await sheet.getByLabel('Password', { exact: true }).fill('demo-only-password');

  // Implicit FTPS suggests 990 (the port field was left untouched).
  await sheet.getByRole('radio', { name: 'FTPS implicit' }).click();
  await expect(sheet.getByRole('textbox', { name: 'Port' })).toHaveAttribute('placeholder', '990');
  await sheet.getByRole('radio', { name: 'FTPS (TLS)' }).click();

  const testButton = sheet.getByRole('button', { name: 'Test Connection' });
  await testButton.click();
  const ok = sheet.locator('[data-ftp-test="ok"]');
  await expect(ok.locator('[data-ftp-tls="ca"]')).toContainText('the certificate is valid for this host');
  await expect(ok).toContainText('/public_html looks like WordPress');

  // The server presents a self-signed certificate (demo switch, read by main on each connection).
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_FTP = 'self-signed';
  });
  try {
    await testButton.click();
    const card = sheet.locator('[data-ftp-cert="untrusted"]');
    await expect(card).toContainText('This server’s certificate isn’t trusted');
    await expect(card).toContainText('self-signed');
    const fingerprint = (await card.locator('[data-fingerprint="actual"]').textContent()) ?? '';
    expect(fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    await card.getByRole('button', { name: 'Trust This Certificate…' }).click();
    await card.getByRole('button', { name: 'Trust Certificate', exact: true }).click();
    await expect(ok.locator('[data-ftp-fingerprint="pinned"]')).toHaveText(fingerprint);
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_FTP;
    });
  }

  // Plain FTP: an explicit opt-in with its warning.
  await sheet.getByRole('radio', { name: 'Plain FTP — not encrypted' }).click();
  const optIn = sheet.getByRole('checkbox', { name: /Allow plain FTP for this environment/ });
  await expect(sheet.locator('[data-ftp-plain="opt-in"]')).toContainText('The password and every file travel unencrypted');
  await expect(footer.getByRole('button', { name: 'Add Environment' })).toBeDisabled();
  await optIn.click();
  await expect(footer.getByRole('button', { name: 'Add Environment' })).toBeEnabled();
  // T121: Protection turned on over plain FTP asks first; Cancel leaves Protection off.
  const protection = sheet.getByRole('switch').last();
  const ask = sheet.getByRole('alertdialog', { name: 'Use plain FTP for this protected environment?' });
  await protection.click();
  await expect(ask).toContainText('The password and every file travel unencrypted. Anyone on the network path can read them.');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toBeHidden();
  await expect(protection).not.toBeChecked();
  await expect(optIn).toBeChecked();
  // Use Plain FTP: protected, plain FTP opted in, nothing left to fix.
  await protection.click();
  await ask.getByRole('button', { name: 'Use Plain FTP' }).click();
  await expect(ask).toBeHidden();
  await expect(protection).toBeChecked();
  await expect(optIn).toBeChecked();
  await expect(sheet.locator('[data-ftp-plain-protected]')).toBeVisible();
  await expect(footer.getByRole('button', { name: 'Add Environment' })).toBeEnabled();
  // Switching away from plain FTP clears the opt-in; choosing it again on the protected environment asks again, and
  // Escape answers Cancel (back to FTPS). The FTPS hint no longer says plain FTP is unavailable.
  await sheet.getByRole('radio', { name: 'FTPS (TLS)' }).click();
  await expect(sheet.getByText(/Plain FTP is unavailable/)).toHaveCount(0);
  await sheet.getByRole('radio', { name: 'Plain FTP — not encrypted' }).click();
  await expect(ask).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(ask).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('radio', { name: 'FTPS (TLS)' })).toBeChecked();
  // Main: a protected plain-FTP test runs once opted in and confirmed for this server (core's warning on the result,
  // T127: plainFtpConfirmed); never without the opt-in, nor without the confirmation.
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const draft = { host: 'ftp.ateliernord.example', user: 'ateliernord', root: '/public_html', publicUrl: 'https://dev.ateliernord.example', security: 'plain', allowInsecureFtp: true, protected: true, secret: { kind: 'keychain' } };
  await expect(bridge(page, 'environments.testFtp', [siteId, draft, { password: 'demo-only-password', plainFtpConfirmed: true }])).resolves.toMatchObject({
    securityWarnings: [{ code: 'PLAIN_FTP' }],
  });
  await expect(bridge(page, 'environments.testFtp', [siteId, draft, { password: 'demo-only-password' }])).rejects.toThrow(/Confirm plain FTP for this protected environment first/);
  const { allowInsecureFtp: _optIn, ...withoutOptIn } = draft;
  await expect(bridge(page, 'environments.testFtp', [siteId, withoutOptIn, { password: 'demo-only-password' }])).rejects.toThrow(/confirm it below, or choose FTPS/);
  await protection.click(); // FTPS: no question
  await expect(protection).not.toBeChecked();

  await footer.getByRole('button', { name: 'Add Environment' }).click();
  await expect(sheet).toBeHidden();
  await expect(main(page).getByText('ftp.ateliernord.example')).toBeVisible();
  await expect(main(page).getByText('FTPS', { exact: true })).toBeVisible();

  // Leave the shared app state as found.
  await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
  const edit = page.getByRole('dialog', { name: 'Edit environment' });
  await expect(edit.getByRole('radio', { name: 'FTPS (TLS)' })).toBeChecked();
  await expect(edit.getByLabel('Password', { exact: true })).toHaveAttribute('placeholder', 'Saved in Keychain');
  await edit.getByRole('button', { name: 'Remove Environment' }).click();
  await edit.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(main(page).getByText('ftp.ateliernord.example')).toHaveCount(0);
});

/** T127: Atelier Nord's protected plain-FTP environment (an old host that only speaks plain FTP), added through main. */
const LEGACY_FTP = {
  type: 'ftp',
  host: 'ftp.legacy.ateliernord.example',
  user: 'ateliernord',
  root: '/public_html',
  security: 'plain',
  allowInsecureFtp: true,
  secretRef: 'op://Private/Atelier Nord FTP/password',
  publicUrl: 'https://legacy.ateliernord.example',
};

/** Adds it (confirmed for its server, as the sheet's "Use Plain FTP" does); resolves with the site and environment ids. */
async function addLegacyFtp(page: Page): Promise<{ siteId: string; envId: string }> {
  const sites = await bridge<Array<{ id: string; name: string }>>(page, 'sites.list', []);
  const siteId = sites.find((s) => s.name === SITE)!.id;
  const env = { name: 'legacy', protected: true, url: 'https://legacy.ateliernord.example', host: LEGACY_FTP };
  // Main: never without the confirmation (T127).
  await expect(bridge(page, 'sites.update', [siteId, { addEnvironments: [env] }])).rejects.toThrow(/Confirm plain FTP for this protected environment first/);
  const site = await bridge<{ environments: Array<{ id: string; name: string }> }>(page, 'sites.update', [siteId, { addEnvironments: [env], plainFtpConfirmed: true }]);
  return { siteId, envId: site.environments.find((e) => e.name === 'legacy')!.id };
}

test('Edit Environment: a protected plain-FTP opt-in asks again for another host, user or port, before Test Connection and Save (demo, T127)', async ({ page }) => {
  await openSite(page);
  const { siteId, envId } = await addLegacyFtp(page);
  try {
    await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
    const edit = page.getByRole('dialog', { name: 'Edit environment' });
    await expect(edit.getByText('Edit Legacy', { exact: true })).toBeVisible();
    const ask = edit.getByRole('alertdialog', { name: 'Use plain FTP for this protected environment?' });
    const testButton = edit.getByRole('button', { name: 'Test Connection' });
    const ok = edit.locator('[data-ftp-test="ok"]');
    // The saved server: tested without a question.
    await testButton.click();
    await expect(ok).toBeVisible();
    await expect(ask).toBeHidden();
    // Another host: Test Connection asks first; Cancel tests nothing and leaves the form as it was.
    await edit.getByRole('textbox', { name: 'Host name' }).fill('ftp.new.ateliernord.example');
    await testButton.click();
    await expect(ask).toContainText('The password and every file travel unencrypted. Anyone on the network path can read them.');
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toBeHidden();
    await expect(ok).toHaveCount(0);
    await expect(edit.getByRole('checkbox', { name: /Allow plain FTP for this environment/ })).toBeChecked();
    await expect(edit.getByRole('textbox', { name: 'Host name' })).toHaveValue('ftp.new.ateliernord.example');
    // Use Plain FTP: the test runs, for this server; testing it again does not ask.
    await testButton.click();
    await ask.getByRole('button', { name: 'Use Plain FTP' }).click();
    await expect(ask).toBeHidden();
    await expect(ok).toBeVisible();
    await testButton.click();
    await expect(ok).toBeVisible();
    await expect(ask).toBeHidden();
    // Another port: Save asks again; Use Plain FTP saves it.
    await edit.getByRole('textbox', { name: 'Port' }).fill('2121');
    await edit.locator('[data-sheet-footer]').getByRole('button', { name: 'Save' }).click();
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Use Plain FTP' }).click();
    await expect(edit).toBeHidden();
    const saved = await bridge<{ environments: Array<{ id: string; host: { host: string; port?: number; security?: string; allowInsecureFtp?: boolean } }> }>(page, 'sites.get', [siteId]);
    expect(saved.environments.find((e) => e.id === envId)!.host).toMatchObject({ host: 'ftp.new.ateliernord.example', port: 2121, security: 'plain', allowInsecureFtp: true });
    // The saved server again: an edit that keeps it saves without a question; another user asks again.
    await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
    await edit.getByRole('textbox', { name: 'WordPress root' }).fill('/www');
    await edit.getByRole('textbox', { name: 'User' }).fill('legacy');
    await edit.locator('[data-sheet-footer]').getByRole('button', { name: 'Save' }).click();
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toBeHidden();
    await edit.getByRole('textbox', { name: 'User' }).fill('ateliernord');
    await edit.locator('[data-sheet-footer]').getByRole('button', { name: 'Save' }).click();
    await expect(edit).toBeHidden();
    const kept = await bridge<{ environments: Array<{ id: string; host: { user: string; root: string } }> }>(page, 'sites.get', [siteId]);
    expect(kept.environments.find((e) => e.id === envId)!.host).toMatchObject({ user: 'ateliernord', root: '/www' });
    // T129: "Use Plain FTP" answered while User is empty does not carry to another server: Save asks again; back on
    // the saved server, it saves without a question.
    await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
    const optIn = edit.getByRole('checkbox', { name: /Allow plain FTP for this environment/ });
    await edit.getByRole('textbox', { name: 'User' }).fill('');
    await optIn.click();
    await expect(optIn).not.toBeChecked();
    await optIn.click();
    await ask.getByRole('button', { name: 'Use Plain FTP' }).click();
    await expect(ask).toBeHidden();
    await expect(optIn).toBeChecked();
    await edit.getByRole('textbox', { name: 'User' }).fill('legacy');
    await edit.locator('[data-sheet-footer]').getByRole('button', { name: 'Save' }).click();
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toBeHidden();
    await edit.getByRole('textbox', { name: 'User' }).fill('ateliernord');
    await edit.locator('[data-sheet-footer]').getByRole('button', { name: 'Save' }).click();
    await expect(edit).toBeHidden();
    expect((await bridge<{ environments: Array<{ id: string; host: { user: string } }> }>(page, 'sites.get', [siteId])).environments.find((e) => e.id === envId)!.host).toMatchObject({ user: 'ateliernord' });
  } finally {
    await bridge(page, 'sites.update', [siteId, { removeEnvironments: [envId] }]);
  }
});

test('plain FTP: the red FTP (not encrypted) line also on a preview that finds nothing to do (demo, T127)', async ({ page }) => {
  await openSite(page);
  await ensureRuntime(page, 'running');
  const { siteId, envId } = await addLegacyFtp(page);
  try {
    await toolbar(page, 'Push').click();
    const sheet = page.getByRole('dialog', { name: `Push ${SITE}` });
    await sheet.getByRole('button', { name: /^Legacy/ }).click();
    // Files only, in a folder where the demo site has no change (as T93's empty preview).
    const db = sheet.getByRole('checkbox', { name: 'Database' });
    await db.click();
    await expect(db).toHaveAttribute('aria-checked', 'false');
    await sheet.getByRole('radio', { name: 'Custom paths…' }).check();
    await sheet.getByPlaceholder(/my-theme/).fill('wp-content/mu-plugins');
    await sheet.getByRole('button', { name: 'Preview Push' }).click();
    const empty = sheet.locator('[data-plan-empty="push"]');
    await expect(empty.getByText('Nothing to push: legacy already matches for wp-content/mu-plugins', { exact: true })).toBeVisible();
    await expect(empty.locator('[data-plain-ftp]')).toHaveText('FTP (not encrypted) The password and every file travel unencrypted. Anyone on the network path can read them.');
    await expect(sheet.locator('[data-plain-ftp]')).toHaveCount(1);
    await sheet.getByRole('button', { name: 'Close' }).first().click();
    await expect(sheet).toBeHidden();
  } finally {
    await bridge(page, 'sites.update', [siteId, { removeEnvironments: [envId] }]);
  }
});

test('Edit Environment: trusting a certificate keeps the sheet and its edits; unsaved edits are never closed silently (demo, T100)', async ({ page, navette }) => {
  await openSite(page);
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const storedHost = async () => {
    const sites = await bridge<Array<{ id: string; environments: Array<{ host: { type: string; host?: string; port?: number; root?: string } }> }>>(page, 'sites.list', []);
    return sites.find((s) => s.id === siteId)?.environments.find((e) => e.host.host === 'files.ateliernord.example')?.host;
  };
  const addButton = () => main(page).getByRole('button', { name: 'Add Environment' }).first();
  const add = page.getByRole('dialog', { name: 'Add environment' });
  const prompt = page.getByRole('alertdialog', { name: 'Discard changes?' });

  // Nothing typed yet: Escape closes without asking.
  await addButton().click();
  await expect(add).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(add).toBeHidden();

  // An SFTP environment on port 22, its root the account's home (how the edits of T100 started).
  await addButton().click();
  await add.getByRole('radio', { name: 'SFTP only' }).click();
  await add.getByRole('textbox', { name: 'Host name' }).fill('files.ateliernord.example');
  await add.getByRole('textbox', { name: 'Port' }).fill('22');
  await add.getByRole('textbox', { name: 'User' }).fill('ateliernord');
  await add.getByRole('textbox', { name: 'WordPress root' }).fill('/');
  await add.getByRole('textbox', { name: 'Public URL' }).fill('https://dev.ateliernord.example');
  await add.getByRole('radio', { name: 'Keychain' }).click();
  await add.getByLabel('Password', { exact: true }).fill('demo-only-password');
  await add.getByRole('button', { name: 'Add Environment' }).click();
  await expect(add).toBeHidden();
  expect(await storedHost()).toMatchObject({ type: 'sftp', port: 22, root: '/' });

  const edit = page.getByRole('dialog', { name: 'Edit environment' });
  await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
  // FTP: the port at SFTP's default follows the new type's (a custom one would stay).
  await edit.getByRole('radio', { name: 'FTP', exact: true }).click();
  await expect(edit.getByRole('textbox', { name: 'Port' })).toHaveValue('21');
  await edit.getByLabel('Password', { exact: true }).fill('demo-only-password');

  // A self-signed certificate, trusted: the sheet stays open with every edit, and tests again.
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_FTP = 'self-signed';
  });
  const ok = edit.locator('[data-ftp-test="ok"]');
  try {
    await edit.getByRole('button', { name: 'Test Connection' }).click();
    const card = edit.locator('[data-ftp-cert="untrusted"]');
    await card.getByRole('button', { name: 'Trust This Certificate…' }).click();
    await card.getByRole('button', { name: 'Trust Certificate', exact: true }).click();
    await expect(ok.locator('[data-ftp-fingerprint="pinned"]')).toBeVisible();
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_FTP;
    });
  }
  await expect(edit).toBeVisible();
  await expect(edit.getByRole('radio', { name: 'FTP', exact: true })).toBeChecked();
  await expect(edit.getByRole('textbox', { name: 'Port' })).toHaveValue('21');
  await expect(ok.locator('[data-env-unsaved]')).toContainText('Not saved yet');
  await expect(ok.locator('[data-env-unsaved]').getByRole('button', { name: 'Save', exact: true })).toBeEnabled();

  // "/" isn't WordPress; the folder below it that is: Use This Folder sets the root and tests again.
  const suggestion = ok.locator('[data-suggested-root="/public_html"]');
  await expect(suggestion).toContainText('WordPress found in /public_html');
  await suggestion.getByRole('button', { name: 'Use This Folder' }).click();
  await expect(edit.getByRole('textbox', { name: 'WordPress root' })).toHaveValue('/public_html');
  await expect(ok).toContainText('/public_html looks like WordPress');
  await expect(ok.locator('[data-env-unsaved]')).toContainText('Not saved yet');

  // Settings… (menu) doesn't replace a form with unsaved edits.
  await navette.app.evaluate(({ Menu }) => {
    type Item = { label: string; click: () => void; submenu?: { items: Item[] } | null };
    const find = (items: Item[]): Item | undefined => items.map((i) => (i.label === 'Settings…' ? i : find(i.submenu?.items ?? []))).find(Boolean);
    find((Menu.getApplicationMenu()?.items ?? []) as unknown as Item[])?.click();
  });
  await page.waitForTimeout(300);
  await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);
  await expect(edit).toBeVisible();

  // Escape asks; Keep Editing is the default button (Return), and Escape on the question keeps editing too.
  await page.keyboard.press('Escape');
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText('Your changes to Development aren’t saved.');
  await expect(prompt.getByRole('button', { name: 'Keep Editing' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(prompt).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(prompt).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(prompt).toBeHidden();
  await expect(edit).toBeVisible();
  await expect(edit.getByRole('textbox', { name: 'WordPress root' })).toHaveValue('/public_html');
  await expect(edit.getByRole('radio', { name: 'FTP', exact: true })).toBeChecked();

  // A transfer connection with another certificate: plain words, and nothing to trust.
  await edit.getByRole('textbox', { name: 'Host name' }).fill('intercepted.ateliernord.example');
  await edit.getByRole('button', { name: 'Test Connection' }).click();
  const failed = edit.locator('[data-ftp-test="error"]');
  await expect(failed).toContainText('The transfer connection presented a different certificate');
  await expect(failed).toContainText('never trusts it automatically');
  await expect(edit.getByRole('button', { name: /^Trust/ })).toHaveCount(0);
  await edit.getByRole('textbox', { name: 'Host name' }).fill('files.ateliernord.example');

  // The close button asks too; a click outside does nothing (T124); Discard closes, and nothing was saved.
  await edit.getByRole('button', { name: 'Close' }).click();
  await expect(prompt).toBeVisible();
  await prompt.getByRole('button', { name: 'Keep Editing' }).click();
  await page.mouse.click(8, 400);
  await page.waitForTimeout(200);
  await expect(prompt).toBeHidden();
  await expect(edit).toBeVisible();
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(prompt).toBeVisible();
  await prompt.getByRole('button', { name: 'Discard' }).click();
  await expect(edit).toBeHidden();
  expect(await storedHost()).toMatchObject({ type: 'sftp', port: 22, root: '/' });

  // Leave the shared app state as found (an untouched sheet closes without asking).
  await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
  await edit.getByRole('button', { name: 'Remove Environment' }).click();
  await edit.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(edit).toBeHidden();
  expect(await storedHost()).toBeUndefined();
});

test('1Password: several accounts signed in, “Use studio” writes ?account= into the reference and tests again; a padded value is flagged (demo, T105)', async ({ page, navette }) => {
  await main(page).getByRole('button', { name: 'Add Environment' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Add environment' });
  await sheet.getByRole('radio', { name: 'SFTP only' }).click();
  await sheet.getByRole('textbox', { name: 'Host name' }).fill('files.ateliernord.example');
  await sheet.getByRole('textbox', { name: 'User' }).fill('ateliernord');
  await sheet.getByRole('textbox', { name: 'WordPress root' }).fill('/var/www/ateliernord');
  await sheet.getByRole('textbox', { name: 'Public URL' }).fill('https://dev.ateliernord.example');
  await sheet.getByRole('radio', { name: '1Password' }).click();
  const ref = sheet.getByRole('textbox', { name: 'Password reference' });
  const testButton = sheet.getByRole('button', { name: 'Test Connection' });

  // The field takes ?account= (core's rule): a malformed account is caught before any test.
  await ref.fill('op://Private/Atelier Nord SFTP/password?account=my team');
  await expect(sheet.locator('[data-env-problem]')).toContainText('After ?account=, give the 1Password account’s shorthand or sign-in address');
  await expect(testButton).toBeDisabled();
  await ref.fill('op://Private/Atelier Nord SFTP/password');

  // Two 1Password accounts signed in (demo switch, read by main on each call): one button per account.
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_OP = 'accounts';
  });
  const ok = sheet.locator('[data-sftp-test="ok"]');
  try {
    await testButton.click();
    const choice = sheet.locator('[data-sftp-test="op-account"]');
    await expect(choice).toContainText('Several 1Password accounts are signed in');
    await expect(choice.getByRole('button', { name: 'Use my.1password.com' })).toBeVisible();
    await choice.getByRole('button', { name: 'Use studio' }).click();
    // The reference names the account, and the test ran again with it.
    await expect(ref).toHaveValue('op://Private/Atelier Nord SFTP/password?account=studio');
    await expect(ok.locator('[data-secret-source="1password"]')).toHaveText('Password from 1Password (account studio).');
    await expect(ok.locator('[data-secret-warning]')).toHaveCount(0);
    await expect(choice).toHaveCount(0);
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_OP;
    });
  }

  // A 1Password value with spaces around it: the refused login says so (never the value).
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_OP = 'padded';
  });
  try {
    await testButton.click();
    const failed = sheet.locator('[data-sftp-test="error"]');
    await expect(failed).toContainText('The server refused the login');
    await expect(failed.locator('[data-secret-source="1password"]')).toHaveText('Password from 1Password (account studio).');
    await expect(failed.locator('[data-secret-warning="surrounding-whitespace"]')).toHaveText('The password starts or ends with a space: check the 1Password field.');
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_OP;
    });
  }

  // Nothing is saved: Cancel asks, Discard closes.
  await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Discard' }).click();
  await expect(sheet).toBeHidden();
  await expect(main(page).getByText('files.ateliernord.example')).toHaveCount(0);
});

test('sync preview: a www alias offers “Use https://www.…” (Public URL and Site URL saved, planned again); another site leads to Edit Environment (demo, T107)', async ({ page, navette }) => {
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const HOST = 'web.ateliernord-dev.example';
  type StoredEnv = { id: string; url?: string; host: { host?: string; publicUrl?: string } };
  const storedEnv = async () => {
    const sites = await bridge<Array<{ id: string; environments: StoredEnv[] }>>(page, 'sites.list', []);
    return sites.find((s) => s.id === siteId)?.environments.find((e) => e.host.host === HOST);
  };
  // An SFTP development whose Site URL and public URL are the address without www.
  const bare = 'https://ateliernord-dev.example';
  const www = 'https://www.ateliernord-dev.example';
  const host = { type: 'sftp', host: HOST, user: 'ateliernord', root: '/var/www/ateliernord', secretRef: 'op://Private/Atelier Nord SFTP/password', publicUrl: bare };
  await bridge(page, 'sites.update', [siteId, { addEnvironments: [{ name: 'development', url: bare, host }] }]);
  const envId = (await storedEnv())?.id ?? '';
  expect(envId).not.toBe('');
  await ensureRuntime(page, 'running');

  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  const pull = sheet.getByRole('button', { name: 'Pull from Development' });
  const preview = async () => {
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Development/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
  };
  const demoHome = (mode: string | undefined) =>
    navette.app.evaluate((_electron, m) => {
      if (m === undefined) delete process.env.NAVETTE_DEMO_SYNC_HOME;
      else process.env.NAVETTE_DEMO_SYNC_HOME = m;
    }, mode);
  try {
    // The server's WordPress answers at https://www.… (demo switch, read by main on each preview): the same site.
    await demoHome('www');
    await preview();
    const alias = sheet.locator('[data-public-url="www-alias"]');
    await expect(alias).toContainText(`This site answers at ${www}`);
    await expect(alias).toContainText(`Same site as its Public URL ${bare} (without www).`);
    await expect(sheet.getByText(/^Configured URL/)).toHaveCount(0); // core's note, said by the row
    await expect(pull).toBeEnabled();
    await alias.getByRole('button', { name: `Use ${www}` }).click();
    // Saved on the environment (Public URL and Site URL), then planned again: the new preview has no row.
    await expect.poll(async () => [(await storedEnv())?.host.publicUrl, (await storedEnv())?.url]).toEqual([www, www]);
    await expect(pull).toBeEnabled(); // a ready plan again (Pull waits while saving and planning)
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    await expect(alias).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Close' }).first().click();
    await expect(sheet).toBeHidden();

    // The root holds another site's WordPress: blocked (database step), both URLs, Edit Environment and no one-click.
    await demoHome('other-site');
    await preview();
    const mismatch = sheet.locator('[data-public-url="mismatch"]');
    await expect(mismatch).toContainText('Cannot run: the WordPress in this folder answers at another address');
    await expect(mismatch.locator('[data-url="public"]')).toContainText(www);
    await expect(mismatch.locator('[data-url="detected"]')).toContainText('https://staging.ateliernord-dev.example');
    await expect(mismatch).toContainText('Check the server folder, then edit the environment');
    await expect(mismatch.getByRole('button', { name: /^Use / })).toHaveCount(0);
    await expect(pull).toBeDisabled();
    await mismatch.getByRole('button', { name: 'Edit Environment' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit environment' });
    await expect(edit.getByRole('textbox', { name: 'Public URL' })).toHaveValue(www);
    await expect(sheet).toBeHidden();
  } finally {
    await demoHome(undefined);
  }

  // Leave the shared app state as found (the untouched Edit sheet closes without asking).
  await resetUi(page);
  await bridge(page, 'sites.update', [siteId, { removeEnvironments: [envId] }]);
  expect(await storedEnv()).toBeUndefined();
});

test('sync preview: names this Mac would merge refuse it, each group in full in monospace, nothing changed (demo, T81, T123)', async ({ page, navette }) => {
  await ensureRuntime(page, 'running');
  const scenario = (mode: string | undefined) =>
    navette.app.evaluate((_electron, m) => {
      if (m === undefined) delete process.env.NAVETTE_DEMO_SYNC;
      else process.env.NAVETTE_DEMO_SYNC = m;
    }, mode);
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  try {
    // The staging server has names that differ only by case or accent (demo switch, read by main on each preview).
    await scenario('name-collision');
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Staging/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    const problem = sheet.getByRole('alert').filter({ hasText: 'Some names would overwrite each other on this Mac' });
    await expect(problem).toBeVisible();
    // The cause in one sentence; nothing on the server changes.
    await expect(problem).toContainText(
      'These names differ only by upper/lower case or accents, and this Mac’s disk stores each set as one file. Nothing was changed. Keep the newest of each, or skip their folder for this site: either way, nothing on the server changes.',
    );
    // Each group on its line (its folder, then the names, never cut), in monospace; core's longer message is not repeated.
    const groups = problem.locator('[data-collision]');
    await expect(groups).toHaveCount(3);
    await expect(groups.nth(0)).toHaveText('wp-content/uploads/2025/03/Logo.png / logo.png');
    await expect(groups.nth(1)).toHaveText('wp-content/uploads/gravity_forms/1-5f2c9a/2025/03/CV.pdf / cv.pdf');
    await expect(groups.nth(2)).toContainText('(same letters, accents encoded differently)');
    await expect(groups.nth(0)).toHaveCSS('font-family', /mono/i);
    await expect(problem.getByText(/set\(s\) of names/)).toHaveCount(0);
    await expect(problem.getByRole('button', { name: 'Keep the Newest of Each' })).toBeEnabled();
    await expect(problem.getByRole('button', { name: 'Skip a Folder…' })).toBeEnabled();
    // Back on the options, nothing to run.
    await expect(sheet.getByRole('button', { name: 'Preview Pull' })).toBeEnabled();
    await expect(sheet.getByRole('button', { name: 'Pull from Staging' })).toHaveCount(0);
  } finally {
    await scenario(undefined);
  }
  // Without the switch, the same preview builds.
  await sheet.getByRole('button', { name: 'Preview Pull' }).click();
  await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
  await expect(sheet.getByRole('alert').filter({ hasText: 'Some names would overwrite each other' })).toHaveCount(0);
  await resetUi(page);
});

test('name collisions: Keep the Newest of Each lists kept and left out, the run reports them; Skip a Folder… and the site’s ignore list (demo, T123)', async ({ page, navette }) => {
  await ensureRuntime(page, 'running');
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const scenario = (mode: string | undefined) =>
    navette.app.evaluate((_electron, m) => {
      if (m === undefined) delete process.env.NAVETTE_DEMO_SYNC;
      else process.env.NAVETTE_DEMO_SYNC = m;
    }, mode);
  const GF = 'wp-content/uploads/gravity_forms/1-5f2c9a/2025/03';
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  const problem = sheet.getByRole('alert').filter({ hasText: 'Some names would overwrite each other on this Mac' });
  const previewStaging = async () => {
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Staging/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    await expect(problem).toBeVisible();
  };
  try {
    await scenario('name-collision');

    // Keep the Newest of Each: the preview lists, per set, the file kept and the ones left out, in full.
    await previewStaging();
    await problem.getByRole('button', { name: 'Keep the Newest of Each' }).click();
    const kept = sheet.locator('[data-kept-collisions]');
    await expect(kept).toBeVisible();
    await expect(kept.locator('[data-collision-group]')).toHaveCount(3);
    await expect(kept.locator('[data-collision-group]').nth(0)).toContainText('wp-content/uploads/2025/03/');
    for (const [i, name] of ['logo.png', 'CV.pdf', 'Lettre-pr\u00e9sentation.pdf'].entries()) {
      await expect(kept.locator('[data-collision-kept]').nth(i)).toHaveAttribute('data-collision-kept', name);
    }
    await expect(kept.locator('[data-collision-left-out]').nth(1)).toHaveText('Left outcv.pdf');
    await expect(kept.locator('[data-collision-left-out="cv.pdf"]')).toHaveCount(1);
    await expect(sheet.locator('[data-keep-newest-note]')).toContainText('Nothing on the server changes.');
    // "Left out …" lines are in that section, not in the warnings.
    await expect(sheet.getByText(/^Left out .+ on this Mac, which is newer$/)).toHaveCount(0);
    // T127: CV.pdf / cv.pdf have the same time: kept by name, never called the newest; core's line stays visible.
    await expect(sheet.locator('[data-keep-newest-note]')).toContainText('The pull keeps the newest of each (same time: the first by name)');
    await expect(sheet.getByText('3 sets · newest of each kept (same time: the first by name)')).toBeVisible();
    await expect(kept.locator('[data-collision-same-time]')).toHaveCount(1);
    await expect(kept.locator('[data-collision-group]').nth(1).locator('[data-collision-same-time]')).toHaveText('Same time on the server: the first by name is kept.');
    await expect(sheet.getByText(`Left out ${GF}/cv.pdf: same name as ${GF}/CV.pdf on this Mac, which has the same time and comes first by name`)).toBeVisible();

    // T127: Skip a Folder… keeps its pick when the sheet re-renders (here: "Skipped for this site" opened and closed).
    const keptActions = sheet.locator('[data-collision-actions]');
    await keptActions.getByRole('button', { name: 'Skip a Folder…' }).click();
    const keptChooser = keptActions.locator('[data-skip-folder-chooser]');
    const gfRadio = keptChooser.getByRole('radio', { name: /^wp-content\/uploads\/gravity_forms\/ / });
    await gfRadio.check();
    const skipped = sheet.locator('[data-ignore-list]').getByRole('button', { name: /^Skipped for this site/ });
    await skipped.click();
    await skipped.click();
    await expect(gfRadio).toBeChecked();
    await expect(keptChooser.getByRole('button', { name: 'Always Skip This Folder for This Site' })).toBeEnabled();
    await keptChooser.getByRole('button', { name: 'Cancel' }).click();
    await expect(keptChooser).toBeHidden();

    // The run: the left-out files in Recent Syncs, each with the file kept instead.
    await sheet.getByRole('button', { name: 'Pull from Staging' }).click();
    await expect(sheet).toBeHidden();
    const leftOut = main(page).locator('[data-recent-syncs] [data-skipped-group="name-collision"]').first();
    await expect(leftOut).toContainText('3 files left out (same name as a kept file on this Mac)', { timeout: 30_000 });
    await leftOut.getByRole('button').first().click();
    await expect(leftOut.locator('[data-skipped-left-out]')).toHaveCount(3);
    await expect(leftOut.locator(`[data-skipped-kept="${GF}/CV.pdf"]`)).toContainText('Kept instead: CV.pdf');

    // Skip a Folder…: the Gravity Forms folder goes to the site's ignore list; the preview runs again without its sets.
    await previewStaging();
    await problem.getByRole('button', { name: 'Skip a Folder…' }).click();
    const chooser = sheet.locator('[data-skip-folder-chooser]');
    await expect(chooser.locator('[data-skip-folder-option]')).toHaveCount(7);
    await expect(chooser.locator('[data-skip-folder-option="wp-content"]')).toHaveCount(0);
    await chooser.getByRole('radio', { name: /^wp-content\/uploads\/gravity_forms\/ / }).check();
    await chooser.getByRole('button', { name: 'Always Skip This Folder for This Site' }).click();
    await expect(chooser).toBeHidden();
    await expect(problem.locator('[data-collision]')).toHaveCount(1);
    await expect(problem.locator('[data-collision]')).toHaveText('wp-content/uploads/2025/03/Logo.png / logo.png');
    expect(await bridge(page, 'sync.ignoreList', [siteId])).toEqual({
      exists: true,
      entries: [{ line: 1, text: '/wp-content/uploads/gravity_forms/', path: 'wp-content/uploads/gravity_forms/' }],
    });

    // The ignore list under "Always excluded": add a path (a wildcard is refused in plain words), remove it again.
    await problem.getByRole('button', { name: 'Keep the Newest of Each' }).click();
    await expect(sheet.locator('[data-kept-collisions] [data-collision-group]')).toHaveCount(1);
    const list = sheet.locator('[data-ignore-list]');
    await expect(list).toContainText('Skipped for this site: wp-content/uploads/gravity_forms/');
    await list.getByRole('button', { name: /^Skipped for this site/ }).click();
    const field = list.getByRole('textbox', { name: 'Path to skip' });
    await field.fill('*.log');
    await list.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(list.locator('[data-ignore-error]')).toContainText('Wildcards (* ? [ \\) can’t be added here');
    // T127: a path at the top of the site folder needs a second click, under what it costs.
    await field.fill('backups/');
    await list.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(list.locator('[data-ignore-top-level]')).toHaveText(
      'backups/ is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it.',
    );
    await expect(list.locator('[data-ignore-entry]')).toHaveCount(1);
    await list.getByRole('button', { name: 'Add Anyway', exact: true }).click();
    await expect(list.locator('[data-ignore-entry="backups/"]')).toHaveCount(1);
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    await list.getByRole('button', { name: 'Remove backups/' }).click();
    await expect(list.locator('[data-ignore-entry]')).toHaveCount(1);
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    await field.fill('wp-content/cache/');
    await list.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(list.locator('[data-ignore-entry]')).toHaveCount(2);
    await expect(list.locator('[data-ignore-entry="wp-content/cache/"]')).toContainText('wp-content/cache/');
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    await list.getByRole('button', { name: 'Remove wp-content/cache/' }).click();
    await expect(list.locator('[data-ignore-entry]')).toHaveCount(1);
    await expect(list.locator('[data-ignore-entry="wp-content/uploads/gravity_forms/"]')).toHaveCount(1);
    // Removing the folder brings its sets back in the (still keep-newest) preview.
    await list.getByRole('button', { name: 'Remove wp-content/uploads/gravity_forms/' }).click();
    await expect(sheet.locator('[data-kept-collisions] [data-collision-group]')).toHaveCount(3);
    await expect(sheet.locator('[data-ignore-list]')).toContainText('Skipped for this site: nothing yet');
  } finally {
    await scenario(undefined);
    for (const p of ['wp-content/uploads/gravity_forms/', 'wp-content/cache/', 'backups/']) await bridge(page, 'sync.ignoreRemove', [siteId, p]).catch(() => undefined);
  }
  await resetUi(page);
});

test('Skip a Folder… (T127): a colliding top-level folder warns and needs a confirmation, which main checks; a folder name core can’t write is not offered', async ({ page, navette }) => {
  await ensureRuntime(page, 'running');
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  const problem = sheet.getByRole('alert').filter({ hasText: 'Some names would overwrite each other on this Mac' });
  // A server with a stray WP-Content/ next to wp-content/, and a set of files in a folder whose name holds "[": core's
  // details as it sends them (the preview is answered in main: webContents.ipc wins over ipcMain).
  const odd = 'wp-content/uploads/gallery[old]';
  const details = {
    paths: [['WP-Content', 'wp-content'], [`${odd}/Photo.jpg`, `${odd}/photo.jpg`]],
    groups: [
      { paths: ['WP-Content', 'wp-content'], kind: 'folders' },
      { paths: [`${odd}/Photo.jpg`, `${odd}/photo.jpg`], kind: 'files' },
    ],
    folders: [
      { path: 'wp-content/uploads', groups: 1 },
      { path: odd, groups: 1 },
    ],
    resolvable: false,
  };
  await navette.app.evaluate(({ BrowserWindow }, d) => {
    BrowserWindow.getAllWindows()[0]!.webContents.ipc.handle('navette:sync.plan', () => ({
      ok: false,
      error: { name: 'NavetteError', code: 'SYNC_NAME_COLLISION', message: 'e2e: names that differ only by case', details: d },
    }));
  }, details);
  try {
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Staging/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    await expect(problem).toBeVisible();
    // The folder whose name core refuses is not offered: the sheet says why and what to do instead (T129: its real
    // reason, and the line core reads as exactly this folder).
    await expect(problem.locator('[data-skip-folder-hint]')).toHaveText(
      `Not listed: ${odd}/, which Navette can’t add to .navette-ignore: its path holds * ? [ or \\. To skip it, add this line to .navette-ignore in the site folder: /wp-content/uploads/gallery\\[old]/`,
    );
    await problem.getByRole('button', { name: 'Skip a Folder…' }).click();
    const chooser = sheet.locator('[data-skip-folder-chooser]');
    await expect(chooser.locator('[data-skip-folder-option]')).toHaveCount(2);
    await expect(chooser.locator(`[data-skip-folder-option="${odd}/"]`)).toHaveCount(0);
    await expect(chooser.locator('[data-skip-folder-option="wp-content/uploads/"]')).toHaveCount(1);
    // The top-level pair: what it costs, and a confirmation before the button works.
    await chooser.getByRole('radio', { name: /^WP-Content \/ wp-content/ }).check();
    const warning = chooser.locator('[data-skip-folder-top-level]');
    await expect(warning).toContainText(
      'WP-Content / wp-content is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it. Renaming or removing the stray folder on the server is better.',
    );
    const save = chooser.getByRole('button', { name: 'Always Skip This Folder for This Site' });
    await expect(save).toBeDisabled();
    // Main refuses a top-level path sent without that confirmation, in plain words.
    await expect(bridge(page, 'sync.ignoreAdd', [siteId, 'wp-content/'])).rejects.toThrow(
      'sync.ignoreAdd: wp-content/ is at the top of the site folder: every later pull and push of this site would leave it out, with everything in it. Navette adds it only once you confirm that.',
    );
    expect(await bridge(page, 'sync.ignoreList', [siteId])).toMatchObject({ entries: [] });
    // Another pick and back: the confirmation belongs to that pick.
    await chooser.getByRole('radio', { name: /^wp-content\/uploads\/ / }).check();
    await expect(warning).toHaveCount(0);
    await expect(save).toBeEnabled();
    await chooser.getByRole('radio', { name: /^WP-Content \/ wp-content/ }).check();
    await warning.getByRole('checkbox', { name: 'Leave it out of every pull and push anyway' }).check();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(chooser).toBeHidden();
    expect(await bridge(page, 'sync.ignoreList', [siteId])).toMatchObject({
      entries: [
        { line: 1, text: '/WP-Content/', path: 'WP-Content/' },
        { line: 2, text: '/wp-content/', path: 'wp-content/' },
      ],
    });
  } finally {
    await navette.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.ipc.removeHandler('navette:sync.plan'));
    for (const p of ['WP-Content/', 'wp-content/']) await bridge(page, 'sync.ignoreRemove', [siteId, p]).catch(() => undefined);
  }
  expect(await bridge(page, 'sync.ignoreList', [siteId])).toMatchObject({ entries: [] });
  await resetUi(page);
});

test('an out-of-date run answered after the sheet closed builds no new preview (demo, T127)', async ({ page, navette }) => {
  await ensureRuntime(page, 'running');
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  type Job = { id: string; kind: string };
  const previews = async () => (await bridge<Job[]>(page, 'jobs.list', [])).filter((j) => j.kind === 'sync.plan').map((j) => j.id);
  await toolbar(page, 'Pull').click();
  await sheet.getByRole('button', { name: /^Staging/ }).click();
  await sheet.getByRole('button', { name: 'Preview Pull' }).click();
  await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
  const before = await previews();
  // Main answers the run only when the test says so: the preview had expired, nothing ran.
  await navette.app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as { __e2eExecuteAnswer?: () => void };
    BrowserWindow.getAllWindows()[0]!.webContents.ipc.handle(
      'navette:sync.execute',
      () =>
        new Promise((resolve) => {
          g.__e2eExecuteAnswer = () => resolve({ ok: false, error: { name: 'NavetteError', code: 'PLAN_EXPIRED', message: 'This preview expired: preview again' } });
        }),
    );
  });
  try {
    await sheet.getByRole('button', { name: 'Pull from Staging' }).click();
    await expect.poll(() => navette.app.evaluate(() => typeof (globalThis as { __e2eExecuteAnswer?: unknown }).__e2eExecuteAnswer)).toBe('function');
    // X while main has not answered yet ("Close. The pull keeps running in Activity."), then main refuses the run.
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(sheet).toBeHidden();
    await navette.app.evaluate(() => (globalThis as { __e2eExecuteAnswer?: () => void }).__e2eExecuteAnswer?.());
    await page.waitForTimeout(1_500); // the answer reached the closed sheet: it starts nothing
    expect(await previews()).toEqual(before);
  } finally {
    await navette.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.ipc.removeHandler('navette:sync.execute');
      delete (globalThis as { __e2eExecuteAnswer?: unknown }).__e2eExecuteAnswer;
    });
  }
  await resetUi(page);
});

test('transport follow-ups: leftover DB bridges on the card until a preview connects; a step timeout in plain words, its preview log in Activity (demo, T109)', async ({ page, navette }) => {
  await openSite(page);
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const HOST = 'files.ateliernord-t109.example';
  type StoredEnv = { id: string; host: { host?: string } };
  const storedEnv = async () =>
    (await bridge<Array<{ id: string; environments: StoredEnv[] }>>(page, 'sites.list', [])).find((s) => s.id === siteId)?.environments.find((e) => e.host.host === HOST);
  const demoSync = (mode: string | undefined) =>
    navette.app.evaluate((_electron, m) => {
      if (m === undefined) delete process.env.NAVETTE_DEMO_SYNC;
      else process.env.NAVETTE_DEMO_SYNC = m;
    }, mode);
  const host = { type: 'sftp', host: HOST, user: 'ateliernord', root: '/var/www/ateliernord', secretRef: 'op://Private/Atelier Nord SFTP/password', publicUrl: 'https://dev.ateliernord.example' };
  const sheet = page.getByRole('dialog', { name: `Pull ${SITE}` });
  try {
    // Core's record lists two bridges on that server (demo switch, read by main on each call): the card says so.
    await demoSync('bridge-leftovers');
    await bridge(page, 'sites.update', [siteId, { addEnvironments: [{ name: 'development', host }] }]);
    expect((await storedEnv())?.id).toBeTruthy();
    await openSite(page);
    const line = main(page).locator('[data-bridge-leftovers]');
    await expect(line).toHaveText('2 leftover DB bridges on the server: removed at the next connection');
    await expect(line).toHaveAttribute('title', /^Navette couldn’t confirm that these were deleted:\n\/var\/www\/ateliernord\/[0-9a-f]{4}….php\n/);

    // A preview connects: core deletes them, the line goes.
    await ensureRuntime(page, 'running');
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Development/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    await expect(line).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Close' }).first().click();
    await expect(sheet).toBeHidden();

    // The DB bridge never answers: the step in plain words and the server, core's message not repeated.
    await demoSync('step-timeout');
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Development/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    const problem = sheet.locator('[data-sync-problem="SYNC_STEP_TIMEOUT"]');
    await expect(problem).toContainText(`Timed out after 60 s while waiting for the database bridge to answer (sftp://ateliernord@${HOST}/var/www/ateliernord)`);
    await expect(problem).toContainText('PHP on the server took too long to answer.');
    await expect(problem.getByText(/calling the DB bridge on/)).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Close' }).first().click();
    await expect(sheet).toBeHidden();

    // The failed preview is in Activity, its saved log one click away (T70 + T109).
    await sidebar(page).getByRole('button', { name: 'Activity (⌘J)' }).click();
    const activity = page.getByRole('region', { name: 'Activity' });
    await activity.getByRole('button', { name: /^Preview pull from development/i }).first().click();
    await activity.getByRole('button', { name: 'Show Log', exact: true }).click();
    const viewer = page.getByRole('dialog', { name: 'Job Log' });
    await expect(viewer.locator('[data-job-log="ready"]')).toBeAttached();
    await expect(viewer.getByText('Uploading the DB bridge to', { exact: false }).first()).toBeVisible();
    await expect(viewer.getByRole('alert')).toContainText('Timed out after 60 s while waiting for the database bridge to answer');
    await viewer.getByRole('button', { name: 'Done' }).click();
    await expect(viewer).toBeHidden();
    await resetUi(page);

    // Running a preview core finds stale (SYNC_PLAN_STALE: the public URL changed since the plan): nothing ran, a
    // new preview is built and says why, like an expired one. Execute answered in main (webContents.ipc wins).
    await demoSync(undefined);
    await toolbar(page, 'Pull').click();
    await sheet.getByRole('button', { name: /^Development/ }).click();
    await sheet.getByRole('button', { name: 'Preview Pull' }).click();
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    const firstPlan = await sheet.locator('[data-plan-ready]').getAttribute('data-plan-ready');
    await navette.app.evaluate(({ BrowserWindow }) => {
      const calls: string[] = [];
      (globalThis as { __e2eExecuteCalls?: string[] }).__e2eExecuteCalls = calls;
      BrowserWindow.getAllWindows()[0]!.webContents.ipc.handle('navette:sync.execute', (_event, planId: unknown) => {
        calls.push(String(planId));
        const message = 'The public URL of development changed since the plan: it is no longer the site of https://dev.ateliernord.example: plan again';
        return { ok: false, error: { name: 'NavetteError', code: 'SYNC_PLAN_STALE', message } };
      });
    });
    await sheet.getByRole('button', { name: 'Pull from Development' }).click();
    const note = sheet.locator('[data-plan-stale]');
    await expect(note).toHaveText(
      'That preview was out of date (The public URL of development changed since the plan: it is no longer the site of https://dev.ateliernord.example), so nothing ran. Navette built a new one: check it before you run it.',
    );
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    expect(await sheet.locator('[data-plan-ready]').getAttribute('data-plan-ready')).not.toBe(firstPlan);
    expect(await navette.app.evaluate(() => (globalThis as { __e2eExecuteCalls?: string[] }).__e2eExecuteCalls ?? [])).toEqual([firstPlan]);
    await expect(sheet.getByRole('button', { name: 'Pull from Development' })).toBeEnabled();
    await expect(sheet.getByRole('alert').filter({ hasText: 'SYNC_PLAN_STALE' })).toHaveCount(0);
    await navette.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.ipc.removeHandler('navette:sync.execute'));

    // Core finds it stale once the run started (its preflight: the server's home changed): the failed job in
    // Activity says so in plain words and offers a new preview, which opens the sheet on it.
    await demoSync('plan-stale');
    await sheet.getByRole('button', { name: 'Pull from Development' }).click();
    await expect(sheet).toBeHidden();
    const stale = activity.locator('[data-job-problem="SYNC_PLAN_STALE"]');
    await expect(stale).toContainText('This preview is out of date');
    await expect(activity).toContainText(/Remote home URL changed since the plan \(https:\/\/dev\.ateliernord\.example → https:\/\/www\.dev\.ateliernord\.example\): plan again/);
    await demoSync(undefined);
    await stale.getByRole('button', { name: 'Preview Again' }).click();
    await expect(activity).toBeHidden();
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Pull from Development' })).toBeEnabled();
  } finally {
    await navette.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.ipc.removeHandler('navette:sync.execute'));
    await demoSync(undefined);
  }
  // Leave the shared app state as found.
  await resetUi(page);
  const envId = (await storedEnv())?.id;
  if (envId) await bridge(page, 'sites.update', [siteId, { removeEnvironments: [envId] }]);
  expect(await storedEnv()).toBeUndefined();
});

test('engine T116: a push that deletes into another site’s folder is refused, Push Without Deleting previews it again; an interrupted remote import says the database may be partly imported (demo, T118)', async ({ page, navette }) => {
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const HOST = 'files.ateliernord-t118.example';
  type StoredEnv = { id: string; host: { host?: string } };
  const storedEnv = async () =>
    (await bridge<Array<{ id: string; environments: StoredEnv[] }>>(page, 'sites.list', [])).find((s) => s.id === siteId)?.environments.find((e) => e.host.host === HOST);
  const demoEnv = (name: 'NAVETTE_DEMO_SYNC_HOME' | 'NAVETTE_DEMO_SYNC', mode: string | undefined) =>
    navette.app.evaluate(
      (_electron, [k, m]) => {
        if (m === undefined) delete process.env[k];
        else process.env[k] = m;
      },
      [name, mode] as const,
    );
  // An unprotected SFTP development whose folder holds another site's WordPress (demo switch, read on each preview).
  const bare = 'https://dev.ateliernord-t118.example';
  const host = { type: 'sftp', host: HOST, user: 'ateliernord', root: '/var/www/ateliernord-dev', secretRef: 'op://Private/Atelier Nord SFTP/password', publicUrl: bare };
  await bridge(page, 'sites.update', [siteId, { addEnvironments: [{ name: 'development', url: bare, host }] }]);
  expect((await storedEnv())?.id).toBeTruthy();
  await ensureRuntime(page, 'running');
  const sheet = page.getByRole('dialog', { name: `Push ${SITE}` });
  try {
    await demoEnv('NAVETTE_DEMO_SYNC_HOME', 'other-site');
    await toolbar(page, 'Push').click();
    await sheet.getByRole('button', { name: /^Development/ }).click();
    // Files only, Delete extraneous files on.
    const db = sheet.getByRole('checkbox', { name: 'Database' });
    await db.click();
    await expect(db).toHaveAttribute('aria-checked', 'false');
    const deletes = sheet.getByRole('switch');
    await deletes.click();
    await expect(deletes).toHaveAttribute('aria-checked', 'true');
    await sheet.getByRole('button', { name: 'Preview Push' }).click();
    await expect(sheet.locator('[data-plan-ready]')).toBeVisible();
    const mismatch = sheet.locator('[data-public-url="mismatch"]');
    await expect(mismatch).toHaveAttribute('data-blocks', 'true');
    await expect(mismatch).toContainText('Cannot run: the WordPress in this folder answers at another address');
    await expect(mismatch).toContainText(
      'Navette won’t delete files in a folder that may be another site’s. Push without deleting, or check the server folder, then edit the environment so both point at the same site.',
    );
    await expect(mismatch.locator('[data-url="detected"]')).toContainText('https://staging.dev.ateliernord-t118.example');
    const pushButton = sheet.getByRole('button', { name: 'Push to Development' });
    await expect(pushButton).toBeDisabled();
    await expect(sheet.locator('span[title="This plan has blocking problems (see the preview)"]')).toContainText('Push to Development');

    // Push Without Deleting: Delete extraneous files goes off and a new preview is built; it only warns (unprotected).
    const firstPlan = await sheet.locator('[data-plan-ready]').getAttribute('data-plan-ready');
    await mismatch.getByRole('button', { name: 'Push Without Deleting' }).click();
    await expect.poll(async () => sheet.locator('[data-plan-ready]').getAttribute('data-plan-ready')).not.toBe(firstPlan);
    await expect(mismatch).toHaveAttribute('data-blocks', 'false');
    await expect(mismatch).toContainText('These files may be another site’s.');
    await expect(mismatch.getByRole('button', { name: 'Push Without Deleting' })).toHaveCount(0);
    await expect(sheet.getByText('Delete is off')).toBeVisible();
    await expect(pushButton).toBeEnabled();
    // Back on the options: the switch is off.
    await sheet.getByRole('button', { name: 'Back' }).click();
    await expect(deletes).toHaveAttribute('aria-checked', 'false');
    await sheet.getByRole('button', { name: 'Close' }).first().click();
    await expect(sheet).toBeHidden();
    await demoEnv('NAVETTE_DEMO_SYNC_HOME', undefined);

    // A database push to staging (WP Engine) loses its ssh link once the remote import started: Activity says the
    // database may be partly imported, core's message names the backup; the log has core's heartbeat lines.
    await demoEnv('NAVETTE_DEMO_SYNC', 'import-interrupted');
    await toolbar(page, 'Push').click();
    await sheet.getByRole('button', { name: /^Staging/ }).click();
    await sheet.getByRole('checkbox', { name: 'Files' }).click();
    await sheet.getByRole('button', { name: 'Preview Push' }).click();
    await sheet.getByRole('button', { name: 'Push to Staging' }).click();
    await expect(sheet).toBeHidden();
    const activity = page.getByRole('region', { name: 'Activity' });
    const problem = activity.locator('[data-job-problem="DB_IMPORT_FAILED"]');
    await expect(problem).toContainText('The connection to the server dropped during the database import', { timeout: 20_000 });
    await expect(problem).toContainText(
      'The database may be only partly imported. Its copy from before the push is backed up in the file the error names: check the site, and restore that backup if it is broken.',
    );
    await expect(activity).toContainText(/may be partially imported \(the import may also still be running\): check the site before syncing again\. Its database from before the push is backed up in backups\/atelier-nord\/\S+-staging-pre-push\.sql\.gz/);
    await expect(activity.getByText('Still importing the database on the remote (2 min)…')).toBeVisible();
  } finally {
    await demoEnv('NAVETTE_DEMO_SYNC_HOME', undefined);
    await demoEnv('NAVETTE_DEMO_SYNC', undefined);
  }
  // Leave the shared app state as found.
  await resetUi(page);
  const envId = (await storedEnv())?.id;
  if (envId) await bridge(page, 'sites.update', [siteId, { removeEnvironments: [envId] }]);
  expect(await storedEnv()).toBeUndefined();
});

test('new site: a blank WordPress is planned, created (demo) and shown in Navette', async ({ page }) => {
  await sidebar(page).getByRole('button', { name: 'New Site… (⌘N)' }).click();
  const sheet = page.getByRole('dialog', { name: 'New Site' });
  await expect(sheet.getByRole('radio', { name: 'Blank WordPress' })).toBeChecked();
  await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Maple Street Florist');
  await expect(sheet.getByRole('textbox', { name: 'Slug' })).toHaveValue('maple-street-florist');
  await expect(sheet.getByText('maple-street-florist.ddev.site:8443')).toBeVisible(); // the plan's URL
  // The demo pretends `sandbox` is already in the sites folder: blocked, with a free name offered.
  await sheet.getByRole('textbox', { name: 'Folder name' }).fill('sandbox');
  await expect(sheet.getByRole('button', { name: 'Create Site' })).toBeDisabled();
  await sheet.getByRole('button', { name: 'Use sandbox-2' }).click();
  await expect(sheet.getByRole('textbox', { name: 'Folder name' })).toHaveValue('sandbox-2');

  await expect(sheet.getByRole('button', { name: 'Create Site' })).toBeEnabled();
  await sheet.getByRole('button', { name: 'Create Site' }).click();
  await expect(sheet.getByText('Maple Street Florist is ready')).toBeVisible({ timeout: 30_000 });
  await sheet.getByRole('button', { name: 'Show in Navette' }).click();
  await expect(sheet).toBeHidden();
  await expect(main(page).getByRole('heading', { level: 1, name: 'Maple Street Florist' })).toBeVisible();
});

test('set up: the folder name keeps focus while it is checked, once typing pauses, also on a blocker or an error (T46)', async ({ page, navette }) => {
  const harborId = async () => (await debugState<{ sites: Array<{ id: string; slug: string }> }>(page))?.sites.find((s) => s.slug === 'harbor-bakery')?.id;
  if (!(await harborId())) await bridge(page, 'import.applyLocal', [['e2eHarbor01']]);
  await expect.poll(harborId).toBeTruthy();
  const template = await bridge<PlanTemplate>(page, 'setup.plan', [await harborId(), {}]);
  await scriptPlans(navette, 'navette:setup.plan', template, 300);
  try {
    await sidebar(page).getByRole('button', { name: /^Harbor Bakery/ }).click();
    await main(page).getByRole('button', { name: 'Set Up in Navette…' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Set Up in Navette · Harbor Bakery' });
    const setUp = sheet.getByRole('button', { name: 'Set Up Site' });
    await expect(sheet.getByRole('textbox', { name: 'Folder name' })).toHaveValue('harbor-bakery');
    await expect(setUp).toBeEnabled();

    await typeFolderName(page, navette, sheet, '-shop');
    await expect(setUp).toBeEnabled();
    await typeFolderName(page, navette, sheet, '-taken', sheet.getByText('This folder already exists. Navette never overwrites it.'));
    await expect(setUp).toBeDisabled();
    await typeFolderName(page, navette, sheet, '-boom', sheet.getByText('cannot plan harbor-bakery-shop-taken-boom (e2e)'));
    await expect(setUp).toBeDisabled();
  } finally {
    await unscriptPlans(navette, 'navette:setup.plan');
  }
});

test('new site: the folder name keeps focus while it is checked, once typing pauses, also on a blocker or an error (T46)', async ({ page, navette }) => {
  const template = await bridge<PlanTemplate>(page, 'sites.planNew', [{ name: 'Focus Check', source: { kind: 'blank', admin: { user: 'admin', email: 'you@example.com' } } }]);
  await scriptPlans(navette, 'navette:sites.planNew', template, 300);
  try {
    await sidebar(page).getByRole('button', { name: 'New Site… (⌘N)' }).click();
    const sheet = page.getByRole('dialog', { name: 'New Site' });
    const create = sheet.getByRole('button', { name: 'Create Site' });
    await sheet.getByRole('textbox', { name: 'Name', exact: true }).fill('Focus Check');
    await expect(sheet.getByRole('textbox', { name: 'Folder name' })).toHaveValue('focus-check');
    await expect(create).toBeEnabled();

    await typeFolderName(page, navette, sheet, '-shop');
    await expect(create).toBeEnabled();
    await typeFolderName(page, navette, sheet, '-taken', sheet.getByText('This folder already exists.'));
    await expect(create).toBeDisabled();
    await typeFolderName(page, navette, sheet, '-boom', sheet.getByText('cannot plan focus-check-shop-taken-boom (e2e)'));
    await expect(create).toBeDisabled();
  } finally {
    await unscriptPlans(navette, 'navette:sites.planNew');
  }
});

test('git deploy: the detected theme deploy is saved on staging, previewed and deployed (demo)', async ({ page }) => {
  const editStaging = async () => {
    await main(page).getByRole('button', { name: 'Edit environment' }).nth(1).click();
    return page.getByRole('dialog', { name: 'Edit environment' });
  };
  let sheet = await editStaging();
  await expect(sheet.getByText(/deploys with GitHub Actions/)).toBeVisible();
  await sheet.getByRole('button', { name: 'Use It', exact: true }).click();
  await expect(sheet.getByRole('textbox', { name: 'Repository' })).toHaveValue('example-studio/atelier-nord-theme');
  await expect(sheet.getByRole('textbox', { name: 'Branch' })).toHaveValue('staging');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toBeHidden();

  await main(page).getByRole('button', { name: 'Deploy Theme', exact: true }).click();
  const deploy = page.getByRole('dialog', { name: `Deploy Theme · ${SITE}` });
  await expect(deploy.getByText('Commits to deploy')).toBeVisible();
  const run = deploy.getByRole('button', { name: 'Deploy to Staging' });
  await expect(run).toBeEnabled(); // staging is not protected: no typed confirmation
  await run.click();
  await expect(deploy.getByText(/is deployed to Staging/)).toBeVisible({ timeout: 30_000 });
  // Never clicked: it opens the run in the browser.
  await expect(deploy.getByRole('button', { name: 'Open Run on GitHub' })).toBeVisible();
  await deploy.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(deploy).toBeHidden();

  // Leave the shared app state as found.
  sheet = await editStaging();
  await sheet.getByRole('button', { name: 'Remove', exact: true }).click();
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(main(page).getByRole('button', { name: 'Deploy Theme', exact: true })).toBeHidden();
});

test('git redeploy: nothing new on staging, the workflow starts again and Recent Syncs lists it (demo)', async ({ page, navette }) => {
  // Demo scenario read on each call: staging is already at its commit on GitHub, deploy.yml can be started by hand.
  const before = await navette.app.evaluate(() => {
    const previous = process.env.NAVETTE_DEMO_DEPLOY;
    process.env.NAVETTE_DEMO_DEPLOY = 'up-to-date';
    return previous;
  });
  const editStaging = async () => {
    await main(page).getByRole('button', { name: 'Edit environment' }).nth(1).click();
    return page.getByRole('dialog', { name: 'Edit environment' });
  };
  try {
    let sheet = await editStaging();
    await sheet.getByRole('button', { name: 'Use It', exact: true }).click();
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(sheet).toBeHidden();

    await main(page).getByRole('button', { name: 'Deploy Theme', exact: true }).click();
    const deploy = page.getByRole('dialog', { name: `Deploy Theme · ${SITE}` });
    await expect(deploy.getByText('Nothing new to push')).toBeVisible();
    await expect(deploy.getByRole('button', { name: /^Deploy to / })).toBeHidden();
    await deploy.getByRole('button', { name: /^Redeploy staging \([0-9a-f]{7}\)$/ }).click();
    await expect(deploy.getByText('Start the workflow', { exact: true })).toBeVisible();
    await expect(deploy.getByText(/is redeployed to Staging/)).toBeVisible({ timeout: 30_000 });
    await deploy.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(deploy).toBeHidden();

    // Navette's redeploy (from the history) and the demo's runs started outside Navette, refreshed after the job.
    await expect(main(page).getByText('Redeployed theme to Staging')).toBeVisible();
    await expect(main(page).getByText(/^via GitHub Actions/).first()).toBeVisible();

    // Leave the shared app state as found.
    sheet = await editStaging();
    await sheet.getByRole('button', { name: 'Remove', exact: true }).click();
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(sheet).toBeHidden();
  } finally {
    await navette.app.evaluate((_electron, previous) => {
      if (previous === undefined) delete process.env.NAVETTE_DEMO_DEPLOY;
      else process.env.NAVETTE_DEMO_DEPLOY = previous;
    }, before);
  }
});

test('about: the app menu and Settings open About Navette; its link sends the fixed vendorSite target', async ({ page, navette }) => {
  // shell.open from this window is answered here (contents.ipc wins over ipcMain): the target is recorded and no browser ever opens.
  await navette.app.evaluate(({ BrowserWindow }) => {
    const seen: unknown[] = [];
    (globalThis as { __navetteShellTargets?: unknown[] }).__navetteShellTargets = seen;
    BrowserWindow.getAllWindows()[0]!.webContents.ipc.handle('navette:shell.open', (_event, target: unknown) => {
      seen.push(target);
      return { ok: true, value: undefined };
    });
  });
  try {
    // Navette › About Navette (the menu item's own click handler: a menu command to the renderer).
    const clicked = await navette.app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('about');
      item?.click();
      return item?.label;
    });
    expect(clicked).toBe('About Navette');
    const about = page.getByRole('dialog', { name: 'About Navette' });
    await expect(about).toBeVisible();
    await expect(about).toBeFocused();
    await expect(about.getByRole('heading', { name: 'Navette' })).toBeVisible();
    await expect(about.getByText(/^Version \d+\.\d+\.\d+/)).toBeVisible();
    await expect(about.getByText('MIT License')).toBeVisible();
    await expect(about.getByText('© 2026 tom & tom')).toBeVisible();

    await about.getByRole('link', { name: /^tom & tom/ }).click();
    await expect.poll(() => navette.app.evaluate(() => (globalThis as { __navetteShellTargets?: unknown[] }).__navetteShellTargets)).toEqual([{ kind: 'vendorSite' }]);
    await page.keyboard.press('Escape');
    await expect(about).toBeHidden();

    // Settings › About Navette; Escape goes back to Settings.
    await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('button', { name: 'About Navette' }).click();
    await expect(about).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(about).toBeHidden();
    await expect(settings).toBeVisible();
    await settings.getByRole('button', { name: 'Done' }).click();
    await expect(settings).toBeHidden();
  } finally {
    await navette.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.ipc.removeHandler('navette:shell.open'));
  }
});

test('updates: Check for Updates… and the Settings controls exist; demo launches never check', async ({ page, navette }) => {
  // Navette › Check for Updates…, right after About Navette, disabled with its reason (never clicked).
  const menu = await navette.app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()?.items[0]?.submenu?.items ?? [];
    const at = items.findIndex((i) => i.id === 'check-for-updates');
    const item = items[at];
    return item && { label: item.label, enabled: item.enabled, toolTip: item.toolTip, afterAbout: items[at - 1]?.id === 'about' };
  });
  expect(menu).toEqual({ label: 'Check for Updates…', enabled: false, toolTip: 'Updates are off in demo mode.', afterAbout: true });

  // Main's updater: off for this launch (demo, background, unpackaged), so electron-updater is never
  // loaded and nothing is asked of GitHub.
  type Bridge = { navette: { update: { status(): Promise<unknown>; check(): Promise<unknown> } } };
  const status = await page.evaluate(() => (globalThis as unknown as Bridge).navette.update.status());
  expect(status).toEqual({
    ok: true,
    value: {
      currentVersion: expect.stringMatching(/^\d+\.\d+\.\d+/) as unknown,
      enabled: false,
      disabled: { reasons: ['demo', 'background', 'unpackaged'], message: 'Updates are off in demo mode.' },
      autoCheck: true,
      state: { kind: 'idle' },
    },
  });
  const check = await page.evaluate(() => (globalThis as unknown as Bridge).navette.update.check());
  expect(check).toMatchObject({ ok: false, error: { code: 'UPDATES_DISABLED' } });

  // Settings › General: the toggle (saved even here), the version, the reason, Check Now disabled.
  await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
  const sheet = page.getByRole('dialog', { name: 'Settings' });
  const toggle = sheet.getByRole('switch', { name: 'Check for updates automatically' });
  await expect(toggle).toBeChecked();
  const panel = sheet.locator('[data-update-state="disabled"]');
  await expect(panel.getByText(/^Navette \d+\.\d+\.\d+/)).toBeVisible();
  await expect(panel.getByText('Updates are off in demo mode.')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Check Now' })).toBeDisabled();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as Bridge).navette.update.status())).toMatchObject({ value: { autoCheck: false } });
  await toggle.click(); // leave the shared app state as found
  await expect(toggle).toBeChecked();
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
  // No update affordance in the window.
  await expect(page.locator('[data-update-pill]')).toHaveCount(0);
});

test('sidebar: Start/Stop on a row acts on that site and never selects it; keyboard; row context menu (T57)', async ({ page, navette }) => {
  test.setTimeout(90_000);
  const OTHER = 'Studio Lumen';
  const row = (name: string) => sidebar(page).getByRole('button', { name, exact: true });
  const toggle = (name: string) => sidebar(page).getByRole('button', { name: `${name} ${SITE}`, exact: true });
  const running = () => sidebar(page).getByRole('group', { name: 'Running', exact: true }).getByRole('button', { name: SITE, exact: true });
  const otherShown = () => expect(main(page).getByRole('heading', { level: 1, name: OTHER })).toBeVisible();
  const awayFromSidebar = () => page.mouse.move(800, 700);

  // Atelier Nord running; another site shown: a Local import not set up yet, whose row has no Start/Stop.
  await ensureRuntime(page, 'running');
  const sites = await bridge<Array<{ name: string }>>(page, 'sites.list', []);
  if (!sites.some((s) => s.name === OTHER)) await bridge(page, 'import.applyLocal', [['e2eHarbor01', 'e2eLumen02']]);
  await row(OTHER).click();
  await otherShown();
  await expect(sidebar(page).getByRole('button', { name: new RegExp(`^(Start|Stop) ${OTHER}`) })).toHaveCount(0);

  // A named button at the row's right edge, shown on hover (no hover, no keyboard focus: transparent).
  await awayFromSidebar();
  await expect(toggle('Stop')).toHaveCSS('opacity', '0');
  await row(SITE).hover();
  await expect(toggle('Stop')).toHaveCSS('opacity', '1');
  await expect(toggle('Stop')).toHaveAttribute('title', `Stop ${SITE}`);

  // Mouse: Stop. The site stops (out of Running); the other site stays shown.
  await toggle('Stop').click();
  await expect(toggle('Start')).toBeEnabled({ timeout: 20_000 });
  await expect(running()).toHaveCount(0);
  await otherShown();
  await awayFromSidebar();
  await expect(toggle('Start')).toHaveCSS('opacity', '0');

  // Keyboard: Tab from the row reaches its button (shown while focused); Enter starts the site. While it
  // starts: a spinner, disabled, shown without hover or focus.
  await row(SITE).focus();
  await page.keyboard.press('Tab');
  await expect(toggle('Start')).toBeFocused();
  await expect(toggle('Start')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  const starting = sidebar(page).getByRole('button', { name: `Starting ${SITE}…`, exact: true });
  await expect(starting).toBeDisabled();
  await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { blur?: () => void } | null } }).document.activeElement?.blur?.());
  await expect(starting).toHaveCSS('opacity', '1');
  await expect(toggle('Stop')).toBeEnabled({ timeout: 20_000 });
  await expect(running()).toBeVisible();
  await otherShown();

  // Row context menu (main builds it from the site id): Stop or Start from the site's state, acting in main.
  await navette.app.evaluate(({ Menu }) => {
    const g = globalThis as { __e2eMenus?: unknown[]; __e2eBuild?: typeof Menu.buildFromTemplate };
    g.__e2eMenus = [];
    g.__e2eBuild ??= Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = (template) => {
      g.__e2eMenus!.push(template);
      return g.__e2eBuild!(template);
    };
  });
  const lastMenu = () =>
    navette.app.evaluate(() => {
      const menus = (globalThis as { __e2eMenus?: Array<Array<{ label?: string; type?: string }>> }).__e2eMenus ?? [];
      return menus.at(-1)?.map((i) => (i.type === 'separator' ? '—' : i.label));
    });
  const clickLastMenu = (label: string) =>
    navette.app.evaluate((_electron, l) => {
      const menus = (globalThis as { __e2eMenus?: Array<Array<{ label?: string; click?: () => void }>> }).__e2eMenus ?? [];
      const item = menus.at(-1)?.find((i) => i.label === l);
      item?.click?.();
      return !!item;
    }, label);
  try {
    await row(SITE).click({ button: 'right' });
    // T74: Log In As… on a site set up in Navette (greyed out while stopped).
    await expect.poll(lastMenu).toEqual(['Stop', '—', 'Log In As…', '—', 'Add to Favorites', '—', 'Refresh Site Icon', '—', 'Delete Site…']);
    expect(await clickLastMenu('Stop')).toBe(true);
    await expect(toggle('Start')).toBeEnabled({ timeout: 20_000 });
    await row(SITE).click({ button: 'right' });
    await expect.poll(lastMenu).toEqual(['Start', '—', 'Log In As…', '—', 'Add to Favorites', '—', 'Refresh Site Icon', '—', 'Delete Site…']);
    expect(await clickLastMenu('Start')).toBe(true);
    await expect(toggle('Stop')).toBeEnabled({ timeout: 20_000 });
    await row(OTHER).click({ button: 'right' });
    await expect.poll(lastMenu).toEqual(['Add to Favorites', '—', 'Refresh Site Icon', '—', 'Remove from Navette…']);
  } finally {
    await navette.app.evaluate(({ Menu }) => {
      const g = globalThis as { __e2eBuild?: typeof Menu.buildFromTemplate };
      if (g.__e2eBuild) Menu.buildFromTemplate = g.__e2eBuild;
    });
  }
  await otherShown();
});

test('site icons: the header shows the site’s own icon, initials without one; Quick Open; Settings toggle; Refresh Site Icon (T58)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  const OTHER = 'Studio Lumen';
  const headerIcon = () => main(page).locator('[data-site-icon]');
  const initials = () => main(page).locator('[data-site-initials]');
  /** Decoded and drawn (not a broken image). */
  const drawn = (img: Locator): Promise<boolean> =>
    img.evaluate((el) => {
      const image = el as unknown as { complete: boolean; naturalWidth: number };
      return image.complete && image.naturalWidth > 0;
    });

  // Atelier Nord: the favicon.svg of its theme folder (the e2e seed's generated icon), as a data: URL in an <img>.
  await expect(headerIcon()).toHaveAttribute('data-site-icon', 'favicon');
  const img = headerIcon().locator('img');
  await expect(img).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/);
  await expect.poll(() => drawn(img)).toBe(true);
  await expect(initials()).toHaveCount(0);

  // A site without any icon: its initials, as before.
  const sites = await bridge<Array<{ name: string }>>(page, 'sites.list', []);
  if (!sites.some((s) => s.name === OTHER)) await bridge(page, 'import.applyLocal', [['e2eHarbor01', 'e2eLumen02']]);
  await sidebar(page).getByRole('button', { name: OTHER, exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: OTHER })).toBeVisible();
  await expect(initials()).toHaveText('SL');
  await expect(headerIcon()).toHaveCount(0);

  // Quick Open: the icon on Atelier Nord's row, the status dot alone on the other's.
  await navette.app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('quick-open')?.click();
  });
  const quick = page.locator('[data-quick-open]');
  await expect(quick).toBeVisible();
  await expect(quick.getByRole('button', { name: new RegExp(`^${SITE}`) }).locator('[data-site-icon] img')).toHaveCount(1);
  await expect(quick.getByRole('button', { name: new RegExp(`^${OTHER}`) }).locator('[data-site-icon]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(quick).toBeHidden();

  // Settings › General › Show site icons off: initials everywhere.
  await openSite(page);
  await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
  const sheet = page.getByRole('dialog', { name: 'Settings' });
  const toggle = sheet.getByRole('switch', { name: 'Show site icons' });
  await expect(toggle).toBeChecked();
  try {
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(sheet).toBeHidden();
    await expect(initials()).toHaveText('AN');
    await expect(headerIcon()).toHaveCount(0);
  } finally {
    await bridge(page, 'settings.update', [{ showSiteIcons: true }]); // leave the shared app state as found
  }
  await expect(headerIcon().locator('img')).toHaveCount(1);

  // Row context menu (main builds it from the site id): Refresh Site Icon looks again and says so.
  await navette.app.evaluate(({ Menu }) => {
    const g = globalThis as { __e2eMenus?: unknown[]; __e2eBuild?: typeof Menu.buildFromTemplate };
    g.__e2eMenus = [];
    g.__e2eBuild ??= Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = (template) => {
      g.__e2eMenus!.push(template);
      return g.__e2eBuild!(template);
    };
  });
  try {
    await sidebar(page).getByRole('button', { name: SITE, exact: true }).click({ button: 'right' });
    await expect
      .poll(() => navette.app.evaluate(() => ((globalThis as { __e2eMenus?: Array<Array<{ label?: string }>> }).__e2eMenus ?? []).at(-1)?.map((i) => i.label)))
      .toContain('Refresh Site Icon');
    const clicked = await navette.app.evaluate(() => {
      const item = ((globalThis as { __e2eMenus?: Array<Array<{ label?: string; click?: () => void }>> }).__e2eMenus ?? []).at(-1)?.find((i) => i.label === 'Refresh Site Icon');
      item?.click?.();
      return !!item;
    });
    expect(clicked).toBe(true);
    await expect(page.getByText('Site icon refreshed')).toBeVisible();
    await expect(headerIcon()).toHaveAttribute('data-site-icon', 'favicon');
  } finally {
    await navette.app.evaluate(({ Menu }) => {
      const g = globalThis as { __e2eBuild?: typeof Menu.buildFromTemplate };
      if (g.__e2eBuild) Menu.buildFromTemplate = g.__e2eBuild;
    });
  }
});

test('browsers: Open sites in sends site links to the chosen browser, “Open in ▸” picks one once, other links keep the default (T64)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  // A background launch never opens a URL: main records each call (url-opener.ts) and lists the fixture browsers.
  type Open = { via: string; url: string; bundleId?: string };
  const takeOpens = () =>
    navette.app.evaluate(() => {
      const opens = (globalThis as { __navetteOpens?: Open[] }).__navetteOpens;
      return opens ? opens.splice(0) : 'no recorder';
    });
  const opens: Open[] = [];
  /** Every open recorded since the last check, accumulated (polled). */
  const seen = async () => {
    const taken = await takeOpens();
    if (taken === 'no recorder') return taken;
    opens.push(...taken);
    return [...opens];
  };
  const SITE_URL = expect.stringMatching(/^https?:\/\/[^/]+\/$/);
  // T74: WP Admin on a running site set up in Navette opens a one-time login URL (its token masked in the record).
  const ADMIN_URL = expect.stringMatching(/^https:\/\/[^/]+\/\?navette_login=\*\*\*$/);
  await openSite(page);
  await ensureRuntime(page, 'running');
  expect(await takeOpens()).not.toBe('no recorder');

  // Settings › General › Open sites in: System Default and the (fixture) installed browsers; Firefox shows the Gecko hint.
  await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const picker = settings.getByRole('combobox', { name: 'Open sites in' });
  await expect(picker.locator('option')).toHaveText(['System Default (Safari)', 'Arc', 'Firefox', 'Google Chrome', 'Safari']);
  await expect(picker).toHaveValue('system');
  await picker.selectOption({ label: 'Firefox' });
  await expect(picker).toHaveValue('org.mozilla.firefox');
  await expect(settings.locator('[data-browser-hint="gecko"]')).toContainText('keeps its own certificate store');
  await settings.getByRole('button', { name: 'Done' }).click();
  await expect(settings).toBeHidden();

  await navette.app.evaluate(({ Menu }) => {
    const g = globalThis as { __e2eMenus?: unknown[]; __e2eBuild?: typeof Menu.buildFromTemplate };
    g.__e2eMenus = [];
    g.__e2eBuild ??= Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = (template) => {
      g.__e2eMenus!.push(template);
      return g.__e2eBuild!(template);
    };
  });
  type Item = { label?: string; type?: string; click?: () => void; submenu?: Item[] };
  const openInMenu = () =>
    navette.app.evaluate(() => {
      const menu = ((globalThis as { __e2eMenus?: Item[][] }).__e2eMenus ?? []).at(-1);
      return menu?.map((i) => [i.label, (i.submenu ?? []).map((s) => (s.type === 'separator' ? '—' : s.label))]);
    });
  const clickOpenIn = (label: string) =>
    navette.app.evaluate((_electron, l) => {
      const menu = ((globalThis as { __e2eMenus?: Item[][] }).__e2eMenus ?? []).at(-1);
      const item = menu?.find((i) => i.label === 'Open in')?.submenu?.find((s) => s.label === l);
      item?.click?.();
      return !!item;
    }, label);
  const MENU = [['Open in', ['System Default', '—', 'Arc', 'Firefox', 'Google Chrome', 'Safari']]];
  try {
    // A click: the chosen browser (open -b org.mozilla.firefox <url>), recorded, never launched.
    await main(page).getByRole('button', { name: 'Open Site', exact: true }).click();
    await expect.poll(seen).toEqual([{ via: 'browser', bundleId: 'org.mozilla.firefox', url: SITE_URL }]);

    // Right-click WP Admin: main's native "Open in ▸" menu; Safari once, the setting unchanged.
    await main(page).getByRole('button', { name: 'WP Admin', exact: true }).click({ button: 'right' });
    await expect.poll(openInMenu).toEqual(MENU);
    expect(await clickOpenIn('Safari')).toBe(true);
    await expect.poll(seen).toEqual([
      { via: 'browser', bundleId: 'org.mozilla.firefox', url: SITE_URL },
      { via: 'browser', bundleId: 'com.apple.Safari', url: ADMIN_URL },
    ]);

    // ⌥-click Open Site: the same menu, nothing opened until a choice; System Default.
    opens.length = 0;
    await navette.app.evaluate(() => {
      (globalThis as { __e2eMenus?: unknown[] }).__e2eMenus!.length = 0;
    });
    await main(page).getByRole('button', { name: 'Open Site', exact: true }).click({ modifiers: ['Alt'] });
    await expect.poll(openInMenu).toEqual(MENU);
    expect(await seen()).toEqual([]);
    expect(await clickOpenIn('System Default')).toBe(true);
    await expect.poll(seen).toEqual([{ via: 'default', url: SITE_URL }]);
    expect((await bridge<{ siteBrowser: string }>(page, 'settings.get', [])).siteBrowser).toBe('org.mozilla.firefox');

    // Not a site link: About Navette's tom & tom link keeps the system default.
    opens.length = 0;
    await navette.app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()?.getMenuItemById('about')?.click();
    });
    const about = page.getByRole('dialog', { name: 'About Navette' });
    await expect(about).toBeVisible();
    await about.getByRole('link', { name: /^tom & tom/ }).click();
    await expect.poll(seen).toEqual([{ via: 'default', url: 'https://tomtom.design' }]);
    await page.keyboard.press('Escape');
    await expect(about).toBeHidden();
  } finally {
    await navette.app.evaluate(({ Menu }) => {
      const g = globalThis as { __e2eBuild?: typeof Menu.buildFromTemplate };
      if (g.__e2eBuild) Menu.buildFromTemplate = g.__e2eBuild;
    });
    await bridge(page, 'settings.update', [{ siteBrowser: 'system' }]);
  }
});

test('WP Admin logs in directly: a one-time login URL (token masked), /wp-admin/ with the setting off or on a failure (a quiet note), Log In As… (T74)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  // A background launch never opens a URL: main records each call (url-opener.ts), a login URL's token masked.
  type Open = { via: string; url: string; bundleId?: string };
  const takeOpens = () =>
    navette.app.evaluate(() => {
      const opens = (globalThis as { __navetteOpens?: Open[] }).__navetteOpens;
      return opens ? opens.splice(0) : 'no recorder';
    });
  const LOGIN = { via: 'default', url: expect.stringMatching(/^https:\/\/[^/]+\/\?navette_login=\*\*\*$/) };
  const PLAIN = { via: 'default', url: expect.stringMatching(/^https:\/\/[^/]+\/wp-admin\/$/) };
  const setDemoLogin = (value: string | undefined) =>
    navette.app.evaluate((_electron, v) => {
      if (v === undefined) delete process.env.NAVETTE_DEMO_ADMIN_LOGIN;
      else process.env.NAVETTE_DEMO_ADMIN_LOGIN = v;
    }, value);
  await openSite(page);
  await ensureRuntime(page, 'running');
  expect(await takeOpens()).not.toBe('no recorder');
  const wpAdmin = main(page).getByRole('button', { name: 'WP Admin', exact: true });

  await navette.app.evaluate(({ Menu }) => {
    const g = globalThis as { __e2eMenus?: unknown[]; __e2eBuild?: typeof Menu.buildFromTemplate };
    g.__e2eMenus = [];
    g.__e2eBuild ??= Menu.buildFromTemplate.bind(Menu);
    Menu.buildFromTemplate = (template) => {
      g.__e2eMenus!.push(template);
      return g.__e2eBuild!(template);
    };
  });
  type Item = { label?: string; type?: string; enabled?: boolean; click?: () => void };
  const lastMenu = () =>
    navette.app.evaluate(() => {
      const menus = (globalThis as { __e2eMenus?: Item[][] }).__e2eMenus ?? [];
      return menus.at(-1)?.map((i) => (i.type === 'separator' ? '—' : `${i.label}${i.enabled === false ? ' (disabled)' : ''}`));
    });
  const clickLastMenu = (label: string) =>
    navette.app.evaluate((_electron, l) => {
      const item = ((globalThis as { __e2eMenus?: Item[][] }).__e2eMenus ?? []).at(-1)?.find((i) => i.label === l);
      item?.click?.();
      return !!item;
    }, label);
  try {
    // On by default: the WP Admin button opens a one-time login URL; the renderer never holds it.
    await wpAdmin.click();
    await expect.poll(takeOpens).toEqual([LOGIN]);
    expect(await page.content()).not.toContain('navette_login');

    // Quick Open's WP Admin command: the same.
    await navette.app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()?.getMenuItemById('quick-open')?.click();
    });
    const quick = page.getByPlaceholder('Jump to a site or run a command');
    await quick.fill('wp admin');
    await page.getByRole('button', { name: new RegExp(`^Open ${SITE}’s WP Admin`) }).click();
    await expect.poll(takeOpens).toEqual([LOGIN]);

    // Settings › General › Log in to WP Admin automatically, off: /wp-admin/ as before.
    await sidebar(page).getByRole('button', { name: 'Settings (⌘,)' }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    const toggle = settings.getByRole('switch', { name: 'Log in to WP Admin automatically' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await settings.getByRole('button', { name: 'Done' }).click();
    await expect(settings).toBeHidden();
    await wpAdmin.click();
    await expect.poll(takeOpens).toEqual([PLAIN]);
    expect((await bridge<{ wpAdminAutoLogin: boolean }>(page, 'settings.update', [{ wpAdminAutoLogin: true }])).wpAdminAutoLogin).toBe(true);

    // The login cannot be had (demo: a prepend that isn't Navette's): /wp-admin/ anyway, and a quiet note says why.
    await setDemoLogin('fail');
    await wpAdmin.click();
    await expect.poll(takeOpens).toEqual([PLAIN]);
    await expect(page.getByText(`Opened ${SITE}’s WP Admin without logging in`)).toBeVisible();
    await expect(page.getByText(/navette-prepend\.php is missing or was not written by Navette/)).toBeVisible();
    await setDemoLogin(undefined);

    // The renderer cannot pass a URL: refused at the IPC boundary, nothing opened.
    await expect(bridge(page, 'shell.open', [{ kind: 'wpAdmin', siteId: 'x', url: 'https://example.com/' }])).rejects.toThrow(/shell\.open/);
    expect(await takeOpens()).toEqual([]);

    // Log In As… from the header's site menu (main builds it): the sheet lists the administrators (no email); a click
    // opens WP Admin logged in as that one.
    await main(page).getByRole('button', { name: 'Site menu', exact: true }).click();
    await expect.poll(lastMenu).toEqual(['Stop', '—', 'Log In As…', '—', 'Add to Favorites', '—', 'Refresh Site Icon', '—', 'Delete Site…']);
    expect(await clickLastMenu('Log In As…')).toBe(true);
    const sheet = page.getByRole('dialog', { name: `Log In As · ${SITE}` });
    const camille = sheet.getByRole('button', { name: 'Camille Bérubé (camille)' });
    await expect(camille).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Site Admin (admin)' })).toBeVisible();
    await expect(sheet).not.toContainText('@');
    expect(await takeOpens()).toEqual([]);
    await camille.click();
    await expect(sheet).toBeHidden();
    await expect.poll(takeOpens).toEqual([LOGIN]);

    // An empty list says so.
    await setDemoLogin('no-users');
    await main(page).getByRole('button', { name: 'Site menu', exact: true }).click();
    await expect.poll(lastMenu).toContain('Log In As…');
    expect(await clickLastMenu('Log In As…')).toBe(true);
    await expect(sheet.getByText('No administrator')).toBeVisible();
    await sheet.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(sheet).toBeHidden();
  } finally {
    await setDemoLogin(undefined);
    await navette.app.evaluate(({ Menu }) => {
      const g = globalThis as { __e2eBuild?: typeof Menu.buildFromTemplate };
      if (g.__e2eBuild) Menu.buildFromTemplate = g.__e2eBuild;
    });
    await bridge(page, 'settings.update', [{ wpAdminAutoLogin: true }]);
  }
});

test('backups: a finished push lists them in Activity and Recent Syncs, Reveal in Finder by id and index (recorded, never done), one deleted since is Missing, Show Backups keeps focus (demo, T141, T168)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  await openSite(page);
  await ensureRuntime(page, 'running');
  type Backup = { kind: string; path?: string; name?: string; state?: string };
  type Row = { id: string; jobId?: string; backups?: Backup[] };
  const site = (await bridge<Array<{ id: string; name: string }>>(page, 'sites.list', [])).find((s) => s.name === SITE)!;
  // The demo's past syncs: a backup of every kind, one deleted since.
  const past = (await bridge<Row[]>(page, 'sync.history', [site.id])).flatMap((h) => h.backups ?? []);
  expect(new Set(past.map((b) => b.kind))).toEqual(new Set(['local-db-snapshot', 'local-files', 'remote-db', 'remote-files', 'wpe-backup-point']));
  expect(past.filter((b) => b.state === 'missing')).toHaveLength(1);
  const reveals = () =>
    navette.app.evaluate(() => ((globalThis as { __navetteEffects?: Array<{ via: string; path?: string }> }).__navetteEffects ?? []).filter((e) => e.via === 'reveal'));
  const before = (await reveals()).length;

  // A push to staging (database included) through the sheet: once it ends, Activity lists what it backed up first.
  await toolbar(page, 'Push').click();
  const sheet = page.getByRole('dialog', { name: `Push ${SITE}` });
  await sheet.getByRole('button', { name: /^Staging/ }).click();
  await expect(sheet.getByRole('checkbox', { name: 'Database' })).toHaveAttribute('aria-checked', 'true');
  await sheet.getByRole('button', { name: 'Preview Push' }).click();
  await sheet.getByRole('button', { name: 'Push to Staging' }).click();
  await expect(sheet).toBeHidden();
  const activity = page.getByRole('region', { name: 'Activity' });
  const box = activity.locator('[data-sync-backups]');
  await expect(box).toContainText(/^\d+ backups? made before the push/, { timeout: 30_000 });
  const dbLine = box.locator('[data-backup="remote-db"]');
  await expect(dbLine).toContainText('staging database before the push');
  await expect(dbLine).toContainText(/\d{8}T\d{6}Z-staging-pre-push\.sql\.gz/);

  // The renderer names the backup by entry id and index; main reveals the file in the scratch data dir's backups.
  const [latest] = await bridge<Row[]>(page, 'sync.history', [site.id]);
  const db = latest!.backups!.find((b) => b.kind === 'remote-db')!;
  expect(db.state).toBe('present');
  expect(db.path!.startsWith(path.join(navette.scratch.dataDir, 'backups', 'atelier-nord') + path.sep)).toBe(true);
  await dbLine.getByRole('button', { name: 'Reveal in Finder' }).click();
  await expect.poll(async () => (await reveals()).slice(before)).toEqual([{ via: 'reveal', path: await realpath(db.path!) }]);
  await activity.getByRole('button', { name: 'Close (⌘J)' }).click();
  await expect(activity).toBeHidden();

  // Recent Syncs: the row stays one line until Show Backups; then the same backups, Reveal for each file or folder.
  // T168: from the keyboard, the toggle keeps focus as its list opens (and closes, below).
  const recent = main(page).locator('[data-recent-syncs]');
  const toggle = recent.locator(`[data-backups-toggle="${latest!.id}"]`);
  await expect(toggle).toHaveAccessibleName('Show Backups');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const list = recent.locator(`[data-backup-list="${latest!.id}"]`);
  await expect(list).toHaveCount(0);
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toBeFocused();
  const recentDb = list.locator('[data-backup="remote-db"]');
  await expect(recentDb).toHaveAttribute('data-backup-state', 'present');

  // Deleted behind Navette's back: Reveal says so, the row reads Missing, and offers no Reveal any more.
  await rm(db.path!);
  await recentDb.getByRole('button', { name: 'Reveal in Finder' }).click();
  await expect(page.getByText('Backup not found', { exact: true })).toBeVisible();
  await expect(recentDb).toHaveAttribute('data-backup-state', 'missing');
  await expect(recentDb.getByText('Missing', { exact: true })).toBeVisible();
  await expect(recentDb.getByRole('button', { name: 'Reveal in Finder' })).toHaveCount(0);
  expect((await reveals()).slice(before)).toHaveLength(1);
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(list).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('backups list: the site page’s card and the Backups sheet, newest first, every kind and case in words, Reveal in Finder and Show Backups Folder by id (recorded, never done), refreshed after a pull (demo, T142)', async ({ page, navette }) => {
  test.setTimeout(60_000);
  await openSite(page);
  await ensureRuntime(page, 'running');
  type Item = { id: string; kind: string; state: string; path?: string; verified: boolean; userMade?: boolean; removedAt?: string };
  type Inventory = { siteId: string; totalBytes: number; items: Item[]; snapshots: string };
  const site = (await bridge<Array<{ id: string; name: string }>>(page, 'sites.list', [])).find((s) => s.name === SITE)!;
  const reveals = () =>
    navette.app.evaluate(() => ((globalThis as { __navetteEffects?: Array<{ via: string; path?: string }> }).__navetteEffects ?? []).filter((e) => e.via === 'reveal'));
  const before = (await reveals()).length;

  // The demo's inventory on scratch data: every kind, and every case the sheet words.
  const inv = await bridge<Inventory>(page, 'backups.list', [site.id]);
  expect(inv.siteId).toBe(site.id);
  expect(new Set(inv.items.map((i) => i.kind))).toEqual(new Set(['local-db-snapshot', 'local-files', 'remote-db', 'remote-files']));
  expect(inv.items.some((i) => i.userMade)).toBe(true);
  expect(inv.items.some((i) => !i.verified && !i.userMade)).toBe(true);
  expect(inv.items.some((i) => i.state === 'missing' && i.removedAt)).toBe(true);
  expect(inv.items.some((i) => i.state === 'missing' && !i.removedAt)).toBe(true);

  // Backups… on the site page's card opens the sheet (it reads the list again): the rows in the inventory's order.
  const card = main(page).locator('[data-backups-card]');
  await card.getByRole('button', { name: 'Backups…' }).click();
  const sheet = page.getByRole('dialog', { name: `Backups · ${SITE}` });
  await expect(sheet).toBeVisible();
  const list = sheet.locator('[data-backups-list="ready"]');
  const rows = list.locator('[data-backup-row]');
  await expect(rows).toHaveCount(inv.items.length);
  type Attrs = { getAttribute(name: string): string | null };
  expect(await rows.evaluateAll((els) => els.map((e) => (e as unknown as Attrs).getAttribute('data-backup-row')))).toEqual(inv.items.map((i) => i.id));
  await expect(card).toHaveAttribute('data-backups-card', 'ready');
  await expect(card).toHaveAttribute('data-backups-count', String(inv.items.length));
  for (const text of ['Yours', 'Not in this site’s sync history', 'Missing', 'Removed']) await expect(list.getByText(text, { exact: true }).first()).toBeVisible();
  // Reveal in Finder only for a file or folder that is there; every row keeps room for more actions.
  await expect(list.locator('[data-backup-row] [data-backup-actions]')).toHaveCount(inv.items.length);
  await expect(list.locator('[data-backup-reveal]')).toHaveCount(inv.items.filter((i) => i.state === 'present' && i.path).length);

  // Reveal names the item by its id; main finds it again and reveals the file in the scratch data dir's backups.
  const file = inv.items.find((i) => i.kind === 'local-files' && i.state === 'present' && i.verified)!;
  await list.locator(`[data-backup-row="${file.id}"]`).getByRole('button', { name: 'Reveal in Finder' }).click();
  await expect.poll(async () => (await reveals()).slice(before)).toEqual([{ via: 'reveal', path: await realpath(file.path!) }]);
  // Show Backups Folder: the site's folder in Navette's backups (scratch), recorded too.
  await sheet.getByRole('button', { name: 'Show Backups Folder' }).click();
  const folder = await realpath(path.join(navette.scratch.dataDir, 'backups', 'atelier-nord'));
  await expect.poll(async () => (await reveals()).slice(before + 1)).toEqual([{ via: 'reveal', path: folder }]);
  // Never a path from the renderer: the bridge refuses one, nothing is revealed.
  await expect(bridge(page, 'backups.reveal', [site.id, file.path!])).rejects.toThrow();
  await expect(bridge(page, 'backups.reveal', [site.id, '../../x'])).rejects.toThrow();
  expect((await reveals()).slice(before)).toHaveLength(2);
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();

  // A pull from staging (database and files) ends: the card reads the list again, its two backups at the top.
  const envs = (await bridge<Array<{ id: string; environments: Array<{ id: string; name: string }> }>>(page, 'sites.list', [])).find((s) => s.id === site.id)!.environments;
  const staging = envs.find((e) => e.name === 'staging')!;
  const plan = await bridge<{ id: string }>(page, 'sync.plan', [{ siteId: site.id, envId: staging.id, direction: 'pull', files: { paths: ['wp-content'] }, db: { mode: 'full' } }]);
  await bridge(page, 'sync.execute', [plan.id]);
  await expect(card).toHaveAttribute('data-backups-count', String(inv.items.length + 2), { timeout: 30_000 });
  const after = await bridge<Inventory>(page, 'backups.list', [site.id]);
  expect(after.items.slice(0, 2).map((i) => i.kind).sort()).toEqual(['local-db-snapshot', 'local-files']);

  // The site's snapshots cannot be listed (NAVETTE_DEMO_BACKUPS): the note says so, the history's snapshots read Unknown.
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_BACKUPS = 'snapshots-unreachable';
  });
  try {
    await card.getByRole('button', { name: 'Backups…' }).click();
    await expect(sheet.locator('[data-snapshots-note]')).toContainText('the site folder was not found');
    await expect(list.locator('[data-backup-state="unknown"]').first()).toBeVisible();
    await expect(list.getByText('Yours', { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_BACKUPS;
    });
  }
});

test('stays out of the way: no window on screen, no Dock icon, never frontmost', async ({ navette }) => {
  // Sampled every 500 ms since launch (fixtures.ts), so across every test above when the file runs whole.
  await navette.visibility.tick();
  const report = navette.visibility.report();
  expect(report.samples).toBeGreaterThan(1);
  expect(report.findings, formatReport(report)).toEqual([]);
  const native = await navette.app.evaluate(({ app, BrowserWindow }) => ({
    dock: app.dock?.isVisible() ?? false,
    windows: BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
  }));
  expect(native).toEqual({ dock: false, windows: [{ visible: false, focused: false }] });
});
