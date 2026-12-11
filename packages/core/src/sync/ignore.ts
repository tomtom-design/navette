/*
 * File selection rules for a sync, in rsync filter semantics (ordered, first match wins):
 *   1. Navette defaults (cannot be overridden by ignore files);
 *   2. the site's ignore files, gitignore-like, from the LOCAL docroot:
 *        push: .wpe-push-ignore + .navette-ignore     pull: .wpe-pull-ignore + .navette-ignore
 *      (gitignore is last-match-wins, so the merged lines are emitted in reverse order);
 *   3. path selection (`--files <paths...>`): include each path and its parents, then exclude the rest.
 * Pushes to an environment with git deploy also exclude the code paths owned by the repo, right after the
 * defaults (before ignore files and path selection, so neither can re-include them).
 * Excluded files are never deleted on the destination (no --delete-excluded).
 * readNavetteIgnore / addNavetteIgnorePath / removeNavetteIgnorePath manage the site's `.navette-ignore`
 * one docroot path at a time (e.g. a folder of names that are one file on this Mac, T122).
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../errors.js';
import type { FilterRule } from '../transports/types.js';
import type { Site, SyncDirection } from '../types/index.js';
import { atomicWriteFile, isNotFound } from '../util/fs.js';

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  '/wp-config.php',
  '/wp-config-ddev.php',
  // the ignore files are local tool config: never sent, never deleted by a --delete pull
  '/.wpe-push-ignore',
  '/.wpe-pull-ignore',
  '/.navette-ignore',
  '.git',
  'node_modules',
  '.ddev',
  '.DS_Store',
  '/wp-content/cache/',
  '/wp-content/upgrade/',
  '/wp-content/object-cache.php',
  '/wp-content/advanced-cache.php',
  // WP Engine platform files: never pull, never push. Source: the exclude list shipped by the
  // wpengine/github-action-wpe-site-deploy action (wpengine/site-deploy's exclude_from_root.txt) and
  // WP Engine's docs on files that should never be deployed. Uploads, themes and plugin code are
  // deliberately NOT here: those must keep syncing.
  // Dynamic WPE cache/db artifacts, parallel to object-cache.php/advanced-cache.php above:
  '/wp-content/drop-ins/',
  '/wp-content/mysql.sql',
  '/wp-content/wp-cache-config.php',
  '/wp-content/backup-db/',
  // Forced mu-plugins WP Engine installs on every environment:
  '/wp-content/mu-plugins/wpengine-common*',
  '/wp-content/mu-plugins/mu-plugin.php',
  '/wp-content/mu-plugins/slt-force-strong-passwords.php',
  '/wp-content/mu-plugins/wpengine-security-auditor.php',
  '/wp-content/mu-plugins/stop-long-comments.php',
  '/wp-content/mu-plugins/force-strong-passwords*',
  '/wp-content/mu-plugins/wp-cache-memcached*',
  '/wp-content/mu-plugins/local-by-flywheel-live-link-helper.php',
  // WP Engine tooling/config at any depth, and the SSH Gateway private directory:
  'wpe-*',
  '.wpe-*',
  '.wpengine-conf/',
  '/_wpeprivate',
];

export function defaultExcludes(): FilterRule[] {
  return DEFAULT_EXCLUDE_PATTERNS.map((pattern) => ({ type: 'exclude', pattern, source: 'default' }));
}

export function ignoreFileNames(direction: SyncDirection): string[] {
  return [direction === 'push' ? '.wpe-push-ignore' : '.wpe-pull-ignore', '.navette-ignore'];
}

/**
 * Convert one gitignore line to an rsync rule (undefined for blanks/comments).
 * - `!pat` → include; `\!` / `\#` escapes kept literal
 * - a slash at the start or in the middle anchors the pattern to the docroot (rsync: leading `/`)
 * - a leading `**\/` means "in any directory" (rsync: unanchored pattern)
 */
