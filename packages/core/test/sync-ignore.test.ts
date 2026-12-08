import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildFilterRules,
  DEFAULT_EXCLUDE_PATTERNS,
  filterArgs,
  gitignoreLineToRule,
  normalizeSelectedPaths,
  parseIgnoreFile,
  pathSelectionRules,
  readIgnoreFiles,
} from '../src/index.js';

describe('gitignoreLineToRule', () => {
  it('converts gitignore syntax to rsync rules', () => {
    const r = (l: string) => gitignoreLineToRule(l);
    expect(r('')).toBeUndefined();
    expect(r('   ')).toBeUndefined();
    expect(r('# comment')).toBeUndefined();
    expect(r('*.log')).toEqual({ type: 'exclude', pattern: '*.log' });
    expect(r('node_modules/')).toEqual({ type: 'exclude', pattern: 'node_modules/' });
    // slash at start or in the middle anchors to the docroot
    expect(r('/wp-content/uploads/')).toEqual({ type: 'exclude', pattern: '/wp-content/uploads/' });
    expect(r('wp-content/uploads')).toEqual({ type: 'exclude', pattern: '/wp-content/uploads' });
    expect(r('wp-content/themes/*/node_modules/')).toEqual({ type: 'exclude', pattern: '/wp-content/themes/*/node_modules/' });
    // leading **/ = any depth = unanchored in rsync
    expect(r('**/cache/')).toEqual({ type: 'exclude', pattern: 'cache/' });
    expect(r('**/a/b')).toEqual({ type: 'exclude', pattern: 'a/b' });
    // negation and escapes
    expect(r('!keep.log')).toEqual({ type: 'include', pattern: 'keep.log' });
    expect(r('\\!bang')).toEqual({ type: 'exclude', pattern: '!bang' });
    expect(r('\\#hash')).toEqual({ type: 'exclude', pattern: '#hash' });
    expect(r('trailing   ')).toEqual({ type: 'exclude', pattern: 'trailing' });
    expect(r('crlf.txt\r')).toEqual({ type: 'exclude', pattern: 'crlf.txt' });
    expect(r('/')).toBeUndefined();
    expect(gitignoreLineToRule('x', '.navette-ignore')).toEqual({ type: 'exclude', pattern: 'x', source: '.navette-ignore' });
  });
});

describe('buildFilterRules', () => {
  it('defaults first (cannot be overridden), then ignore files reversed (last match wins), then paths', () => {
    const rules = buildFilterRules({
      direction: 'push',
      ignoreFiles: [
        { name: '.wpe-push-ignore', text: '*.log\n!important.log\n' },
        { name: '.navette-ignore', text: '/private/\n' },
      ],
      paths: ['wp-content/themes/acme'],
    });
    const defaults = rules.slice(0, DEFAULT_EXCLUDE_PATTERNS.length);
    expect(defaults.every((r) => r.type === 'exclude' && r.source === 'default')).toBe(true);
    expect(defaults.map((r) => r.pattern)).toContain('/wp-config.php');
    expect(defaults.map((r) => r.pattern)).toContain('/wp-config-ddev.php');
    expect(defaults.map((r) => r.pattern)).toContain('.ddev');
    expect(defaults.map((r) => r.pattern)).toEqual(expect.arrayContaining(['/.wpe-push-ignore', '/.wpe-pull-ignore', '/.navette-ignore']));
    expect(rules.slice(DEFAULT_EXCLUDE_PATTERNS.length).map((r) => `${r.type === 'include' ? '+' : '-'} ${r.pattern}`)).toEqual([
      '- /private/',
      '+ important.log',
      '- *.log',
      '+ /wp-content/',
      '+ /wp-content/themes/',
      '+ /wp-content/themes/acme',
      '+ /wp-content/themes/acme/**',
      '- *',
    ]);
  });

  it('whole site → no path selection rules', () => {
    const rules = buildFilterRules({ direction: 'pull', ignoreFiles: [], paths: [] });
    expect(rules.length).toBe(DEFAULT_EXCLUDE_PATTERNS.length);
    expect(rules.some((r) => r.pattern === '*')).toBe(false);
  });

  it('parseIgnoreFile keeps file order', () => {
    expect(parseIgnoreFile('a\n\n#c\nb\n').map((r) => r.pattern)).toEqual(['a', 'b']);
  });
});

