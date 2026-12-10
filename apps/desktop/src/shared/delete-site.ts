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
}

/** `sites.delete` options: the name as typed (checked in main against the site's name). */
export interface DeleteSiteOptions {
  confirmName: string;
}

/** A finished delete job's result. */
export interface DeleteSiteResult {
  mode: DeleteSiteMode;
  siteName: string;
  root: string;
  /** `delete`: the database export, inside the folder that went to the Trash. */
  exportFile?: string;
  /** `delete`: the size of the export in bytes. */
  exportBytes?: number;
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
