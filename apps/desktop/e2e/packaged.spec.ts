/*
 * The dev-only debugging surface must stay out of the packaged app. Runs the release build from
 * `pnpm --filter desktop package` (the `e2e:packaged` script packages first) with
 * NAVETTE_DEBUG_PORT set, on scratch data: no CDP listener on that port, no window.__navetteDebug.
 * The same probe against the unpackaged build is the positive control. Both run in the background
 * (NAVETTE_BACKGROUND=1, from an LSUIElement copy of the bundle: lib/background-app.ts), and the
 * packaged one is watched for an on-screen window, a Dock icon or focus.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { _electron, expect, test } from '@playwright/test';
import { backgroundExecutable } from './lib/background-app.ts';
import { APP_DIR, appEnv, assertBuilt, createScratchRoot, electronBinary, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

const PACKAGED_BINARY = path.join(APP_DIR, 'release', 'mac-arm64', 'Navette.app', 'Contents', 'MacOS', 'Navette');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === 'object' ? resolve(addr.port) : reject(new Error('no port'))));
    });
  });
}

async function cdpAnswers(port: number, host = '127.0.0.1'): Promise<boolean> {
  try {
    return (await fetch(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

/** This Mac's first non-loopback IPv4 address, if any (to prove the port is loopback-only). */
function lanAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flat()
    .find((i) => i?.family === 'IPv4' && !i.internal)?.address;
}

let scratch: Scratch;

test.beforeAll(async () => {
  scratch = scratchLayout(await createScratchRoot('navette-packaged-'));
  await seedScratch(scratch);
});

test.afterAll(async () => {
  if (scratch) await rm(scratch.root, { recursive: true, force: true });
});

test('control: the unpackaged build opens CDP on NAVETTE_DEBUG_PORT, loopback only', async () => {
  assertBuilt();
  const port = await freePort();
  const child = spawn(electronBinary(), [APP_DIR], { cwd: APP_DIR, env: appEnv(scratch, { NAVETTE_DEBUG_PORT: String(port) }), stdio: 'ignore' });
  try {
    await expect.poll(() => cdpAnswers(port), { timeout: 20_000 }).toBe(true);
    const lan = lanAddress();
    if (lan) expect(await cdpAnswers(port, lan)).toBe(false);
  } finally {
    child.kill('SIGTERM');
  }
});

test('the packaged app ignores NAVETTE_DEBUG_PORT and exposes no dev hook', async () => {
  test.skip(!existsSync(PACKAGED_BINARY), `no packaged app at ${PACKAGED_BINARY}: pnpm --filter desktop package`);
  const port = await freePort();
  const app = await _electron.launch({
    executablePath: backgroundExecutable(PACKAGED_BINARY),
    args: [],
    env: appEnv(scratch, { NAVETTE_DEBUG_PORT: String(port) }),
    timeout: 30_000,
  });
  const pid = app.process().pid;
  const visibility = new VisibilityWatch(() => (pid ? [pid] : []), 300).start();
  try {
    const page = await app.firstWindow();
    // Fully started: the renderer has loaded the scratch registry.
    await expect(page.getByRole('complementary').getByRole('button', { name: 'Atelier Nord' })).toBeVisible({ timeout: 20_000 });
    expect(await app.evaluate(({ app: electronApp }) => electronApp.isPackaged)).toBe(true);
    // Playwright opens its own debugging port (0 = random); NAVETTE_DEBUG_PORT must not replace it.
    expect(await app.evaluate(({ app: electronApp }) => electronApp.commandLine.getSwitchValue('remote-debugging-port'))).not.toBe(String(port));
    expect(await cdpAnswers(port)).toBe(false);
    expect(await page.evaluate(() => typeof (globalThis as { __navetteDebug?: unknown }).__navetteDebug)).toBe('undefined');
    // NAVETTE_BACKGROUND=1 works in a packaged build too: it only hides.
    await visibility.tick();
    const report = await visibility.stop();
    expect(report.samples).toBeGreaterThan(1);
    expect(report.findings, formatReport(report)).toEqual([]);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))).toEqual([false]);
  } finally {
    await visibility.stop();
    await app.close().catch(() => undefined);
  }
});