export function gitignoreLineToRule(line: string, source?: string): FilterRule | undefined {
  let l = line.replace(/\r$/, '');
  // trailing spaces are ignored unless escaped
  l = l.replace(/(?<!\\)\s+$/, '');
  if (l === '' || l.startsWith('#')) return undefined;
  let type: FilterRule['type'] = 'exclude';
  if (l.startsWith('!')) {
    type = 'include';
    l = l.slice(1);
  } else if (l.startsWith('\\!') || l.startsWith('\\#')) {
    l = l.slice(1);
  }
  l = l.replace(/\\ /g, ' ');
  if (l === '' || l === '/') return undefined;
  const dirOnly = l.endsWith('/');
  let body = dirOnly ? l.replace(/\/+$/, '') : l;
  if (body.startsWith('**/')) {
    body = body.replace(/^(\*\*\/)+/, '');
  } else if (!body.startsWith('/') && body.includes('/')) {
    body = `/${body}`;
  }
  if (body === '' || body === '/') return undefined;
  const rule: FilterRule = { type, pattern: body + (dirOnly ? '/' : '') };
  if (source) rule.source = source;
  return rule;
}

/** Parse a gitignore-like file into rules in FILE order (gitignore semantics: last match wins). */
export function parseIgnoreFile(text: string, source?: string): FilterRule[] {
  const out: FilterRule[] = [];
  for (const line of text.split('\n')) {
    const r = gitignoreLineToRule(line, source);
    if (r) out.push(r);
  }
  return out;
}

export interface IgnoreFile {
  name: string;
  path: string;
  text: string;
}

/** Read the ignore files that apply to a direction from the local docroot (missing files skipped). */
export async function readIgnoreFiles(docroot: string, direction: SyncDirection): Promise<IgnoreFile[]> {
  const out: IgnoreFile[] = [];
  for (const name of ignoreFileNames(direction)) {
    const p = path.join(docroot, name);
    try {
      out.push({ name, path: p, text: await readFile(p, 'utf8') });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }
  return out;
}

/** Normalize `--files` paths: relative to the docroot, no `..`, no leading `./` or trailing `/`. */
export function normalizeSelectedPaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of paths) {
    const p = raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/');
    if (p === '' || p === '.') return []; // whole docroot
    if (p.startsWith('/') || p.split('/').includes('..')) {
      throw new NavetteError('SYNC_BAD_PATH', `Path "${raw}" must be relative to the docroot (no leading "/" or "..")`);
    }
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

const escapeWildcards = (s: string): string => s.replace(/[\\*?[]/g, (c) => `\\${c}`);

/** Include rules for selected paths (+ their parents), then exclude everything else. */
export function pathSelectionRules(paths: readonly string[]): FilterRule[] {
  const norm = normalizeSelectedPaths(paths);
  if (norm.length === 0) return [];
  const rules: FilterRule[] = [];
  const seen = new Set<string>();
  const add = (pattern: string): void => {
    if (seen.has(pattern)) return;
    seen.add(pattern);
    rules.push({ type: 'include', pattern, source: '--files' });
  };
  for (const p of norm) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) add(`/${escapeWildcards(parts.slice(0, i).join('/'))}/`);
    const e = escapeWildcards(p);
    add(`/${e}`);
    add(`/${e}/**`);
  }
  rules.push({ type: 'exclude', pattern: '*', source: '--files' });
  return rules;
}

/** Source tag of the rules excluding git-deployed code paths. */
export const CODE_DEPLOY_FILTER_SOURCE = 'git-deploy';

/**
 * Exclude rules for git-deployed code paths (docroot-relative, normalized): anchored to the docroot,
 * wildcards escaped, no trailing slash (a path may be a folder or a single file).
 */
export function codeDeployExcludes(paths: readonly string[]): FilterRule[] {
  const out: FilterRule[] = [];
  for (const p of paths) {
    const rule: FilterRule = { type: 'exclude', pattern: `/${escapeWildcards(p)}`, source: CODE_DEPLOY_FILTER_SOURCE };
    if (!out.some((r) => r.pattern === rule.pattern)) out.push(rule);
  }
  return out;
}

export interface BuildFiltersInput {
  direction: SyncDirection;
  ignoreFiles: readonly Pick<IgnoreFile, 'name' | 'text'>[];
  /** [] = whole docroot. */
  paths: readonly string[];
  /** Git-deployed code paths to exclude (pushes only; the caller decides). */
  codePaths?: readonly string[];
}

