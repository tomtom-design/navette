/*
 * What the desktop asks a running WordPress (T80): the active theme (`stylesheet`, `template`, the parent
 * when they differ) and the Site Icon (attachment id, its file relative to the uploads folder), plus
 * `home`, in ONE read-only `wp eval` printing one JSON line. It replaces the four `wp option get` /
 * `wp post meta get` calls the theme card and the site icon made after each start.
 *
 * The answer is kept per site in memory and reused while no start happened since it was read and the
 * active theme folders and the uploads folders keep their mtimes (a few stats, never a tree walk).
 * Refresh Site Icon and a database import read it again.
 *
 * Output WP-CLI ran but that cannot be used (a non-zero exit, e.g. `eval` disabled in wp-cli.yml, or a
 * malformed line) means `fallback`: callers then use the per-value commands as before T80. A timeout or
 * an abort means `unreachable`: asking again would only wait again.
 */
import path from 'node:path';
import { isThemeSlug } from '@navette/core';
import type { LocalTarget, Site } from '@navette/core';
import { z } from 'zod';
import { nodeIconFs } from './site-icon.js';
import type { IconFs } from './site-icon.js';

/**
 * Read only: options and one post meta, nothing written (no update_option, no transient, the theme is
 * not loaded: `--skip-themes`). One JSON line, `v` marks it as ours.
 */
export const WP_SITE_INFO_PHP = [
  "$s = (string) get_option('stylesheet');",
  "$t = (string) get_option('template');",
  "$i = (int) get_option('site_icon');",
  "$f = $i > 0 ? get_post_meta($i, '_wp_attached_file', true) : '';",
  'echo wp_json_encode(array(',
  "'v' => 1,",
  "'stylesheet' => $s,",
  "'template' => $t,",
  "'parent' => ($t !== '' && $t !== $s) ? $t : null,",
  "'siteIcon' => $i > 0 ? $i : 0,",
  "'siteIconFile' => (is_string($f) && $f !== '') ? $f : null,",
  "'home' => (string) get_option('home'),",
  ')), "\\n";',
].join(' ');

/** The `wp` arguments of the read (after `wp`). */
export const WP_SITE_INFO_ARGS: readonly string[] = ['eval', WP_SITE_INFO_PHP, '--skip-plugins', '--skip-themes'];

const WpSiteInfoSchema = z.object({
  v: z.literal(1),
  stylesheet: z.string().max(1024),
  template: z.string().max(1024),
  /** `template` when the active theme is a child theme, else null. */
  parent: z.string().max(1024).nullable(),
  /** Site Icon attachment id (0: none). */
  siteIcon: z.number().int().nonnegative(),
  /** Its `_wp_attached_file` (relative to the uploads folder), null when none. */
  siteIconFile: z.string().max(4096).nullable(),
  home: z.string().max(4096),
});
export type WpSiteInfo = Omit<z.infer<typeof WpSiteInfoSchema>, 'v'>;

/** The info from `wp eval`'s stdout (its last line starting with `{`; notices before it are ignored), or undefined. */
export function parseWpSiteInfo(stdout: string): WpSiteInfo | undefined {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  if (!line) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = WpSiteInfoSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { v: _v, ...info } = parsed.data;
  return info;
}

/** The active theme WordPress named, as core's `site.theme` cache holds it; undefined when it names none. */
export function wpThemeOf(info: WpSiteInfo): { stylesheet: string; template?: string } | undefined {
  if (!isThemeSlug(info.stylesheet)) return undefined;
  return { stylesheet: info.stylesheet, ...(info.template && isThemeSlug(info.template) ? { template: info.template } : {}) };
}

/** What one read gave: the info, `fallback` (WP-CLI ran, answer unusable) or `unreachable` (timeout, abort). */
export type WpSiteInfoAnswer = { kind: 'ok'; info: WpSiteInfo } | { kind: 'fallback'; error: unknown } | { kind: 'unreachable'; error: unknown };

/** An answer as the cache gives it: `at` is when WordPress was asked (the read's start, ms). */
export type WpSiteInfoRead = Exclude<WpSiteInfoAnswer, { kind: 'ok' }> | { kind: 'ok'; info: WpSiteInfo; at: number; cached: boolean };

/** One `wp eval` on the running site (read-only, so the runtime may use `docker exec`). Never throws. */
export async function readWpSiteInfo(target: Pick<LocalTarget, 'wp'>, opts: { timeoutMs?: number } = {}): Promise<WpSiteInfoAnswer> {
  try {
    const r = await target.wp([...WP_SITE_INFO_ARGS], undefined, { timeoutMs: opts.timeoutMs ?? 20_000, readOnly: true });
    if (r.exitCode !== 0) return { kind: 'fallback', error: new Error(`wp eval exited with ${r.exitCode}`) };
    const info = parseWpSiteInfo(r.stdout);
    return info ? { kind: 'ok', info } : { kind: 'fallback', error: new Error('wp eval printed no usable answer') };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === 'EXEC_TIMEOUT' || code === 'EXEC_ABORTED' ? { kind: 'unreachable', error } : { kind: 'fallback', error };
  }
}

