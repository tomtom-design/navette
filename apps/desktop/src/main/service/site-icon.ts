/*
 * Site icons (T58): the site's own icon for the site header and Quick Open, found in the site's files
 * and kept as a normalised copy in Navette's data dir, so a stopped site keeps it.
 *
 * Resolution, first match wins. Read-only on the site and never over the network:
 *  1. WordPress Site Icon, running sites only: WP-CLI says which attachment it is (the shared read-only
 *     `wp eval` of wp-site-info.ts, T80; `wp option get site_icon` then `wp post meta get <id>
 *     _wp_attached_file` when that answer is unusable) and the file is read from
 *     <docroot>/wp-content/uploads (PNG, or JPEG when an image adapter can convert it).
 *  2. apple-touch-icon*.png in the docroot, then in the active theme folder (and its parent theme).
 *  3. favicon*.png, then favicon*.svg: docroot, then theme.
 *  4. favicon.ico: docroot, then theme, only for its largest embedded PNG.
 * Raster images under MIN_ICON_PX are ignored. Reads are bounded (MAX_ICON_BYTES, MAX_SVG_BYTES), and a
 * file whose real path leaves the site's folder (a symlink pointing elsewhere) is refused.
 *
 * The cache: `<dataDir>/site-icons/<siteId>.<png|svg>` plus `index.json` (per site: source, path,
 * mtime and size of the source file). An entry is current while its source file keeps that mtime and
 * size; PNG / JPEG / ICO images are re-encoded as PNG of at most SITE_ICON_CACHE_PX (Electron's
 * nativeImage, injected by main), SVG is kept as is.
 */
import { constants } from 'node:fs';
import { open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, IdSchema, isNotFound, isPathInside } from '@navette/core';
import type { LocalTarget, Site } from '@navette/core';
import { z } from 'zod';
import { SITE_ICON_SOURCES } from '../../shared/site-icon.js';
import type { SiteIconSource, SiteIconType, SiteIconView } from '../../shared/site-icon.js';

/** Raster icons smaller than this (either side) are ignored. */
export const MIN_ICON_PX = 64;
/** Cached PNGs fit in this square (downscaled, never upscaled). */
export const SITE_ICON_CACHE_PX = 256;
/** Largest source file read (PNG, JPEG, ICO). */
export const MAX_ICON_BYTES = 2 * 1024 * 1024;
/** Largest SVG kept (it is cached and sent to the renderer as is). */
export const MAX_SVG_BYTES = 512 * 1024;
/** Candidates of one kind looked at per folder (e.g. apple-touch-icon-*.png variants). */
const MAX_CANDIDATES_PER_DIR = 16;
/** Entries of an ICO directory looked at. */
const MAX_ICO_ENTRIES = 64;

/**
 * Folders of a theme looked into, relative to the theme folder ('' = the folder itself). Shallow and
 * fixed: icons usually sit at the top or in an assets folder.
 */
export const THEME_ICON_DIRS = ['', 'assets', 'assets/images', 'assets/img', 'assets/icons', 'assets/favicon', 'images', 'img', 'icons', 'favicon'] as const;

const APPLE_TOUCH_RE = /^apple-touch-icon.*\.png$/i;
const FAVICON_PNG_RE = /^favicon.*\.png$/i;
const FAVICON_SVG_RE = /^favicon.*\.svg$/i;
const FAVICON_ICO_RE = /^favicon\.ico$/i;

// ---------------------------------------------------------------------------
// File access (injected in tests)
// ---------------------------------------------------------------------------

export interface IconFileStat {
  isFile(): boolean;
  size: number;
  mtimeMs: number;
}

/** What the resolver and the cache read. Default: node:fs. */
export interface IconFs {
  realpath(p: string): Promise<string>;
  stat(p: string): Promise<IconFileStat>;
  readdir(dir: string): Promise<string[]>;
  /** At most `maxBytes` bytes from the start of a regular file (a symlink is refused: callers pass real paths). */
  read(p: string, maxBytes: number): Promise<Buffer>;
}

