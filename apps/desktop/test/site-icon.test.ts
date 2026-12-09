/*
 * Site icons (T58): resolution order and rules (main, pure with injected fs), the data-dir cache and its
 * invalidation, the service (sites.icon, refresh on start, Refresh Site Icon, the setting), IPC, and the
 * generated fixture icons. Every site here is a synthetic folder in the OS temp dir.
 */
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SiteRegistry } from '@navette/core';
import type { ExecResult, LocalTarget } from '@navette/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATELIER_FAVICON_SVG, encodeIco, encodePng, medalAppleTouchIcon, renderPng, sunFaviconIco } from '../src/main/fixture-icons.js';
import { dispatch } from '../src/main/ipc.js';
import { stageScreenshotFixture } from '../src/main/screenshot-fixture.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import { DEFAULT_SETTINGS, SettingsPatchSchema, SettingsStore } from '../src/main/service/settings.js';
import {
  bestIcoPng,
  icoPngEntries,
  isSvg,
  jpegSize,
  MAX_ICON_BYTES,
  MAX_SVG_BYTES,
  MIN_ICON_PX,
  nodeIconFs,
  normaliseIcon,
  pngSize,
  resolveSiteIcon,
  SITE_ICON_CACHE_PX,
  uploadsFile,
  wpSiteIconFile,
} from '../src/main/service/site-icon.js';
import type { FoundIcon, IconFs, IconImageAdapter } from '../src/main/service/site-icon.js';
import { SHOT_SITES } from '../src/shared/screenshots.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { WP_SITE_INFO_ARGS } from '../src/main/service/wp-site-info.js';
import { createTestService, siteInput, wpInfoStdout } from './helpers.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'navette-site-icon-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A plain square PNG of `size` px (one colour). */
const png = (size: number, colour: [number, number, number] = [40, 90, 200]) => renderPng(size, () => [...colour, 255], 1);
const SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n';

/** An ICO whose only entry is a (fake) BMP: no PNG inside. */
function bmpOnlyIco(): Buffer {
  const bmp = Buffer.alloc(40 + 64 * 64 * 4);
  bmp.writeUInt32LE(40, 0); // BITMAPINFOHEADER
  const header = Buffer.alloc(22);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = 64;
  header[7] = 64;
  header.writeUInt32LE(bmp.length, 6 + 8);
  header.writeUInt32LE(22, 6 + 12);
  return Buffer.concat([header, bmp]);
}

/** Synthetic site: <tmp>/site/app/public with a theme `studio`. */
async function site(name = 'site') {
  const root = path.join(tmp, name);
  const docroot = path.join(root, 'app', 'public');
  const theme = path.join(docroot, 'wp-content', 'themes', 'studio');
  await mkdir(theme, { recursive: true });
  await writeFile(path.join(theme, 'style.css'), '/*\nTheme Name: Studio\n*/\n');
  const put = async (rel: string, data: string | Buffer) => {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
    return file;
  };
  return { root, docroot, theme, put, site: { root, docroot } };
}

