/*
 * Quit guard (T67) over the built app (demo engines, scratch data, background launch): quitting while a
 * push runs asks first. A background launch never shows the dialog: main answers it from a script
 * (globalThis.__navetteQuitDialog, see src/main/quit-guard.ts) and records what it was asked. Its own app
 * on its own scratch data: the test ends by quitting it.
 */
import { rm } from 'node:fs/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { resetUi } from './fixtures.ts';
import { launchApp } from './lib/app.ts';
import { createScratchRoot, scratchLayout, seedScratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

const SITE = 'Atelier Nord';
/** src/main/quit-guard.ts QUIT_DIALOG_GLOBAL (e2e/ does not import app sources). */
const QUIT_DIALOG = '__navetteQuitDialog';

interface Asked {
  kind: string;
  message: string;
  detail: string;
  buttons: string[];
  answer: string;
}

interface JobRow {
  id: string;
  kind: string;
  title: string;
  status: string;
}

async function jobs(page: Page): Promise<JobRow[]> {
  const res = await page.evaluate(() =>
    (globalThis as unknown as { navette: { jobs: { list(): Promise<{ ok: boolean; value?: JobRow[] }> } } }).navette.jobs.list(),
  );
  return res.value ?? [];
}

/** Answer the next quit question with `answer` (a button label), then quit as ⌘Q / Navette › Quit Navette do (NSApp terminate:). */
async function quitAnswering(a: ElectronApplication, answer: string): Promise<void> {
  await a.evaluate(
    ({ Menu }, s) => {
      (globalThis as unknown as Record<string, { answers: string[] }>)[s.global]!.answers.push(s.answer);
      Menu.sendActionToFirstResponder('terminate:');
    },
    { global: QUIT_DIALOG, answer },
  );
}

async function asked(a: ElectronApplication): Promise<Asked[]> {
  return a.evaluate((_electron, g) => [...((globalThis as unknown as Record<string, { asked: Asked[] }>)[g]?.asked ?? [])], QUIT_DIALOG);
}

test('quit while a push runs: asked (stubbed) with the job named; Wait keeps it running; Cancel Jobs and Quit cancels it, waits, exits (T67)', async () => {
  test.setTimeout(90_000);
  const scratch = scratchLayout(await createScratchRoot('navette-e2e-quit-'));
  try {
    await seedScratch(scratch);
    const { app, page } = await launchApp(scratch);
    const pid = app.process().pid;
    const visibility = new VisibilityWatch(() => (pid ? [pid] : []), 500).start();
    try {
      await quitWhilePushing(app, page, visibility);
    } finally {
      await visibility.stop();
      await app.close().catch(() => undefined);
    }
  } finally {
    await rm(scratch.root, { recursive: true, force: true });
  }
});

async function quitWhilePushing(app: ElectronApplication, page: Page, visibility: VisibilityWatch): Promise<void> {
  const child = app.process();
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));

  // A push to production through the UI (the seeded site runs, its production is protected).
  await resetUi(page);
  const main = page.getByRole('main');
  await page.getByRole('complementary').getByRole('button', { name: SITE, exact: true }).click();
  await expect(main.getByRole('heading', { level: 1, name: SITE })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Stop', exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await main.getByRole('button', { name: 'Push', exact: true }).first().click();
  const sheet = page.getByRole('dialog', { name: `Push ${SITE}` });
  await sheet.getByRole('button', { name: /^Production/ }).click();
  await sheet.getByRole('button', { name: 'Preview Push' }).click();
  await sheet.getByRole('textbox', { name: 'Confirmation phrase' }).fill('ateliernord');
  await sheet.getByRole('button', { name: 'Push to Production' }).click();
  await expect(sheet).toBeHidden();
  await expect.poll(async () => (await jobs(page)).find((j) => j.kind === 'sync.push')?.status).toBe('running');
  const push = (await jobs(page)).find((j) => j.kind === 'sync.push')!;

  // ⌘Q while it runs: asked, with the push named and its risk spelled out; "Wait" keeps the app and the push.
  await quitAnswering(app, 'Wait');
  await expect.poll(async () => (await asked(app)).length).toBe(1);
  const [first] = await asked(app);
  expect(first).toMatchObject({ kind: 'quit', message: 'Quit Navette while a job is still running?', buttons: ['Wait', 'Cancel Jobs and Quit'], answer: 'Wait' });
  expect(first!.detail).toContain(`• Pushing ${SITE} to production`);
  expect(first!.detail).toContain('A push stopped midway can leave the server half-updated.');
  await page.waitForTimeout(500);
  expect(child.exitCode).toBeNull();
  expect((await jobs(page)).find((j) => j.id === push.id)?.status).toBe('running');
  await expect(page.getByRole('heading', { level: 1, name: SITE })).toBeVisible();

  // ⌘Q again, "Cancel Jobs and Quit": the push is cancelled, settles (demo cleanup), then the app exits.
  const closed = app.waitForEvent('close', { timeout: 30_000 });
  await quitAnswering(app, 'Cancel Jobs and Quit');
  await closed;
  await expect.poll(() => child.exitCode, { timeout: 10_000 }).toBe(0);
  expect(output).toContain('quit guard: “Cancel Jobs and Quit” chosen, cancelling 1 job(s)');
  expect(output).toContain(`quit guard: “${push.title}” ended cancelled`);
  expect(output).toMatch(/quit guard: quitting/);
  // The question came twice, never as a real dialog, and the app never showed itself.
  expect(output.match(/background launch: quit dialog skipped/g)).toHaveLength(2);
  await visibility.tick().catch(() => undefined);
  const report = visibility.report();
  expect(report.findings, formatReport(report)).toEqual([]);
}