export const nodeIconFs: IconFs = {
  realpath: (p) => realpath(p),
  stat: (p) => stat(p),
  readdir: (dir) => readdir(dir),
  read: async (p, maxBytes) => {
    const fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(Math.max(0, maxBytes));
      let total = 0;
      while (total < buf.length) {
        const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      return buf.subarray(0, total);
    } finally {
      await fh.close();
    }
  },
};

// ---------------------------------------------------------------------------
// Image formats (pure)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface PixelSize {
  width: number;
  height: number;
}

/** Width and height from a PNG's IHDR chunk, or undefined when `buf` is not a PNG. */
export function pngSize(buf: Uint8Array): PixelSize | undefined {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 24 || !b.subarray(0, 8).equals(PNG_SIGNATURE) || b.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Width and height from a JPEG's first SOF segment, or undefined when `buf` is not a JPEG. */
export function jpegSize(buf: Uint8Array): PixelSize | undefined {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 <= b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2; // markers without a length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined; // end of image / scan before any frame header
    const length = b.readUInt16BE(i + 2);
    if (length < 2) return undefined;
    // SOF0…SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = b.readUInt16BE(i + 5);
      const width = b.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    i += 2 + length;
  }
  return undefined;
}

export interface IcoPng extends PixelSize {
  png: Buffer;
}

/**
 * The PNG images embedded in an ICO file (BMP entries are skipped), as their own IHDR describes them.
 * Undefined when `buf` is not an ICO directory.
 */
export function icoPngEntries(buf: Uint8Array): IcoPng[] | undefined {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 6 || b.readUInt16LE(0) !== 0 || b.readUInt16LE(2) !== 1) return undefined;
  const count = b.readUInt16LE(4);
  if (count === 0 || 6 + 16 * count > b.length) return undefined;
  const out: IcoPng[] = [];
  for (let n = 0; n < Math.min(count, MAX_ICO_ENTRIES); n++) {
    const entry = 6 + 16 * n;
    const size = b.readUInt32LE(entry + 8);
    const offset = b.readUInt32LE(entry + 12);
    if (size < 24 || offset + size > b.length) continue;
    const data = b.subarray(offset, offset + size);
    const dims = pngSize(data);
    if (dims) out.push({ ...dims, png: Buffer.from(data) });
  }
  return out;
}

/** The largest embedded PNG of an ICO that is at least MIN_ICON_PX on both sides. */
export function bestIcoPng(buf: Uint8Array): IcoPng | undefined {
  return pickLargest((icoPngEntries(buf) ?? []).filter(bigEnough));
}

/** An SVG document (text, `<svg` root within the first 4 KB). */
export function isSvg(buf: Uint8Array): boolean {
  const head = Buffer.from(buf.buffer, buf.byteOffset, Math.min(buf.byteLength, 4096));
  if (head.includes(0)) return false;
  return /<svg[\s>/]/i.test(head.toString('utf8'));
}

const bigEnough = (s: PixelSize) => Math.min(s.width, s.height) >= MIN_ICON_PX;

