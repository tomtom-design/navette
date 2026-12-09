/*
 * T80: one read-only `wp eval` for what the desktop asks a running WordPress (active theme + Site Icon +
 * home), its parsing and fallback, the per-site reuse rule (no start since, same theme / uploads folder
 * mtimes) and the service wiring (one read per start, Refresh Site Icon reads again). Synthetic sites in
 * the OS temp dir; WP-CLI is a fake target counting its calls.
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExecResult, LocalTarget } from '@navette/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderPng } from '../src/main/fixture-icons.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import { parseWpSiteInfo, readWpSiteInfo, watchedDirs, WP_SITE_INFO_ARGS, WP_SITE_INFO_PHP, WpSiteInfoCache, wpThemeOf } from '../src/main/service/wp-site-info.js';
import type { WpSiteInfo } from '../src/main/service/wp-site-info.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { createTestService, siteInput, wpInfoStdout } from './helpers.js';
import type { ServiceFixture } from './helpers.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'navette-wp-site-info-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const result = (stdout: string, exitCode: number | null = 0): ExecResult => ({ command: 'wp', exitCode, signal: null, stdout, stderr: '', durationMs: 1 });
const execError = (code: string) => Object.assign(new Error(code), { code });
const INFO: WpSiteInfo = { stylesheet: 'child', template: 'parent', parent: 'parent', siteIcon: 7, siteIconFile: '2026/05/cropped-icon.png', home: 'https://example.ddev.site' };

/** A fake WP-CLI target: every call recorded with its options; `answer` decides what it prints. */
function fakeTarget(answer: (args: string[]) => ExecResult | Error | Promise<ExecResult>) {
  const calls: string[][] = [];
  const options: Array<{ readOnly?: boolean; timeoutMs?: number } | undefined> = [];
  const target = {
    wp: (args: string[], _ctx?: unknown, o?: { readOnly?: boolean; timeoutMs?: number }): Promise<ExecResult> => {
      calls.push(args);
      options.push(o);
      const a = answer(args);
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
  };
  return { calls, options, target, evals: () => calls.filter((c) => c[0] === 'eval').length };
}

describe('the wp eval read', () => {
  it('reads only: options and one post meta, nothing written, plugins and themes skipped', () => {
    expect(WP_SITE_INFO_ARGS).toEqual(['eval', WP_SITE_INFO_PHP, '--skip-plugins', '--skip-themes']);
    for (const read of ["get_option('stylesheet')", "get_option('template')", "get_option('site_icon')", "get_option('home')", "get_post_meta($i, '_wp_attached_file', true)"]) {
      expect(WP_SITE_INFO_PHP).toContain(read);
    }
    expect(WP_SITE_INFO_PHP).not.toMatch(/update_|add_option|add_post|delete_|insert|set_transient|wpdb|query|switch_theme|file_put|fopen|unlink|exec\(|system\(|wp_get_theme/i);
    expect(WP_SITE_INFO_PHP).not.toContain('\n'); // one argv word, one line in logs
  });

  it('parses its JSON line (notices before it ignored); anything else is malformed', () => {
    const line = JSON.stringify({ v: 1, ...INFO });
    expect(parseWpSiteInfo(`PHP Notice: something\n${line}\n`)).toEqual(INFO);
    expect(parseWpSiteInfo(wpInfoStdout({ stylesheet: 'solo' }))).toEqual({ stylesheet: 'solo', template: 'solo', parent: null, siteIcon: 0, siteIconFile: null, home: 'https://example.ddev.site' });
    for (const bad of [
      '',
      'child\n',
      '{not json\n',
      `${JSON.stringify({ ...INFO })}\n`, // no `v`
      `${JSON.stringify({ v: 2, ...INFO })}\n`,
      `${JSON.stringify({ v: 1, ...INFO, siteIcon: '7' })}\n`,
      `${JSON.stringify({ v: 1, ...INFO, siteIcon: -1 })}\n`,
      `${JSON.stringify({ v: 1, ...INFO, stylesheet: null })}\n`,
      `${JSON.stringify({ v: 1, ...INFO, home: undefined })}\n`,
      `${JSON.stringify({ v: 1, ...INFO })}\n{"v":1}\n`, // the last JSON line counts
    ]) {
      expect(parseWpSiteInfo(bad), bad).toBeUndefined();
    }
  });

  it('the theme WordPress named, as core caches it; nothing for an empty or unsafe name', () => {
    expect(wpThemeOf(INFO)).toEqual({ stylesheet: 'child', template: 'parent' });
    expect(wpThemeOf({ ...INFO, stylesheet: 'solo', template: 'solo', parent: null })).toEqual({ stylesheet: 'solo', template: 'solo' });
    expect(wpThemeOf({ ...INFO, stylesheet: '' })).toBeUndefined();
    expect(wpThemeOf({ ...INFO, stylesheet: '../etc' })).toBeUndefined();
    expect(wpThemeOf({ ...INFO, template: 'a/b' })).toEqual({ stylesheet: 'child' });
  });

  it('one read-only call (T79 fast path allowed); an unusable answer is `fallback`, a timeout or abort `unreachable`', async () => {
    const ok = fakeTarget(() => result(`${JSON.stringify({ v: 1, ...INFO })}\n`));
    expect(await readWpSiteInfo(ok.target)).toEqual({ kind: 'ok', info: INFO });
    expect(ok.calls).toEqual([WP_SITE_INFO_ARGS]);
    expect(ok.options).toEqual([{ readOnly: true, timeoutMs: 20_000 }]);

    expect(await readWpSiteInfo(fakeTarget(() => result('garbage\n')).target)).toMatchObject({ kind: 'fallback' });
    expect(await readWpSiteInfo(fakeTarget(() => result('', 1)).target)).toMatchObject({ kind: 'fallback' });
    // `eval` disabled in wp-cli.yml, a PHP fatal, a container that is gone: the per-value commands may still tell.
    expect(await readWpSiteInfo(fakeTarget(() => execError('EXEC_NONZERO')).target)).toMatchObject({ kind: 'fallback' });
    expect(await readWpSiteInfo(fakeTarget(() => new Error('container down')).target)).toMatchObject({ kind: 'fallback' });
    // Waiting again would not help.
    expect(await readWpSiteInfo(fakeTarget(() => execError('EXEC_TIMEOUT')).target)).toMatchObject({ kind: 'unreachable' });
    expect(await readWpSiteInfo(fakeTarget(() => execError('EXEC_ABORTED')).target)).toMatchObject({ kind: 'unreachable' });
  });
});

describe('WpSiteInfoCache: reused until a start or a watched folder changes', () => {
  const clock = { now: Date.UTC(2026, 11, 7, 12, 0, 0) };
  const site = () => ({ id: 'site_acme', docroot: path.join(tmp, 'app', 'public') });
  const dir = (...parts: string[]) => path.join(site().docroot, 'wp-content', ...parts);
  let seq = 0;
  /** Set a folder's mtime to a new value (created when missing). */
  const touch = async (p: string) => {
    await mkdir(p, { recursive: true });
    const t = new Date(Date.UTC(2026, 0, 1) + ++seq * 1000);
    await utimes(p, t, t);
  };

  beforeEach(async () => {
    clock.now = Date.UTC(2026, 11, 7, 12, 0, 0);
    for (const p of [dir('themes', 'child', 'inc'), dir('themes', 'child'), dir('themes', 'parent'), dir('uploads')]) await touch(p);
  });

  const setup = () => {
    const wp = fakeTarget(() => result(`${JSON.stringify({ v: 1, ...INFO })}\n`));
    const cache = new WpSiteInfoCache({ now: () => clock.now });
    return { ...wp, cache, get: (o?: { force?: boolean }) => cache.get(site(), wp.target, o) };
  };

  it('watches the active theme, its parent, uploads and this month’s uploads folder (no tree walk)', () => {
    expect(watchedDirs(site(), INFO, clock.now)).toEqual([dir('uploads'), dir('uploads', '2026', '12'), dir('themes', 'child'), dir('themes', 'parent')]);
    expect(watchedDirs(site(), { ...INFO, stylesheet: '../x', parent: null }, clock.now)).toEqual([dir('uploads'), dir('uploads', '2026', '12')]);
  });

  it('a second ask reuses the answer; concurrent asks share one read', async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.get(), t.get()]);
    expect(a).toEqual({ kind: 'ok', info: INFO, at: clock.now, cached: false });
    expect(b).toBe(a);
    clock.now += 60_000;
    expect(await t.get()).toEqual({ kind: 'ok', info: INFO, at: clock.now - 60_000, cached: true });
    expect(t.evals()).toBe(1);
  });

  it('a start since the read makes it stale (whatever the clock says)', async () => {
    const t = setup();
    await t.get();
    t.cache.markStart('site_acme');
    expect(await t.get()).toMatchObject({ cached: false });
    expect(await t.get()).toMatchObject({ cached: true });
    t.cache.markStart('site_beta'); // another site
    expect(await t.get()).toMatchObject({ cached: true });
    expect(t.evals()).toBe(2);
  });

  it('the theme folder, its parent, uploads or this month’s uploads folder changing reads again', async () => {
    const t = setup();
    await t.get();
    for (const p of [dir('themes', 'child'), dir('themes', 'parent'), dir('uploads'), dir('uploads', '2026', '12')]) {
      const before = t.evals();
      await touch(p); // the month folder: created (a first upload this month), the others: a new mtime
      expect((await t.get()).kind).toBe('ok');
      expect(t.evals(), p).toBe(before + 1);
      expect(await t.get()).toMatchObject({ cached: true });
    }
    // A theme installed next to them, or a file changed deeper inside: no stat there, the answer holds.
    await touch(dir('themes', 'other'));
    await writeFile(path.join(dir('themes', 'child', 'inc'), 'setup.php'), '<?php\n');
    expect(t.evals()).toBe(5);
    expect(await t.get()).toMatchObject({ cached: true });
    // A new month watches another folder.
    clock.now = Date.UTC(2027, 0, 15, 12, 0, 0);
    expect(await t.get()).toMatchObject({ cached: false });
    expect(t.evals()).toBe(6);
  });

  it('force (Refresh Site Icon) reads again; a read under way when forgotten is not kept', async () => {
    const t = setup();
    await t.get();
    expect(await t.get({ force: true })).toMatchObject({ cached: false });
    expect(t.evals()).toBe(2);

    let release!: (r: ExecResult) => void;
    const slow = new WpSiteInfoCache({ now: () => clock.now });
    const target = { wp: () => new Promise<ExecResult>((r) => (release = r)) };
    const pending = slow.get(site(), target);
    slow.forget('site_acme'); // e.g. a database import landed meanwhile
    release(result(`${JSON.stringify({ v: 1, ...INFO })}\n`));
    expect(await pending).toMatchObject({ kind: 'ok', cached: false });
    const again = fakeTarget(() => result(`${JSON.stringify({ v: 1, ...INFO, stylesheet: 'other' })}\n`));
    expect(await slow.get(site(), again.target)).toMatchObject({ info: { stylesheet: 'other' }, cached: false });
  });

  it('a fallback or unreachable answer is not kept; pruned sites are forgotten', async () => {
    let answer: ExecResult | Error = result('garbage');
    const wp = fakeTarget(() => answer);
    const cache = new WpSiteInfoCache({ now: () => clock.now });
    expect(await cache.get(site(), wp.target)).toMatchObject({ kind: 'fallback' });
    answer = execError('EXEC_TIMEOUT');
    expect(await cache.get(site(), wp.target)).toMatchObject({ kind: 'unreachable' });
    answer = result(`${JSON.stringify({ v: 1, ...INFO })}\n`);
    expect(await cache.get(site(), wp.target)).toMatchObject({ kind: 'ok', cached: false });
    expect(await cache.get(site(), wp.target)).toMatchObject({ kind: 'ok', cached: true });
    expect(wp.evals()).toBe(3);
    cache.prune(['site_beta']);
    expect(await cache.get(site(), wp.target)).toMatchObject({ kind: 'ok', cached: false });
  });
});

