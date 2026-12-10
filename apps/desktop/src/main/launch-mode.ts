/*
 * How this process was launched. `NAVETTE_BACKGROUND=1` (set by the agent driver, the e2e suites
 * and implied by screenshot mode) runs the app out of the user's way: no Dock icon, no menu-bar
 * item, never shown, raised or focused, no native dialogs, no window-state or login-item writes.
 * Allowed in packaged builds too (e2e:packaged): it only hides, it grants nothing. Pure: no
 * Electron import, unit-tested in test/launch-mode.test.ts.
 */

export const NAVETTE_BACKGROUND_ENV = 'NAVETTE_BACKGROUND';
export const NAVETTE_SCREENSHOT_DIR_ENV = 'NAVETTE_SCREENSHOT_DIR';
/** `NAVETTE_BACKGROUND_WHATS_NEW=1` (e2e only): a background launch still offers What's New (T88). */
export const NAVETTE_BACKGROUND_WHATS_NEW_ENV = 'NAVETTE_BACKGROUND_WHATS_NEW';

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

/** `NAVETTE_LOGIN_SHELL=1` makes a background launch read the login shell's PATH too (manual check); `0` stops any launch from it (T94). */
export const NAVETTE_LOGIN_SHELL_ENV = 'NAVETTE_LOGIN_SHELL';

export type LoginShellPlan = { kind: 'shell' } | { kind: 'fixture' } | { kind: 'fallback'; reason: string };

/**
 * Where the PATH of host commands comes from (T94, src/main/login-path.ts): the user's login shell for a launch a
 * person made; never in background launches (agents, e2e: the fallback, unless NAVETTE_LOGIN_SHELL=1) nor in screenshot
 * mode (fixture values, whatever the env says).
 */
export function loginShellPlan(mode: LaunchMode, env: NodeJS.ProcessEnv): LoginShellPlan {
  if (mode.screenshotDir) return { kind: 'fixture' };
  const raw = env[NAVETTE_LOGIN_SHELL_ENV]?.trim().toLowerCase() ?? '';
  if (raw && ON.has(raw)) return { kind: 'shell' };
  if (raw && OFF.has(raw)) return { kind: 'fallback', reason: `not read: ${NAVETTE_LOGIN_SHELL_ENV}=${raw}` };
  if (mode.background) return { kind: 'fallback', reason: 'not read in a background launch' };
  return { kind: 'shell' };
}

/**
 * What's New at launch (T88): offered to launches a person made. A background launch offers (and records)
 * nothing unless the e2e suite sets NAVETTE_BACKGROUND_WHATS_NEW=1; screenshot mode never (its scenes stage
 * the sheets themselves).
 */
export function offersWhatsNew(mode: LaunchMode, env: NodeJS.ProcessEnv): boolean {
  if (mode.screenshotDir) return false;
  if (!mode.background) return true;
  return ON.has(env[NAVETTE_BACKGROUND_WHATS_NEW_ENV]?.trim().toLowerCase() ?? '');
}

/** Core's data dir override (`NAVETTE_DATA_DIR`): a scratch data dir (agents, e2e, screenshots, manual checks). */
export const NAVETTE_DATA_DIR_ENV = 'NAVETTE_DATA_DIR';

/**
 * T109 (CONTRACTS.md#ftp-real-host-followups): whether core may copy, once, Navette's transport files of
 * `~/.navette` (certificate and host key pins, DB bridge records, FTP modification times) into the data dir
 * (`TransportOptions.migrateFromHome`). Only a launch a person made on the default data dir: never a background
 * (agent, e2e) or screenshot launch, nor any launch with NAVETTE_DATA_DIR set, so a scratch data dir never
 * receives the user's `~/.navette` files (the CLI's rule too).
 */
export function migratesTransportFilesFromHome(mode: LaunchMode, env: NodeJS.ProcessEnv): boolean {
  if (mode.background || mode.screenshotDir) return false;
  return !env[NAVETTE_DATA_DIR_ENV]?.trim();
}