/** Folders whose mtimes the cached answer depends on: the active theme (and parent), uploads and this month's uploads folder. */
export function watchedDirs(site: Pick<Site, 'docroot'>, info: WpSiteInfo, nowMs: number): string[] {
  const content = path.join(site.docroot, 'wp-content');
  const themes = path.join(content, 'themes');
  const uploads = path.join(content, 'uploads');
  const d = new Date(nowMs);
  // A Site Icon chosen in wp-admin is an upload (cropped copy): it lands in uploads/<year>/<month>.
  const month = path.join(uploads, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'));
  const out = [uploads, month];
  for (const slug of [info.stylesheet, info.parent]) if (slug && isThemeSlug(slug)) out.push(path.join(themes, slug));
  return [...new Set(out)];
}

interface Entry {
  info: WpSiteInfo;
  at: number;
  /** Start count of the site when it was read. */
  epoch: number;
  /** mtime per watched folder (null: missing). */
  mtimes: Map<string, number | null>;
}

/** Per-site answers of `readWpSiteInfo`, reused until the site starts again or a watched folder changes. */
export class WpSiteInfoCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, { epoch: number; gen: number; read: Promise<WpSiteInfoRead> }>();
  /** Starts seen per site (Navette's start jobs, or a site seen turning running). */
  private readonly epochs = new Map<string, number>();
  /** Bumped by `forget`: a read under way when it was called is not kept. */
  private readonly gens = new Map<string, number>();

  constructor(
    private readonly opts: {
      now: () => number;
      fs?: Pick<IconFs, 'stat'>;
      timeoutMs?: number;
    },
  ) {}

  /** The site (re)started: answers read before are stale. */
  markStart(siteId: string): void {
    this.epochs.set(siteId, (this.epochs.get(siteId) ?? 0) + 1);
  }

  /** Drop the site's answer (and ignore a read under way): the next `get` asks WordPress. */
  forget(siteId: string): void {
    this.gens.set(siteId, (this.gens.get(siteId) ?? 0) + 1);
    this.entries.delete(siteId);
    this.inflight.delete(siteId);
  }

  /** Forget the sites no longer in the registry. */
  prune(knownIds: Iterable<string>): void {
    const known = new Set(knownIds);
    for (const id of new Set([...this.entries.keys(), ...this.epochs.keys(), ...this.gens.keys()])) {
      if (known.has(id)) continue;
      this.entries.delete(id);
      this.inflight.delete(id);
      this.epochs.delete(id);
      this.gens.delete(id);
    }
  }

  /**
   * The running site's answer: the kept one while it is current, else one read shared by concurrent
   * callers. `force` (Refresh Site Icon) reads again whatever is kept.
   */
  async get(site: Pick<Site, 'id' | 'docroot'>, target: Pick<LocalTarget, 'wp'>, opts: { force?: boolean } = {}): Promise<WpSiteInfoRead> {
    if (opts.force) this.forget(site.id);
    const shared = this.shared(site.id);
    if (shared) return shared;
    const entry = this.entries.get(site.id);
    if (entry && entry.epoch === this.epoch(site.id) && (await this.unchanged(site, entry))) {
      if (this.entries.get(site.id) === entry) return { kind: 'ok', info: entry.info, at: entry.at, cached: true };
    }
    return this.shared(site.id) ?? this.start(site, target);
  }

  private epoch(siteId: string): number {
    return this.epochs.get(siteId) ?? 0;
  }

  private gen(siteId: string): number {
    return this.gens.get(siteId) ?? 0;
  }

  /** A read under way for the same start and generation. */
  private shared(siteId: string): Promise<WpSiteInfoRead> | undefined {
    const run = this.inflight.get(siteId);
    return run && run.epoch === this.epoch(siteId) && run.gen === this.gen(siteId) ? run.read : undefined;
  }

  private start(site: Pick<Site, 'id' | 'docroot'>, target: Pick<LocalTarget, 'wp'>): Promise<WpSiteInfoRead> {
    const epoch = this.epoch(site.id);
    const gen = this.gen(site.id);
    const at = this.opts.now();
    const read = readWpSiteInfo(target, this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}).then(
      async (r): Promise<WpSiteInfoRead> => {
        if (r.kind !== 'ok') return r;
        const mtimes = await this.mtimes(watchedDirs(site, r.info, at));
        if (this.epoch(site.id) === epoch && this.gen(site.id) === gen) this.entries.set(site.id, { info: r.info, at, epoch, mtimes });
        return { kind: 'ok', info: r.info, at, cached: false };
      },
    );
    const run = { epoch, gen, read };
    this.inflight.set(site.id, run);
    void read.finally(() => {
      if (this.inflight.get(site.id) === run) this.inflight.delete(site.id);
    });
    return read;
  }

  private async mtimes(dirs: string[]): Promise<Map<string, number | null>> {
    const fs = this.opts.fs ?? nodeIconFs;
    const stats = await Promise.all(dirs.map((d) => fs.stat(d).catch(() => undefined)));
    return new Map(dirs.map((d, i) => [d, stats[i]?.mtimeMs ?? null]));
  }

  /** Same watched folders (a new month watches another one) with the same mtimes. */
  private async unchanged(site: Pick<Site, 'docroot'>, entry: Entry): Promise<boolean> {
    const dirs = watchedDirs(site, entry.info, this.opts.now());
    if (dirs.length !== entry.mtimes.size || dirs.some((d) => !entry.mtimes.has(d))) return false;
    const now = await this.mtimes(dirs);
    for (const [dir, mtime] of entry.mtimes) if (now.get(dir) !== mtime) return false;
    return true;
  }
}
