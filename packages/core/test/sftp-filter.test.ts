/*
 * The SFTP manifest walk must select exactly what rsync selects with the same --include/--exclude list.
 * Expected sets come from GNU rsync 3.5 (test/fixtures/rsync-filter-expected.json, generated once from
 * the fixture tree below); the local rsync binary (openrsync on macOS) is compared live when present.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFilterRules, compileFilters, selectPaths, wildmatch } from '../src/index.js';
import type { FilterRule } from '../src/index.js';
import { LocalTreeFs, walkTree } from '../src/transports/shared/tree.js';

const run = promisify(execFile);

const FILES = [
  'wp-config.php', 'wp-config-ddev.php', '.wpe-push-ignore', '.navette-ignore', 'index.php', 'wp-load.php', '.DS_Store',
  '.git/HEAD', '.git/objects/ab/cd', 'sub/.git/config', 'node_modules/a/index.js', 'wp-content/themes/t/node_modules/b.js',
  '.ddev/config.yaml', 'wp-content/cache/page.html', 'wp-content/cache/sub/x.html', 'wp-content/upgrade/u.zip',
  'wp-content/object-cache.php', 'wp-content/advanced-cache.php', 'wp-content/mu-plugins/wpengine-common/a.php',
  'wp-content/mu-plugins/mu-plugin.php', 'wp-content/mu-plugins/slt-force-strong-passwords.php', 'wp-content/mu-plugins/keep.php',
  'wpe-deploy.txt', 'wp-content/wpe-cache/x', 'wp-content/plugins/wpe-thing/y.php', '_wpeprivate/db.sql', 'sub/_wpeprivate/keep.txt',
  'wp-content/themes/t/style.css', 'wp-content/themes/t/cache/c.txt', 'wp-content/themes/t/a.log', 'wp-content/themes/t/sub/b.log',
  'wp-content/uploads/2024/01/img.jpg', 'wp-content/uploads/2024/01/img-150x150.jpg', 'wp-content/uploads/cache/z.txt',
  'wp-content/uploads/we[i]rd*name?.txt', 'wp-content/uploads/sp ace/f.txt', 'wp-content/plugins/akismet/akismet.php',
  'wp-content/plugins/akismet/views/x.php', 'docs/a/b/c.md', 'docs/b/c.md', 'build/out.js', 'src/build/out.js', 'foo/bar/baz.txt',
  'x/foo/bar/q.txt', 'wp-content/languages/fr.mo', 'wp-content/languages/plugins/a-fr.mo', 'LOGS/A.LOG', // (no lowercase twin: the reference tree was built on a case-insensitive APFS)
];
const EMPTY_DIRS = ['empty-dir', 'wp-content/uploads/empty'];
const SYMLINKS: Array<[string, string]> = [
  ['linked-theme', 'wp-content/themes/t'],
  ['dangling', 'nowhere'],
];

const SETS: Record<string, FilterRule[]> = {
  defaults: buildFilterRules({ direction: 'push', ignoreFiles: [], paths: [] }),
  ignore: buildFilterRules({
    direction: 'push',
    ignoreFiles: [
      {
        name: '.navette-ignore',
        text: '*.log\n!keep.log\n/docs/a/\nbuild/\nfoo/bar\n**/cache/\nwp-content/uploads/**/img-*x*.jpg\nLOGS\n[Ll]ogs/\nsp\\ ace/\n!wp-content/themes/t/a.log\n',
      },
    ],
    paths: [],
  }),
  paths: buildFilterRules({ direction: 'pull', ignoreFiles: [], paths: ['wp-content/themes/t', 'wp-content/uploads/we[i]rd*name?.txt', 'docs/a'] }),
  wild3: [
    { type: 'include', pattern: '/wp-content/plugins/akismet/***' },
    { type: 'exclude', pattern: '/wp-content/plugins/*' },
    { type: 'exclude', pattern: '/wp-content/*/' },
  ],
  star2: [
    { type: 'exclude', pattern: '**/views' },
    { type: 'exclude', pattern: 'wp-content/**/b.*' },
    { type: 'exclude', pattern: '/wp-content/**/sub/' },
    { type: 'exclude', pattern: 'docs/**/c.md' },
    { type: 'exclude', pattern: '*/bar' },
    { type: 'exclude', pattern: 'dangl?ng' },
    { type: 'exclude', pattern: 'linked-theme/' },
    { type: 'exclude', pattern: '/wp-content/languages/[a-p]*' },
    { type: 'exclude', pattern: 'empty*' },
  ],
};

const expected = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/rsync-filter-expected.json'), 'utf8')) as {
  sets: Record<string, string[]>;
};

