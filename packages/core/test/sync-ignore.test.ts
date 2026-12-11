import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addNavetteIgnorePath,
  buildFilterRules,
  DEFAULT_EXCLUDE_PATTERNS,
  filterArgs,
  gitignoreLineToRule,
  isTopLevelIgnorePath,
  normalizeSelectedPaths,
  parseIgnoreFile,
  pathSelectionRules,
  readIgnoreFiles,
  readNavetteIgnore,
  removeNavetteIgnorePath,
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

describe('.navette-ignore API (T122, contract sync-name-collisions)', () => {
  const withDocroot = async (fn: (docroot: string) => Promise<void>): Promise<void> => {
    const docroot = await mkdtemp(path.join(tmpdir(), 'navette-ignore-api-'));
    try {
      await fn(docroot);
    } finally {
      await rm(docroot, { recursive: true, force: true });
    }
  };
  const FOLDER = 'wp-content/uploads/forms/';

  it('read: absent file; entries skip comments and blank lines, `path` only for anchored literal lines', async () => {
    await withDocroot(async (docroot) => {
      expect(await readNavetteIgnore({ docroot })).toEqual({ file: path.join(docroot, '.navette-ignore'), exists: false, entries: [] });
      await writeFile(
        path.join(docroot, '.navette-ignore'),
        ['# local notes', '', '/wp-content/uploads/forms/', '*.log', 'wp-content/cache-x', '!/wp-content/keep', '/a/*/b', '   ', '/with\\ space'].join('\n') + '\n',
      );
      const r = await readNavetteIgnore({ docroot });
      expect(r.exists).toBe(true);
      expect(r.entries).toEqual([
        { line: 3, text: '/wp-content/uploads/forms/', path: 'wp-content/uploads/forms/' },
        { line: 4, text: '*.log' },
        { line: 5, text: 'wp-content/cache-x', path: 'wp-content/cache-x' },
        { line: 6, text: '!/wp-content/keep' },
        { line: 7, text: '/a/*/b' },
        { line: 9, text: '/with\\ space', path: 'with space' },
      ]);
    });
  });

  it('add: creates the file with the anchored line, then appends without touching the rest; de-duplicated', async () => {
    await withDocroot(async (docroot) => {
      const file = path.join(docroot, '.navette-ignore');
      expect(await addNavetteIgnorePath({ docroot }, FOLDER)).toEqual({ added: true, line: '/wp-content/uploads/forms/' });
      expect(await readFile(file, 'utf8')).toBe('/wp-content/uploads/forms/\n');
      // an existing file keeps its comments, blank lines and order; a missing final newline is added first
      await writeFile(file, '# notes\n\n*.log\n/wp-content/uploads/forms/');
      expect(await addNavetteIgnorePath({ docroot }, 'wp-content/uploads/other.pdf')).toEqual({ added: true, line: '/wp-content/uploads/other.pdf' });
      expect(await readFile(file, 'utf8')).toBe('# notes\n\n*.log\n/wp-content/uploads/forms/\n/wp-content/uploads/other.pdf\n');
      // equivalent rules are already there: nothing written
      expect(await addNavetteIgnorePath({ docroot }, FOLDER)).toEqual({ added: false, line: '/wp-content/uploads/forms/' });
      expect(await addNavetteIgnorePath({ docroot }, 'wp-content/uploads/other.pdf')).toEqual({ added: false, line: '/wp-content/uploads/other.pdf' });
      // a rule without the folder slash also covers the folder
      await writeFile(file, 'wp-content/uploads/forms\n');
      expect(await addNavetteIgnorePath({ docroot }, FOLDER)).toMatchObject({ added: false });
      expect(await readFile(file, 'utf8')).toBe('wp-content/uploads/forms\n');
      // written atomically: no temp file left next to it
      expect((await readdir(docroot)).sort()).toEqual(['.navette-ignore']);
      // the rule it writes is what a plan honours
      expect(parseIgnoreFile('/wp-content/uploads/forms/\n')).toEqual([{ type: 'exclude', pattern: '/wp-content/uploads/forms/' }]);
    });
  });

  it('add keeps the file mode and writes through a symlinked file', async () => {
    await withDocroot(async (docroot) => {
      const real = path.join(docroot, 'shared-ignore');
      await writeFile(real, '# shared\n', { mode: 0o640 });
      await symlink('shared-ignore', path.join(docroot, '.navette-ignore'));
      expect(await addNavetteIgnorePath({ docroot }, FOLDER)).toMatchObject({ added: true });
      expect(await readFile(real, 'utf8')).toBe('# shared\n/wp-content/uploads/forms/\n');
      expect((await stat(real)).mode & 0o777).toBe(0o640);
    });
  });

  it('remove: the lines whose rule is that anchored path, with or without the folder slash; comments kept', async () => {
    await withDocroot(async (docroot) => {
      const file = path.join(docroot, '.navette-ignore');
      expect(await removeNavetteIgnorePath({ docroot }, FOLDER)).toEqual({ removed: false });
      await writeFile(file, '# notes\n/wp-content/uploads/forms/\n*.log\nwp-content/uploads/forms\n/wp-content/uploads/forms/x.pdf\n');
      expect(await removeNavetteIgnorePath({ docroot }, 'wp-content/uploads/forms')).toEqual({ removed: true });
      expect(await readFile(file, 'utf8')).toBe('# notes\n*.log\n/wp-content/uploads/forms/x.pdf\n');
      await writeFile(file, '/wp-content/uploads/forms\n# end');
      expect(await removeNavetteIgnorePath({ docroot }, FOLDER)).toEqual({ removed: true });
      expect(await readFile(file, 'utf8')).toBe('# end');
      expect(await removeNavetteIgnorePath({ docroot }, FOLDER)).toEqual({ removed: false });
    });
  });

  it('IGNORE_PATH_INVALID: empty, absolute, `..`, `.`, a newline or control character, or a wildcard (edit the file for patterns)', async () => {
    await withDocroot(async (docroot) => {
      for (const bad of ['', '/', '/wp-content/x', '../x', 'a/../b', '.', './a', 'a/./b', 'a//b', 'a\nb', 'a\u0007b', 'a/*.pdf', 'a?b', 'a[1]', 'a\\b']) {
        await expect(addNavetteIgnorePath({ docroot }, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'IGNORE_PATH_INVALID' });
        await expect(removeNavetteIgnorePath({ docroot }, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'IGNORE_PATH_INVALID' });
      }
      await expect(addNavetteIgnorePath({ docroot }, 'a/*.pdf')).rejects.toThrow(/edit .*\.navette-ignore/i);
      expect(await readdir(docroot)).toEqual([]);
    });
  });

  it('T126: IGNORE_PATH_INVALID when the written line would not read back as the same path (trailing whitespace other than a space)', async () => {
    await withDocroot(async (docroot) => {
      for (const ws of [' ', '　', ' ', '﻿']) {
        for (const bad of [`wp-content/uploads/report${ws}`, `wp-content/uploads/report ${ws}`]) {
          await expect(addNavetteIgnorePath({ docroot }, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'IGNORE_PATH_INVALID', details: { path: bad } });
          await expect(removeNavetteIgnorePath({ docroot }, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'IGNORE_PATH_INVALID' });
        }
      }
      expect(await readdir(docroot)).toEqual([]);
      // what does read back is accepted: trailing ASCII spaces (escaped), other whitespace inside a name or before the folder slash
      for (const ok of ['wp-content/uploads/report  ', 'wp-content/uploads/re port', 'wp-content/uploads/report /', 'wp-content/uploads/report  ']) {
        const { line } = await addNavetteIgnorePath({ docroot }, ok);
        const entry = (await readNavetteIgnore({ docroot })).entries.find((e) => e.text === line);
        expect(entry?.path, JSON.stringify(ok)).toBe(ok);
      }
    });
  });

  it('T126: add appends (added: true) when a later include line could re-include the path, else it is already there', async () => {
    await withDocroot(async (docroot) => {
      const file = path.join(docroot, '.navette-ignore');
      await writeFile(file, '/wp-content/uploads/dup/\n# hand-written\n!/wp-content/uploads/dup/\n');
      expect(await addNavetteIgnorePath({ docroot }, 'wp-content/uploads/dup/')).toEqual({ added: true, line: '/wp-content/uploads/dup/' });
      expect(await readFile(file, 'utf8')).toBe('/wp-content/uploads/dup/\n# hand-written\n!/wp-content/uploads/dup/\n/wp-content/uploads/dup/\n');
      // the appended line is now the last match: already there
      expect(await addNavetteIgnorePath({ docroot }, 'wp-content/uploads/dup/')).toMatchObject({ added: false });
      // a broader include after the exclude (here a pattern) also counts
      await writeFile(file, 'wp-content/uploads/dup\n!wp-content/uploads/**\n');
      expect(await addNavetteIgnorePath({ docroot }, 'wp-content/uploads/dup/')).toMatchObject({ added: true });
      expect(await readFile(file, 'utf8')).toBe('wp-content/uploads/dup\n!wp-content/uploads/**\n/wp-content/uploads/dup/\n');
      // an include BEFORE the exclude does not
      await writeFile(file, '!/wp-content/uploads/dup/\n/wp-content/uploads/dup/\n');
      expect(await addNavetteIgnorePath({ docroot }, 'wp-content/uploads/dup/')).toMatchObject({ added: false });
      // remove drops every matching exclude line, the include stays
      await writeFile(file, '/wp-content/uploads/dup/\n!/wp-content/uploads/dup/\n/wp-content/uploads/dup/\n');
      expect(await removeNavetteIgnorePath({ docroot }, 'wp-content/uploads/dup/')).toEqual({ removed: true });
      expect(await readFile(file, 'utf8')).toBe('!/wp-content/uploads/dup/\n');
    });
  });
});

describe('isTopLevelIgnorePath (T132)', () => {
  it('true for a depth-1 path (folder or file, with or without a trailing slash)', () => {
    expect(['wp-content', 'wp-content/', 'debug.log'].map(isTopLevelIgnorePath)).toEqual([true, true, true]);
  });

  it('false for a deeper path, an empty string or "/"', () => {
    expect(['wp-content/uploads', '', '/'].map(isTopLevelIgnorePath)).toEqual([false, false, false]);
  });
});
