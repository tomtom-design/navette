import { describe, expect, it } from 'vitest';
import {
  buildFilesFromArgs,
  buildRsyncArgs,
  describeRsyncExit,
  filesFromList,
  parseItemizeLine,
  parseItemizeOutput,
  parseProgressLine,
  parseRsyncVersion,
  TransferProgress,
  unescapeRsyncName,
} from '../src/index.js';
import type { RsyncInfo } from '../src/index.js';

// Real output captured 2026-12-07: macOS openrsync (protocol 29) against the ssh-wp container (GNU rsync
// 3.5.0 server), and GNU rsync 3.5.0 locally inside the container, with --out-format='%i|%l|%n'.
const OPENRSYNC_PULL_DELETE = `*deleting newdir/sub/a.txt
*deleting newdir/sub/
*deleting newdir/
*deleting link.php
*deleting extra file.txt
.d..t....|4096|./
>f.st....|28|index.php
>f..t....|2669|plugins/hello.php
.d..t....|4096|plugins/akismet/
>f+++++++|6968|plugins/akismet/readme.txt`;

const OPENRSYNC_PUSH_DELETE = `*deleting plugins/akismet/readme.txt
.d..t....|288|./
<f+++++++|6|extra file.txt
<f.st....|36|index.php
cL+++++++|9|link.php
cd+++++++|96|newdir/
cd+++++++|96|newdir/sub/
<f+++++++|2|newdir/sub/a.txt
<f..t....|2669|plugins/hello.php
.d..t....|608|plugins/akismet/`;

const GNU_DELETE = `.d..t......|4096|./
>f+++++++++|6|extra file.txt
cL+++++++++|22|link.php
>f+++++++++|1|we|ird\\#012name.txt
*deleting  |0|navette-test/functions.php
.d..t......|4096|navette-test/
>f.st......|404|navette-test/index.php
>f..t......|44|navette-test/style.css
cd+++++++++|4096|new dir/
cd+++++++++|4096|new dir/sub/
>f+++++++++|2|new dir/sub/a.txt`;

describe('rsync itemize parsing', () => {
  it('parses openrsync pull with --delete (deletions printed without out-format)', () => {
    const set = parseItemizeOutput(OPENRSYNC_PULL_DELETE);
    expect(set.changes).toEqual([
      { path: 'newdir/sub/a.txt', action: 'delete', kind: 'file', bytes: 0 },
      { path: 'newdir/sub/', action: 'delete', kind: 'dir', bytes: 0 },
      { path: 'newdir/', action: 'delete', kind: 'dir', bytes: 0 },
      { path: 'link.php', action: 'delete', kind: 'file', bytes: 0 },
      { path: 'extra file.txt', action: 'delete', kind: 'file', bytes: 0 },
      { path: 'index.php', action: 'update', kind: 'file', bytes: 28 },
      { path: 'plugins/hello.php', action: 'update', kind: 'file', bytes: 2669 },
      { path: 'plugins/akismet/readme.txt', action: 'add', kind: 'file', bytes: 6968 },
    ]);
    expect(set.counts).toEqual({ add: 1, update: 2, delete: 3, dirsAdded: 0, dirsDeleted: 2 });
    expect(set.bytes).toBe(28 + 2669 + 6968);
  });

  it('parses openrsync push (sender `<`, symlinks and new dirs)', () => {
    const set = parseItemizeOutput(OPENRSYNC_PUSH_DELETE);
    expect(set.counts).toEqual({ add: 3, update: 2, delete: 1, dirsAdded: 2, dirsDeleted: 0 });
    expect(set.changes.find((c) => c.path === 'link.php')).toEqual({ path: 'link.php', action: 'add', kind: 'symlink', bytes: 0 });
    expect(set.bytes).toBe(6 + 36 + 2 + 2669);
  });

  it('parses GNU rsync 3.x (11-char itemize, padded *deleting, escaped names, | in names)', () => {
    const set = parseItemizeOutput(GNU_DELETE);
    expect(set.changes.map((c) => [c.action, c.kind, c.path])).toEqual([
      ['add', 'file', 'extra file.txt'],
      ['add', 'symlink', 'link.php'],
      ['add', 'file', 'we|ird\nname.txt'],
      ['delete', 'file', 'navette-test/functions.php'],
      ['update', 'file', 'navette-test/index.php'],
      ['update', 'file', 'navette-test/style.css'],
      ['add', 'dir', 'new dir/'],
      ['add', 'dir', 'new dir/sub/'],
      ['add', 'file', 'new dir/sub/a.txt'],
    ]);
    expect(set.counts).toEqual({ add: 4, update: 2, delete: 1, dirsAdded: 2, dirsDeleted: 0 });
  });

  it('parses plain -i deletion lines of both flavours and ignores noise', () => {
    expect(parseItemizeLine('*deleting   navette-test/functions.php').change?.path).toBe('navette-test/functions.php');
    expect(parseItemizeLine('*deleting plugins/x.txt').change?.path).toBe('plugins/x.txt');
    expect(parseItemizeLine('sending incremental file list')).toEqual({ matched: false });
    expect(parseItemizeLine('           1269 100%    4.05MB/s   00:00:00 (xfer#2, to-check=2/258)')).toEqual({ matched: false });
    expect(parseItemizeLine('.f...p.....|10|perm-only.txt')).toEqual({ matched: true, entry: { path: 'perm-only.txt', kind: 'file' } });
    expect(parseItemizeLine('.d..t....|4096|./')).toEqual({ matched: true });
  });

  it('unescapes \\#ooo sequences (UTF-8 bytes included)', () => {
    expect(unescapeRsyncName('a\\#012b')).toBe('a\nb');
    expect(unescapeRsyncName('caf\\#303\\#251.txt')).toBe('café.txt');
    expect(unescapeRsyncName('déjà vu.txt')).toBe('déjà vu.txt');
  });
});

