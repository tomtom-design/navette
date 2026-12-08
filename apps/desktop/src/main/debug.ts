/*
 * Dev-only Chrome DevTools Protocol port, so agents (e2e/drive.ts) can attach to a running dev app:
 * `NAVETTE_DEBUG_PORT=9333 pnpm --filter desktop dev`. Never in a packaged build. Pure: no Electron
 * import, unit-tested in test/debug.test.ts.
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
