/*
 * "Set Up in Navette" (adopt a Local site, CONTRACTS.md#adopt v2): core's types plus the pure
 * display helpers the renderer needs. Safe in the renderer: type-only imports from core.
 *
 * DEFAULT_SITES_ROOT and FOLDER_NAME_RE are copies of core's values (the renderer cannot load
 * core's runtime code); test/setup.test.ts keeps them equal.
 */
import type { AdoptPlan, LocalDbSource, Site, SiteSetupState } from '@navette/core';
import { runtimeProblemHint } from './runtime-problem.js';

export type { AdoptCopyPlan, AdoptPlan, AdoptResult, AdoptStepId, LocalDbMethod, LocalDbSource, SiteSetupState } from '@navette/core';

/** Core's `DEFAULT_SITES_ROOT` (expanded against the home folder in main). */
export const DEFAULT_SITES_ROOT = '~/LocalSites/_wordpress';

/** Core's `FOLDER_NAME_RE`: folder name of the copy under sitesRoot. */
export const FOLDER_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const FOLDER_NAME_MAX = 64;

export const LOCAL_DB_SOURCES = ['auto', 'socket', 'datadir', 'dump'] as const satisfies readonly LocalDbSource[];

export type AdoptDbSourceInfo = AdoptPlan['dbSources'][number];

/** Choices the renderer may send (no paths: sitesRoot comes from the settings, in main). */
export interface SetupOptions {
  folderName?: string;
  dbSource?: LocalDbSource;
  /** Re-import Local's database into an already set-up site (Local's tables replace the same tables, others stay). */
  reimport?: boolean;
}

/** siteId → setup state. */
export type SetupStateMap = Record<string, SiteSetupState>;

/** Where the site was copied from and when (only once adopted). */
export function adoptedFrom(site: Site): { localRoot: string; adoptedAt?: string } | undefined {
  const from = site.importedFrom;
  if (!from?.localRoot) return undefined;
  return { localRoot: from.localRoot, ...(from.adoptedAt ? { adoptedAt: from.adoptedAt } : {}) };
}

/** Problem with a folder name typed in the sheet, or undefined when valid. */
export function folderNameProblem(name: string): string | undefined {
  if (!name) return 'Enter a folder name.';
  if (name.length > FOLDER_NAME_MAX) return `At most ${FOLDER_NAME_MAX} characters.`;
  if (!FOLDER_NAME_RE.test(name)) return 'Lowercase letters, digits, - and _ only, starting with a letter or digit.';
  return undefined;
}

export const DB_SOURCE_LABELS: Record<LocalDbSource, { title: string; hint: string }> = {
  auto: { title: 'Automatic', hint: 'Best available source' },
  socket: { title: 'Local’s running MySQL', hint: 'Dumps the live database (Local must be running this site)' },
  datadir: { title: 'Local’s data folder', hint: 'Reads a copy of the MySQL files with a throwaway server' },
  dump: { title: 'SQL dump in app/sql', hint: 'The last dump Local wrote (may be old)' },
};

/** What to do about an adopt error, by core error code (the sheet shows it under the message). */
export function setupErrorHint(code: string | undefined): { hint: string; action?: 'back' | 'sites-folder' } | undefined {
  switch (code) {
    case 'ADOPT_DEST_EXISTS':
      return { hint: 'A folder with this name is already in the sites folder. Navette never overwrites it: choose another folder name.', action: 'back' };
    case 'ADOPT_DEST_UNSAFE':
      return { hint: 'The destination overlaps Local’s site folder or Local’s data. Choose a sites folder outside them.', action: 'sites-folder' };
    case 'ADOPT_BAD_FOLDER_NAME':
      return { hint: 'Use lowercase letters, digits, - and _ only.', action: 'back' };
    case 'ADOPT_NO_SPACE':
      return { hint: 'Not enough free space for the copy. Free some space or choose a sites folder on another volume.', action: 'sites-folder' };
    case 'ADOPT_SOURCE_MISSING':
      return { hint: 'Navette cannot read the site’s app/ folder in Local. Check that the site still exists in Local and that its folder is readable.' };
    case 'LOCAL_DB_SOCKET_DOWN':
    case 'LOCAL_DB_NO_SOURCE':
    case 'LOCAL_MYSQL_NOT_FOUND':
      return { hint: 'The database could not be read from Local. Choose another database source, or start the site in Local and retry.', action: 'back' };
    case 'ADOPT_START_FAILED':
      return { hint: 'DDEV could not start the copy. Check that Docker Desktop is running, then retry.' };
    case 'DOCKER_NOT_RUNNING':
      return { hint: runtimeProblemHint(code)! };
    case 'ADOPT_ALREADY_SET_UP':
      return { hint: 'This site is already set up. Re-importing the database is a separate action.' };
    default:
      return undefined;
  }
}
