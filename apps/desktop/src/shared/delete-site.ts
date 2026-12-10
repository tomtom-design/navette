/*
 * Delete Site / Remove from Navette (T72): what the sheet shows and the job reports. Main computes
 * everything (src/main/service/delete-site.ts, src/main/service/delete-guard.ts); the renderer sends the
 * site id and the name typed, never a path. Pure: safe in the renderer.
 */

/** The job that deletes a site, or removes it from Navette only (`meta.action`: 'delete' | 'remove'). */
export const DELETE_SITE_JOB_KIND = 'site.delete';

/**
 * - `delete`: a site set up in Navette (its own folder, Navette's DDEV project): export, stop, remove the
 *   DDEV project, folder to the Trash, then out of the registry.
 * - `remove`: anything else (a Local import not set up yet, a DDEV project Navette did not write): out of
 *   the registry only, nothing deleted on disk.
 */
export type DeleteSiteMode = 'delete' | 'remove';

/**
 * What the sheet offers (T101): a mode, or `unknown` when Navette cannot tell whether the site is set up (its
 * folder or its setup cannot be read): neither Delete nor Remove from Navette, only the reason (`refusal`).
 */
export type DeletePlanMode = DeleteSiteMode | 'unknown';

export type DeleteStepId = 'check' | 'export' | 'stop' | 'remove-ddev' | 'trash' | 'forget';

/** A step of the job; its `step-start` title is `title` (stable: the sheet follows the job by title). */
export interface DeleteStep {
  id: DeleteStepId;
  title: string;
}

export const DELETE_STEPS: readonly DeleteStep[] = [
  { id: 'check', title: 'Check the site folder and its DDEV project' },
  { id: 'export', title: 'Export the database' },
  { id: 'stop', title: 'Stop the site' },
  { id: 'remove-ddev', title: 'Remove the DDEV project' },
  { id: 'trash', title: 'Move the site folder to the Trash' },
  { id: 'forget', title: 'Remove from Navette' },
];

export const REMOVE_STEPS: readonly DeleteStep[] = [{ id: 'forget', title: 'Remove from Navette' }];

export function deleteSteps(mode: DeleteSiteMode): readonly DeleteStep[] {
  return mode === 'delete' ? DELETE_STEPS : REMOVE_STEPS;
}

/** File name pattern of the export, as the sheet shows it. */
export const EXPORT_FILE_PATTERN = 'navette-final-<date>.sql.gz';

const pad = (n: number) => String(n).padStart(2, '0');

/** `navette-final-YYYYMMDD-HHMMSS.sql.gz` (local time), written at the top of the site folder. */
export function exportFileName(at: Date): string {
  const d = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const t = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `navette-final-${d}-${t}.sql.gz`;
}

export const EXPORT_FILE_RE = /^navette-final-\d{8}-\d{6}\.sql\.gz$/;

/** The typed confirmation: the site's name exactly (surrounding spaces ignored). Main checks it again. */
export function deleteNameConfirmed(siteName: string, typed: string): boolean {
  const name = siteName.trim();
  return name !== '' && typed.trim() === name;
}

/** Why a site is not set up in Navette (the Remove from Navette variant says what stays on disk). */
export type RemoveReason = 'local' | 'foreign-ddev' | 'not-set-up';

/** What `sites.deletePlan` answers: read-only, computed in main. Paths are for display only. */
export interface DeleteSitePlanView {
  siteId: string;
  siteName: string;
  mode: DeletePlanMode;
  /** None for `unknown`. */
  steps: readonly DeleteStep[];
  /** The folder that goes to the Trash (`delete`), or the one that stays (`remove`). */
  root: string;
  /** `remove`: why only the registry entry goes. */
  removeReason?: RemoveReason;
  /** The Local folder the site was copied from ("Copied from", a frozen backup): never touched. */
  copiedFrom?: string;
  /**
   * A safety rule that refuses the delete (main refuses it again in the job): the button stays disabled.
   * `unknown` mode: rule `setup-unknown`, the plain reason.
   */
  refusal?: { rule: string; message: string };
  /** Title of another job holding the site: the delete waits until it ends. */
  busy?: string;
  /** Demo engines: nothing is deleted, the site is only hidden until the next launch. */
  demo?: boolean;
  /**
   * T117: an earlier delete of this site got past `ddev delete` and stopped. `delete` mode: Try Again resumes it
   * (`refusal` / `busy` block it), Remove from Navette is offered too (`busy` blocks it); `remove` mode (the folder
   * is gone): what was done before.
   */
  resume?: DeleteResumeView;
}

/** T117: what an earlier delete that got past `ddev delete` had done, and why it stopped. */
export interface DeleteResumeView {
  /** `project-removed`: exported and the DDEV project removed, the folder still there. `trashed`: the folder is in the Trash too. */
  stage: 'project-removed' | 'trashed';
  /** The export read back before the project was removed, at the top of the site folder. */
  exportFile: string;
  exportBytes: number;
  /** When the DDEV project was removed (ISO). */
  projectRemovedAt: string;
  /** Why the last attempt stopped: its step, its error code, the plain reason. */
  failure?: { step: DeleteStepId; code: string; reason: string };
}

/** What stopped, by step, in the sheet's sentence about a stopped delete. */
const RESUME_STOPPED: Record<DeleteStepId, string> = {
  check: 'checking the site folder again failed',
  export: 'reading its database export back failed',
  stop: 'the delete then stopped',
  'remove-ddev': 'the delete then stopped',
  trash: 'moving the folder to the Trash failed',
  forget: 'removing it from Navette failed',
};

/** T117: the plain sentence the sheet shows for a delete that got past `ddev delete` and stopped. */
export function resumeSentence(r: DeleteResumeView): string {
  const reason = r.failure ? r.failure.reason.trim().replace(/[.\s]+$/, '') : '';
  if (r.stage === 'trashed') {
    const done = 'The site’s database was exported, its DDEV project deleted and its folder moved to the Trash';
    return reason ? `${done}; removing it from Navette failed: ${reason}.` : `${done}; it is still listed in Navette.`;
  }
  const done = 'The site’s database was exported and its DDEV project deleted';
  if (!r.failure) return `${done}; the folder was not moved to the Trash yet.`;
  return `${done}; ${RESUME_STOPPED[r.failure.step]}${reason ? `: ${reason}` : ''}.`;
}

/**
 * `sites.delete` options: the name as typed (checked in main against the site's name). `action: 'remove'` (T117):
 * Remove from Navette for a set-up site whose delete got past `ddev delete` (main checks its record and DDEV).
 */
export interface DeleteSiteOptions {
  confirmName: string;
  action?: 'remove';
}

/** A finished delete job's result. */
export interface DeleteSiteResult {
  mode: DeleteSiteMode;
  siteName: string;
  root: string;
  /** `delete`: the database export, inside the folder that went to the Trash. `remove` after a stopped delete (T117): the export left in the folder. */
  exportFile?: string;
  /** `delete`: the size of the export in bytes. */
  exportBytes?: number;
  /** T117: a delete that resumed an earlier one: its export is the earlier attempt's (read back again, not made again). */
  resumed?: boolean;
  demo?: boolean;
}

/** Error codes of the delete job (`error.details` carries `exportFile` / `projectRemoved` where it applies). */
export const DELETE_ERROR_CODES = [
  'DELETE_REFUSED',
  'DELETE_DDEV_MISMATCH',
  'DELETE_EXPORT_FAILED',
  'DELETE_STOP_FAILED',
  'DELETE_REMOVE_FAILED',
  'DELETE_TRASH_FAILED',
  'DELETE_REGISTRY_FAILED',
] as const;
