/*
 * Dev-only Chrome DevTools Protocol port, so agents (e2e/drive.ts) can attach to a running dev app:
 * `NAVETTE_DEBUG_PORT=9333 pnpm --filter desktop dev`. Never in a packaged build, which also refuses
 * the debugging switches given on its command line (packagedDebugGuard). Pure: no Electron import,
 * unit-tested in test/debug.test.ts; e2e/packaged.spec.ts checks the packaged app.
 */

export const NAVETTE_DEBUG_PORT_ENV = 'NAVETTE_DEBUG_PORT';

export interface DebugSwitches {
  /** Chromium switches to append before `app` is ready (empty: debugging stays off). */
  switches: Array<[name: string, value: string]>;
  warning?: string;
}

/** Switches for the CDP port: only when unpackaged and NAVETTE_DEBUG_PORT is a port in 1024-65535. */
export function debugSwitches(opts: { isPackaged: boolean; env: NodeJS.ProcessEnv }): DebugSwitches {
  if (opts.isPackaged) return { switches: [] };
  const raw = opts.env[NAVETTE_DEBUG_PORT_ENV]?.trim();
  if (!raw) return { switches: [] };
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 1024 && port <= 65535)) {
    return { switches: [], warning: `${NAVETTE_DEBUG_PORT_ENV}=${raw} ignored: expected a port between 1024 and 65535` };
  }
  return {
    switches: [
      ['remote-debugging-port', String(port)],
      // Loopback only (Chromium's default, made explicit): the protocol has no authentication.
      ['remote-debugging-address', '127.0.0.1'],
    ],
  };
}

/**
 * Chromium switches that open a DevTools protocol endpoint (CDP over TCP or over fds 3/4). Fuses do
 * not cover them: a packaged build removes them before `app` is ready (packagedDebugGuard).
 */
export const REFUSED_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address'] as const;

/** Node inspector arguments: ignored by a packaged build's Electron (EnableNodeCliInspectArguments fuse off). */
const INSPECT_ARG_RE = /^--(?:inspect|inspect-brk|inspect-port|inspect-wait|inspect-publish-uid|debug|debug-brk|debug-port)(?:=|$)/;

export interface PackagedDebugGuard {
  /** Switches to remove from `app.commandLine` (present on this launch). */
  remove: string[];
  /** Node inspector arguments seen on the command line (names only), for the log line. */
  inspect: string[];
}

/**
 * Packaged builds refuse remote debugging, whatever the command line says: the CDP switches present
 * are removed (the caller then checks they are gone, or quits), and --inspect* is reported (the fuse
 * already makes Electron ignore it). Unpackaged builds: nothing (NAVETTE_DEBUG_PORT, debugSwitches).
 * Names only, never values.
 */
export function packagedDebugGuard(opts: { isPackaged: boolean; argv: readonly string[]; hasSwitch: (name: string) => boolean }): PackagedDebugGuard {
  if (!opts.isPackaged) return { remove: [], inspect: [] };
  const remove = REFUSED_SWITCHES.filter((s) => opts.hasSwitch(s) || opts.argv.some((a) => a === `--${s}` || a.startsWith(`--${s}=`)));
  const inspect = [...new Set(opts.argv.filter((a) => INSPECT_ARG_RE.test(a)).map((a) => a.split('=')[0]!))];
  return { remove, inspect };
}
