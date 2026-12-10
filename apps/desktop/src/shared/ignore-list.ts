/*
 * A site's ignore list (T123, engine T122, CONTRACTS.md#sync-name-collisions): the `.navette-ignore` in its local
 * docroot, whose paths every pull and push of the site leaves out. The sync sheet shows it under "Always excluded"
 * (add and remove), and "Skip a Folder…" adds a folder of names that are one file on this Mac.
 * Pure, no imports: shared by main (the IPC schema), the renderer (the editor) and the tests.
 */

export const NAVETTE_IGNORE_FILE = '.navette-ignore';

/** Longest path the IPC takes. */
export const IGNORE_PATH_MAX = 1024;

/** One rule line of the file (blank lines and comments are not entries: core keeps them on every write). */
export interface IgnoreEntryView {
  /** 1-based line number. */
  line: number;
  /** The line as written. */
  text: string;
  /**
   * Anchored literal lines only (`/wp-content/cache/`): the docroot-relative path, with a trailing `/` for a folder.
   * What Add writes and Remove matches; a pattern (`*.log`) has none and is edited in the file itself.
   */
  path?: string;
}

/** The list as the renderer sees it: never the file's absolute path (main keeps it). */
export interface IgnoreListView {
  /** The file exists in the site folder. */
  exists: boolean;
  entries: IgnoreEntryView[];
}

export interface IgnoreAddResult {
  /** False when an equivalent rule was already there (nothing written). */
  added: boolean;
  /** The line for the path (`/wp-content/cache/`). */
  line: string;
  /** The list after the change. */
  list: IgnoreListView;
}

/**
 * T127: what `sync.ignoreAdd` takes besides the path. `topLevel`: the user confirmed a path at the top of the site
 * folder (isTopLevelIgnorePath), which every later pull and push leaves out with everything in it; main refuses such a
 * path without it (IGNORE_TOP_LEVEL).
 */
export interface IgnoreAddOptions {
  topLevel?: true;
}

/** Main's code for a top-level path sent without `topLevel: true`. */
export const IGNORE_TOP_LEVEL = 'IGNORE_TOP_LEVEL';

export interface IgnoreRemoveResult {
  removed: boolean;
  list: IgnoreListView;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * What is wrong with a docroot-relative path for the list (core's IGNORE_PATH_INVALID rules, in plain words);
 * undefined when it is fine. A trailing `/` means a folder. Since T127 also core's last rule: a path whose line would
 * not read back as the same path, i.e. one ending with whitespace other than a plain space (a no-break space: the
 * file's parser drops it, so the line would leave out another path). test/sync-name-collisions.test.ts checks these
 * rules against core's own.
 */
export function ignorePathProblem(p: string): string | undefined {
  if (p === '' || p === '/') return 'Type a path inside the site folder.';
  if (p.length > IGNORE_PATH_MAX) return 'This path is too long.';
  if (p.startsWith('/')) return 'Give a path relative to the site folder (wp-content/cache/), not one from the disk’s root.';
  if (CONTROL.test(p)) return 'A path can’t hold a line break or a control character.';
  if (/[*?[\\]/.test(p)) return `Wildcards (* ? [ \\) can’t be added here: edit ${NAVETTE_IGNORE_FILE} in the site folder for patterns.`;
  const bare = p.endsWith('/') ? p.slice(0, -1) : p;
  if (bare.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'A path can’t hold an empty, “.” or “..” part.';
  if (/[^\S ]$/.test(p)) return `A name can’t end with a special space (such as a no-break space) here: edit ${NAVETTE_IGNORE_FILE} in the site folder.`;
  return undefined;
}

/**
 * T127: a path at the top of the site folder (`wp-content/`, `backup`, `debug.log`): every later pull and push of the
 * site leaves it out, with everything in it when it is a folder (a rule without the slash matches a folder too).
 */
export function isTopLevelIgnorePath(p: string): boolean {
  const bare = p.endsWith('/') ? p.slice(0, -1) : p;
  return bare !== '' && !bare.includes('/');
}

/**
 * T127: what the sheet says before a top-level path is added (`name`: as listed). `clash`: offered by Skip a Folder…
 * for names that are one folder on this Mac, where fixing the server is the better way out.
 */
export function topLevelIgnoreWarning(name: string, clash: boolean): string {
  const what = `${name} is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it.`;
  return clash ? `${what} Renaming or removing the stray folder on the server is better.` : what;
}

/** T127: main's refusal (IGNORE_TOP_LEVEL) of a top-level path sent without `{ topLevel: true }`. */
export function topLevelIgnoreProblem(p: string): string {
  return `${p} is at the top of the site folder: every later pull and push of this site would leave it out, with everything in it. Navette adds it only once you confirm that.`;
}

/**
 * T127: a failed `sync.ignoreAdd` / `sync.ignoreRemove` in plain words. Main's argument check (INVALID_INPUT) answers
 * with the method name and zod's path: never shown; the path's problem is (ignorePathProblem), else one sentence.
 * Core's and main's own refusals (IGNORE_PATH_INVALID, IGNORE_TOP_LEVEL, SITE_NOT_SET_UP…) are sentences already.
 */
export function ignoreErrorText(err: unknown, relPath: string): string {
  const { code, message } = (typeof err === 'object' && err !== null ? err : {}) as { code?: unknown; message?: unknown };
  const problem = code === 'INVALID_INPUT' || code === 'IGNORE_PATH_INVALID' ? ignorePathProblem(relPath) : undefined;
  if (problem) return problem;
  if (code === 'INVALID_INPUT') return `Navette can’t write “${relPath}” to ${NAVETTE_IGNORE_FILE}. Edit the file in the site folder instead.`;
  return typeof message === 'string' && message ? message : String(err);
}

/** A path as typed in the editor: trimmed, without a leading `./` or `/` (the list is relative to the site folder). */
export function normalizeIgnoreInput(text: string): string {
  return text.trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}
