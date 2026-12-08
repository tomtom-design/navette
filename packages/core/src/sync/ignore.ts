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
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../errors.js';
import type { FilterRule } from '../transports/types.js';
import type { SyncDirection } from '../types/index.js';
import { isNotFound } from '../util/fs.js';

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
