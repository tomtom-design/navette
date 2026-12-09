/*
 * Active theme of a site: the folder a developer works in.
 *
 *  1. Running site (a LocalTarget is given): ask WordPress (`wp option get stylesheet` / `template`).
 *  2. Else the last WordPress answer cached on the site (`site.theme`), if its folder still exists.
 *  3. Else a guess over `<docroot>/wp-content/themes/*`:
 *       a. a theme folder holding `.teams/` (agent teams) or `.git` (a repo): someone works there;
 *       b. else the only theme not named `twenty*`;
 *       c. else the most recently modified theme not named `twenty*`;
 *       d. else (only default themes) the most recently modified theme.
 *
 * Read-only: never writes anything. The caller persists WordPress answers with
 * `registry.updateSite(site.id, { theme: themeCacheEntry(result) })`.
 */
import type { Dirent } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { JobContext } from '../jobs/index.js';
import type { LocalTarget } from '../runtime/types.js';
import type { Site, SiteTheme } from '../types/index.js';
import { isPathInside } from '../util/paths.js';

export type ThemeSource = 'wp-cli' | 'heuristic';

/** Why the heuristic picked a folder. */
export type ThemeGuessReason = 'teams' | 'git' | 'only-custom' | 'newest-custom' | 'newest';

export interface ThemeFolder {
  /** Folder name under wp-content/themes (what WordPress stores in `stylesheet` / `template`). */
  slug: string;
  /** Absolute host path of the theme folder. */
  path: string;
  /** `Theme Name:` from style.css, when readable. */
  name?: string;
}

export interface ActiveTheme extends ThemeFolder {
  source: ThemeSource;
  /** Parent theme when the active theme is a child theme (and its folder exists). */
  parent?: ThemeFolder;
  /** WordPress answers: when WordPress was asked (now, or when the cached answer was stored). */
  detectedAt?: string;
  /** Heuristic answers: which rule picked the folder. */
  reason?: ThemeGuessReason;
}

export interface DetectActiveThemeOptions {
  /** Logged wp-cli calls (optional: detection is usually silent). */
  ctx?: JobContext;
  /** Per wp-cli call (default 20 s). */
  timeoutMs?: number;
  now?: () => Date;
}

/** `<docroot>/wp-content/themes` */
export function themesDir(site: Pick<Site, 'docroot'>): string {
  return path.join(site.docroot, 'wp-content', 'themes');
}