describe('image formats', () => {
  it('reads PNG and JPEG sizes, ICO entries and SVG documents', () => {
    expect(pngSize(png(70))).toEqual({ width: 70, height: 70 });
    expect(pngSize(Buffer.from('not a png at all, really not'))).toBeUndefined();
    // SOI, an APP0 segment, then SOF0 (precision, height 300, width 400).
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(jpegSize(jpeg)).toEqual({ width: 400, height: 300 });
    expect(jpegSize(png(70))).toBeUndefined();

    const ico = encodeIco([
      { size: 16, png: png(16) },
      { size: 48, png: png(48) },
      { size: 96, png: png(96) },
      { size: 256, png: png(256) },
    ]);
    expect(icoPngEntries(ico)?.map((e) => e.width)).toEqual([16, 48, 96, 256]);
    expect(bestIcoPng(ico)?.width).toBe(256);
    expect(bestIcoPng(encodeIco([{ size: 16, png: png(16) }, { size: 48, png: png(48) }]))).toBeUndefined();
    expect(icoPngEntries(bmpOnlyIco())).toEqual([]);
    expect(icoPngEntries(png(64))).toBeUndefined();

    expect(isSvg(Buffer.from(SVG))).toBe(true);
    expect(isSvg(Buffer.from('<html><body>no</body></html>'))).toBe(false);
    expect(isSvg(png(64))).toBe(false);
  });

  it('maps WordPress attachment paths into the uploads folder only', () => {
    const docroot = '/sites/a/app/public';
    expect(uploadsFile(docroot, '2026/05/cropped-icon.png')).toBe('/sites/a/app/public/wp-content/uploads/2026/05/cropped-icon.png');
    for (const bad of ['', '../../wp-config.php', '2026/../../x.png', '/etc/hosts', 'https://cdn.example/icon.png', 'a\u0000b.png', './x.png']) {
      expect(uploadsFile(docroot, bad), bad).toBeUndefined();
    }
  });
});