// ---------------------------------------------------------------------------
// Service: one read per start, shared by the theme card and the site icon
// ---------------------------------------------------------------------------

type ActionItem = Extract<ContextMenuItem, { click: () => void }>;

describe('service: theme and Site Icon from one wp eval per start', () => {
  let t: ServiceFixture;
  afterEach(async () => {
    await rm(t.fx.base, { recursive: true, force: true });
  });

  /** Acme with a child theme (+ parent) and a Site Icon in uploads; WordPress answers from `wp`. */
  async function service(answer: (args: string[]) => ExecResult | Error) {
    const wp = fakeTarget(answer);
    const shown: ContextMenuItem[][] = [];
    t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme')], localTarget: () => wp.target as unknown as LocalTarget, popupMenu: (items) => shown.push(items) });
    const docroot = path.join(t.fx.sitesDir, 'acme', 'app', 'public');
    for (const slug of ['child', 'parent', 'decoy']) {
      const theme = path.join(docroot, 'wp-content', 'themes', slug);
      await mkdir(theme, { recursive: true });
      await writeFile(path.join(theme, 'style.css'), `/*\nTheme Name: ${slug}\n*/\n`);
    }
    const put = async (rel: string, size: number) => {
      const file = path.join(docroot, 'wp-content', 'uploads', rel);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, renderPng(size, () => [40, 90, 200, 255], 1));
      return file;
    };
    await put('2026/05/cropped-icon.png', 512);
    const events: ServiceEvent[] = [];
    t.service.onEvent((e) => events.push(e));
    const iconEvents = () => events.filter((e) => e.type === 'site-icon-changed');
    const run = async (action: 'start' | 'stop') => {
      const job = await t.service.runtime[action]('site_acme');
      expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
    };
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const refreshIcon = async () => {
      await t.service.sites.showMenu('site_acme');
      shown.at(-1)!.find((i): i is ActionItem => i.id === 'site-icon-refresh')!.click();
    };
    return { ...wp, docroot, put, events, iconEvents, run, settle, refreshIcon };
  }

  const answers =
    (info: () => Partial<WpSiteInfo>) =>
    (args: string[]): ExecResult =>
      result(args[0] === 'eval' ? wpInfoStdout(info()) : '');

  it('after a start: one read for the theme card and the site icon, reused until the next start', async () => {
    const s = await service(answers(() => ({ stylesheet: 'child', template: 'parent', siteIcon: 7, siteIconFile: '2026/05/cropped-icon.png' })));
    await s.run('start');
    // The theme card reloads as the site turns running, while the icon lookup of the start runs.
    expect((await t.service.sites.theme('site_acme')).theme).toMatchObject({ slug: 'child', source: 'wp-cli', parent: { slug: 'parent' } });
    await vi.waitFor(() => expect(s.iconEvents()).toEqual([{ type: 'site-icon-changed', siteId: 'site_acme', found: true, manual: false }]));
    expect((await t.service.sites.icon('site_acme'))?.source).toBe('wp-site-icon');
    expect(s.calls).toEqual([WP_SITE_INFO_ARGS]);
    expect(s.options).toEqual([{ readOnly: true, timeoutMs: 20_000 }]);

    // The site view opened again, the theme folder opened: no new read.
    await t.service.sites.theme('site_acme');
    await t.service.sites.theme('site_acme');
    await t.service.shell.openTheme('site_acme', { target: 'finder' });
    expect(s.evals()).toBe(1);

    // Stopped and started again (same clock): read again, once.
    await s.run('stop');
    await s.run('start');
    await t.service.sites.theme('site_acme');
    await s.settle();
    expect(s.calls).toEqual([WP_SITE_INFO_ARGS, WP_SITE_INFO_ARGS]);
  });

  it('a start outside Navette (seen turning running) and a changed theme folder read again', async () => {
    const s = await service(answers(() => ({ stylesheet: 'child', template: 'parent' })));
    await s.run('start');
    await t.service.sites.theme('site_acme');
    await s.settle();
    expect(s.evals()).toBe(1);
    await s.run('stop');
    // `ddev start` in a terminal: the runtime reports the site running.
    const job = t.service.hub.manager.enqueue('test.external-start', async (ctx) => t.runtime.start((await t.registry.getSite('site_acme'))!, ctx), { title: 'external' });
    await job.done;
    await vi.waitFor(async () => expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('running'));
    await t.service.sites.theme('site_acme');
    expect(s.evals()).toBe(2);
    await t.service.sites.theme('site_acme');
    expect(s.evals()).toBe(2);
    // A git checkout replaced the theme folder.
    const later = new Date(Date.now() + 60_000);
    await utimes(path.join(s.docroot, 'wp-content', 'themes', 'child'), later, later);
    await t.service.sites.theme('site_acme');
    expect(s.evals()).toBe(3);
  });

  it('a site already running at launch is read once: the first state seen is no start', async () => {
    const wp = fakeTarget(answers(() => ({ stylesheet: 'child' })));
    t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme')], running: ['site_acme'], localTarget: () => wp.target as unknown as LocalTarget });
    await mkdir(path.join(t.fx.sitesDir, 'acme', 'app', 'public', 'wp-content', 'themes', 'child'), { recursive: true });
    expect((await t.service.sites.theme('site_acme')).theme).toMatchObject({ slug: 'child', source: 'wp-cli' });
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('running');
    await t.service.sites.theme('site_acme');
    expect(wp.evals()).toBe(1);
  });

  it('Refresh Site Icon reads again and picks up a Site Icon changed since the start', async () => {
    let file = '2026/05/cropped-icon.png';
    const s = await service(answers(() => ({ stylesheet: 'child', siteIcon: 7, siteIconFile: file })));
    await s.put('2025/03/logo.png', 256);
    await s.run('start');
    await vi.waitFor(() => expect(s.iconEvents()).toHaveLength(1));
    expect(s.evals()).toBe(1);
    // Chosen in wp-admin from an older upload: no watched folder changed.
    file = '2025/03/logo.png';
    await t.service.sites.theme('site_acme');
    expect(s.evals()).toBe(1);
    await s.refreshIcon();
    await vi.waitFor(() => expect(s.iconEvents()).toHaveLength(2));
    expect(s.iconEvents()[1]).toMatchObject({ found: true, manual: true });
    expect(s.evals()).toBe(2);
    const icon = await t.service.sites.icon('site_acme');
    expect(Buffer.from(icon!.url.split(',')[1]!, 'base64').equals(renderPng(256, () => [40, 90, 200, 255], 1))).toBe(true);
  });

  it('an unusable answer falls back to the per-value commands (as before T80)', async () => {
    const legacy: Record<string, string> = { stylesheet: 'child', template: 'parent', site_icon: '7' };
    const s = await service((args) => {
      if (args[0] === 'eval') return result('Error: The \'eval\' command has been disabled from the config file.\n', 0);
      if (args[0] === 'option') return result(`${legacy[args[2]!] ?? ''}\n`);
      if (args[0] === 'post') return result('2026/05/cropped-icon.png\n');
      return new Error(`unexpected wp ${args.join(' ')}`);
    });
    await s.run('start');
    expect((await t.service.sites.theme('site_acme')).theme).toMatchObject({ slug: 'child', source: 'wp-cli', parent: { slug: 'parent' } });
    await vi.waitFor(() => expect(s.iconEvents()).toHaveLength(1));
    expect((await t.service.sites.icon('site_acme'))?.source).toBe('wp-site-icon');
    const asked = s.calls.filter((c) => c[0] !== 'eval').map((c) => c.slice(0, 3).join(' '));
    expect(asked.sort()).toEqual(['option get site_icon', 'option get stylesheet', 'option get template', 'post meta get']);
  });

  it('WordPress not answering in time: no per-value commands; cached theme / folder guess, the icon from the files', async () => {
    const s = await service(() => execError('EXEC_TIMEOUT'));
    await t.registry.updateSite('site_acme', { theme: { stylesheet: 'child', detectedAt: '2026-12-01T00:00:00.000Z' } });
    await s.run('start');
    expect((await t.service.sites.theme('site_acme')).theme).toMatchObject({ slug: 'child', source: 'wp-cli', detectedAt: '2026-12-01T00:00:00.000Z' });
    await s.settle();
    expect(s.calls.every((c) => c[0] === 'eval')).toBe(true);
    expect(s.iconEvents()).toEqual([]);
  });

  it('a theme folder WordPress names that is missing: the site’s cached answer, then the guess', async () => {
    const s = await service(answers(() => ({ stylesheet: 'gone' })));
    await t.registry.updateSite('site_acme', { theme: { stylesheet: 'parent', detectedAt: '2026-12-01T00:00:00.000Z' } });
    await s.run('start');
    expect((await t.service.sites.theme('site_acme')).theme).toMatchObject({ slug: 'parent', detectedAt: '2026-12-01T00:00:00.000Z' });
    expect(s.evals()).toBe(1);
  });
});