describe('path selection', () => {
  it('normalizes and validates paths', () => {
    expect(normalizeSelectedPaths(['./wp-content/themes/', 'wp-content//plugins', 'wp-content/themes'])).toEqual([
      'wp-content/themes',
      'wp-content/plugins',
    ]);
    expect(normalizeSelectedPaths(['.'])).toEqual([]);
    expect(normalizeSelectedPaths([])).toEqual([]);
    expect(() => normalizeSelectedPaths(['/etc'])).toThrow(/relative/);
    expect(() => normalizeSelectedPaths(['wp-content/../..'])).toThrow(/relative/);
  });

  it('includes parents once and escapes wildcard characters', () => {
    const rules = pathSelectionRules(['wp-content/uploads/2024', 'wp-content/uploads/[x]*.png']);
    expect(rules.map((r) => r.pattern)).toEqual([
      '/wp-content/',
      '/wp-content/uploads/',
      '/wp-content/uploads/2024',
      '/wp-content/uploads/2024/**',
      '/wp-content/uploads/\\[x]\\*.png',
      '/wp-content/uploads/\\[x]\\*.png/**',
      '*',
    ]);
    expect(rules.at(-1)!.type).toBe('exclude');
  });
});

describe('readIgnoreFiles', () => {
  it('reads the direction-specific file and .navette-ignore from the docroot', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-ignore-'));
    try {
      await writeFile(path.join(dir, '.wpe-push-ignore'), 'push-only\n');
      await writeFile(path.join(dir, '.wpe-pull-ignore'), 'pull-only\n');
      await writeFile(path.join(dir, '.navette-ignore'), 'both\n');
      expect((await readIgnoreFiles(dir, 'push')).map((f) => [f.name, f.text])).toEqual([
        ['.wpe-push-ignore', 'push-only\n'],
        ['.navette-ignore', 'both\n'],
      ]);
      expect((await readIgnoreFiles(dir, 'pull')).map((f) => f.name)).toEqual(['.wpe-pull-ignore', '.navette-ignore']);
      await rm(path.join(dir, '.navette-ignore'));
      expect((await readIgnoreFiles(dir, 'pull')).map((f) => f.name)).toEqual(['.wpe-pull-ignore']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// WP Engine platform files (T28): mysql.sql (its automatic DB dump), drop-ins and mu-plugins it forces on
// every environment, and its SSH Gateway private directory must never be pulled or pushed, in either
// direction and whether the transfer is the whole docroot or a selected path. Real rsync dry runs, like
// the precedent in deploy-paths.test.ts.
describe('WP Engine platform files', () => {
  const PLATFORM_FILES = [
    'wp-content/mysql.sql',
    'wp-content/drop-ins/wp-cache-memcached/x.php',
    'wp-content/mu-plugins/wpengine-common/a.php',
    'wp-content/mu-plugins/mu-plugin.php',
    'wp-content/mu-plugins/slt-force-strong-passwords.php',
    'wp-content/mu-plugins/stop-long-comments.php',
    '_wpeprivate/config.json',
  ];
  const NORMAL_FILES = [
    'wp-content/themes/mytheme/style.css',
    'wp-content/uploads/2024/photo.jpg',
    // must survive: "wpengine" in the name, but not WP Engine's own wpe-*/wpengine- prefixed files
    'wp-content/plugins/my-wpengine-tools/plugin.php',
  ];

  it.skipIf(!existsSync('/usr/bin/rsync'))('none of them appear in a real rsync dry run, pull or push, whole site or a selected path', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-wpe-excludes-'));
    const src = path.join(dir, 'src');
    const dst = path.join(dir, 'dst');
    try {
      for (const f of [...PLATFORM_FILES, ...NORMAL_FILES]) {
        await mkdir(path.dirname(path.join(src, f)), { recursive: true });
        await writeFile(path.join(src, f), 'x');
      }
      await mkdir(dst, { recursive: true });

      const run = (direction: 'pull' | 'push', paths: string[]): string[] => {
        const rules = buildFilterRules({ direction, ignoreFiles: [], paths });
        const out = execFileSync('/usr/bin/rsync', ['-rn', '--out-format=%n', ...filterArgs(rules), `${src}/`, `${dst}/`], { encoding: 'utf8' });
        return out
          .split('\n')
          .filter((l) => l && !l.endsWith('/'))
          .sort();
      };

      for (const direction of ['pull', 'push'] as const) {
        expect(run(direction, []).sort()).toEqual([...NORMAL_FILES].sort());
        // a path-selected transfer of wp-content only: still none of the platform files, and the
        // normal files that live under wp-content (the docroot-level _wpeprivate is out of scope anyway)
        const selected = run(direction, ['wp-content']);
        expect(selected).toEqual(NORMAL_FILES.filter((f) => f.startsWith('wp-content/')).sort());
        for (const f of PLATFORM_FILES) expect(selected).not.toContain(f);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
