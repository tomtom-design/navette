/*
 * Deterministic fake data for the demo backend: plausible WordPress file trees, table sizes
 * and log lines. Same inputs → same preview, so screenshots and tests are stable.
 */
import type { FileChange, Site } from '@navette/core';

/** Seeded PRNG (mulberry32 over a string hash). */
export function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const int = (r: () => number, min: number, max: number): number => Math.floor(min + r() * (max - min + 1));
export const pick = <T>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length)]!;

const UPLOAD_NAMES = [
  'hero-home',
  'team-portrait',
  'workshop',
  'product-shot',
  'banner-winter',
  'event-poster',
  'storefront',
  'gallery',
  'menu-cover',
  'press-kit',
  'campaign-visual',
  'testimonial',
  'map-access',
  'founders',
  'collection',
];
const SIZES = ['', '-150x150', '-300x200', '-768x512', '-1024x683', '-1536x1024'];
const THEME_FILES = [
  'style.css',
  'functions.php',
  'assets/dist/main.css',
  'assets/dist/main.js',
  'assets/dist/main.js.map',
  'assets/dist/editor.css',
  'assets/fonts/display.woff2',
  'template-parts/flexible/_flexible-hero.php',
  'template-parts/flexible/_flexible-cards.php',
  'template-parts/flexible/_flexible-gallery.php',
  'template-parts/flexible/_flexible-testimonials.php',
  'inc/acf-fields.php',
  'inc/setup.php',
  'inc/enqueue.php',
  'languages/fr_CA.mo',
  'languages/fr_CA.po',
  'screenshot.png',
];
const PLUGINS = ['advanced-custom-fields-pro', 'wordpress-seo', 'gravityforms', 'wp-mail-smtp', 'redirection', 'safe-svg'];
const PLUGIN_FILES = ['%p.php', 'readme.txt', 'includes/class-%p-admin.php', 'includes/class-%p-api.php', 'assets/js/admin.min.js', 'assets/css/admin.min.css', 'languages/%p-fr_CA.mo'];
const CORE_FILES = [
  'wp-includes/version.php',
  'wp-includes/js/dist/block-editor.min.js',
  'wp-admin/includes/update-core.php',
  'wp-content/languages/fr_CA.mo',
  'wp-content/languages/admin-fr_CA.mo',
  'wp-includes/css/dist/block-library/style.min.css',
];

interface PoolFile {
  path: string;
  bytes: number;
}

function filePool(site: Site, r: () => number): PoolFile[] {
  const pool: PoolFile[] = [];
  const theme = site.slug.replace(/-+/g, '-');
  for (const month of ['06', '07', '08', '09', '10', '11']) {
    for (let i = 0; i < 8; i++) {
      const base = `${pick(r, UPLOAD_NAMES)}${r() < 0.4 ? `-${int(r, 2, 9)}` : ''}`;
      for (const size of SIZES) {
        const ext = r() < 0.2 ? 'webp' : 'jpg';
        const bytes = size === '' ? int(r, 380_000, 4_200_000) : int(r, 8_000, 260_000);
        pool.push({ path: `wp-content/uploads/2026/${month}/${base}${size}.${ext}`, bytes });
      }
    }
  }
  pool.push({ path: `wp-content/uploads/2026/11/brochure-${theme}.pdf`, bytes: int(r, 900_000, 6_000_000) });
  for (const f of THEME_FILES) pool.push({ path: `wp-content/themes/${theme}/${f}`, bytes: int(r, 1_200, 420_000) });
  for (const p of PLUGINS) {
    for (const f of PLUGIN_FILES) pool.push({ path: `wp-content/plugins/${p}/${f.replaceAll('%p', p)}`, bytes: int(r, 2_000, 180_000) });
  }
  for (const f of CORE_FILES) pool.push({ path: f, bytes: int(r, 3_000, 900_000) });
  return dedupe(pool);
}

function dedupe(files: PoolFile[]): PoolFile[] {
  const seen = new Set<string>();
  return files.filter((f) => (seen.has(f.path) ? false : (seen.add(f.path), true)));
}

/** Normalize a scope path ("wp-content/themes/", "/uploads") for prefix matching. */
function inScope(file: string, scope: readonly string[]): boolean {
  if (scope.length === 0) return true;
  return scope.some((s) => {
    const p = s.replace(/^\/+|\/+$/g, '');
    return p === '' || file === p || file.startsWith(p + '/');
  });
}

export function demoFileChanges(
  site: Site,
  opts: { seed: string; scope: readonly string[]; direction: 'pull' | 'push'; delete: boolean },
): { changes: FileChange[]; scanned: number } {
  const r = rng(opts.seed);
  const pool = filePool(site, r).filter((f) => inScope(f.path, opts.scope));
  const changes: FileChange[] = [];
  for (const f of pool) {
    const isUpload = f.path.includes('/uploads/');
    const isTheme = f.path.includes('/themes/');
    // Pulls bring new media down; pushes mostly carry theme work up.
    const pAdd = opts.direction === 'pull' ? (isUpload ? 0.28 : 0.04) : isUpload ? 0.05 : 0.08;
    const pUpdate = opts.direction === 'pull' ? (isTheme ? 0.18 : 0.06) : isTheme ? 0.55 : 0.1;
    const x = r();
    if (x < pAdd) changes.push({ path: f.path, action: 'add', kind: 'file', bytes: f.bytes });
    else if (x < pAdd + pUpdate) changes.push({ path: f.path, action: 'update', kind: 'file', bytes: f.bytes });
    else if (opts.delete && x > 0.975) changes.push({ path: f.path, action: 'delete', kind: 'file', bytes: 0 });
  }
  const order = { update: 0, add: 1, delete: 2 } as const;
  changes.sort((a, b) => order[a.action] - order[b.action] || a.path.localeCompare(b.path));
  const scanned = Math.round((opts.scope.length === 0 ? 14_000 : 2_000) + pool.length * 37 + r() * 900);
  return { changes, scanned };
}

const TABLES: Array<[string, number, number]> = [
  // name, typical rows, bytes/row
  ['options', 620, 2_400],
  ['posts', 1_850, 5_200],
  ['postmeta', 24_000, 260],
  ['terms', 140, 180],
  ['term_taxonomy', 140, 160],
  ['term_relationships', 1_900, 60],
  ['termmeta', 220, 140],
  ['users', 9, 900],
  ['usermeta', 260, 220],
  ['comments', 35, 1_100],
  ['commentmeta', 12, 200],
  ['links', 0, 0],
  ['yoast_indexable', 1_400, 1_350],
  ['yoast_seo_links', 2_100, 180],
  ['gf_form', 6, 9_000],
  ['gf_entry', 3_200, 420],
  ['gf_entry_meta', 21_000, 150],
  ['actionscheduler_actions', 4_800, 620],
  ['actionscheduler_logs', 9_600, 210],
  ['redirection_items', 180, 400],
];

export interface DemoTable {
  name: string;
  rows: number;
  bytes: number;
}

export function demoTables(siteId: string, seed: string): DemoTable[] {
  const r = rng(`${siteId}:${seed}:tables`);
  return TABLES.map(([name, rows, perRow]) => {
    const n = Math.round(rows * (0.6 + r() * 0.9));
    return { name: `wp_${name}`, rows: n, bytes: Math.max(16_384, Math.round(n * perRow * (0.8 + r() * 0.4))) };
  });
}
