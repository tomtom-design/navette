/*
 * Finder reveals and clipboard writes from main (T70: a saved job log's Reveal in Finder and Copy; a site's
 * Reveal in Finder). A background launch (agents, e2e, drive, screenshot mode) never shows Finder nor touches
 * the user's clipboard: each call is recorded and logged instead, and main exposes the record as
 * `globalThis.__navetteEffects` for the e2e suite, as url-opener.ts does for URLs. No Electron import.
 */

export interface DesktopEffects {
  /** Show a file or folder selected in a Finder window. */
  revealInFinder: (p: string) => void;
  /** Electron's clipboard.writeText resolves once written. */
  writeClipboard: (text: string) => void | Promise<void>;
}

/** One effect a background launch skipped. `text`: the first RECORDED_TEXT_CHARS characters only. */
export type RecordedEffect = { via: 'reveal'; path: string } | { via: 'clipboard'; chars: number; text: string };

/** Main's name for the record (e2e: `navette.app.evaluate(() => globalThis.__navetteEffects)`). */
export const RECORDED_EFFECTS_GLOBAL = '__navetteEffects';
const RECORDED_TEXT_CHARS = 4000;

/** `real` for a launch a person made; a recorder for a background launch (the last 200 calls), whose `real` is never called. */
export function desktopEffects(opts: { background: boolean; real: DesktopEffects; log?: (line: string) => void }): DesktopEffects & { recorded: RecordedEffect[] } {
  const recorded: RecordedEffect[] = [];
  if (!opts.background) return { ...opts.real, recorded };
  const record = (entry: RecordedEffect, line: string): void => {
    recorded.push(entry);
    if (recorded.length > 200) recorded.splice(0, recorded.length - 200);
    opts.log?.(`background launch: ${line} (recorded)`);
  };
  return {
    recorded,
    revealInFinder: (p) => record({ via: 'reveal', path: p }, `not revealing ${p.split('/').pop() ?? p} in Finder`),
    writeClipboard: (text) =>
      record({ via: 'clipboard', chars: text.length, text: text.slice(0, RECORDED_TEXT_CHARS) }, `not writing ${text.length} characters to the clipboard`),
  };
}