/** Final ordered rule list for rsync (first match wins). */
export function buildFilterRules(input: BuildFiltersInput): FilterRule[] {
  const userRules: FilterRule[] = [];
  for (const f of input.ignoreFiles) userRules.push(...parseIgnoreFile(f.text, f.name));
  return [...defaultExcludes(), ...codeDeployExcludes(input.codePaths ?? []), ...userRules.reverse(), ...pathSelectionRules(input.paths)];
}

// ---------------------------------------------------------------------------
// The site's .navette-ignore (contract sync-name-collisions): read, add or remove one docroot path
// ---------------------------------------------------------------------------

export const NAVETTE_IGNORE_FILE = '.navette-ignore';

export interface NavetteIgnoreEntry {
  /** 1-based line number. */
  line: number;
  /** The raw line. */
  text: string;
  /**
   * Anchored literal lines only (an exclude anchored to the docroot, no wildcard): the docroot-relative
   * path it excludes, with a trailing `/` for a folder-only rule. What add writes and remove matches.
   */
  path?: string;
}

export interface NavetteIgnoreFile {
  /** Absolute path of the file (`<docroot>/.navette-ignore`). */
  file: string;
  exists: boolean;
  /** Every line but blanks and comments, in file order. */
  entries: NavetteIgnoreEntry[];
}

