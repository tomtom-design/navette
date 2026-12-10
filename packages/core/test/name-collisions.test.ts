/*
 * T122 (contract sync-name-collisions): remote names that are one file on this Mac's case/normalization-
 * insensitive disk (`Report.pdf` / `report.pdf`). The groups (and their kind, T126) and their folders, the
 * other spellings of an excluded name (T126), the keep-newest choice, the structured SYNC_NAME_COLLISION,
 * and the SSH pull's folding of an rsync plan under keep-newest (foldPullChanges) and push refusal
 * (assertPushNameRules). Fictional names only.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFilesFromArgs, NavetteError } from '../src/index.js';
import type { FileChange, NameCollisionGroup, RsyncInfo } from '../src/index.js';
import {
  COLLISION_FOLDERS_MAX,
  assertNoNameCollisions,
  collisionFolders,
  collisionGroups,
  collisionsResolvable,
  excludedSpellings,
  keepNewest,
  nameCollisionError,
  nameCollisions,
  nameFold,
  sameNameCollisions,
  utf8Order,
} from '../src/transports/shared/local-names.js';
import { leaveOut, LocalTreeFs, walkTree } from '../src/transports/shared/tree.js';
import type { Manifest, TreeEntry } from '../src/transports/shared/tree.js';
import { assertPushNameRules, foldPullChanges, RemotePathsReader, remotePathsPhp } from '../src/transports/ssh/planned.js';

const PHP = ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => existsSync(p));

const fold = nameFold({ caseInsensitive: true, normalizationInsensitive: true })!;
const file = (mtime = 1): TreeEntry => ({ kind: 'file', size: 1, mtime, mode: 0o644 });
const dir = (): TreeEntry => ({ kind: 'dir', size: 0, mtime: 1, mode: 0o755 });
const manifest = (entries: Record<string, TreeEntry>): Manifest => new Map(Object.entries(entries));
const FORMS = 'wp-content/uploads/forms';
/** A group of files (kind `files`). */
const files = (...paths: string[]): NameCollisionGroup => ({ paths, kind: 'files' });