describe('rsync progress parsing', () => {
  it('parses openrsync, GNU --progress and GNU --info=progress2 lines', () => {
    expect(parseProgressLine('           1269 100%    4.05MB/s   00:00:00 (xfer#2, to-check=2/258)')).toEqual({
      bytes: 1269,
      percent: 100,
      done: { index: 2, remaining: 2, total: 258 },
    });
    expect(parseProgressLine('         32768  12%   31.25MB/s   00:00:01')).toEqual({ bytes: 32768, percent: 12 });
    expect(parseProgressLine('      1,269 100%    4.05MB/s    0:00:00 (xfr#2, to-chk=2/258)')).toEqual({
      bytes: 1269,
      percent: 100,
      done: { index: 2, remaining: 2, total: 258 },
    });
    expect(parseProgressLine('     14,443,369  99%  313.05MB/s    0:00:00 (xfr#400, to-chk=0/451)')?.bytes).toBe(14443369);
    expect(parseProgressLine('>f+++++++|28|index.php')).toBeUndefined();
  });

  it('accumulates per-file progress into overall bytes', () => {
    const p = new TransferProgress();
    expect(p.push('>f+++++++|100|a.bin')).toBeUndefined();
    expect(p.push('            50  50%    1.00MB/s   00:00:00')).toBe(50);
    expect(p.push('           100 100%    1.00MB/s   00:00:00 (xfer#1, to-check=1/3)')).toBe(100);
    expect(p.push('            10   5%    1.00MB/s   00:00:00')).toBe(110);
    expect(p.push('           200 100%    1.00MB/s   00:00:00 (xfer#2, to-check=0/3)')).toBe(300);
    expect(p.bytes).toBe(300);
  });
});

describe('rsync version detection', () => {
  it('recognises openrsync and GNU rsync', () => {
    expect(parseRsyncVersion('openrsync: protocol version 29\nrsync version 2.6.9 compatible\n', '/usr/bin/rsync')).toEqual({
      path: '/usr/bin/rsync',
      flavor: 'openrsync',
      version: '2.6.9',
      protocol: 29,
    });
    expect(parseRsyncVersion('rsync  version 3.4.1  protocol version 32\nCopyright (C) 1996-2025', '/opt/homebrew/bin/rsync')).toEqual({
      path: '/opt/homebrew/bin/rsync',
      flavor: 'gnu',
      version: '3.4.1',
      protocol: 32,
    });
    expect(() => parseRsyncVersion('something else', '/x')).toThrow(/Unrecognised/);
  });

  it('explains exit codes', () => {
    expect(describeRsyncExit(23)).toMatch(/partial/);
    expect(describeRsyncExit(255)).toMatch(/ssh/);
    expect(describeRsyncExit(99)).toBe('exit code 99');
  });
});