/** Every path of the fixture tree (dirs without trailing slash) + the set of dirs. */
function fixtureListing(): { paths: string[]; dirs: Set<string> } {
  const paths = new Set<string>();
  const dirs = new Set<string>();
  const addParents = (p: string): void => {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      paths.add(d);
      dirs.add(d);
    }
  };
  for (const f of FILES) {
    addParents(f);
    paths.add(f);
  }
  for (const d of EMPTY_DIRS) {
    addParents(d);
    paths.add(d);
    dirs.add(d);
  }
  for (const [l] of SYMLINKS) paths.add(l);
  return { paths: [...paths], dirs };
}

async function makeTree(root: string): Promise<void> {
  for (const f of FILES) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), 'x\n');
  }
  for (const d of EMPTY_DIRS) await mkdir(path.join(root, d), { recursive: true });
  for (const [l, t] of SYMLINKS) await symlink(t, path.join(root, l));
}

describe('rsync filter semantics', () => {
  it.each(Object.keys(SETS))('selects the same paths as GNU rsync 3.5: %s', (name) => {
    const { paths, dirs } = fixtureListing();
    expect(selectPaths(SETS[name]!, paths, dirs)).toEqual([...expected.sets[name]!].sort());
  });

  it('first match wins, trailing slash = directories only, no slash = last component', () => {
    const m = compileFilters([
      { type: 'include', pattern: 'keep.log' },
      { type: 'exclude', pattern: '*.log' },
      { type: 'exclude', pattern: 'cache/' },
      { type: 'exclude', pattern: '/wp-config.php' },
    ]);
    expect(m.excluded('a/b/keep.log', false)).toBe(false);
    expect(m.excluded('a/b/debug.log', false)).toBe(true);
    expect(m.excluded('wp-content/cache', true)).toBe(true);
    expect(m.excluded('wp-content/cache', false)).toBe(false); // a FILE named cache
    expect(m.excluded('wp-config.php', false)).toBe(true);
    expect(m.excluded('sub/wp-config.php', false)).toBe(false); // anchored
    expect(m.match('x.txt', false)).toBeUndefined();
  });

  it('wildmatch: * stops at /, ** crosses it, classes and escapes', () => {
    expect(wildmatch('*.php', 'a.php')).toBe(true);
    expect(wildmatch('*.php', 'a/b.php')).toBe(false);
    expect(wildmatch('**.php', 'a/b.php')).toBe(true);
    expect(wildmatch('a/**/b', 'a/x/y/b')).toBe(true);
    expect(wildmatch('a/**/b', 'a/b')).toBe(false); // rsync: ** does not absorb the slashes around it
    expect(wildmatch('img-[0-9]*', 'img-150x150.jpg')).toBe(true);
    expect(wildmatch('img-[!0-9]*', 'img-150x150.jpg')).toBe(false);
    expect(wildmatch('[[:upper:]]*', 'LOGS')).toBe(true);
    expect(wildmatch('we\\[i\\]rd\\*', 'we[i]rd*')).toBe(true);
    expect(wildmatch('we\\[i\\]rd\\*', 'weird')).toBe(false);
    expect(wildmatch('a?c', 'a/c')).toBe(false);
    expect(wildmatch('a[/]c', 'a/c')).toBe(false);
  });
});

describe('manifest walk vs the local rsync binary', () => {
  let root: string;
  let dest: string;
  const rsync = ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync'].find((p) => existsSync(p));

  beforeAll(async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'navette-filter-'));
    root = path.join(base, 'tree');
    dest = path.join(base, 'empty');
    await makeTree(root);
    await mkdir(dest);
  });
  afterAll(async () => {
    await rm(path.dirname(root), { recursive: true, force: true });
  });

  it.each(Object.keys(SETS))('walkTree prunes like the GNU reference: %s', async (name) => {
    const { manifest } = await walkTree(new LocalTreeFs(root), SETS[name]!);
    expect([...manifest.keys()].sort()).toEqual([...expected.sets[name]!].sort());
  });

  it.skipIf(!rsync).each(Object.keys(SETS))('agrees with a live rsync dry run: %s', async (name) => {
    const rules = SETS[name]!;
    const { stdout } = await run(rsync!, ['-rl', '--dry-run', '--out-format=%n', ...rules.map((r) => `--${r.type}=${r.pattern}`), `${root}/`, `${dest}/`]);
    const theirs = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && l !== './' && l !== '.')
      .map((l) => l.replace(/\/$/, ''))
      .sort();
    const { manifest } = await walkTree(new LocalTreeFs(root), rules);
    expect([...manifest.keys()].sort()).toEqual(theirs);
  });
});
