/*
 * Everything that hands a URL to macOS (T64): the system default browser (shell.openExternal), a chosen
 * browser (`open -b <bundleId> <url>`) and custom-scheme URIs (`open warp://…`). A background launch
 * (agents, e2e, drive, screenshot mode) never opens anything: each call is recorded and logged instead,
 * and main exposes the record as `globalThis.__navetteOpens` for the e2e suite. No Electron import.
 */

export interface UrlOpeners {
  /** The system default browser. */
  openExternal: (url: string) => Promise<void>;
  /** A browser by bundle id. */
  openInBrowser: (bundleId: string, url: string) => Promise<void>;
  /** A custom-scheme URI, handed to the app registered for it. */
  openUri: (uri: string) => Promise<void>;
}

/** One open a background launch skipped. */
export type RecordedOpen = { via: 'default'; url: string } | { via: 'browser'; bundleId: string; url: string } | { via: 'uri'; url: string };

/** Main's name for the record (e2e: `navette.app.evaluate(() => globalThis.__navetteOpens)`). */
export const RECORDED_OPENS_GLOBAL = '__navetteOpens';

/**
 * `real` for a launch a person made; a recorder for a background launch, whose `real` openers are never
 * called. The record keeps the last 200 calls.
 */
export function urlOpeners(opts: { background: boolean; real: UrlOpeners; log?: (line: string) => void }): UrlOpeners & { recorded: RecordedOpen[] } {
  const recorded: RecordedOpen[] = [];
  if (!opts.background) return { ...opts.real, recorded };
  const record = (entry: RecordedOpen): Promise<void> => {
    recorded.push(entry);
    if (recorded.length > 200) recorded.splice(0, recorded.length - 200);
    opts.log?.(`background launch: not opening ${entry.url}${entry.via === 'browser' ? ` in ${entry.bundleId}` : ''} (recorded)`);
    return Promise.resolve();
  };
  return {
    recorded,
    openExternal: (url) => record({ via: 'default', url }),
    openInBrowser: (bundleId, url) => record({ via: 'browser', bundleId, url }),
    openUri: (uri) => record({ via: 'uri', url: uri }),
  };
}
