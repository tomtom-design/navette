/*
 * How a sheet closes besides its own buttons (T124). A click on the dimmed window around a sheet closes it only when
 * the sheet is read-only: one that holds work (a plan, a running job) or typing closes through its X, Cancel or
 * Done, so a stray click never loses it. Escape stays each sheet's own rule (the Sheet's onClose), and only the top
 * sheet of the stack takes it (T112). Pure: tested in vitest's node environment (test/sheet-dismiss.test.ts).
 */
import type { SyncDirection } from '../../../shared/types';
import type { StartThenPlanState } from './start-then-plan';
import type { Sheet } from './store';

/**
 * Each sheet's `dismissOnOutsideClick`. Every kind is listed, so a new sheet decides too: `false` unless it is
 * read-only. Settings holds the Templates editor and typed credentials; Log In As only lists users to pick.
 */
export const OUTSIDE_CLICK_CLOSES: Readonly<Record<Sheet['kind'], boolean>> = {
  sync: false,
  import: false,
  env: false,
  setup: false,
  runtime: false,
  'new-site': false,
  deploy: false,
  settings: false,
  delete: false,
  about: true,
  'job-log': true,
  'login-as': true,
  'release-notes': true,
  'whats-new': true,
  'update-notes': true,
  'site-updates': true,
  'updates-overview': true,
  // T147: an alert before an import into the site's database; only its buttons (or Escape: Cancel) answer it.
  'db-import': false,
  // T142: a site's backups, read-only (Reveal in Finder, Show Backups Folder).
  backups: true,
};

export interface SyncSheetCloseInput {
  /** The options (first screen), or the start, preview or failed start that replaced them. */
  step: 'configure' | 'preview';
  flow: StartThenPlanState<unknown>['phase'];
  /** The run was asked for and has not answered yet (the sheet closes itself and opens Activity once it has). */
  running: boolean;
  direction: SyncDirection;
}

export interface SyncSheetClose {
  /** Escape closes the sheet: on the first screen only, with nothing in progress. */
  escape: boolean;
  /**
   * Starting the site, building or showing a preview, or starting the run: menu commands that replace sheets
   * (Settings…, Import from Local…) leave it open, as they leave a form with unsaved edits (T100's `sheetUnsaved`).
   */
  holdsWork: boolean;
  /** The X's tooltip (its name stays "Close"): what closing does now. None: a plain Close. */
  closeHint?: string;
  /** Back's tooltip while the site starts or the preview is built. */
  backHint?: string;
}

const STARTING = 'The site keeps starting (see Activity).';

/**
 * The Pull/Push sheet's ways out in each phase (T124). Closing never stops a start or a run: they are the user's. A
 * preview being built stops (T125: its plan job is cancelled in main, which lets go of the connection), and so does
 * Back, so the hints say "stop".
 */
export function syncSheetClose({ step, flow, running, direction }: SyncSheetCloseInput): SyncSheetClose {
  const doing = direction === 'pull' ? 'pulling' : 'pushing';
  if (running) return { escape: false, holdsWork: true, closeHint: `Close. The ${direction} keeps running in Activity.` };
  if (step === 'configure') return { escape: true, holdsWork: false };
  if (flow === 'starting') return { escape: false, holdsWork: true, closeHint: `Close without ${doing}. ${STARTING}`, backHint: `Back to the options. ${STARTING}` };
  if (flow === 'planning') {
    return { escape: false, holdsWork: true, closeHint: `Close and stop the preview. Nothing is ${direction}ed.`, backHint: 'Back to the options. The preview stops.' };
  }
  return { escape: false, holdsWork: true, closeHint: `Close without ${doing}.` };
}
