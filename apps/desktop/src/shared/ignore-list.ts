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

export interface IgnoreRemoveResult {
  removed: boolean;
  list: IgnoreListView;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * What is wrong with a docroot-relative path for the list (core's IGNORE_PATH_INVALID rules, in plain words);
 * undefined when it is fine. A trailing `/` means a folder.
 */
export function ignorePathProblem(p: string): string | undefined {
  if (p === '' || p === '/') return 'Type a path inside the site folder.';
  if (p.length > IGNORE_PATH_MAX) return 'This path is too long.';
  if (p.startsWith('/')) return 'Give a path relative to the site folder (wp-content/cache/), not one from the disk’s root.';
  if (CONTROL.test(p)) return 'A path can’t hold a line break or a control character.';
  if (/[*?[\\]/.test(p)) return `Wildcards (* ? [ \\) can’t be added here: edit ${NAVETTE_IGNORE_FILE} in the site folder for patterns.`;
  const bare = p.endsWith('/') ? p.slice(0, -1) : p;
  if (bare.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'A path can’t hold an empty, “.” or “..” part.';
  return undefined;
}

/** A path as typed in the editor: trimmed, without a leading `./` or `/` (the list is relative to the site folder). */
export function normalizeIgnoreInput(text: string): string {
  return text.trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}
