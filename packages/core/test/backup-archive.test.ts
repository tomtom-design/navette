import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archiveProblems, createTarGz, extractTarGz, readTarGzMembers, restorableFiles, targetProblems } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { paxRecord, tarGz } from './helpers/tar-builder.js';

// Scratch folders only (mkdtemp): nothing here touches a real site or the Navette data folder.
let dir: string;
let root: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-archive-'));
  root = path.join(dir, 'docroot');
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function archive(name: string, bytes: Buffer): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, bytes);
  return p;
}

/** Every path under `p`, relative, sorted (folders end with /). */
async function tree(p: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${r}/`);
        await walk(path.join(d, e.name), r);
      } else out.push(r);
    }
  };
  await walk(p, '');
  return out.sort();
}

describe('readTarGzMembers', () => {
  it('lists what the system tar wrote (createTarGz), names with spaces and nested folders included', async () => {
    await mkdir(path.join(root, 'wp-content/uploads/2026 12'), { recursive: true });
    await writeFile(path.join(root, 'wp-content/uploads/2026 12/a photo.jpg'), 'jpg');
    await writeFile(path.join(root, 'index.php'), '<?php');
    await symlink('index.php', path.join(root, 'home.php'));
    const dest = path.join(dir, 'backups', 'x.tar.gz');
    await createTarGz(root, ['wp-content/uploads/2026 12/a photo.jpg', 'index.php', 'home.php'], dest, path.join(dir, 'tmp'), createTestContext());
    const members = await readTarGzMembers(dest);
    const real = restorableFiles(members);
    expect(real.map((m) => [m.name, m.type]).sort()).toEqual([
      ['home.php', 'symlink'],
      ['index.php', 'file'],
      ['wp-content/uploads/2026 12/a photo.jpg', 'file'],
    ]);
    expect(real.find((m) => m.name === 'home.php')?.linkname).toBe('index.php');
    expect(archiveProblems(members)).toEqual([]);
  });

  it('reads pax paths, GNU long names, ustar prefixes and base-256 sizes; hides AppleDouble companions', async () => {
    const long = `wp-content/${'a'.repeat(120)}/file.txt`;
    const gnu = `wp-content/${'b'.repeat(130)}.txt`;
    const file = await archive(
      'long.tar.gz',
      tarGz([
        { name: 'PaxHeader', type: 'x', data: paxRecord('path', long) },
        { name: 'short-name-replaced', data: 'pax' },
        { name: '././@LongLink', type: 'L', data: gnu + '\0' },
        { name: 'trunc', data: 'gnu' },
        { name: 'deep.txt', prefix: 'wp-content/prefixed', data: 'prefix' },
        { name: 'big.bin', data: 'x'.repeat(700), base256Size: true },
        { name: 'wp-content/._notes.txt', data: 'apple double' },
        { name: 'wp-content/notes.txt', data: 'notes' },
        { name: 'wp-content/._lonely.txt', data: 'no companion' },
        { name: 'wp-content/', type: '5' },
      ]),
    );
    const members = await readTarGzMembers(file);
    expect(members.map((m) => m.name)).toEqual([
      long,
      gnu,
      'wp-content/prefixed/deep.txt',
      'big.bin',
      'wp-content/._notes.txt',
      'wp-content/notes.txt',
      'wp-content/._lonely.txt',
      'wp-content/',
    ]);
    expect(members.find((m) => m.name === 'big.bin')?.size).toBe(700);
    // folders and the metadata entry of a member are not restorable files of their own
    expect(restorableFiles(members).map((m) => m.name)).toEqual([long, gnu, 'wp-content/prefixed/deep.txt', 'big.bin', 'wp-content/notes.txt', 'wp-content/._lonely.txt']);
  });

  it('refuses what is not a tar.gz, a bad checksum and a truncated archive', async () => {
    await expect(readTarGzMembers(await archive('plain.txt', Buffer.from('not gzip')))).rejects.toThrow();
    await expect(readTarGzMembers(path.join(dir, 'gone.tar.gz'))).rejects.toThrow(/ENOENT/);
    await expect(readTarGzMembers(await archive('bad.tar.gz', tarGz([{ name: 'a.txt', data: 'a', badChecksum: true }])))).rejects.toThrow(/checksum/i);
    const whole = tarGz([{ name: 'a.txt', data: 'x'.repeat(5000) }]);
    const { gunzipSync, gzipSync } = await import('node:zlib');
    const cut = gzipSync(gunzipSync(whole).subarray(0, 1024));
    await expect(readTarGzMembers(await archive('cut.tar.gz', cut))).rejects.toThrow(/truncated/i);
  });
});

describe('archiveProblems: every member checked before anything is written', () => {
  it('flags absolute paths, .. anywhere, links out of the root, devices and paths through an archive symlink', async () => {
    const members = await readTarGzMembers(
      await archive(
        'evil.tar.gz',
        tarGz([
          { name: 'ok.txt', data: 'ok' },
          { name: '/etc/passwd-navette', data: 'abs' },
          { name: '../escape.txt', data: 'up' },
          { name: 'a/../../escape2.txt', data: 'up' },
          { name: 'a/b/../inside.txt', data: 'dotdot inside is refused too' },
          { name: 'abs-link', type: '2', linkname: '/etc' },
          { name: 'up-link', type: '2', linkname: '../../outside' },
          { name: 'sub/side-link', type: '2', linkname: '../sibling.txt' },
          { name: 'hard', type: '1', linkname: '../outside.txt' },
          { name: 'hard-abs', type: '1', linkname: '/etc/hosts' },
          { name: 'tty', type: '3' },
          { name: 'dirlink', type: '2', linkname: 'sub' },
          { name: 'dirlink/through.txt', data: 'through' },
        ]),
      ),
    );
    const problems = archiveProblems(members);
    expect(problems.map((p) => p.name)).toEqual([
      '/etc/passwd-navette',
      '../escape.txt',
      'a/../../escape2.txt',
      'a/b/../inside.txt',
      'abs-link',
      'up-link',
      'hard',
      'hard-abs',
      'tty',
      'dirlink/through.txt',
    ]);
    for (const p of problems) expect(p.reason).not.toBe('');
    // a link that stays inside the root is fine
    expect(problems.some((p) => p.name === 'sub/side-link' || p.name === 'dirlink' || p.name === 'ok.txt')).toBe(false);
  });

  it('targetProblems: a member under an existing symlinked folder, or where a folder now stands', async () => {
    const outside = path.join(dir, 'outside');
    await mkdir(outside);
    await mkdir(path.join(root, 'wp-content'));
    await symlink(outside, path.join(root, 'wp-content/uploads'));
    await mkdir(path.join(root, 'now-a-folder'));
    const members = await readTarGzMembers(
      await archive(
        'x.tar.gz',
        tarGz([
          { name: 'wp-content/uploads/a.jpg', data: 'a' },
          { name: 'now-a-folder', data: 'was a file' },
          { name: 'wp-content/fine.txt', data: 'fine' },
          { name: 'new/deeper/file.txt', data: 'new' },
        ]),
      ),
    );
    const problems = await targetProblems(root, members);
    expect(problems.map((p) => p.name)).toEqual(['wp-content/uploads/a.jpg', 'now-a-folder']);
    expect(problems[0]!.reason).toMatch(/symbolic link/);
    expect(problems[1]!.reason).toMatch(/folder/);
  });

  it('T172/T174 targetProblems: a folder member where a file or a symbolic link now stands (extracting it would replace either)', async () => {
    await writeFile(path.join(root, 'now-a-file'), 'the user file');
    await mkdir(path.join(root, 'real-dir'));
    await symlink('real-dir', path.join(root, 'dir-link'));
    const members = await readTarGzMembers(
      await archive(
        'y.tar.gz',
        tarGz([
          { name: 'now-a-file/', type: '5' },
          { name: 'real-dir/', type: '5' },
          { name: 'dir-link/', type: '5' },
          { name: 'brand-new/', type: '5' },
        ]),
      ),
    );
    const problems = await targetProblems(root, members);
    expect(problems).toEqual([
      { name: 'now-a-file/', reason: 'a file stands there now, the archive has a folder' },
      { name: 'dir-link/', reason: 'a symbolic link stands there now, the archive has a folder' },
    ]);
    await expect(extractTarGz(await archive('y2.tar.gz', tarGz([{ name: 'now-a-file/', type: '5' }])), root, createTestContext())).rejects.toMatchObject({
      code: 'BACKUP_ARCHIVE_UNSAFE',
    });
    expect(await readFile(path.join(root, 'now-a-file'), 'utf8')).toBe('the user file');
    // T174: bsdtar would replace the link with an empty real folder: refused, the link stays a link
    await expect(extractTarGz(await archive('y3.tar.gz', tarGz([{ name: 'dir-link/', type: '5' }])), root, createTestContext())).rejects.toMatchObject({
      code: 'BACKUP_ARCHIVE_UNSAFE',
    });
    expect((await lstat(path.join(root, 'dir-link'))).isSymbolicLink()).toBe(true);
    expect(await readlink(path.join(root, 'dir-link'))).toBe('real-dir');
  });
});

describe('extractTarGz', () => {
  it('refuses a malicious archive before writing anything (not even its safe members)', async () => {
    const file = await archive(
      'evil.tar.gz',
      tarGz([
        { name: 'ok.txt', data: 'ok' },
        { name: '../escape.txt', data: 'up' },
        { name: 'link', type: '2', linkname: '/tmp' },
      ]),
    );
    const err = await extractTarGz(file, root, createTestContext()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BACKUP_ARCHIVE_UNSAFE' });
    expect((err as Error).message).toContain('../escape.txt');
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(dir)).not.toContain('escape.txt');
  });

  it('refuses to write through a symlinked folder of the docroot', async () => {
    const outside = path.join(dir, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(root, 'uploads'));
    const file = await archive('x.tar.gz', tarGz([{ name: 'uploads/evil.php', data: '<?php' }]));
    await expect(extractTarGz(file, root, createTestContext())).rejects.toMatchObject({ code: 'BACKUP_ARCHIVE_UNSAFE' });
    expect(await readdir(outside)).toEqual([]);
  });

  it('puts files back over the current ones and recreates missing folders, links kept as links', async () => {
    await mkdir(path.join(root, 'wp-content/themes/acme'), { recursive: true });
    await writeFile(path.join(root, 'wp-content/themes/acme/style.css'), 'before');
    await mkdir(path.join(root, 'wp-content/plugins/gone'), { recursive: true });
    await writeFile(path.join(root, 'wp-content/plugins/gone/gone.php'), 'gone before');
    await symlink('style.css', path.join(root, 'wp-content/themes/acme/alias.css'));
    const dest = path.join(dir, 'b.tar.gz');
    await createTarGz(
      root,
      ['wp-content/themes/acme/style.css', 'wp-content/plugins/gone/gone.php', 'wp-content/themes/acme/alias.css'],
      dest,
      path.join(dir, 'tmp'),
      createTestContext(),
    );
    await writeFile(path.join(root, 'wp-content/themes/acme/style.css'), 'after the pull');
    await rm(path.join(root, 'wp-content/plugins'), { recursive: true });
    await rm(path.join(root, 'wp-content/themes/acme/alias.css'));

    const members = await extractTarGz(dest, root, createTestContext());
    expect(members.map((m) => m.name).sort()).toEqual(['wp-content/plugins/gone/gone.php', 'wp-content/themes/acme/alias.css', 'wp-content/themes/acme/style.css']);
    expect(await readFile(path.join(root, 'wp-content/themes/acme/style.css'), 'utf8')).toBe('before');
    expect(await readFile(path.join(root, 'wp-content/plugins/gone/gone.php'), 'utf8')).toBe('gone before');
    expect((await lstat(path.join(root, 'wp-content/themes/acme/alias.css'))).isSymbolicLink()).toBe(true);
    expect(await readlink(path.join(root, 'wp-content/themes/acme/alias.css'))).toBe('style.css');
    expect(await tree(root)).toEqual([
      'wp-content/',
      'wp-content/plugins/',
      'wp-content/plugins/gone/',
      'wp-content/plugins/gone/gone.php',
      'wp-content/themes/',
      'wp-content/themes/acme/',
      'wp-content/themes/acme/alias.css',
      'wp-content/themes/acme/style.css',
    ]);
  });
});
