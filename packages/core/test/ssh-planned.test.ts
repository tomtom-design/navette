/*
 * T69 review: the pure parts of the SSH apply of a previewed plan (planned.ts, rsync.ts).
 * - (6) apply order: writes first, plain deletions last; only deletions a kind change needs run early;
 * - (7) rsync stderr: a listed source file that vanished (openrsync exit 23, GNU 23/24) vs any other error;
 * - (8) the remote helper's NDJSON answers, read line by line, and batches that keep earlier answers;
 * - (9) push name rules: a plan touching remote names the local disk would merge refuses;
 * - T136: the helper's `mode` op (folder permission bits) for a remote restore.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NavetteError } from '../src/index.js';
import type { PlannedFileChanges } from '../src/index.js';
import { nameFold } from '../src/transports/shared/local-names.js';
import { syncStepTimeoutError } from '../src/transports/shared/step-timeout.js';
import type { Manifest } from '../src/transports/shared/tree.js';
import { assertPushNameRules, planApply, RemotePathsReader, remotePathsPhp, runPathBatches } from '../src/transports/ssh/planned.js';
import type { PathState, PlannedStates } from '../src/transports/ssh/planned.js';
import { buildFilesFromArgs, rsyncStderrProblems } from '../src/transports/ssh/rsync.js';
import type { RsyncInfo } from '../src/transports/ssh/rsync.js';

const PHP = ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => existsSync(p));

const allowed = (a: { add?: string[]; update?: string[]; delete?: string[] }): PlannedFileChanges => ({
  add: new Set(a.add ?? []),
  update: new Set(a.update ?? []),
  delete: new Set(a.delete ?? []),
});
const states = (source: Record<string, PathState>, dest: Record<string, PathState>): PlannedStates => ({
  source: (p) => source[p] ?? 'none',
  dest: (p) => dest[p] ?? 'none',
});

describe('(6) apply order: writes, then plain deletions; kind changes delete only what they replace', () => {
  it('a plain plan: every write in the first phase, every deletion last', () => {
    const plan = planApply(
      allowed({ add: ['a.txt'], update: ['b.txt'], delete: ['d.txt', 'old/', 'old/x.txt'] }),
      states({ 'a.txt': 'file', 'b.txt': 'file' }, { 'b.txt': 'file', 'd.txt': 'file', 'old/': 'dir', 'old/x.txt': 'file' }),
    );
    expect(plan.writes).toEqual({ adds: ['a.txt'], updates: ['b.txt'] });
    expect(plan.kindChange).toEqual({ deletes: [], adds: [], updates: [] });
    expect(plan.deletes).toEqual(['old/x.txt', 'd.txt', 'old/']);
    expect(plan.skipped).toEqual([]);
  });

  it('a file becoming a folder: only that file is deleted early, right before the folder is written', () => {
    const plan = planApply(
      allowed({ add: ['x/', 'x/a.txt', 'n.txt'], delete: ['x', 'old.txt'] }),
      states({ 'x/': 'dir', 'x/a.txt': 'file', 'x': 'dir', 'n.txt': 'file' }, { 'x/': 'file', 'x/a.txt': 'unsafe', 'x': 'file', 'old.txt': 'file' }),
    );
    expect(plan.writes).toEqual({ adds: ['n.txt'], updates: [] });
    expect(plan.kindChange).toEqual({ deletes: ['x'], adds: ['x/', 'x/a.txt'], updates: [] });
    expect(plan.deletes).toEqual(['old.txt']);
    expect(plan.skipped).toEqual([]);
  });

  it('a folder becoming a file or a symlink: its planned contents and itself go first (deepest first)', () => {
    const plan = planApply(
      allowed({ add: ['z', 'l'], delete: ['z/q.txt', 'z/', 'l/', 'gone.txt'] }),
      states({ 'z': 'file', 'z/': 'file', 'z/q.txt': 'unsafe', 'l': 'symlink', 'l/': 'symlink' }, { 'z': 'dir', 'z/': 'dir', 'z/q.txt': 'file', 'l': 'dir', 'l/': 'dir', 'gone.txt': 'file' }),
    );
    expect(plan.writes).toEqual({ adds: [], updates: [] });
    expect(plan.kindChange).toEqual({ deletes: ['z/q.txt', 'l/', 'z/'], adds: ['l', 'z'], updates: [] });
    expect(plan.deletes).toEqual(['gone.txt']);
  });

  it('a deletion the source has again with the same kind is still skipped (changed), never treated as a kind change', () => {
    const plan = planApply(allowed({ delete: ['f.txt'] }), states({ 'f.txt': 'file' }, { 'f.txt': 'file' }));
    expect(plan.deletes).toEqual([]);
    expect(plan.skipped).toEqual([{ path: 'f.txt', action: 'delete', kind: 'file', reason: 'changed' }]);
  });
});

describe('(7) rsync stderr: vanished listed source files', () => {
  const listed = ['gone.txt', 'sub/gone 2.txt', 'c.txt', 'v.txt'];

  it('openrsync (exit 23): listing and transfer wordings, reproduced with /usr/bin/rsync on 2026-12-09; its warnings are no errors', () => {
    const lines = [
      'rsync(33964): error: gone.txt: stat: No such file or directory',
      'rsync(82384): error: v.txt: open (2) in /private/tmp/x y/src: No such file or directory',
      'rsync(82384): error: sub/gone 2.txt: stat: No such file or directory',
      // openrsync as the (server) sender then drops the rest of its list:
      'rsync(78527): warning: receiver has empty file list: exiting',
      'rsync(78593): warning: sender has empty file list: exiting',
    ];
    expect(rsyncStderrProblems(lines, listed)).toEqual({ vanished: ['gone.txt', 'v.txt', 'sub/gone 2.txt'], errors: [] });
  });

  it('GNU rsync 3.x: link_stat (exit 23) and "file has vanished" (exit 24), absolute paths, summaries ignored', () => {
    const lines = [
      'rsync: [sender] link_stat "/var/www/html/gone.txt" failed: No such file or directory (2)',
      'file has vanished: "/var/www/html/sub/gone 2.txt"',
      'rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1394) [sender=3.5.0]',
      'rsync warning: some files vanished before they could be transferred (code 24) at main.c(1394) [sender=3.5.0]',
      'Warning: Permanently added the host key (ssh chatter, not rsync)',
    ];
    expect(rsyncStderrProblems(lines, listed)).toEqual({ vanished: ['gone.txt', 'sub/gone 2.txt'], errors: [] });
  });

  it('any other rsync error is an error (a missing file that was not listed too)', () => {
    const lines = [
      'rsync(1): error: c.txt: open (13) in /src: Permission denied',
      'rsync: [generator] failed to set times on "/r/a": Operation not permitted (1)',
      'rsync(2): error: other.txt: stat: No such file or directory',
    ];
    expect(rsyncStderrProblems(lines, listed)).toEqual({ vanished: [], errors: lines });
  });

  it('--files-from runs list unchanged entries too (-ii): an update rsync did not transfer is visible', () => {
    const rsync: RsyncInfo = { path: '/usr/bin/rsync', flavor: 'openrsync', version: '2.6.9', protocol: 29 };
    expect(buildFilesFromArgs({ rsync, remoteShell: 'ssh', source: '/l/', dest: 'u@h:/r/', listFile: '/t/l', itemizeUnchanged: true }).slice(0, 5)).toEqual([
      '-lptz',
      '--from0',
      '--files-from=/t/l',
      '--out-format=%i|%l|%n',
      '-ii',
    ]);
  });
});

describe('(8) remote file helper: NDJSON answers, root check, batches', () => {
  it('reads answers line by line: a helper that died midway still gives what it already did', () => {
    const r = new RemotePathsReader('delete', 4);
    const got = ['', 'PHP Notice: noise', '{"nv":"r","i":0,"r":"deleted"}', '{"nv":"r","i":1,"r":"none"}', '{"nv":"r","i":2,"r":"bogus"}'].map((l) => r.push(l));
    expect(got.filter(Boolean)).toEqual([
      { i: 0, r: 'deleted' },
      { i: 1, r: 'none' },
    ]);
    expect(r.complete).toBe(false);
    expect(r.missing()).toEqual([2, 3]);
  });

  it('a complete answer ends with the end line; a refusal (wrong directory) is reported, with nothing done', () => {
    const r = new RemotePathsReader('stat', 1);
    r.push('{"nv":"r","i":0,"r":"file"}');
    expect(r.complete).toBe(false);
    r.push('{"nv":"end","n":1}');
    expect(r.complete).toBe(true);
    const refused = new RemotePathsReader('delete', 2);
    refused.push('{"nv":"error","reason":"root","cwd":"/home/deploy","root":"/srv/www/acme"}');
    expect(refused.refusal).toEqual({ reason: 'root', cwd: '/home/deploy', root: '/srv/www/acme' });
  });

  it('T136: mode answers carry the permission bits of a folder; a folder answer without valid bits is not an answer', () => {
    const r = new RemotePathsReader('mode', 3);
    expect(r.push('{"nv":"r","i":0,"r":"dir","p":448}')).toEqual({ i: 0, r: 'dir', p: 0o700 });
    expect(r.push('{"nv":"r","i":1,"r":"file"}')).toEqual({ i: 1, r: 'file' });
    expect(r.push('{"nv":"r","i":2,"r":"dir"}')).toBeUndefined();
    expect(r.push('{"nv":"r","i":2,"r":"dir","p":70000}')).toBeUndefined();
    expect(r.push('{"nv":"r","i":2,"r":"dir","p":1.5}')).toBeUndefined();
  });

  it.skipIf(!PHP)("T136: the paths helper's mode op answers a folder's permission bits (lstat), the state of anything else", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-mode-')));
    try {
      await mkdir(path.join(root, 'theme/private'), { recursive: true });
      await writeFile(path.join(root, 'theme/style.css'), 's');
      await chmod(path.join(root, 'theme/private'), 0o700);
      await chmod(path.join(root, 'theme'), 0o750);
      const paths = ['theme', 'theme/private', 'theme/style.css', 'theme/gone', '../outside'];
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(PHP!, [], { cwd: root }, (err, out) => (err ? reject(new Error(err.message)) : resolve(out)));
        child.stdin!.end(remotePathsPhp('mode', root, paths));
      });
      const reader = new RemotePathsReader('mode', paths.length);
      const answers = stdout.split('\n').flatMap((l) => {
        const a = reader.push(l);
        return a ? [a] : [];
      });
      expect(reader.complete).toBe(true);
      expect(answers).toEqual([
        { i: 0, r: 'dir', p: 0o750 },
        { i: 1, r: 'dir', p: 0o700 },
        { i: 2, r: 'file' },
        { i: 3, r: 'none' },
        { i: 4, r: 'unsafe' },
      ]);
    } finally {
      await chmod(path.join(root, 'theme'), 0o755).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('list answers carry the names of a folder (folders end with /)', () => {
    const r = new RemotePathsReader('list', 2);
    expect(r.push('{"nv":"r","i":0,"r":"dir","n":["Logo.png","logo.png","img/"]}')).toEqual({ i: 0, r: 'dir', n: ['Logo.png', 'logo.png', 'img/'] });
    expect(r.push('{"nv":"r","i":1,"r":"none"}')).toEqual({ i: 1, r: 'none' });
  });

  it('the payload carries the expected root and the paths as base64 JSON data, never as PHP code', () => {
    const root = "/srv/www/it's here";
    const php = remotePathsPhp('delete', root, ["a'b.txt", 'c$d.txt']);
    expect(php).toContain('realpath(getcwd())');
    expect(php).not.toContain("it's here");
    expect(php).not.toContain("a'b.txt");
    const data = /base64_decode\('([A-Za-z0-9+/=]+)'\)/.exec(php)![1]!;
    expect(JSON.parse(Buffer.from(data, 'base64').toString('utf8'))).toEqual({ op: 'delete', root, paths: ["a'b.txt", 'c$d.txt'] });
  });

  it('batches: a failing batch keeps the earlier answers and lists the paths in an unknown state and those never tried', async () => {
    const answered: string[] = [];
    const err = await runPathBatches<string>({
      paths: ['p0', 'p1', 'p2', 'p3', 'p4'],
      size: 2,
      what: 'Could not delete files on deploy@fake.test',
      run: (chunk, answer) => {
        if (chunk[0] === 'p2') {
          answer(0, 'deleted');
          return Promise.reject(new Error('the helper died'));
        }
        chunk.forEach((_, j) => answer(j, 'deleted'));
        return Promise.resolve();
      },
      onAnswer: (p) => answered.push(p),
    }).catch((e: unknown) => e);
    expect(answered).toEqual(['p0', 'p1', 'p2']);
    expect(err).toMatchObject({ code: 'REMOTE_HELPER_FAILED', details: { done: 3, unknown: ['p3'], notTried: ['p4'] } });
    expect((err as Error).message).toMatch(/the helper died/);
  });

  it('batches: a call that times out stays SYNC_STEP_TIMEOUT (its step) and keeps the report: done, unknown state, not tried (T111 review)', async () => {
    const timeout = syncStepTimeoutError('remote-delete', 120_000, 'deploy@fake.test:/srv/site');
    const answered: string[] = [];
    const err = await runPathBatches<string>({
      paths: ['p0', 'p1', 'p2', 'p3', 'p4'],
      size: 2,
      what: 'Could not delete files on deploy@fake.test',
      signal: new AbortController().signal,
      run: (chunk, answer) => {
        if (chunk[0] === 'p2') {
          answer(0, 'deleted');
          return Promise.reject(timeout);
        }
        chunk.forEach((_, j) => answer(j, 'deleted'));
        return Promise.resolve();
      },
      onAnswer: (p) => answered.push(p),
    }).then(
      () => {
        throw new Error('expected a failure');
      },
      (e: unknown) => e as Error,
    );
    expect(answered).toEqual(['p0', 'p1', 'p2']);
    expect(err).toMatchObject({
      code: 'SYNC_STEP_TIMEOUT',
      details: { step: 'remote-delete', seconds: 120, endpoint: 'deploy@fake.test:/srv/site', done: 3, unknown: ['p3'], notTried: ['p4'] },
    });
    expect(err.message).toBe(`${timeout.message}. 3 path(s) done before it stopped; unknown state: p3; 1 path(s) not tried`);
    expect(err.cause).toBe(timeout);
  });

  it('batches: a cancel is rethrown as is (no report: the job ends as cancelled)', async () => {
    const ac = new AbortController();
    const cancel = new NavetteError('CANCELLED', 'Cancelled');
    const err = await runPathBatches<string>({
      paths: ['p0', 'p1', 'p2'],
      size: 2,
      what: 'Could not delete files on deploy@fake.test',
      signal: ac.signal,
      run: (chunk, answer) => {
        answer(0, 'deleted');
        ac.abort(cancel);
        return Promise.reject(cancel);
      },
      onAnswer: () => undefined,
    }).catch((e: unknown) => e);
    expect(err).toBe(cancel);
  });
});

describe('(9) push name rules on an insensitive local disk', () => {
  const fold = nameFold({ caseInsensitive: true, normalizationInsensitive: true })!;
  const remote: Manifest = new Map(
    ['Logo.png', 'logo.png', 'other.txt', 'img/', 'Img/', 'img/a.png', 'Img/b.png', 'css/', 'css/site.css'].map((p) => [
      p.replace(/\/$/, ''),
      { kind: p.endsWith('/') ? ('dir' as const) : ('file' as const), size: 0, mtime: 0, mode: 0 },
    ]),
  );
  const change = (action: 'add' | 'update' | 'delete', path: string): { path: string; action: typeof action; kind: 'file'; bytes: number } => ({ path, action, kind: 'file', bytes: 0 });

  it('a plan touching a remote pair the local disk stores as one file refuses (SYNC_NAME_COLLISION)', () => {
    for (const c of [change('update', 'logo.png'), change('delete', 'Logo.png'), change('add', 'LOGO.png'), change('add', 'img/new.png')]) {
      expect(() => assertPushNameRules([c], remote, fold, 'deploy@fake.test:/r'), `${c.action} ${c.path}`).toThrow(
        expect.objectContaining({ code: 'SYNC_NAME_COLLISION' }),
      );
    }
    // T122 (contract sync-name-collisions): structured groups and folders too; a push is never resolvable.
    expect(() => assertPushNameRules([change('update', 'logo.png'), change('add', 'img/x.png')], remote, fold, 'r')).toThrow(
      expect.objectContaining({
        details: {
          paths: [
            ['Img', 'img'],
            ['Logo.png', 'logo.png'],
          ],
          groups: [
            { paths: ['Img', 'img'], kind: 'folders' },
            { paths: ['Logo.png', 'logo.png'], kind: 'files' },
          ],
          folders: [],
          resolvable: false,
        },
      }),
    );
  });

  it('a plan that does not touch the pair goes ahead', () => {
    expect(() => assertPushNameRules([change('update', 'other.txt'), change('add', 'css/new.css'), change('add', 'logo.png.bak')], remote, fold, 'r')).not.toThrow();
  });
});
