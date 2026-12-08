import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  detectActiveTheme,
  guessActiveTheme,
  isThemeSlug,
  readThemeHeader,
  sameThemeCache,
  SiteSchema,
  themeCacheEntry,
  themesDir,
} from '../src/index.js';
import type { ExecResult, LocalTarget, Site } from '../src/index.js';

let root: string;
let site: Site;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'navette-theme-'));
  site = {
    id: 'site_theme1',
    slug: 'atelier',
    name: 'Atelier',
    root,
    docroot: path.join(root, 'app', 'public'),
    localUrl: 'https://atelier.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [],
  };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A theme folder with a style.css; `age` in minutes sets the folder + style.css mtime. */
async function theme(slug: string, opts: { age?: number; name?: string; template?: string; marker?: '.teams' | '.git' | '.git-file' } = {}) {
  const dir = path.join(themesDir(site), slug);
  await mkdir(dir, { recursive: true });
  const header = ['/*', `Theme Name: ${opts.name ?? slug}`, ...(opts.template ? [`Template: ${opts.template}`] : []), '*/', ''].join('\n');
  await writeFile(path.join(dir, 'style.css'), header);
  if (opts.marker === '.teams') await mkdir(path.join(dir, '.teams'));
  if (opts.marker === '.git') await mkdir(path.join(dir, '.git'));
  if (opts.marker === '.git-file') await writeFile(path.join(dir, '.git'), 'gitdir: ../../.git/modules/x\n');
  const t = new Date(Date.now() - (opts.age ?? 0) * 60_000);
  for (const p of [path.join(dir, 'style.css'), ...(opts.marker ? [path.join(dir, opts.marker === '.git-file' ? '.git' : opts.marker)] : []), dir]) {
    await utimes(p, t, t);
  }
  return dir;
}

function fakeWp(answers: Record<string, string | Error>): Pick<LocalTarget, 'wp'> & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    wp: (args: string[]) => {
      calls.push(args);
      const a = answers[args[2] ?? ''];
      if (a instanceof Error) return Promise.reject(a);
      const r: ExecResult = { command: 'wp', exitCode: 0, signal: null, stdout: `${a ?? ''}\n`, stderr: '', durationMs: 1 };
      return Promise.resolve(r);
    },
  };
}