describe('nameCollisions and collisionFolders', () => {
  it('groups are sorted in UTF-8 byte order (members and groups), not UTF-16 order', () => {
    // U+FF21 (fullwidth A) sorts after U+1F600 in UTF-16 code units, before it in UTF-8 bytes.
    const wide = String.fromCharCode(0xff21);
    const emoji = String.fromCodePoint(0x1f600);
    const man = manifest({ [`${emoji}/A.txt`]: file(), [`${emoji}/a.txt`]: file(), [`${wide}/B.txt`]: file(), [`${wide}/b.txt`]: file() });
    expect(nameCollisions(man, fold)).toEqual([
      [`${wide}/B.txt`, `${wide}/b.txt`],
      [`${emoji}/A.txt`, `${emoji}/a.txt`],
    ]);
    expect(utf8Order(wide, emoji)).toBeLessThan(0);
    expect(wide > emoji).toBe(true);
  });

  it('every folder holding a group of files: its parent and each ancestor with the groups at or below it, never a top-level folder (T126)', () => {
    const groups = [
      files(`${FORMS}/2024/Report.pdf`, `${FORMS}/2024/report.pdf`),
      files(`${FORMS}/2024/CV.pdf`, `${FORMS}/2024/cv.pdf`),
      files(`${FORMS}/Notes.txt`, `${FORMS}/notes.txt`),
      files('wp-content/themes/Logo.png', 'wp-content/themes/logo.png'),
      files('wp-content/Readme.txt', 'wp-content/readme.txt'),
      files('Readme.txt', 'readme.txt'),
    ];
    expect(collisionFolders(groups)).toEqual([
      { path: 'wp-content/themes', groups: 1 },
      { path: 'wp-content/uploads', groups: 3 },
      { path: FORMS, groups: 3 },
      { path: `${FORMS}/2024`, groups: 2 },
    ]);
    expect(collisionFolders([files('Readme.txt', 'readme.txt')])).toEqual([]);
    expect(collisionFolders([files('wp-content/Readme.txt', 'wp-content/readme.txt')])).toEqual([]);
  });

  it('T126: groups holding a folder add no folder (the colliding folder itself is what to leave out, never its parent)', () => {
    const groups: NameCollisionGroup[] = [
      { paths: ['wp-content/Plugins', 'wp-content/plugins'], kind: 'folders' },
      { paths: [`${FORMS}/Docs`, `${FORMS}/docs`], kind: 'mixed' },
      files(`${FORMS}/CV.pdf`, `${FORMS}/cv.pdf`),
    ];
    expect(collisionFolders(groups)).toEqual([
      { path: 'wp-content/uploads', groups: 1 },
      { path: FORMS, groups: 1 },
    ]);
    expect(collisionFolders(groups.slice(0, 2))).toEqual([]);
  });

  it('T126: every group carries its kind: files (no member is a folder), folders (every member is) or mixed', () => {
    const man = manifest({
      'a/Report.pdf': file(),
      'a/report.pdf': file(),
      'b/Link': { ...file(), kind: 'symlink' },
      'b/link': file(),
      Docs: dir(),
      docs: dir(),
      DOCS: dir(),
      'c/Notes': dir(),
      'c/notes': file(),
    });
    expect(collisionGroups(nameCollisions(man, fold), man)).toEqual([
      { paths: ['DOCS', 'Docs', 'docs'], kind: 'folders' },
      { paths: ['a/Report.pdf', 'a/report.pdf'], kind: 'files' },
      { paths: ['b/Link', 'b/link'], kind: 'files' },
      { paths: ['c/Notes', 'c/notes'], kind: 'mixed' },
    ]);
  });

  it(`is capped at ${COLLISION_FOLDERS_MAX} folders, the shallowest kept, sorted by path`, () => {
    const groups = Array.from({ length: 150 }, (_, i) => files(`up/f${String(i).padStart(3, '0')}/deep/A.txt`, `up/f${String(i).padStart(3, '0')}/deep/a.txt`));
    const folders = collisionFolders(groups);
    expect(folders).toHaveLength(COLLISION_FOLDERS_MAX);
    expect(folders[0]).toEqual({ path: 'up/f000', groups: 1 });
    // depth 2 (150) first (the top-level `up` is never listed), then 50 of the depth-3 folders.
    expect(folders.filter((f) => f.path.split('/').length === 2)).toHaveLength(150);
    expect(folders.filter((f) => f.path.split('/').length === 3)).toHaveLength(50);
    expect(folders.map((f) => f.path)).toEqual(folders.map((f) => f.path).sort(utf8Order));
  });
});

