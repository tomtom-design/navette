/*
 * How this process was launched. `NAVETTE_BACKGROUND=1` (set by the agent driver, the e2e suites
 * and implied by screenshot mode) runs the app out of the user's way: no Dock icon, no menu-bar
 * item, never shown, raised or focused, no native dialogs, no window-state or login-item writes.
 * Allowed in packaged builds too (e2e:packaged): it only hides, it grants nothing. Pure: no
 * Electron import, unit-tested in test/launch-mode.test.ts.
 */

export const NAVETTE_BACKGROUND_ENV = 'NAVETTE_BACKGROUND';
export const NAVETTE_SCREENSHOT_DIR_ENV = 'NAVETTE_SCREENSHOT_DIR';

export interface LaunchMode {
  /** Agent / test launch: invisible to the person at the Mac (see the file comment). */
  background: boolean;
  /** Dev-only capture mode: stage the screenshot scenes, save PNGs here, quit. Implies `background`. */
  screenshotDir?: string;
  warning?: string;
}

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['', '0', 'false', 'no', 'off']);

export function launchMode(opts: { isPackaged: boolean; env: NodeJS.ProcessEnv }): LaunchMode {
  const screenshotDir = opts.isPackaged ? undefined : opts.env[NAVETTE_SCREENSHOT_DIR_ENV]?.trim() || undefined;
  const raw = opts.env[NAVETTE_BACKGROUND_ENV]?.trim().toLowerCase() ?? '';
  let background = ON.has(raw);
  let warning: string | undefined;
  if (!background && !OFF.has(raw)) {
    warning = `${NAVETTE_BACKGROUND_ENV}=${opts.env[NAVETTE_BACKGROUND_ENV]} ignored: expected 1 or 0`;
  }
  // Screenshot mode never shows its window either.
  if (screenshotDir) background = true;
  return { background, ...(screenshotDir ? { screenshotDir } : {}), ...(warning ? { warning } : {}) };
}