describe('guessActiveTheme (stopped site, nothing cached)', () => {
  it('prefers a theme holding .teams/, even over a newer theme with .git', async () => {
    await theme('twentytwentyfive', { age: 1 });
    await theme('client-theme', { age: 300, marker: '.teams', name: 'Client Theme' });
    await theme('other-repo', { age: 2, marker: '.git' });
    const t = await guessActiveTheme(site);
    expect(t).toMatchObject({ slug: 'client-theme', name: 'Client Theme', source: 'heuristic', reason: 'teams' });
    expect(t?.path).toBe(path.join(site.docroot, 'wp-content', 'themes', 'client-theme'));
  });

  it('then a theme that is a git checkout (.git folder or file)', async () => {
    await theme('twentytwentyfour', { age: 1 });
    await theme('newer-custom', { age: 5 });
    await theme('repo-theme', { age: 500, marker: '.git-file' });
    expect(await guessActiveTheme(site)).toMatchObject({ slug: 'repo-theme', reason: 'git' });
  });

  it('then the only theme not named twenty*', async () => {
    await theme('twentytwentythree', { age: 1 });
    await theme('twentytwentyfive', { age: 2 });
    await theme('studio', { age: 900 });
    expect(await guessActiveTheme(site)).toMatchObject({ slug: 'studio', reason: 'only-custom' });
  });

  it('then the most recently modified non-default theme', async () => {
    await theme('twentytwentyfive', { age: 0 });
    await theme('old-custom', { age: 600 });
    await theme('fresh-custom', { age: 10 });
    await theme('middle-custom', { age: 60 });
    expect(await guessActiveTheme(site)).toMatchObject({ slug: 'fresh-custom', reason: 'newest-custom' });
  });

  it('counts edits to files inside a theme, not just the folder mtime', async () => {
    await theme('alpha', { age: 10 });
    const beta = await theme('beta', { age: 600 });
    const now = new Date();
    await utimes(path.join(beta, 'style.css'), now, now); // edited just now; folder mtime unchanged
    expect(await guessActiveTheme(site)).toMatchObject({ slug: 'beta' });
  });

  it('falls back to the newest default theme when only twenty* themes exist', async () => {
    await theme('twentytwentythree', { age: 100 });
    await theme('twentytwentyfive', { age: 3 });
    expect(await guessActiveTheme(site)).toMatchObject({ slug: 'twentytwentyfive', reason: 'newest' });
  });

  it('ignores dot-folders, plain files and symlinked folders', async () => {
    const dir = themesDir(site);
    await theme('real-theme', { age: 500 });
    await mkdir(path.join(dir, '.hidden', '.teams'), { recursive: true });
    await writeFile(path.join(dir, 'index.php'), '<?php // Silence is golden.');
    const outside = path.join(root, 'elsewhere', 'linked');
    await mkdir(path.join(outside, '.teams'), { recursive: true });
    await symlink(outside, path.join(dir, 'linked'));
    expect(await guessActiveTheme(site)).toMatchObject({ slug: 'real-theme', reason: 'only-custom' });
  });

  it('reports the parent of a child theme from style.css', async () => {
    await theme('twentytwentyfive', { age: 1 });
    await theme('base-theme', { age: 100, name: 'Base' });
    await theme('base-child', { age: 50, marker: '.teams', template: 'base-theme', name: 'Base Child' });
    expect(await guessActiveTheme(site)).toMatchObject({
      slug: 'base-child',
      parent: { slug: 'base-theme', name: 'Base', path: path.join(themesDir(site), 'base-theme') },
    });
  });

  it('returns undefined without a themes folder or without themes', async () => {
    expect(await guessActiveTheme(site)).toBeUndefined();
    await mkdir(themesDir(site), { recursive: true });
    expect(await guessActiveTheme(site)).toBeUndefined();
  });
});

describe('detectActiveTheme', () => {
  const now = () => new Date('2026-12-07T12:00:00.000Z');

  it('asks WordPress when the site runs (stylesheet + template)', async () => {
    await theme('parent-theme', { age: 1, name: 'Parent' });
    await theme('child-theme', { age: 900, name: 'Child' });
    await theme('decoy', { age: 0, marker: '.teams' });
    const wp = fakeWp({ stylesheet: 'child-theme', template: 'parent-theme' });
    const t = await detectActiveTheme(site, wp, { now });
    expect(t).toMatchObject({
      slug: 'child-theme',
      name: 'Child',
      source: 'wp-cli',
      detectedAt: '2026-12-07T12:00:00.000Z',
      parent: { slug: 'parent-theme', name: 'Parent' },
    });
    expect(wp.calls).toEqual([
      ['option', 'get', 'stylesheet', '--skip-plugins', '--skip-themes'],
      ['option', 'get', 'template', '--skip-plugins', '--skip-themes'],
    ]);
    expect(themeCacheEntry(t)).toEqual({ stylesheet: 'child-theme', template: 'parent-theme', detectedAt: '2026-12-07T12:00:00.000Z' });
  });

  it('no parent when template equals stylesheet', async () => {
    await theme('solo', { age: 1 });
    const t = await detectActiveTheme(site, fakeWp({ stylesheet: 'solo', template: 'solo' }), { now });
    expect(t).toMatchObject({ slug: 'solo', source: 'wp-cli' });
    expect(t?.parent).toBeUndefined();
    expect(themeCacheEntry(t)).toEqual({ stylesheet: 'solo', detectedAt: '2026-12-07T12:00:00.000Z' });
  });

  it('uses the cached WordPress answer when the site is stopped', async () => {
    await theme('cached-theme', { age: 900 });
    await theme('decoy', { age: 0, marker: '.teams' });
    const t = await detectActiveTheme({ ...site, theme: { stylesheet: 'cached-theme', detectedAt: '2026-12-01T08:00:00.000Z' } });
    expect(t).toMatchObject({ slug: 'cached-theme', source: 'wp-cli', detectedAt: '2026-12-01T08:00:00.000Z' });
  });

  it('falls back to the cache, then the heuristic, when wp-cli fails', async () => {
    await theme('cached-theme', { age: 900 });
    await theme('decoy', { age: 0, marker: '.teams' });
    const failing = fakeWp({ stylesheet: new Error('container down'), template: new Error('container down') });
    const cachedSite = { ...site, theme: { stylesheet: 'cached-theme', detectedAt: '2026-12-01T08:00:00.000Z' } };
    expect(await detectActiveTheme(cachedSite, failing)).toMatchObject({ slug: 'cached-theme', source: 'wp-cli' });
    expect(await detectActiveTheme(site, failing)).toMatchObject({ slug: 'decoy', source: 'heuristic' });
  });

  it('ignores a cached theme whose folder is gone', async () => {
    await theme('current', { age: 5 });
    const t = await detectActiveTheme({ ...site, theme: { stylesheet: 'deleted-theme', detectedAt: '2026-12-01T08:00:00.000Z' } });
    expect(t).toMatchObject({ slug: 'current', source: 'heuristic' });
  });

  it('never leaves the themes folder on a hostile or missing wp-cli answer', async () => {
    await theme('real', { age: 5 });
    await mkdir(path.join(site.docroot, 'wp-content', 'secret'), { recursive: true });
    for (const bad of ['../secret', '..', 'a/b', '', 'missing-theme']) {
      const t = await detectActiveTheme(site, fakeWp({ stylesheet: bad, template: bad }));
      expect(t).toMatchObject({ slug: 'real', source: 'heuristic' });
    }
  });
});