describe('T126: the other spellings of an excluded name', () => {
  it('walkTree reports what the rules excluded, topmost only (an excluded folder is not descended)', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-excluded-')));
    try {
      await mkdir(path.join(root, 'Docs/sub'), { recursive: true });
      await mkdir(path.join(root, 'up'), { recursive: true });
      await writeFile(path.join(root, 'Docs/sub/a'), 'a');
      await writeFile(path.join(root, 'up/CV.pdf'), 'cv');
      await writeFile(path.join(root, 'up/keep.txt'), 'k');
      const { manifest, excluded } = await walkTree(new LocalTreeFs(root), [
        { type: 'exclude', pattern: '/Docs/' },
        { type: 'exclude', pattern: 'CV.pdf' },
      ]);
      expect([...manifest.keys()].sort()).toEqual(['up', 'up/keep.txt']);
      expect(excluded.sort((a, b) => utf8Order(a.path, b.path))).toEqual([
        { path: 'Docs', kind: 'dir' },
        { path: 'up/CV.pdf', kind: 'file' },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('excludedSpellings: the topmost entries of either side that fold to an excluded path, with what they fold to', () => {
    const remote = manifest({ docs: dir(), 'docs/a': file(), 'docs/sub': dir(), 'docs/sub/x.LOG': file(), 'up/cv.pdf': file(), 'up/other.txt': file(), up: dir() });
    const local = manifest({ DOCS: dir(), 'DOCS/b': file(), up: dir(), 'up/Cv.PDF': file(), Notes: file() });
    const excluded = [
      { path: 'Docs', kind: 'dir' as const },
      { path: 'docs/sub/x.log', kind: 'file' as const },
      { path: 'up/CV.pdf', kind: 'file' as const },
      { path: 'notes', kind: 'dir' as const },
    ];
    expect(excludedSpellings(excluded, [remote, local], fold)).toEqual([
      { path: 'DOCS', shown: 'DOCS/', excluded: 'Docs/' },
      { path: 'Notes', shown: 'Notes', excluded: 'notes/' },
      { path: 'docs', shown: 'docs/', excluded: 'Docs/' },
      { path: 'up/Cv.PDF', shown: 'up/Cv.PDF', excluded: 'up/CV.pdf' },
      { path: 'up/cv.pdf', shown: 'up/cv.pdf', excluded: 'up/CV.pdf' },
    ]);
    expect(excludedSpellings([], [remote, local], fold)).toEqual([]);
    leaveOut(excludedSpellings(excluded, [remote, local], fold).map((o) => o.path), remote, local);
    expect([...remote.keys()].sort()).toEqual(['up', 'up/other.txt']);
    expect([...local.keys()].sort()).toEqual(['up']);
  });
});

describe('keep-newest', () => {
  it('keeps the newest file of each group; a tie goes to the first path in UTF-8 byte order', () => {
    const mtimes = new Map([
      [`${FORMS}/Report.pdf`, 200],
      [`${FORMS}/report.pdf`, 100],
      [`${FORMS}/CV.pdf`, 50],
      [`${FORMS}/cv.pdf`, 50],
      [`${FORMS}/cV.pdf`, 50],
    ]);
    const groups = [
      [`${FORMS}/CV.pdf`, `${FORMS}/cV.pdf`, `${FORMS}/cv.pdf`],
      [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`],
    ];
    const r = keepNewest(groups, (p) => mtimes.get(p)!);
    expect(r.groups).toEqual([
      // kept is the first path in byte order; two others tie with it on mtime (T128)
      { paths: groups[0], kind: 'files', kept: `${FORMS}/CV.pdf`, tie: true },
      { paths: groups[1], kind: 'files', kept: `${FORMS}/Report.pdf` },
    ]);
    // a strictly newest member carries no tie key at all, not merely a falsy one
    expect('tie' in r.groups[1]!).toBe(false);
    expect([...r.leftOut]).toEqual([
      [`${FORMS}/cV.pdf`, { kept: `${FORMS}/CV.pdf`, sameTime: true }],
      [`${FORMS}/cv.pdf`, { kept: `${FORMS}/CV.pdf`, sameTime: true }],
      [`${FORMS}/report.pdf`, { kept: `${FORMS}/Report.pdf`, sameTime: false }],
    ]);
    // the newest wins whatever its place in byte order
    expect(keepNewest([[`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`]], (p) => (p.endsWith('/report.pdf') ? 300 : 1)).groups[0]!.kept).toBe(`${FORMS}/report.pdf`);
  });

  it('T128: sameNameCollisions treats groups that differ only by tie as the same', () => {
    const withTie: NameCollisionGroup[] = [{ paths: [`${FORMS}/CV.pdf`, `${FORMS}/cv.pdf`], kind: 'files', kept: `${FORMS}/CV.pdf`, tie: true }];
    const withoutTie: NameCollisionGroup[] = [{ paths: [`${FORMS}/CV.pdf`, `${FORMS}/cv.pdf`], kind: 'files', kept: `${FORMS}/CV.pdf` }];
    expect(sameNameCollisions(withTie, withoutTie)).toBe(true);
    // still distinguishes a different kept member
    const otherKept: NameCollisionGroup[] = [{ paths: [`${FORMS}/CV.pdf`, `${FORMS}/cv.pdf`], kind: 'files', kept: `${FORMS}/cv.pdf` }];
    expect(sameNameCollisions(withTie, otherKept)).toBe(false);
  });

  it('only groups of regular files can be resolved', () => {
    const man = manifest({ 'a/Report.pdf': file(), 'a/report.pdf': file(), Docs: dir(), docs: dir(), 'b/Link': { ...file(), kind: 'symlink' }, 'b/link': file() });
    expect(collisionsResolvable([['a/Report.pdf', 'a/report.pdf']], man)).toBe(true);
    expect(collisionsResolvable([['Docs', 'docs']], man)).toBe(false);
    expect(collisionsResolvable([['b/Link', 'b/link']], man)).toBe(false);
    expect(collisionsResolvable([['a/Report.pdf', 'a/report.pdf'], ['Docs', 'docs']], man)).toBe(false);
  });
});

describe('SYNC_NAME_COLLISION details', () => {
  it('carries paths (old readers), groups without kept, folders and resolvable; the message says nothing changed and how to resolve', () => {
    const man = manifest({ [`${FORMS}/Report.pdf`]: file(), [`${FORMS}/report.pdf`]: file() });
    const err = nameCollisionError([{ label: 'deploy@fake.test:/srv/site', groups: [[`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`]], manifest: man }], true);
    expect(err).toBeInstanceOf(NavetteError);
    expect(err.code).toBe('SYNC_NAME_COLLISION');
    expect(err.details).toEqual({
      paths: [[`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`]],
      groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kind: 'files' }],
      folders: [
        { path: 'wp-content/uploads', groups: 1 },
        { path: FORMS, groups: 1 },
      ],
      resolvable: true,
    });
    expect(err.message).toMatch(/differ only by case or accent/);
    expect(err.message).toMatch(/one file on this Mac/);
    expect(err.message).toMatch(/[Nn]othing (was )?changed on either side/);
    expect(err.message).toMatch(/keep the newest of each/i);
    expect(err.message).toMatch(/exclude the folder/i);
    expect(err.message).toMatch(/Report\.pdf \/ .*report\.pdf/);

    const refused = nameCollisionError(
      [{ label: 'r', groups: [['wp-content/Docs', 'wp-content/docs']], manifest: manifest({ 'wp-content/Docs': dir(), 'wp-content/docs': dir() }) }],
      false,
    );
    expect(refused.details).toEqual({
      paths: [['wp-content/Docs', 'wp-content/docs']],
      groups: [{ paths: ['wp-content/Docs', 'wp-content/docs'], kind: 'folders' }],
      folders: [],
      resolvable: false,
    });
    expect(refused.message).not.toMatch(/keep the newest/i);
  });

  it('assertNoNameCollisions: the structured details, resolvable only when asked', () => {
    const man = manifest({ 'x/a/Report.pdf': file(), 'x/a/report.pdf': file() });
    const caught = (opts?: { resolvable?: boolean }): unknown => {
      try {
        assertNoNameCollisions([{ manifest: man, label: 'r' }], fold, opts);
      } catch (e) {
        return e;
      }
      return undefined;
    };
    expect(caught()).toMatchObject({ code: 'SYNC_NAME_COLLISION', details: { resolvable: false, folders: [{ path: 'x/a', groups: 1 }] } });
    expect(caught({ resolvable: true })).toMatchObject({ details: { resolvable: true, groups: [{ paths: ['x/a/Report.pdf', 'x/a/report.pdf'], kind: 'files' }] } });
  });
});

describe('SSH pull under keep-newest (foldPullChanges)', () => {
  const same = (rel: string): Promise<string> => Promise.resolve(rel);
  const entries = (paths: string[]) => paths.map((p) => ({ path: p, kind: p.endsWith('/') ? ('dir' as const) : ('file' as const) }));
  const remote = entries(['wp-content/', 'wp-content/uploads/', `${FORMS}/`, `${FORMS}/Report.pdf`, `${FORMS}/report.pdf`, `${FORMS}/other.txt`]);
  const mtimes = (m: Record<string, number>) => (paths: readonly string[]) => Promise.resolve(new Map(paths.filter((p) => p in m).map((p) => [p, m[p]!])));

  it('refuse (the default): SYNC_NAME_COLLISION, resolvable since every group holds only files', async () => {
    await expect(foldPullChanges([], remote, fold, same, 'deploy@fake.test:/r')).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { paths: [[`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`]], groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kind: 'files' }], resolvable: true },
    });
  });

  it('keep-newest: the newer file only is planned, the other is left out (skipped name-collision, kept, add/update); the local file of a group is never deleted', async () => {
    const changes: FileChange[] = [
      { path: `${FORMS}/Report.pdf`, action: 'update', kind: 'file', bytes: 7 },
      { path: `${FORMS}/report.pdf`, action: 'update', kind: 'file', bytes: 9 },
      { path: `${FORMS}/other.txt`, action: 'add', kind: 'file', bytes: 3 },
      // the local copy (another spelling of the group) is not on the remote with that exact spelling
      { path: `${FORMS}/REPORT.pdf`, action: 'delete', kind: 'file', bytes: 0 },
      { path: `${FORMS}/stale.txt`, action: 'delete', kind: 'file', bytes: 0 },
    ];
    const local = (rel: string): Promise<string> => Promise.resolve(rel.replace(/\/report\.pdf$/i, '/REPORT.pdf'));
    const out = await foldPullChanges(changes, remote, fold, local, 'r', {
      collisions: 'keep-newest',
      mtimes: mtimes({ [`${FORMS}/Report.pdf`]: 200, [`${FORMS}/report.pdf`]: 100 }),
    });
    expect(out.changes.map((c) => `${c.action} ${c.path}`)).toEqual([`update ${FORMS}/REPORT.pdf`, `add ${FORMS}/other.txt`, `delete ${FORMS}/stale.txt`]);
    expect([...out.sourceOf]).toEqual([[`${FORMS}/REPORT.pdf`, `${FORMS}/Report.pdf`]]);
    expect(out.nameCollisions).toEqual({
      groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kind: 'files', kept: `${FORMS}/Report.pdf` }],
      folders: [
        { path: 'wp-content/uploads', groups: 1 },
        { path: FORMS, groups: 1 },
      ],
      sameTime: [],
    });
    expect(out.skipped).toEqual([{ path: `${FORMS}/report.pdf`, action: 'update', kind: 'file', reason: 'name-collision', kept: `${FORMS}/Report.pdf` }]);
  });

  it('keep-newest: a left-out file rsync listed unchanged (or new) is still reported, as update (or add)', async () => {
    const changes: FileChange[] = [{ path: `${FORMS}/Report.pdf`, action: 'update', kind: 'file', bytes: 7 }];
    const out = await foldPullChanges(changes, remote, fold, same, 'r', {
      collisions: 'keep-newest',
      mtimes: mtimes({ [`${FORMS}/Report.pdf`]: 100, [`${FORMS}/report.pdf`]: 100 }),
    });
    expect(out.changes.map((c) => `${c.action} ${c.path}`)).toEqual([`update ${FORMS}/Report.pdf`]);
    expect(out.skipped).toEqual([{ path: `${FORMS}/report.pdf`, action: 'update', kind: 'file', reason: 'name-collision', kept: `${FORMS}/Report.pdf` }]);
    expect(out.nameCollisions?.sameTime).toEqual([`${FORMS}/report.pdf`]);
    // T128: equal mtimes mark the group as a tie (kept was chosen by name order)
    expect(out.nameCollisions?.groups).toEqual([{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kind: 'files', kept: `${FORMS}/Report.pdf`, tie: true }]);
    const adds: FileChange[] = [
      { path: `${FORMS}/Report.pdf`, action: 'add', kind: 'file', bytes: 7 },
      { path: `${FORMS}/report.pdf`, action: 'add', kind: 'file', bytes: 9 },
    ];
    const added = await foldPullChanges(adds, remote, fold, same, 'r', {
      collisions: 'keep-newest',
      mtimes: mtimes({ [`${FORMS}/Report.pdf`]: 100, [`${FORMS}/report.pdf`]: 50 }),
    });
    expect(added.skipped).toEqual([{ path: `${FORMS}/report.pdf`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${FORMS}/Report.pdf` }]);
  });

  it('keep-newest: a group holding a folder is still refused, resolvable false', async () => {
    const withDirs = entries([...remote.map((e) => e.path), 'Docs/', 'docs/']);
    await expect(
      foldPullChanges([], withDirs, fold, same, 'r', { collisions: 'keep-newest', mtimes: mtimes({ [`${FORMS}/Report.pdf`]: 2, [`${FORMS}/report.pdf`]: 1 }) }),
    ).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: {
        resolvable: false,
        groups: [
          { paths: ['Docs', 'docs'], kind: 'folders' },
          { paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kind: 'files' },
        ],
        folders: [
          { path: 'wp-content/uploads', groups: 1 },
          { path: FORMS, groups: 1 },
        ],
      },
    });
  });

  it('keep-newest: a member that is no longer a file when its time is read makes the comparison stale', async () => {
    await expect(foldPullChanges([], remote, fold, same, 'r', { collisions: 'keep-newest', mtimes: mtimes({ [`${FORMS}/Report.pdf`]: 2 }) })).rejects.toMatchObject({
      code: 'SYNC_PLAN_STALE',
    });
  });
});

describe('SSH push name rules', () => {
  it('a push touching a remote pair still refuses: details carry groups and folders, resolvable false', () => {
    const remote = manifest({ [`${FORMS}/Report.pdf`]: file(2), [`${FORMS}/report.pdf`]: file(1) });
    const change: FileChange = { path: `${FORMS}/report.pdf`, action: 'update', kind: 'file', bytes: 1 };
    let err: unknown;
    try {
      assertPushNameRules([change], remote, fold, 'r');
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: {
        paths: [[`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`]],
        groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kind: 'files' }],
        folders: [
          { path: 'wp-content/uploads', groups: 1 },
          { path: FORMS, groups: 1 },
        ],
        resolvable: false,
      },
    });
  });
});

