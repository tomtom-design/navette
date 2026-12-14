/*
 * T124: a click outside closes only a read-only sheet; a sheet that holds work or typing closes through its own
 * buttons. The Pull/Push sheet takes Escape only on its first screen with nothing in progress; while it starts the
 * site, builds or shows a preview, or starts the run, its X and Back stay and say what closing does, and menu
 * commands that replace sheets leave it open. Lib level: the table every sheet hands the shared Sheet's
 * `dismissOnOutsideClick`, and the Pull/Push sheet's rule per phase. The window side (a click on the dimmed window,
 * Escape, X) is in e2e/smoke.spec.ts.
 */
import { describe, expect, it } from 'vitest';
import { OUTSIDE_CLICK_CLOSES, syncSheetClose } from '../src/renderer/src/lib/sheet-dismiss.js';
import type { SyncSheetCloseInput } from '../src/renderer/src/lib/sheet-dismiss.js';
import type { Sheet } from '../src/renderer/src/lib/store.js';

/**
 * Sheets that hold work (a plan, a running job) or typed input: Templates is a tab of Settings. T147: Import Database…'s
 * confirmation is answered by its buttons (or Escape: Cancel), never by a stray click.
 */
const WORK: Array<Sheet['kind']> = ['sync', 'new-site', 'delete', 'import', 'setup', 'deploy', 'env', 'settings', 'runtime', 'db-import'];
/**
 * Read-only: notes, a log, About, the updates report, the Log In As list (a click opens WP Admin, nothing typed), a site's
 * backups (T142: Reveal in Finder and Show Backups Folder only).
 */
const READ_ONLY: Array<Sheet['kind']> = ['release-notes', 'whats-new', 'update-notes', 'job-log', 'about', 'login-as', 'site-updates', 'updates-overview', 'backups'];

describe('OUTSIDE_CLICK_CLOSES (each sheet’s dismissOnOutsideClick)', () => {
  it('a click outside never closes Pull/Push, New Site, Delete Site, Import, Set Up, Deploy, an environment, Settings (Templates) or Change PHP', () => {
    for (const kind of WORK) expect(OUTSIDE_CLICK_CLOSES[kind], kind).toBe(false);
  });

  it('read-only sheets keep closing on a click outside: Release Notes, What’s New, logs, About, Site Updates, Log In As', () => {
    for (const kind of READ_ONLY) expect(OUTSIDE_CLICK_CLOSES[kind], kind).toBe(true);
  });

  it('every kind of sheet is decided, none twice', () => {
    expect(Object.keys(OUTSIDE_CLICK_CLOSES).sort()).toEqual([...WORK, ...READ_ONLY].sort());
  });
});

const at = (input: Partial<SyncSheetCloseInput>): SyncSheetCloseInput => ({ step: 'configure', flow: 'idle', running: false, direction: 'pull', ...input });

describe('syncSheetClose (Pull/Push: Escape, X, Back, menu commands)', () => {
  it('first screen, nothing in progress: Escape closes; X is a plain Close; menu commands may replace it', () => {
    for (const flow of ['idle', 'needs-start', 'error'] as const) {
      expect(syncSheetClose(at({ flow })), flow).toEqual({ escape: true, holdsWork: false });
    }
  });

  it('starting the site for the preview: Escape does nothing; X and Back say the site keeps starting', () => {
    expect(syncSheetClose(at({ step: 'preview', flow: 'starting' }))).toEqual({
      escape: false,
      holdsWork: true,
      closeHint: 'Close without pulling. The site keeps starting (see Activity).',
      backHint: 'Back to the options. The site keeps starting (see Activity).',
    });
  });

  it('building the preview: Escape does nothing; X and Back say they stop it (T125: main cancels its job)', () => {
    expect(syncSheetClose(at({ step: 'preview', flow: 'planning', direction: 'push' }))).toEqual({
      escape: false,
      holdsWork: true,
      closeHint: 'Close and stop the preview. Nothing is pushed.',
      backHint: 'Back to the options. The preview stops.',
    });
    expect(syncSheetClose(at({ step: 'preview', flow: 'planning' })).closeHint).toBe('Close and stop the preview. Nothing is pulled.');
  });

  it('a preview shown (or a start that failed): Escape does nothing; X closes without running it', () => {
    expect(syncSheetClose(at({ step: 'preview', flow: 'ready' }))).toEqual({ escape: false, holdsWork: true, closeHint: 'Close without pulling.' });
    expect(syncSheetClose(at({ step: 'preview', flow: 'error', direction: 'push' }))).toEqual({ escape: false, holdsWork: true, closeHint: 'Close without pushing.' });
  });

  it('the run starting: Escape does nothing; X says the pull or push keeps running in Activity', () => {
    expect(syncSheetClose(at({ step: 'preview', flow: 'ready', running: true }))).toEqual({
      escape: false,
      holdsWork: true,
      closeHint: 'Close. The pull keeps running in Activity.',
    });
    expect(syncSheetClose(at({ step: 'preview', flow: 'ready', running: true, direction: 'push' })).closeHint).toBe('Close. The push keeps running in Activity.');
  });
});