describe('theme helpers', () => {
  it('isThemeSlug accepts folder names only', () => {
    expect(isThemeSlug('harbor-bakery')).toBe(true);
    expect(isThemeSlug('Theme_2.0')).toBe(true);
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'x\ny', 'x'.repeat(201)]) expect(isThemeSlug(bad)).toBe(false);
  });

  it('readThemeHeader parses WordPress-style headers', async () => {
    const dir = path.join(root, 'hdr');
    await mkdir(dir);
    await writeFile(path.join(dir, 'style.css'), '/*\r\n * Theme Name:   Studio Nord */\r\n * Template: parent-x\r\n */\r\nbody{}');
    expect(await readThemeHeader(dir)).toEqual({ name: 'Studio Nord', template: 'parent-x' });
    expect(await readThemeHeader(path.join(root, 'nope'))).toEqual({});
  });

  it('heuristic answers are never cached; cache comparison ignores the timestamp', () => {
    expect(themeCacheEntry({ slug: 'x', path: '/x', source: 'heuristic', reason: 'teams' })).toBeUndefined();
    expect(sameThemeCache({ stylesheet: 'a', detectedAt: '2026-01-01T00:00:00.000Z' }, { stylesheet: 'a', detectedAt: '2026-02-01T00:00:00.000Z' })).toBe(true);
    expect(sameThemeCache({ stylesheet: 'a', detectedAt: '2026-01-01T00:00:00.000Z' }, { stylesheet: 'a', template: 'p', detectedAt: '2026-01-01T00:00:00.000Z' })).toBe(false);
    expect(sameThemeCache(undefined, undefined)).toBe(true);
  });

  it('site.theme is optional and validated in the registry schema', () => {
    const base = { ...site, environments: [] };
    expect(SiteSchema.safeParse(base).success).toBe(true);
    expect(SiteSchema.safeParse({ ...base, theme: { stylesheet: 'x', detectedAt: '2026-12-07T12:00:00.000Z' } }).success).toBe(true);
    expect(SiteSchema.safeParse({ ...base, theme: { stylesheet: '', detectedAt: 'nope' } }).success).toBe(false);
  });
});
