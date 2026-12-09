/*
 * Delete Site against real DDEV (T72), off by default: set NAVETTE_E2E_DDEV=1 (Docker Desktop running).
 *
 *   NAVETTE_E2E_DDEV=1 pnpm --filter desktop exec playwright test -c e2e/playwright.config.ts --project delete -g "real DDEV"
 *
 * A throwaway project only: a scratch folder (NAVETTE_E2E_DDEV_DIR, default the OS temp dir) holds a tiny
 * site named navette-e2e-del-<random>, its DDEV files written by Navette's generator (as Set Up would), and
 * a scratch registry. The app runs the real engines in a background launch (never visible) on that scratch
 * data; it starts the site, a marker table goes into its database, then Site › Delete Site… runs with the
 * name typed. Checked: the export (gzip, with the marker) is inside the folder main moved to its scratch
 * Trash (<dataDir>/trash: a background launch never uses the real Trash), DDEV no longer lists the project,
 * the registry no longer has the site. `finally`: `ddev delete -O -y` of this project only if still listed,
 * then the scratch folder goes. Never touches any other project.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron, expect, test } from '@playwright/test';
import { waitForAppReady } from './lib/app.ts';
import { APP_DIR, appEnv, assertBuilt, createScratchRoot, electronBinary, scratchLayout } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

const run = promisify(execFile);
const ENABLED = process.env.NAVETTE_E2E_DDEV === '1';
const DDEV = existsSync('/opt/homebrew/bin/ddev') ? '/opt/homebrew/bin/ddev' : 'ddev';
/** src/main/trash.ts RECORDED_TRASH_GLOBAL. */
const TRASH = '__navetteTrash';

test.skip(!ENABLED, 'real DDEV: set NAVETTE_E2E_DDEV=1 (needs Docker Desktop)');