describe('resolveSiteIcon: sources in priority order', () => {
  it('WordPress Site Icon > apple-touch-icon (docroot, theme) > favicon PNG / SVG (docroot, theme) > favicon.ico (docroot, theme)', async () => {
    const s = await site();
    const files = {
      wp: await s.put('app/public/wp-content/uploads/2026/05/cropped-icon.png', png(512)),
      appleDocroot: await s.put('app/public/apple-touch-icon.png', png(180)),
      appleTheme: await s.put('app/public/wp-content/themes/studio/apple-touch-icon-152x152.png', png(152)),
      faviconDocroot: await s.put('app/public/favicon-192x192.png', png(192)),
      faviconTheme: await s.put('app/public/wp-content/themes/studio/assets/favicon.svg', SVG),
      icoDocroot: await s.put('app/public/favicon.ico', encodeIco([{ size: 16, png: png(16) }, { size: 64, png: png(64) }])),
      icoTheme: await s.put('app/public/wp-content/themes/studio/favicon.ico', encodeIco([{ size: 128, png: png(128) }])),
    };
    let themeAsked = 0;
    const themeDirs = () => {
      themeAsked++;
      return Promise.resolve([s.theme]);
    };
    const resolve = () => resolveSiteIcon({ site: s.site, themeDirs, wpSiteIcon: () => Promise.resolve('2026/05/cropped-icon.png') });

    const expected: Array<[keyof typeof files, string, string]> = [
      ['wp', 'wp-site-icon', 'png'],
      ['appleDocroot', 'apple-touch-icon', 'png'],
      ['appleTheme', 'apple-touch-icon', 'png'],
      ['faviconDocroot', 'favicon', 'png'],
      ['faviconTheme', 'favicon', 'svg'],
      ['icoDocroot', 'favicon-ico', 'png'],
      ['icoTheme', 'favicon-ico', 'png'],
    ];
    for (const [key, source, format] of expected) {
      const { icon } = await resolve();
      expect(icon, key).toMatchObject({ source, sourcePath: files[key], format });
      // The theme is detected only once the docroot had nothing of a kind.
      if (key === 'wp' || key === 'appleDocroot') expect(themeAsked, key).toBe(0);
      await rm(files[key]);
    }
    expect((await resolve()).icon).toBeUndefined();
    expect(themeAsked).toBeGreaterThan(0);
  });

  it('says what WordPress answered: found, none, error (WP-CLI failed) or skipped (not running)', async () => {
    const s = await site();
    await s.put('app/public/apple-touch-icon.png', png(180));
    expect((await resolveSiteIcon({ site: s.site })).wp).toBe('skipped');
    expect((await resolveSiteIcon({ site: s.site, wpSiteIcon: () => Promise.resolve(null) })).wp).toBe('none');
    const failed = await resolveSiteIcon({ site: s.site, wpSiteIcon: () => Promise.reject(new Error('wp-cli failed')) });
    expect(failed).toMatchObject({ wp: 'error', icon: { source: 'apple-touch-icon' } });
    // A Site Icon file that is missing or too small: WordPress answered, the next source is used.
    await s.put('app/public/wp-content/uploads/tiny.png', png(32));
    expect(await resolveSiteIcon({ site: s.site, wpSiteIcon: () => Promise.resolve('tiny.png') })).toMatchObject({ wp: 'none', icon: { source: 'apple-touch-icon' } });
  });

  it('a JPEG Site Icon only when it can be converted (main’s codec)', async () => {
    const s = await site();
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x00, 0x02, 0x00, 0x03]), Buffer.alloc(40)]);
    await s.put('app/public/wp-content/uploads/icon.jpg', jpeg);
    const wpSiteIcon = () => Promise.resolve('icon.jpg');
    expect((await resolveSiteIcon({ site: s.site, wpSiteIcon })).icon).toBeUndefined();
    expect((await resolveSiteIcon({ site: s.site, wpSiteIcon, jpeg: true })).icon).toMatchObject({ source: 'wp-site-icon', format: 'jpeg', width: 512, height: 512 });
  });

  it(`ignores raster images under ${MIN_ICON_PX} px and picks the largest of a kind`, async () => {
    const s = await site();
    await s.put('app/public/apple-touch-icon.png', png(32));
    await s.put('app/public/apple-touch-icon-precomposed.png', png(57));
    await s.put('app/public/favicon-32x32.png', png(32));
    await s.put('app/public/favicon.ico', encodeIco([{ size: 16, png: png(16) }, { size: 48, png: png(48) }]));
    expect((await resolveSiteIcon({ site: s.site, themeDirs: () => Promise.resolve([s.theme]) })).icon).toBeUndefined();

    const exact = await s.put('app/public/wp-content/themes/studio/apple-touch-icon.png', png(MIN_ICON_PX));
    expect((await resolveSiteIcon({ site: s.site, themeDirs: () => Promise.resolve([s.theme]) })).icon).toMatchObject({ sourcePath: exact, width: 64 });

    await s.put('app/public/apple-touch-icon-120x120.png', png(120));
    const big = await s.put('app/public/apple-touch-icon-180x180.png', png(180));
    expect((await resolveSiteIcon({ site: s.site })).icon).toMatchObject({ sourcePath: big, width: 180 });
  });

  it('favicon.ico: only an embedded PNG of at least 64 px, the largest one', async () => {
    const s = await site();
    const ico = await s.put('app/public/favicon.ico', bmpOnlyIco());
    expect((await resolveSiteIcon({ site: s.site })).icon).toBeUndefined();
    const entries = [16, 32, 64, 128].map((size) => ({ size, png: png(size) }));
    await writeFile(ico, encodeIco(entries));
    const { icon } = await resolveSiteIcon({ site: s.site });
    expect(icon).toMatchObject({ source: 'favicon-ico', sourcePath: ico, format: 'png', width: 128, height: 128 });
    expect(icon?.bytes.equals(entries[3]!.png)).toBe(true);
  });

  it('a favicon PNG wins over a favicon SVG of the same folder', async () => {
    const s = await site();
    await s.put('app/public/favicon.svg', SVG);
    const p = await s.put('app/public/favicon.png', png(96));
    expect((await resolveSiteIcon({ site: s.site })).icon).toMatchObject({ sourcePath: p, format: 'png' });
    await rm(p);
    expect((await resolveSiteIcon({ site: s.site })).icon).toMatchObject({ format: 'svg' });
  });
});