/** The docroot path an ignore line excludes as an anchored literal (no wildcard), if it is one. */
function anchoredLiteralPath(text: string): string | undefined {
  const rule = gitignoreLineToRule(text);
  if (rule?.type !== 'exclude' || !rule.pattern.startsWith('/') || /[*?[\\]/.test(rule.pattern)) return undefined;
  return rule.pattern.slice(1);
}

const ignoreFileOf = (site: Pick<Site, 'docroot'>): string => path.join(site.docroot, NAVETTE_IGNORE_FILE);

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

function entriesOf(text: string): NavetteIgnoreEntry[] {
  const out: NavetteIgnoreEntry[] = [];
  text.split('\n').forEach((raw, i) => {
    const t = raw.replace(/\r$/, '');
    if (t.trim() === '' || t.startsWith('#')) return;
    const p = anchoredLiteralPath(t);
    out.push({ line: i + 1, text: t, ...(p !== undefined ? { path: p } : {}) });
  });
  return out;
}

/** The site's `.navette-ignore` (in its local docroot): its lines but blanks and comments. Read only. */
export async function readNavetteIgnore(site: Pick<Site, 'docroot'>): Promise<NavetteIgnoreFile> {
  const file = ignoreFileOf(site);
  const text = await readText(file);
  return { file, exists: text !== undefined, entries: text === undefined ? [] : entriesOf(text) };
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * A docroot-relative path (a trailing `/` = a folder) as add/remove take it, else IGNORE_PATH_INVALID:
 * empty, absolute, a `..` / `.` / empty segment, a newline or control character, a wildcard (`* ? [ \`:
 * patterns are edited in the file itself), or a path whose line (ignoreLine) would not read back as the
 * same path (trailing whitespace other than an ASCII space, e.g. U+00A0: the parser drops it, so the line
 * would exclude another path).
 */
function assertIgnorePath(relPath: string): { path: string; bare: string } {
  const invalid = (why: string): NavetteError =>
    new NavetteError('IGNORE_PATH_INVALID', `"${relPath.replace(CONTROL_CHARS, '?')}" is not a path for ${NAVETTE_IGNORE_FILE}: ${why}`, {
      details: { path: relPath },
    });
  if (relPath === '' || relPath === '/') throw invalid('the path is empty');
  if (relPath.startsWith('/')) throw invalid('give a path relative to the docroot');
  if (new RegExp(CONTROL_CHARS.source).test(relPath)) throw invalid('it holds a newline or a control character');
  if (/[*?[\\]/.test(relPath)) throw invalid(`it holds a wildcard (* ? [ \\): edit ${NAVETTE_IGNORE_FILE} itself for patterns`);
  const bare = relPath.endsWith('/') ? relPath.slice(0, -1) : relPath;
  if (bare.split('/').some((s) => s === '' || s === '.' || s === '..')) throw invalid('it holds an empty, "." or ".." part');
  if (anchoredLiteralPath(ignoreLine(relPath)) !== relPath) {
    throw invalid(`it ends with a whitespace character that a line of ${NAVETTE_IGNORE_FILE} cannot hold (only spaces can be kept)`);
  }
  return { path: relPath, bare };
}

/** `/<path>` as an ignore line: trailing spaces escaped (gitignore drops unescaped ones). */
function ignoreLine(relPath: string): string {
  return `/${relPath.replace(/ +$/, (s) => '\\ '.repeat(s.length))}`;
}

/**
 * T132: whether `p` (a docroot-relative path as `ignore add` takes it, a trailing `/` for a folder) is at
 * the top of the site folder (`wp-content`, `wp-content/`, `debug.log`): every later pull and push of the
 * site would leave it out, with everything in it when it is a folder. Strip one trailing `/`; top-level
 * when what remains is non-empty and holds no `/`. Does not change addNavetteIgnorePath's own behaviour;
 * callers (the CLI) decide whether to refuse or ask first. Same rule as apps/desktop's own
 * isTopLevelIgnorePath (T127).
 */
export function isTopLevelIgnorePath(p: string): boolean {
  const bare = p.endsWith('/') ? p.slice(0, -1) : p;
  return bare !== '' && !bare.includes('/');
}

/** Writes `text` over the ignore file atomically (through a symlink to its target), keeping its mode. */
async function writeIgnoreFile(site: Pick<Site, 'docroot'>, file: string, text: string): Promise<void> {
  const st = await stat(site.docroot).catch(() => undefined);
  if (!st?.isDirectory()) throw new NavetteError('SYNC_LOCAL_MISSING', `Local docroot ${site.docroot} does not exist`);
  const target = await realpath(file).catch(() => file);
  const mode = await stat(target).then(
    (s) => s.mode & 0o777,
    () => 0o644,
  );
  await atomicWriteFile(target, text, { mode });
}

/**
 * Adds the anchored line `/<relPath>` to the site's `.navette-ignore` (created when absent, written
 * atomically, nothing else in it changes). `added: false` when an equivalent rule is already there: the
 * same anchored path, or for a folder (`a/b/`) the same path without the slash (which also covers it),
 * and no include (`!`) line after the last such rule (gitignore: the last match wins, so any later include
 * could re-include the path; the line is then appended, after it).
 */
export async function addNavetteIgnorePath(site: Pick<Site, 'docroot'>, relPath: string): Promise<{ added: boolean; line: string }> {
  const { path: p, bare } = assertIgnorePath(relPath);
  const line = ignoreLine(p);
  const file = ignoreFileOf(site);
  const text = (await readText(file)) ?? '';
  const entries = entriesOf(text);
  const last = entries.findLast((e) => e.path === p || (p.endsWith('/') && e.path === bare));
  const covered = last !== undefined && !entries.some((e) => e.line > last.line && gitignoreLineToRule(e.text)?.type === 'include');
  if (covered) return { added: false, line };
  await writeIgnoreFile(site, file, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`);
  return { added: true, line };
}

/**
 * Removes the lines of the site's `.navette-ignore` whose rule is the anchored path `relPath`, with or
 * without the folder slash (written atomically, comments and the other lines kept). `removed: false` when
 * there was none (or no file).
 */
export async function removeNavetteIgnorePath(site: Pick<Site, 'docroot'>, relPath: string): Promise<{ removed: boolean }> {
  const { bare } = assertIgnorePath(relPath);
  const file = ignoreFileOf(site);
  const text = await readText(file);
  if (text === undefined) return { removed: false };
  const drop = new Set(
    entriesOf(text)
      .filter((e) => e.path === bare || e.path === `${bare}/`)
      .map((e) => e.line - 1),
  );
  if (drop.size === 0) return { removed: false };
  // Each dropped line goes with its own line break; the last line keeps having none if it had none.
  const endsWithBreak = text.endsWith('\n');
  const lines = endsWithBreak ? text.slice(0, -1).split('\n') : text.split('\n');
  let kept = lines
    .filter((_, i) => !drop.has(i))
    .map((l) => `${l}\n`)
    .join('');
  if (!endsWithBreak && !drop.has(lines.length - 1)) kept = kept.slice(0, -1);
  await writeIgnoreFile(site, file, kept);
  return { removed: true };
}