describe('SSH: the remote times of a group and the apply', () => {
  it.skipIf(!PHP)("the paths helper's mtime op answers a file's modification time (whole seconds), the state of anything else", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-mtime-')));
    try {
      await mkdir(path.join(root, 'forms/sub'), { recursive: true });
      await writeFile(path.join(root, 'forms/Report.pdf'), 'r');
      await utimes(path.join(root, 'forms/Report.pdf'), 1_700_000_123, 1_700_000_123);
      const paths = ['forms/Report.pdf', 'forms/sub', 'forms/gone.pdf', '../outside'];
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(PHP!, [], { cwd: root }, (err, out) => (err ? reject(new Error(err.message)) : resolve(out)));
        child.stdin!.end(remotePathsPhp('mtime', root, paths));
      });
      const reader = new RemotePathsReader('mtime', paths.length);
      const answers = stdout.split('\n').flatMap((l) => {
        const a = reader.push(l);
        return a ? [a] : [];
      });
      expect(reader.complete).toBe(true);
      expect(answers).toEqual([
        { i: 0, r: 'file', m: 1_700_000_123 },
        { i: 1, r: 'dir' },
        { i: 2, r: 'none' },
        { i: 3, r: 'unsafe' },
      ]);
      // a file answer without a time is not a valid answer
      expect(new RemotePathsReader('mtime', 1).push('{"nv":"r","i":0,"r":"file"}')).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('the files-from run of a pull excludes the left-out remote spellings: exact, anchored, wildcards escaped', () => {
    const rsync: RsyncInfo = { path: '/usr/bin/rsync', flavor: 'openrsync', version: '2.6.9', protocol: 29 };
    const args = buildFilesFromArgs({
      rsync,
      remoteShell: 'ssh',
      source: 'u@h:/r/',
      dest: '/l/',
      listFile: '/t/l',
      exclude: [`${FORMS}/report.pdf`, `${FORMS}/[draft]*?.pdf`, `${FORMS}/back\\slash.pdf`, `${FORMS}/back\\[1].pdf`],
    });
    expect(args.filter((a) => a.startsWith('--exclude='))).toEqual([
      `--exclude=/${FORMS}/report.pdf`,
      `--exclude=/${FORMS}/\\[draft]\\*\\?.pdf`,
      // no wildcard: rsync compares literally, the backslash stays as is
      `--exclude=/${FORMS}/back\\slash.pdf`,
      // with a wildcard, a backslash escapes: a literal one is doubled
      `--exclude=/${FORMS}/back\\\\\\[1].pdf`,
    ]);
    expect(args.indexOf('--exclude=/' + FORMS + '/report.pdf')).toBeLessThan(args.indexOf('-e'));
  });
});