describe('resolveSiteIcon: bounded and inside the site', () => {
  it(`skips files over the size caps (${MAX_ICON_BYTES} bytes, SVG ${MAX_SVG_BYTES}) and never reads more than that`, async () => {
    const s = await site();
    // A valid PNG header padded past the cap.
    await s.put('app/public/apple-touch-icon.png', Buffer.concat([png(180), Buffer.alloc(MAX_ICON_BYTES)]));
    await s.put('app/public/favicon.svg', SVG.replace('</svg>', `<!-- ${'x'.repeat(MAX_SVG_BYTES)} --></svg>`));
    const reads: number[] = [];
    const fs: IconFs = { ...nodeIconFs, read: (p, max) => (reads.push(max), nodeIconFs.read(p, max)) };
    expect((await resolveSiteIcon({ site: s.site, fs })).icon).toBeUndefined();
    expect(reads).toEqual([]); // refused from their size, before any read

    const ok = await s.put('app/public/favicon.png', png(100));
    expect((await resolveSiteIcon({ site: s.site, fs })).icon).toMatchObject({ sourcePath: ok });
    expect(Math.max(...reads)).toBeLessThanOrEqual(MAX_ICON_BYTES + 1);
  });

  it('skips a file that changed between its size check and the read (never cut short)', async () => {
    const s = await site();
    await s.put('app/public/apple-touch-icon.png', png(180));
    const grown: IconFs = { ...nodeIconFs, stat: async (p) => ({ ...(await nodeIconFs.stat(p)), isFile: () => true, size: 100 }) };
    expect((await resolveSiteIcon({ site: s.site, fs: grown })).icon).toBeUndefined();
  });

  it('refuses symlinks leaving the site folder; follows those that stay inside', async () => {
    const s = await site();
    const outside = path.join(tmp, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'icon.png'), png(180));
    const link = path.join(s.docroot, 'apple-touch-icon.png');
    await symlink(path.join(outside, 'icon.png'), link);
    expect((await resolveSiteIcon({ site: s.site })).icon).toBeUndefined();

    // A theme folder that is a symlink to a folder outside the site: its files are refused too.
    await symlink(outside, path.join(s.docroot, 'wp-content', 'themes', 'linked'));
    await writeFile(path.join(outside, 'favicon.png'), png(96));
    expect((await resolveSiteIcon({ site: s.site, themeDirs: () => Promise.resolve([path.join(s.docroot, 'wp-content', 'themes', 'linked')]) })).icon).toBeUndefined();

    // The Site Icon path WordPress gives cannot leave the uploads folder either.
    expect((await resolveSiteIcon({ site: s.site, wpSiteIcon: () => Promise.resolve('../../../../elsewhere/icon.png') })).icon).toBeUndefined();

    // Inside the site: fine (the path found is kept as the cache key).
    await rm(link);
    await s.put('shared/icon.png', png(180));
    await symlink(path.join(s.root, 'shared', 'icon.png'), link);
    expect((await resolveSiteIcon({ site: s.site })).icon).toMatchObject({ source: 'apple-touch-icon', sourcePath: link });
  });
});

describe('WordPress Site Icon through WP-CLI', () => {
  const result = (stdout: string, exitCode = 0): ExecResult => ({ command: 'wp', exitCode, signal: null, stdout, stderr: '', durationMs: 1 });

  it('asks read-only commands only: the option, then the attachment’s file, both flagged readOnly (T79)', async () => {
    const calls: string[][] = [];
    const flags: unknown[] = [];
    const answers: Record<string, string> = { option: 'Notice: something\n42\n', post: '2026/05/cropped-icon.png\n' };
    const target = {
      wp: (args: string[], _ctx?: unknown, opts?: { readOnly?: boolean }) => (calls.push(args), flags.push(opts?.readOnly), Promise.resolve(result(answers[args[0]!] ?? ''))),
    };
    expect(await wpSiteIconFile(target)).toBe('2026/05/cropped-icon.png');
    expect(calls).toEqual([
      ['option', 'get', 'site_icon', '--skip-plugins', '--skip-themes'],
      ['post', 'meta', 'get', '42', '_wp_attached_file', '--skip-plugins', '--skip-themes'],
    ]);
    expect(flags).toEqual([true, true]);
  });

  it('no Site Icon (0) is null; a failing WP-CLI throws', async () => {
    const calls: string[][] = [];
    expect(await wpSiteIconFile({ wp: (args) => (calls.push(args), Promise.resolve(result('0\n'))) })).toBeNull();
    expect(calls).toHaveLength(1);
    await expect(wpSiteIconFile({ wp: () => Promise.resolve(result('', 1)) })).rejects.toThrow();
    await expect(wpSiteIconFile({ wp: () => Promise.reject(new Error('container down')) })).rejects.toThrow('container down');
  });
});

