/*
 * Launching and finding the app window, shared by the e2e suite (Playwright `_electron`) and the
 * agent driver (CDP attach). Plain-node compatible: erasable TypeScript, .ts import extensions.
 */
import type { Browser, ElectronApplication, Page } from '@playwright/test';
import { _electron } from '@playwright/test';
import { APP_DIR, appEnv, assertBuilt, electronBinary } from './scratch.ts';
import type { Scratch } from './scratch.ts';

/** The renderer page (file:// build or the dev server), never a DevTools window. */
export function isAppUrl(url: string): boolean {
  return /\/renderer\/index\.html(?:[?#].*)?$/.test(url) || /^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/?(?:[?#].*)?$/.test(url);
}

/**
 * Wait until the renderer has bootstrapped (dev hook installed, sites loaded). The hook exists only
 * in an unpackaged app: a packaged build never becomes "ready" here.
 */
export async function waitForAppReady(page: Page, timeoutMs = 20_000): Promise<void> {
  // A function, not a string: the renderer's CSP forbids eval, which string predicates need.
  await page.waitForFunction(
    () => {
      const hook = (globalThis as { __navetteDebug?: { state(): { sitesLoaded: boolean } } }).__navetteDebug;
      return !!hook && hook.state().sitesLoaded;
    },
    undefined,
    { timeout: timeoutMs, polling: 100 },
  );
}

/** The renderer store through the dev hook (undefined when the hook is absent). */
export async function debugState<T = Record<string, unknown>>(page: Page): Promise<T | undefined> {
  return page.evaluate(() => {
    const hook = (globalThis as { __navetteDebug?: { state(): unknown } }).__navetteDebug;
    return hook ? hook.state() : undefined;
  }) as Promise<T | undefined>;
}

/** The app page among a CDP-connected browser's pages (waits briefly for the window to open). */
export async function findAppPage(browser: Browser, timeoutMs = 15_000): Promise<Page> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => isAppUrl(p.url()));
    if (page) return page;
    if (Date.now() > end) {
      const urls = browser.contexts().flatMap((c) => c.pages().map((p) => p.url()));
      throw new Error(`no Navette window among ${urls.length} page(s): ${urls.join(', ') || '(none)'}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Launch the built app on scratch data with demo engines (e2e); `extraEnv` e.g. NAVETTE_EXPERIMENTAL_FTP=1. */
export async function launchApp(s: Scratch, extraEnv: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  assertBuilt();
  const app = await _electron.launch({
    executablePath: electronBinary(),
    args: [APP_DIR],
    cwd: APP_DIR,
    env: appEnv(s, extraEnv),
    timeout: 30_000,
  });
  const page = await app.firstWindow();
  await waitForAppReady(page);
  return { app, page };
}