/** Names of DDEV's projects that are this test's (nothing else is read out of the list). */
async function ourProjects(name: string): Promise<string[]> {
  const { stdout } = await run(DDEV, ['list', '-j'], { cwd: tmpdir(), timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  const { parseList } = await import('@navette/core');
  return parseList(stdout)
    .map((p) => p.name)
    .filter((n) => n === name);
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

async function jobEnd(page: Page, id: string, timeoutMs: number): Promise<{ status: string; error?: { message: string } }> {
  let last: { status: string; error?: { message: string } } | undefined;
  await expect
    .poll(
      async () => {
        last = (await bridge<Array<{ id: string; status: string; error?: { message: string } }>>(page, 'jobs.list', [])).find((j) => j.id === id);
        return last?.status;
      },
      { timeout: timeoutMs, intervals: [1000] },
    )
    .toMatch(/succeeded|failed|cancelled/);
  return last!;
}

test('real DDEV: Delete Site exports the database into the folder, removes the project, trashes the folder, forgets the site', async () => {
  test.setTimeout(15 * 60_000);
  assertBuilt();
  const suffix = randomBytes(4).toString('hex');
  const slug = `navette-e2e-del-${suffix}`;
  const name = `E2E Delete ${suffix}`;
  const parent = process.env.NAVETTE_E2E_DDEV_DIR ?? tmpdir();
  let scratch: Scratch | undefined;
  let app: ElectronApplication | undefined;
  let visibility: VisibilityWatch | undefined;
  const timings: Record<string, number> = {};
  const t0 = Date.now();
  try {
    scratch = scratchLayout(await createScratchRoot('navette-e2e-del-', parent));
    const root = path.join(scratch.sitesDir, slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    await writeFile(path.join(docroot, 'index.php'), '<?php\necho "navette e2e delete";\n');
    await mkdir(scratch.localDir, { recursive: true });
    await mkdir(scratch.localLogsDir, { recursive: true });

    // The site in a scratch registry, its DDEV files written by Navette (so it is "set up", like Set Up does).
    const core = await import('@navette/core');
    const registry = new core.SiteRegistry({ dataDir: scratch.dataDir });
    const site = await registry.addSite({
      slug,
      name,
      root,
      docroot,
      localUrl: `https://${slug}.ddev.site:8443`,
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
    });
    await core.writeProjectFiles(site);
    expect(await ourProjects(slug)).toEqual([]);

    // Real engines, background launch, scratch data.
    app = await _electron.launch({ executablePath: electronBinary(), args: [APP_DIR], cwd: APP_DIR, env: appEnv(scratch, { NAVETTE_BACKEND: 'real' }), timeout: 30_000 });
    const pid = app.process().pid;
    visibility = new VisibilityWatch(() => (pid ? [pid] : []), 500).start();
    const page = await app.firstWindow();
    await waitForAppReady(page);

    let t = Date.now();
    const start = await bridge<{ id: string }>(page, 'runtime.start', [site.id]);
    const started = await jobEnd(page, start.id, 10 * 60_000);
    expect(started.status, started.error?.message).toBe('succeeded');
    timings.start = Date.now() - t;
    await run(DDEV, ['mysql', '-e', 'CREATE TABLE navette_e2e_marker (id INT PRIMARY KEY); INSERT INTO navette_e2e_marker VALUES (72);'], { cwd: root, timeout: 120_000 });

    // Site › Delete Site… on the site shown, the name typed.
    const sidebar = page.getByRole('complementary');
    await sidebar.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name })).toBeVisible();
    expect(
      await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById('site-delete');
        item?.click();
        return !!item;
      }),
    ).toBe(true);
    const dialog = page.getByRole('dialog', { name: `Delete Site · ${name}` });
    await expect(dialog.locator('[data-delete-plan="ready"]')).toBeVisible({ timeout: 30_000 });
    await expect(dialog.locator('[data-delete-refusal]')).toHaveCount(0);
    await expect(dialog).not.toContainText('Demo');
    const button = dialog.getByRole('button', { name: 'Delete Site', exact: true });
    await expect(button).toBeDisabled();
    await dialog.getByLabel('Confirmation phrase').fill(name);
    t = Date.now();
    await button.click();
    const done = dialog.locator('[data-delete-phase="done"]');
    await expect(done).toBeVisible({ timeout: 5 * 60_000 });
    timings.delete = Date.now() - t;
    const exportName = (await done.locator('[data-delete-export]').innerText()).match(/navette-final-\d{8}-\d{6}\.sql\.gz/)?.[0];
    expect(exportName).toBeTruthy();

    // The folder went to main's scratch Trash (never the real one), with the export inside.
    const recorded = await app.evaluate((_e, g) => (globalThis as unknown as Record<string, Array<{ path: string; movedTo: string }> | undefined>)[g] ?? [], TRASH);
    expect(recorded).toHaveLength(1);
    expect(path.basename(recorded[0]!.path)).toBe(slug);
    expect(recorded[0]!.movedTo.startsWith(path.join(scratch.dataDir, 'trash') + path.sep)).toBe(true);
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    const dump = await readFile(path.join(recorded[0]!.movedTo, exportName!));
    expect(dump.length).toBeGreaterThan(0);
    const sql = gunzipSync(dump).toString('utf8');
    expect(sql).toContain('navette_e2e_marker');
    expect(sql).toContain('(72)');
    expect(await readdir(path.join(recorded[0]!.movedTo, 'app', 'public'))).toContain('index.php');

    // DDEV no longer knows the project; the registry no longer has the site.
    expect(await ourProjects(slug)).toEqual([]);
    expect(await new core.SiteRegistry({ dataDir: scratch.dataDir }).getSite(site.id)).toBeUndefined();
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(sidebar.getByRole('button', { name, exact: true })).toHaveCount(0);

    await visibility.tick();
    const report = visibility.report();
    expect(report.findings, formatReport(report)).toEqual([]);
  } finally {
    await visibility?.stop().catch(() => undefined);
    await app?.close().catch(() => undefined);
    // Only this test's project, and only if it is still there.
    const left = await ourProjects(slug).catch(() => [slug]);
    if (left.length > 0) await run(DDEV, ['delete', '-O', '-y', slug], { cwd: tmpdir(), timeout: 10 * 60_000 }).catch((err: unknown) => console.error(`cleanup: ddev delete ${slug} failed: ${String(err)}`));
    if (scratch) await rm(scratch.root, { recursive: true, force: true });
    timings.total = Date.now() - t0;
    console.log(`delete-ddev ${slug}: ${JSON.stringify(timings)}; left in ddev list: ${(await ourProjects(slug).catch(() => ['?'])).length}`);
  }
});