/** A single folder name: no separators, no `.`/`..`, no control characters. */
export function isThemeSlug(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    value !== '.' &&
    value !== '..' &&
    !/[/\\]/.test(value) &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** Cache entry for `site.theme` from a WordPress answer (undefined for heuristic guesses). */
export function themeCacheEntry(theme: ActiveTheme | undefined): SiteTheme | undefined {
  if (!theme || theme.source !== 'wp-cli' || !theme.detectedAt) return undefined;
  return { stylesheet: theme.slug, ...(theme.parent ? { template: theme.parent.slug } : {}), detectedAt: theme.detectedAt };
}

/** True when two cache entries name the same themes (ignores the timestamp). */
export function sameThemeCache(a: SiteTheme | undefined, b: SiteTheme | undefined): boolean {
  return a?.stylesheet === b?.stylesheet && a?.template === b?.template;
}

/**
 * The site's active theme, or undefined when no theme folder exists.
 * Pass `localTarget` only when the site is running; a failing wp-cli call falls back to the cache
 * and then to the heuristic.
 */
export async function detectActiveTheme(
  site: Site,
  localTarget?: Pick<LocalTarget, 'wp'>,
  opts: DetectActiveThemeOptions = {},
): Promise<ActiveTheme | undefined> {
  if (localTarget) {
    const answer = await askWordPress(localTarget, opts).catch(() => undefined);
    if (answer) {
      const theme = await fromSlugs(site, answer.stylesheet, answer.template);
      if (theme) return { ...theme, source: 'wp-cli', detectedAt: (opts.now ?? (() => new Date()))().toISOString() };
    }
  }
  if (site.theme) {
    const theme = await fromSlugs(site, site.theme.stylesheet, site.theme.template);
    if (theme) return { ...theme, source: 'wp-cli', detectedAt: site.theme.detectedAt };
  }
  return guessActiveTheme(site);
}

/** Step 3 alone: the folder-based guess. */
export async function guessActiveTheme(site: Pick<Site, 'docroot'>): Promise<ActiveTheme | undefined> {
  const dir = themesDir(site);
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  // Real directories only: dot-folders, files and symlinks (they may point outside the site) are skipped.
  const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  if (folders.length === 0) return undefined;

  const candidates = await Promise.all(
    folders.map(async (slug) => {
      const p = path.join(dir, slug);
      const [teams, git, mtime] = await Promise.all([isDir(path.join(p, '.teams')), exists(path.join(p, '.git')), latestMtime(p)]);
      return { slug, path: p, teams, git, mtime, custom: !/^twenty/i.test(slug) };
    }),
  );
  const newest = <T extends { mtime: number; slug: string }>(list: T[]): T | undefined =>
    [...list].sort((a, b) => b.mtime - a.mtime || a.slug.localeCompare(b.slug))[0];

  const teams = candidates.filter((c) => c.teams);
  const git = candidates.filter((c) => c.git);
  const custom = candidates.filter((c) => c.custom);
  const [pick, reason]: [(typeof candidates)[number] | undefined, ThemeGuessReason] = teams.length
    ? [newest(teams), 'teams']
    : git.length
      ? [newest(git), 'git']
      : custom.length === 1
        ? [custom[0], 'only-custom']
        : custom.length > 1
          ? [newest(custom), 'newest-custom']
          : [newest(candidates), 'newest'];
  if (!pick) return undefined;

  const header = await readThemeHeader(pick.path);
  const parent = header.template && header.template !== pick.slug ? await folder(site, header.template) : undefined;
  return {
    slug: pick.slug,
    path: pick.path,
    ...(header.name ? { name: header.name } : {}),
    source: 'heuristic',
    ...(parent ? { parent } : {}),
    reason,
  };
}

/** `Theme Name:` and `Template:` from a theme's style.css header (first 8 KB, like WordPress). */
export async function readThemeHeader(themePath: string): Promise<{ name?: string; template?: string }> {
  let text: string;
  try {
    const fh = await open(path.join(themePath, 'style.css'), 'r');
    try {
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      text = buf.subarray(0, bytesRead).toString('utf8').replace(/\r\n?/g, '\n');
    } finally {
      await fh.close();
    }
  } catch {
    return {};
  }
  const field = (label: string): string | undefined => {
    const m = new RegExp(`^(?:[ \\t]*<\\?php)?[ \\t/*#@]*${label}:(.*)$`, 'mi').exec(text);
    const value = m?.[1]?.replace(/\s*(?:\*\/|\?>).*$/, '').trim();
    return value ? value.slice(0, 200) : undefined;
  };
  const name = field('Theme Name');
  const template = field('Template');
  return { ...(name ? { name } : {}), ...(template && isThemeSlug(template) ? { template } : {}) };
}

// ---------------------------------------------------------------------------

async function askWordPress(target: Pick<LocalTarget, 'wp'>, opts: DetectActiveThemeOptions) {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const get = async (option: 'stylesheet' | 'template') => {
    const r = await target.wp(['option', 'get', option, '--skip-plugins', '--skip-themes'], opts.ctx, { timeoutMs, readOnly: true });
    return lastLine(r.stdout);
  };
  const [stylesheet, template] = await Promise.all([get('stylesheet'), get('template')]);
  if (!stylesheet || !isThemeSlug(stylesheet)) return undefined;
  return { stylesheet, ...(template && isThemeSlug(template) ? { template } : {}) };
}

/** Theme (+ parent) from folder names; undefined when the active theme folder is missing. */
async function fromSlugs(site: Site, stylesheet: string, template?: string): Promise<Omit<ActiveTheme, 'source'> | undefined> {
  const theme = await folder(site, stylesheet);
  if (!theme) return undefined;
  const parent = template && template !== stylesheet ? await folder(site, template) : undefined;
  return { ...theme, ...(parent ? { parent } : {}) };
}

async function folder(site: Pick<Site, 'docroot'>, slug: string): Promise<ThemeFolder | undefined> {
  if (!isThemeSlug(slug)) return undefined;
  const dir = themesDir(site);
  const p = path.join(dir, slug);
  if (!isPathInside(p, dir) || !(await isDir(p))) return undefined;
  const { name } = await readThemeHeader(p);
  return { slug, path: p, ...(name ? { name } : {}) };
}

/** Newest mtime of the folder and its direct children (a folder's own mtime ignores edits inside files). */
async function latestMtime(dir: string): Promise<number> {
  let latest = (await lstat(dir).catch(() => undefined))?.mtimeMs ?? 0;
  const names = await readdir(dir).catch(() => [] as string[]);
  const stats = await Promise.all(names.slice(0, 400).map((n) => lstat(path.join(dir, n)).catch(() => undefined)));
  for (const s of stats) if (s && s.mtimeMs > latest) latest = s.mtimeMs;
  return latest;
}

async function isDir(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isDirectory() ?? false;
}

async function exists(p: string): Promise<boolean> {
  return (await lstat(p).catch(() => undefined)) !== undefined;
}

function lastLine(out: string): string {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}