describe('normaliseIcon', () => {
  const found = (format: FoundIcon['format'], bytes: Buffer): FoundIcon => ({ source: 'favicon', sourcePath: '/x', mtimeMs: 1, size: bytes.length, format, bytes });

  it(`re-encodes PNG and JPEG through main’s codec, at most ${SITE_ICON_CACHE_PX} px; SVG as is`, async () => {
    const calls: number[] = [];
    const image: IconImageAdapter = { toPng: (_bytes, max) => (calls.push(max), { png: png(8), width: 256, height: 256 }) };
    expect(await normaliseIcon(found('png', png(512)), image)).toMatchObject({ type: 'png', width: 256, height: 256 });
    expect(await normaliseIcon(found('jpeg', Buffer.from([0xff, 0xd8])), image)).toMatchObject({ type: 'png' });
    expect(calls).toEqual([SITE_ICON_CACHE_PX, SITE_ICON_CACHE_PX]);
    const svg = await normaliseIcon(found('svg', Buffer.from(SVG)), image);
    expect(svg?.bytes.toString()).toBe(SVG);
    expect(calls).toHaveLength(2);
  });

  it('without a codec (tests): PNG kept, JPEG skipped; an image the codec cannot decode is skipped', async () => {
    const kept = await normaliseIcon(found('png', png(70)));
    expect(kept?.type).toBe('png');
    expect(kept?.bytes.equals(png(70))).toBe(true);
    expect(await normaliseIcon(found('jpeg', Buffer.from([0xff, 0xd8])))).toBeUndefined();
    expect(await normaliseIcon(found('png', png(70)), { toPng: () => undefined })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Service: cache, refresh, menu, setting, IPC
// ---------------------------------------------------------------------------

type ActionItem = Extract<ContextMenuItem, { click: () => void }>;
const wpResult = (stdout: string): ExecResult => ({ command: 'wp', exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });

/** Acme (stopped) and Beta, with a codec stand-in counting its calls, and the menu and events recorded. */
async function iconService(opts: { running?: string[]; wpIcon?: () => string | null } = {}) {
  const codec = { calls: 0 };
  const image: IconImageAdapter = {
    toPng: (bytes) => {
      codec.calls++;
      const size = pngSize(bytes);
      return size ? { png: Buffer.from(bytes), ...size } : undefined;
    },
  };
  const wpCalls: string[][] = [];
  const shown: ContextMenuItem[][] = [];
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')],
    siteIconImage: image,
    popupMenu: (items) => shown.push(items),
    ...(opts.running ? { running: opts.running } : {}),
    ...(opts.wpIcon
      ? {
          localTarget: () =>
            ({
              wp: (args: string[]) => {
                wpCalls.push(args);
                if (args[0] === 'eval') return Promise.resolve(wpResult(wpInfoStdout({ siteIcon: opts.wpIcon!() === null ? 0 : 7, siteIconFile: opts.wpIcon!() })));
                if (args[0] === 'option' && args[2] === 'site_icon') return Promise.resolve(wpResult(opts.wpIcon!() === null ? '0' : '7'));
                if (args[0] === 'post') return Promise.resolve(wpResult(opts.wpIcon!() ?? ''));
                return Promise.reject(new Error(`unexpected wp ${args.join(' ')}`));
              },
            }) as unknown as LocalTarget,
        }
      : {}),
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const docroot = (slug: string) => path.join(t.fx.sitesDir, slug, 'app', 'public');
  const put = async (slug: string, rel: string, data: Buffer | string) => {
    const file = path.join(docroot(slug), rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
    return file;
  };
  const menu = async (siteId: string) => {
    await t.service.sites.showMenu(siteId);
    return shown.at(-1)!;
  };
  const refreshItem = (items: ContextMenuItem[]) => items.find((i): i is ActionItem => i.id === 'site-icon-refresh');
  const iconEvents = () => events.filter((e): e is Extract<ServiceEvent, { type: 'site-icon-changed' }> => e.type === 'site-icon-changed');
  const index = async () => JSON.parse(await readFile(path.join(t.fx.dataDir, 'site-icons', 'index.json'), 'utf8')) as { sites: Record<string, { sourcePath: string; mtimeMs: number; size: number; cachedAt: string; source: string }> };
  return { ...t, codec, wpCalls, events, put, menu, refreshItem, iconEvents, index };
}

const decode = (url: string | undefined) => Buffer.from(url?.split(',')[1] ?? '', 'base64');

describe('site icon cache (service)', () => {
  it('sites.icon: a data: URL of the normalised copy in <dataDir>/site-icons, keyed by site id', async () => {
    const t = await iconService();
    const src = await t.put('acme', 'apple-touch-icon.png', png(180));
    const icon = await t.service.sites.icon('site_acme');
    expect(icon).toMatchObject({ siteId: 'site_acme', type: 'png', source: 'apple-touch-icon' });
    expect(icon?.url.startsWith('data:image/png;base64,')).toBe(true);
    expect(pngSize(decode(icon?.url))).toEqual({ width: 180, height: 180 });
    expect(t.codec.calls).toBe(1);
    expect(await stat(path.join(t.fx.dataDir, 'site-icons', 'site_acme.png'))).toBeTruthy();
    const st = await stat(src);
    expect((await t.index()).sites.site_acme).toMatchObject({ sourcePath: src, mtimeMs: st.mtimeMs, size: st.size, source: 'apple-touch-icon' });
    // A slug names the same site; an unknown one is refused.
    expect((await t.service.sites.icon('acme'))?.siteId).toBe('site_acme');
    await expect(t.service.sites.icon('site_nope')).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    // Nothing found: null (the renderer shows the initials).
    expect(await t.service.sites.icon('site_beta')).toBeNull();
  });

  it('the cache entry holds while the source keeps its mtime and size; a newer source is normalised again', async () => {
    const t = await iconService();
    const src = await t.put('acme', 'favicon.png', png(96, [200, 30, 30]));
    await t.service.sites.icon('site_acme');
    const first = (await t.index()).sites.site_acme!;
    t.clock.now += 60_000;
    await t.service.sites.icon('site_acme');
    expect(t.codec.calls).toBe(1);
    expect((await t.index()).sites.site_acme!.cachedAt).toBe(first.cachedAt);

    // Replaced by another image (new mtime): looked up and normalised again.
    await writeFile(src, png(128, [30, 200, 30]));
    const later = new Date(first.mtimeMs + 5_000);
    await utimes(src, later, later);
    const icon = await t.service.sites.icon('site_acme');
    expect(t.codec.calls).toBe(2);
    expect(pngSize(decode(icon?.url))?.width).toBe(128);
    expect((await t.index()).sites.site_acme).toMatchObject({ mtimeMs: later.getTime() });

    // Source gone: the entry goes too.
    await rm(src);
    expect(await t.service.sites.icon('site_acme')).toBeNull();
    expect((await t.index()).sites.site_acme).toBeUndefined();
  });

  it('a site with nothing is looked up once per launch; Refresh Site Icon looks again and says so', async () => {
    const t = await iconService();
    expect(await t.service.sites.icon('site_acme')).toBeNull();
    await t.put('acme', 'favicon.svg', SVG);
    expect(await t.service.sites.icon('site_acme')).toBeNull(); // not looked up again in this session
    const item = t.refreshItem(await t.menu('site_acme'));
    expect(item).toMatchObject({ label: 'Refresh Site Icon' });
    item!.click();
    await vi.waitFor(() => expect(t.iconEvents()).toEqual([{ type: 'site-icon-changed', siteId: 'site_acme', found: true, manual: true }]));
    const icon = await t.service.sites.icon('site_acme');
    expect(icon).toMatchObject({ type: 'svg', source: 'favicon' });
    expect(decode(icon?.url).toString()).toBe(SVG);
    expect(t.codec.calls).toBe(0); // SVG kept as is
    // Nothing changed: a manual refresh still reports (the renderer confirms it).
    t.refreshItem(await t.menu('site_acme'))!.click();
    await vi.waitFor(() => expect(t.iconEvents()).toHaveLength(2));
  });

  it('a running site gives its WordPress Site Icon on start (read-only WP-CLI); stopped, it keeps it', async () => {
    let wpIcon: string | null = '2026/05/cropped-icon.png';
    const t = await iconService({ wpIcon: () => wpIcon });
    await t.put('acme', 'wp-content/uploads/2026/05/cropped-icon.png', png(512));
    await t.put('acme', 'apple-touch-icon.png', png(180));
    // Stopped: WordPress is not asked; the apple-touch-icon is the best the files give.
    expect((await t.service.sites.icon('site_acme'))?.source).toBe('apple-touch-icon');
    expect(t.wpCalls).toEqual([]);

    const job = await t.service.runtime.start('site_acme');
    await t.service.hub.manager.get(job.id)!.done;
    await vi.waitFor(() => expect(t.iconEvents()).toEqual([{ type: 'site-icon-changed', siteId: 'site_acme', found: true, manual: false }]));
    expect((await t.service.sites.icon('site_acme'))?.source).toBe('wp-site-icon');
    // One read-only read (T80: theme and Site Icon in one `wp eval`).
    expect(t.wpCalls).toEqual([WP_SITE_INFO_ARGS]);

    // Stopped: Refresh Site Icon cannot ask WordPress, so its last answer stands.
    const stop = await t.service.runtime.stop('site_acme');
    await t.service.hub.manager.get(stop.id)!.done;
    t.refreshItem(await t.menu('site_acme'))!.click();
    await vi.waitFor(() => expect(t.iconEvents()).toHaveLength(2));
    expect((await t.service.sites.icon('site_acme'))?.source).toBe('wp-site-icon');

    // Running, and WordPress has no Site Icon any more: the files' best wins.
    wpIcon = null;
    const again = await t.service.runtime.start('site_acme');
    await t.service.hub.manager.get(again.id)!.done;
    await vi.waitFor(async () => expect((await t.service.sites.icon('site_acme'))?.source).toBe('apple-touch-icon'));
  });

  it('Show site icons off: sites.icon answers null, no Refresh Site Icon item, nothing looked up on start', async () => {
    const t = await iconService();
    await t.put('acme', 'apple-touch-icon.png', png(180));
    await t.service.settings.update({ showSiteIcons: false });
    expect(await t.service.sites.icon('site_acme')).toBeNull();
    expect(t.refreshItem(await t.menu('site_acme'))).toBeUndefined();
    expect((await t.menu('site_acme')).map((i) => i.id)).toEqual(['runtime-start', 'separator', 'favorite-add']);
    const job = await t.service.runtime.start('site_acme');
    await t.service.hub.manager.get(job.id)!.done;
    await new Promise((r) => setTimeout(r, 20));
    expect(t.iconEvents()).toEqual([]);
    expect(t.codec.calls).toBe(0);
    // On again: the icon is there.
    await t.service.settings.update({ showSiteIcons: true });
    expect((await t.service.sites.icon('site_acme'))?.source).toBe('apple-touch-icon');
  });

  it('icons of removed sites are dropped with the site list', async () => {
    const t = await iconService();
    await t.put('beta', 'apple-touch-icon.png', png(180));
    await t.service.sites.icon('site_beta');
    await t.registry.removeSite('site_beta');
    await t.service.sites.update('site_acme', { name: 'Acme Renamed' }); // emits sites-changed
    await vi.waitFor(async () => expect((await t.index()).sites.site_beta).toBeUndefined());
    await expect(stat(path.join(t.fx.dataDir, 'site-icons', 'site_beta.png'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('site icons: IPC and settings', () => {
  const expectInvalid = (r: { ok: boolean; error?: { code?: string } }) => expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

  it('sites.icon takes the site id only (no path, no URL)', async () => {
    const t = await iconService();
    await t.put('acme', 'apple-touch-icon.png', png(180));
    expectInvalid(await dispatch(t.service, 'sites.icon', []));
    expectInvalid(await dispatch(t.service, 'sites.icon', ['site_acme', { path: '/etc/hosts' }]));
    expectInvalid(await dispatch(t.service, 'sites.icon', ['../../etc/hosts']));
    expectInvalid(await dispatch(t.service, 'sites.icon', [{ siteId: 'site_acme' }]));
    const ok = await dispatch(t.service, 'sites.icon', ['site_acme']);
    expect(ok).toMatchObject({ ok: true, value: { siteId: 'site_acme', source: 'apple-touch-icon' } });
  });

  it('Show site icons: on by default and for files written before T58; a boolean patch', async () => {
    expect(DEFAULT_SETTINGS.showSiteIcons).toBe(true);
    const dir = path.join(tmp, 'settings');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify({ theme: 'dark', favoriteSites: [] }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', showSiteIcons: true });
    await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify({ showSiteIcons: 'nope' }));
    expect((await new SettingsStore(dir).get()).showSiteIcons).toBe(true);
    const store = new SettingsStore(dir);
    expect((await store.update({ showSiteIcons: false })).showSiteIcons).toBe(false);
    expect((await new SettingsStore(dir).get()).showSiteIcons).toBe(false);
    expect(SettingsPatchSchema.safeParse({ showSiteIcons: 'no' }).success).toBe(false);
  });
});

describe('generated fixture icons (demo / screenshot sites)', () => {
  it('a medal apple-touch-icon, a favicon.ico with a 16 px and a 128 px PNG, and an SVG; the e2e seed writes the same SVG', async () => {
    expect(pngSize(medalAppleTouchIcon())).toEqual({ width: 180, height: 180 });
    const ico = sunFaviconIco();
    expect(icoPngEntries(ico)?.map((e) => e.width)).toEqual([16, 128]);
    expect(bestIcoPng(ico)?.width).toBe(128);
    expect(isSvg(Buffer.from(ATELIER_FAVICON_SVG))).toBe(true);
    const seed = await readFile(path.join(import.meta.dirname, '..', 'scripts', 'seed-demo-site.js'), 'utf8');
    for (const line of ATELIER_FAVICON_SVG.split('\n').filter(Boolean)) expect(seed).toContain(`'${line}'`);
    // encodePng round-trips its size.
    expect(pngSize(encodePng(3, 2, new Uint8Array(3 * 2 * 4)))).toEqual({ width: 3, height: 2 });
  });

  it('screenshot mode gives three synthetic sites an icon (one per kind) and the others none', async () => {
    const dataDir = path.join(tmp, 'data');
    await stageScreenshotFixture({ dataDir, localDirSet: true, home: path.join(tmp, 'home') });
    const registry = new SiteRegistry({ dataDir });
    const found: Record<string, string | undefined> = {};
    for (const s of await registry.listSites()) {
      const themes = path.join(s.docroot, 'wp-content', 'themes', s.slug);
      found[s.slug] = (await resolveSiteIcon({ site: s, themeDirs: () => Promise.resolve([themes]) })).icon?.source;
    }
    expect(found[SHOT_SITES.showcase]).toBe('apple-touch-icon');
    expect(found[SHOT_SITES.runtime]).toBe('favicon-ico');
    expect(found[SHOT_SITES.theme]).toBe('favicon');
    expect(Object.values(found).filter(Boolean)).toHaveLength(3);
  });
});