describe('buildRsyncArgs', () => {
  const rsync: RsyncInfo = { path: '/usr/bin/rsync', flavor: 'openrsync', version: '2.6.9', protocol: 29 };
  it('dry run: itemized out-format, filters in order, no progress', () => {
    const args = buildRsyncArgs({
      rsync,
      remoteShell: "/usr/bin/ssh -p 2222 -i '/k ey'",
      source: 'u@h:/sites/x/',
      dest: '/local/',
      filters: [
        { type: 'exclude', pattern: '/wp-config.php' },
        { type: 'include', pattern: '/wp-content/' },
        { type: 'exclude', pattern: '*' },
      ],
      delete: true,
      dryRun: true,
      progress: true,
    });
    expect(args).toEqual([
      '-rlptz',
      '--out-format=%i|%l|%n',
      '--dry-run',
      '--delete',
      '--exclude=/wp-config.php',
      '--include=/wp-content/',
      '--exclude=*',
      '-e',
      "/usr/bin/ssh -p 2222 -i '/k ey'",
      'u@h:/sites/x/',
      '/local/',
    ]);
  });
  it('real run: progress + extra args', () => {
    const args = buildRsyncArgs({ rsync, remoteShell: 'ssh', source: '/a/', dest: 'u@h:/b/', progress: true, extra: ['--bwlimit=100'] });
    expect(args).toEqual(['-rlptz', '--out-format=%i|%l|%n', '--progress', '--bwlimit=100', '-e', 'ssh', '/a/', 'u@h:/b/']);
  });
});

// Real output captured 2026-12-09 (T69): macOS openrsync pulling from the ssh-wp container onto APFS with
// `-ii --delete --dry-run`: remote Logo.png / Same.txt / Images/ against local logo.png / same.txt / images/.
const OPENRSYNC_PULL_II = `*deleting images/x.png
*deleting images/
*deleting same.txt
*deleting logo.png
.d...p...|4096|./
>f.s.p...|8|Logo.png
>f..tp...|4|Same.txt
.d...p...|4096|Images/
>f+++++++|5|Images/new.png
>f..tp...|3|Images/x.png`;

describe('T69: unchanged entries and --files-from', () => {
  const rsync: RsyncInfo = { path: '/usr/bin/rsync', flavor: 'openrsync', version: '2.6.9', protocol: 29 };

  it('-ii lines name every source entry (unchanged ones too), deletions name none', () => {
    const lines = OPENRSYNC_PULL_II.split('\n').map(parseItemizeLine);
    expect(lines.filter((l) => l.entry).map((l) => l.entry)).toEqual([
      { path: 'Logo.png', kind: 'file' },
      { path: 'Same.txt', kind: 'file' },
      { path: 'Images/', kind: 'dir' },
      { path: 'Images/new.png', kind: 'file' },
      { path: 'Images/x.png', kind: 'file' },
    ]);
    expect(lines.filter((l) => l.change).map((l) => `${l.change!.action} ${l.change!.path}`)).toEqual([
      'delete images/x.png',
      'delete images/',
      'delete same.txt',
      'delete logo.png',
      'update Logo.png',
      'update Same.txt',
      'add Images/new.png',
      'update Images/x.png',
    ]);
    expect(buildRsyncArgs({ rsync, remoteShell: 'ssh', source: 'u@h:/b/', dest: '/a/', dryRun: true, itemizeUnchanged: true }).slice(0, 4)).toEqual([
      '-rlptz',
      '--out-format=%i|%l|%n',
      '-ii',
      '--dry-run',
    ]);
  });

  it('--files-from argv: exactly the listed paths (no -r, no --delete), adds with --ignore-existing', () => {
    expect(
      buildFilesFromArgs({ rsync, remoteShell: "ssh -i '/k ey'", source: '/l/', dest: 'u@h:/r/', listFile: '/t/list', ignoreExisting: true, progress: true, extra: ['--bwlimit=9'] }),
    ).toEqual(['-lptz', '--from0', '--files-from=/t/list', '--out-format=%i|%l|%n', '--ignore-existing', '--progress', '--bwlimit=9', '-e', "ssh -i '/k ey'", '/l/', 'u@h:/r/']);
    const args = buildFilesFromArgs({ rsync, remoteShell: 'ssh', source: 'u@h:/r/', dest: '/l/', listFile: '/t/l', dryRun: true, progress: true });
    expect(args).toEqual(['-lptz', '--from0', '--files-from=/t/l', '--out-format=%i|%l|%n', '--dry-run', '-e', 'ssh', 'u@h:/r/', '/l/']);
    expect(args.some((a) => /^-[a-z]*r|--delete|--recursive/.test(a))).toBe(false);
  });

  it('--files-from list: NUL-separated, folders without their trailing slash (openrsync copies a `dir/` whole)', () => {
    const cafe = `caf${String.fromCharCode(0xe9)}.txt`;
    expect(filesFromList(['a/b/', 'with space/f 2.txt', cafe, 'x'])).toBe(`a/b\0with space/f 2.txt\0${cafe}\0x\0`);
    for (const bad of ['', '/etc/passwd', '../up', 'a/../../b', 'a//b', './a', 'a\0b', '/']) {
      expect(() => filesFromList([bad]), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'SYNC_BAD_PATH' }));
    }
  });
});
