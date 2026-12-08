/*
 * The one way agents and tests launch a PACKAGED Navette (release/mac-arm64/Navette.app, built by
 * `release:build:unsigned` or `package`). Its executable path is not exported: every launch goes
 * through `packagedLaunch()`, which
 * - runs the LSUIElement clone of the bundle (background-app.ts: no Dock icon, not even briefly), and
 * - adds AGENT_PACKAGED_SWITCHES: `--use-mock-keychain`. The packaged app has the EnableCookieEncryption
 *   fuse on (scripts/fuses.js), so Chromium's OSCrypt would otherwise read or create a "Navette Safe
 *   Storage" item in the login Keychain, and macOS asks for the login password whenever the item was
 *   written by an earlier (differently signed, e.g. ad hoc) build. With the switch, OSCrypt keeps its
 *   key in an in-memory mock keychain; Electron's safeStorage uses the same OSCrypt key, so nothing
 *   reaches the login Keychain (and no update check runs: NAVETTE_BACKGROUND=1 disables the updater).
 * test/agent-launch.test.ts fails if a file in e2e/ or scripts/ names the packaged executable or
 * passes the switch itself instead of using this helper.
 *
 * Plain-node compatible: erasable TypeScript only.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { backgroundExecutable } from './background-app.ts';
import { APP_DIR } from './scratch.ts';

/** The packaged bundle (fuses:check and codesign read it; never launch it directly). */
export const PACKAGED_APP = path.join(APP_DIR, 'release', 'mac-arm64', 'Navette.app');
const PACKAGED_BINARY = path.join(PACKAGED_APP, 'Contents', 'MacOS', 'Navette');

/** Chromium switches every agent launch of a packaged build carries (see the file comment). */
export const AGENT_PACKAGED_SWITCHES: readonly string[] = ['--use-mock-keychain'];

export function packagedAppBuilt(app: string = PACKAGED_APP): boolean {
  return existsSync(path.join(app, 'Contents', 'MacOS', path.basename(app, '.app')));
}

/**
 * Executable and arguments of an agent launch of the packaged app: the LSUIElement clone, the agent
 * switches first, then `args`. `toBackground` is replaceable for tests (default: the cached clone).
 */
export function packagedLaunch(
  args: readonly string[] = [],
  opts: { binary?: string; toBackground?: (executable: string) => string } = {},
): { executable: string; args: string[] } {
  const toBackground = opts.toBackground ?? ((exe: string) => backgroundExecutable(exe));
  return {
    executable: toBackground(opts.binary ?? PACKAGED_BINARY),
    args: [...AGENT_PACKAGED_SWITCHES, ...args.filter((a) => !AGENT_PACKAGED_SWITCHES.includes(a))],
  };
}