/** Largest by its shorter side, then by area; the first one on a tie. */
function pickLargest<T extends PixelSize>(list: T[]): T | undefined {
  let best: T | undefined;
  for (const item of list) {
    if (!best) best = item;
    else {
      const a = Math.min(item.width, item.height);
      const b = Math.min(best.width, best.height);
      if (a > b || (a === b && item.width * item.height > best.width * best.height)) best = item;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** An image found for a site, before normalisation. */
export interface FoundIcon {
  source: SiteIconSource;
  /** The file as found (inside the site's folder; may be a symlink to another file in it). */
  sourcePath: string;
  /** Of the source file: the cache key with `sourcePath`. */
  mtimeMs: number;
  size: number;
  format: 'png' | 'jpeg' | 'svg';
  /** The image itself: for an ICO, its chosen embedded PNG. */
  bytes: Buffer;
  width?: number;
  height?: number;
}

/**
 * What WordPress said: `found` (its file was usable), `none` (no Site Icon, or an unusable file),
 * `error` (WP-CLI failed) or `skipped` (not asked: the site is not running).
 */
export type WpSiteIconAnswer = 'found' | 'none' | 'error' | 'skipped';

export interface ResolveSiteIconInput {
  site: Pick<Site, 'root' | 'docroot'>;
  /** Active theme folder, then its parent; asked for only when the docroot has nothing of a kind. */
  themeDirs?: () => Promise<string[]>;
  /**
   * Running sites only: the Site Icon attachment's path relative to the uploads folder (`null`: none).
   * Throws when WordPress could not be asked.
   */
  wpSiteIcon?: () => Promise<string | null>;
  /** JPEG Site Icons are accepted only when they can be converted (main's nativeImage). */
  jpeg?: boolean;
  fs?: IconFs;
}

export interface ResolvedSiteIcon {
  icon?: FoundIcon;
  wp: WpSiteIconAnswer;
}

/** The site's icon, first match wins (see the header). Never throws for unreadable files: they are skipped. */
export async function resolveSiteIcon(input: ResolveSiteIconInput): Promise<ResolvedSiteIcon> {
  const fs = input.fs ?? nodeIconFs;
  const roots = await realRoots(input.site, fs);
  if (roots.length === 0) return { wp: input.wpSiteIcon ? 'error' : 'skipped' };
  const reader = new CandidateReader(fs, roots);

  let wp: WpSiteIconAnswer = 'skipped';
  if (input.wpSiteIcon) {
    let rel: string | null | undefined;
    try {
      rel = await input.wpSiteIcon();
      wp = 'none';
    } catch {
      wp = 'error';
    }
    const file = rel ? uploadsFile(input.site.docroot, rel) : undefined;
    if (file) {
      const icon = await reader.raster(file, 'wp-site-icon', input.jpeg ? ['png', 'jpeg'] : ['png']);
      if (icon) return { icon, wp: 'found' };
    }
  }

  let themeDirs: string[] | undefined;
  const folders = async (): Promise<string[]> => {
    themeDirs ??= expandThemeDirs((await input.themeDirs?.().catch(() => [])) ?? []);
    return [input.site.docroot, ...themeDirs];
  };
  const tiers: Array<(dir: string) => Promise<FoundIcon | undefined>> = [
    (dir) => reader.bestRaster(dir, APPLE_TOUCH_RE, 'apple-touch-icon'),
    async (dir) => (await reader.bestRaster(dir, FAVICON_PNG_RE, 'favicon')) ?? reader.firstSvg(dir, FAVICON_SVG_RE),
    (dir) => reader.ico(dir, FAVICON_ICO_RE),
  ];
  for (const tier of tiers) {
    // The docroot first: the theme is detected only when the docroot has nothing of this kind.
    const fromDocroot = await tier(input.site.docroot);
    if (fromDocroot) return { icon: fromDocroot, wp };
    for (const dir of (await folders()).slice(1)) {
      const icon = await tier(dir);
      if (icon) return { icon, wp };
    }
  }
  return { wp };
}

/**
 * `<docroot>/wp-content/uploads/<relative>` for an attachment path WordPress stores (`2026/05/icon.png`).
 * Undefined for anything else: absolute paths, `..`, control characters, URLs.
 */
export function uploadsFile(docroot: string, relative: string): string | undefined {
  const rel = relative.trim();
  // eslint-disable-next-line no-control-regex
  if (!rel || rel.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(rel) || rel.includes('://') || path.isAbsolute(rel)) return undefined;
  if (rel.split('/').some((part) => part === '..' || part === '.')) return undefined;
  const uploads = path.join(docroot, 'wp-content', 'uploads');
  const file = path.join(uploads, rel);
  return isPathInside(file, uploads) && file !== uploads ? file : undefined;
}

/**
 * Ask WordPress for its Site Icon through WP-CLI on the running site (read-only commands; plugins and
 * themes skipped like the active-theme lookup). Since T80 only when the shared `wp eval` answer
 * (wp-site-info.ts) is unusable. Resolves with the attachment path relative to the
 * uploads folder, or null when the site has none; throws when WP-CLI fails.
 */
export async function wpSiteIconFile(target: Pick<LocalTarget, 'wp'>, opts: { timeoutMs?: number } = {}): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const ask = async (args: string[]): Promise<string> => {
    // readOnly (T79): both commands only read, so the runtime may take its faster path (`docker exec`).
    const r = await target.wp([...args, '--skip-plugins', '--skip-themes'], undefined, { timeoutMs, readOnly: true });
    if (r.exitCode !== 0) throw new Error(`wp ${args[0]} ${args[1]} exited with ${r.exitCode}`);
    return lastLine(r.stdout);
  };
  const id = await ask(['option', 'get', 'site_icon']);
  if (!/^[1-9][0-9]{0,18}$/.test(id)) return null;
  const file = await ask(['post', 'meta', 'get', id, '_wp_attached_file']);
  return file || null;
}

function lastLine(out: string): string {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}

/** The site folder and docroot, real paths (a site whose folders are gone has none). */
async function realRoots(site: Pick<Site, 'root' | 'docroot'>, fs: IconFs): Promise<string[]> {
  const out: string[] = [];
  for (const dir of [site.root, site.docroot]) {
    const real = await fs.realpath(dir).catch(() => undefined);
    if (real && !out.includes(real)) out.push(real);
  }
  return out;
}

function expandThemeDirs(themes: string[]): string[] {
  const out: string[] = [];
  for (const theme of themes) for (const sub of THEME_ICON_DIRS) out.push(sub ? path.join(theme, sub) : theme);
  return [...new Set(out)];
}

/** Bounded, symlink-checked reads of candidate files for one resolution. */
class CandidateReader {
  constructor(
    private readonly fs: IconFs,
    private readonly roots: string[],
  ) {}

  /** The file's bytes (at most `cap`), when it is a regular file whose real path stays inside the site. */
  async read(file: string, cap: number): Promise<{ bytes: Buffer; mtimeMs: number; size: number } | undefined> {
    const real = await this.fs.realpath(file).catch(() => undefined);
    if (!real || !this.roots.some((root) => isPathInside(real, root))) return undefined;
    const st = await this.fs.stat(real).catch(() => undefined);
    if (!st?.isFile() || st.size === 0 || st.size > cap) return undefined;
    // One byte more than expected: a file that changed since the stat (or grew past the cap) is skipped, never cut.
    const bytes = await this.fs.read(real, st.size + 1).catch(() => undefined);
    if (!bytes || bytes.length !== st.size) return undefined;
    return { bytes, mtimeMs: st.mtimeMs, size: st.size };
  }

  /** A PNG (or JPEG) of at least MIN_ICON_PX. */
  async raster(file: string, source: SiteIconSource, formats: Array<'png' | 'jpeg'>): Promise<FoundIcon | undefined> {
    const got = await this.read(file, MAX_ICON_BYTES);
    if (!got) return undefined;
    const png = formats.includes('png') ? pngSize(got.bytes) : undefined;
    const jpeg = !png && formats.includes('jpeg') ? jpegSize(got.bytes) : undefined;
    const dims = png ?? jpeg;
    if (!dims || !bigEnough(dims)) return undefined;
    return { source, sourcePath: file, mtimeMs: got.mtimeMs, size: got.size, format: png ? 'png' : 'jpeg', bytes: got.bytes, ...dims };
  }

  /** Names in `dir` matching `re`, sorted, at most MAX_CANDIDATES_PER_DIR. */
  async matching(dir: string, re: RegExp): Promise<string[]> {
    const names = await this.fs.readdir(dir).catch(() => [] as string[]);
    return names
      .filter((n) => re.test(n))
      .sort()
      .slice(0, MAX_CANDIDATES_PER_DIR)
      .map((n) => path.join(dir, n));
  }

  /** The largest PNG matching `re` in `dir`. */
  async bestRaster(dir: string, re: RegExp, source: SiteIconSource): Promise<FoundIcon | undefined> {
    const found: Array<FoundIcon & PixelSize> = [];
    for (const file of await this.matching(dir, re)) {
      const icon = await this.raster(file, source, ['png']);
      if (icon?.width && icon.height) found.push({ ...icon, width: icon.width, height: icon.height });
    }
    return pickLargest(found);
  }

  /** The first SVG matching `re` in `dir` (MAX_SVG_BYTES at most). */
  async firstSvg(dir: string, re: RegExp): Promise<FoundIcon | undefined> {
    for (const file of await this.matching(dir, re)) {
      const got = await this.read(file, MAX_SVG_BYTES);
      if (got && isSvg(got.bytes)) return { source: 'favicon', sourcePath: file, mtimeMs: got.mtimeMs, size: got.size, format: 'svg', bytes: got.bytes };
    }
    return undefined;
  }

  /** The largest embedded PNG (MIN_ICON_PX at least) of an ICO matching `re` in `dir`. */
  async ico(dir: string, re: RegExp): Promise<FoundIcon | undefined> {
    for (const file of await this.matching(dir, re)) {
      const got = await this.read(file, MAX_ICON_BYTES);
      const best = got ? bestIcoPng(got.bytes) : undefined;
      if (got && best) {
        return { source: 'favicon-ico', sourcePath: file, mtimeMs: got.mtimeMs, size: got.size, format: 'png', bytes: best.png, width: best.width, height: best.height };
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/** Main's image codec (Electron nativeImage): absent in unit tests, where PNGs are cached as found. */
export interface IconImageAdapter {
  /**
   * Decode a PNG or JPEG and encode it again as PNG, scaled down (never up) to fit `maxPx`. Undefined
   * when it cannot be decoded.
   */
  toPng(bytes: Buffer, maxPx: number): Promise<{ png: Buffer; width: number; height: number } | undefined> | { png: Buffer; width: number; height: number } | undefined;
}

export interface NormalisedIcon {
  type: SiteIconType;
  bytes: Buffer;
  width?: number;
  height?: number;
}

/** What the cache keeps for a found icon: PNG ≤ SITE_ICON_CACHE_PX (through `image`), SVG as is. */
export async function normaliseIcon(icon: FoundIcon, image?: IconImageAdapter): Promise<NormalisedIcon | undefined> {
  if (icon.format === 'svg') return { type: 'svg', bytes: icon.bytes };
  if (image) {
    const out = await Promise.resolve(image.toPng(icon.bytes, SITE_ICON_CACHE_PX)).catch(() => undefined);
    if (!out || out.png.length === 0 || out.png.length > MAX_ICON_BYTES) return undefined;
    return { type: 'png', bytes: out.png, width: out.width, height: out.height };
  }
  // No codec (tests): a PNG is kept as found; a JPEG cannot be normalised.
  return icon.format === 'png' ? { type: 'png', bytes: icon.bytes, ...(icon.width ? { width: icon.width, height: icon.height } : {}) } : undefined;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const EntrySchema = z.object({
  file: z.string().regex(/^[A-Za-z0-9_-]{1,64}\.(?:png|svg)$/),
  type: z.enum(['png', 'svg']),
  source: z.enum(SITE_ICON_SOURCES),
  sourcePath: z.string().min(1).max(4096),
  mtimeMs: z.number().nonnegative(),
  size: z.number().int().nonnegative(),
  cachedAt: z.string().max(64),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type SiteIconEntry = z.infer<typeof EntrySchema>;

/** Index file: entries read one by one (a bad one, e.g. hand-edited, is dropped alone). */
const IndexSchema = z.object({ version: z.literal(1), sites: z.record(z.string(), z.unknown()) });

const MIME: Record<SiteIconType, string> = { png: 'image/png', svg: 'image/svg+xml' };

/** `<dataDir>/site-icons`: normalised copies and their index, keyed by site id. */
export class SiteIconCache {
  readonly dir: string;
  readonly indexPath: string;
  private index: Map<string, SiteIconEntry> | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly opts: { fs?: IconFs; now?: () => number } = {},
  ) {
    this.dir = path.join(dataDir, 'site-icons');
    this.indexPath = path.join(this.dir, 'index.json');
  }

  private get fs(): IconFs {
    return this.opts.fs ?? nodeIconFs;
  }

  private async load(): Promise<Map<string, SiteIconEntry>> {
    if (this.index) return this.index;
    const map = new Map<string, SiteIconEntry>();
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.indexPath, 'utf8'));
    } catch (err) {
      if (!isNotFound(err)) raw = undefined; // corrupt: start empty, rewritten on the next change
    }
    const parsed = IndexSchema.safeParse(raw);
    if (parsed.success) {
      for (const [id, value] of Object.entries(parsed.data.sites)) {
        const entry = EntrySchema.safeParse(value);
        if (IdSchema.safeParse(id).success && entry.success && entry.data.file.startsWith(`${id}.`)) map.set(id, entry.data);
      }
    }
    this.index = map;
    return map;
  }

  async entry(siteId: string): Promise<SiteIconEntry | undefined> {
    return (await this.load()).get(siteId);
  }

  /** The entry still describes its source file (same mtime and size) and its cached copy exists. */
  async isCurrent(entry: SiteIconEntry): Promise<boolean> {
    const [src, copy] = await Promise.all([
      this.fs.stat(entry.sourcePath).catch(() => undefined),
      this.fs.stat(path.join(this.dir, entry.file)).catch(() => undefined),
    ]);
    return !!src?.isFile() && src.mtimeMs === entry.mtimeMs && src.size === entry.size && !!copy?.isFile();
  }

  /** The entry was made from this very file (path, mtime and size): no need to normalise it again. */
  static sameSource(entry: SiteIconEntry | undefined, icon: FoundIcon): boolean {
    return !!entry && entry.source === icon.source && entry.sourcePath === icon.sourcePath && entry.mtimeMs === icon.mtimeMs && entry.size === icon.size;
  }

  /** The cached copy as a data: URL (undefined when it is missing or too big). */
  async view(siteId: string, entry: SiteIconEntry): Promise<SiteIconView | undefined> {
    const file = path.join(this.dir, entry.file);
    const cap = entry.type === 'svg' ? MAX_SVG_BYTES : MAX_ICON_BYTES;
    const bytes = await readFile(file).catch(() => undefined);
    if (!bytes || bytes.length === 0 || bytes.length > cap) return undefined;
    if (entry.type === 'png' ? !pngSize(bytes) : !isSvg(bytes)) return undefined;
    return { siteId, url: `data:${MIME[entry.type]};base64,${bytes.toString('base64')}`, type: entry.type, source: entry.source };
  }

  /** Store a normalised icon for a site (replacing its previous one). */
  put(siteId: string, icon: FoundIcon, normalised: NormalisedIcon): Promise<SiteIconEntry> {
    const id = IdSchema.parse(siteId);
    return this.write(async (map) => {
      const file = `${id}.${normalised.type}`;
      await atomicWriteFile(path.join(this.dir, file), normalised.bytes);
      const previous = map.get(id);
      if (previous && previous.file !== file) await rm(path.join(this.dir, previous.file), { force: true });
      const entry: SiteIconEntry = {
        file,
        type: normalised.type,
        source: icon.source,
        sourcePath: icon.sourcePath,
        mtimeMs: icon.mtimeMs,
        size: icon.size,
        cachedAt: new Date((this.opts.now ?? Date.now)()).toISOString(),
        ...(normalised.width && normalised.height ? { width: normalised.width, height: normalised.height } : {}),
      };
      map.set(id, entry);
      return entry;
    });
  }

  /** Forget a site's icon; resolves whether it had one. */
  remove(siteId: string): Promise<boolean> {
    return this.write(async (map) => {
      const previous = map.get(siteId);
      if (!previous) return false;
      await rm(path.join(this.dir, previous.file), { force: true });
      map.delete(siteId);
      return true;
    });
  }

  /** Forget the icons of sites no longer in the registry. */
  prune(knownIds: Iterable<string>): Promise<number> {
    const known = new Set(knownIds);
    return this.write(async (map) => {
      let removed = 0;
      for (const [id, entry] of map) {
        if (known.has(id)) continue;
        await rm(path.join(this.dir, entry.file), { force: true });
        map.delete(id);
        removed++;
      }
      return removed;
    });
  }

  /** One change at a time; the index is rewritten after each change that touched it. */
  private write<T>(change: (map: Map<string, SiteIconEntry>) => Promise<T>): Promise<T> {
    const run = this.writes.then(async () => {
      const map = await this.load();
      const before = JSON.stringify([...map]);
      const result = await change(map);
      if (JSON.stringify([...map]) !== before) {
        await atomicWriteFile(this.indexPath, JSON.stringify({ version: 1, sites: Object.fromEntries(map) }, null, 2) + '\n');
      }
      return result;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }
}
