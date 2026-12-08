import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile, lstat, readlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildFilterRules } from '../src/index.js';
import type { FilterRule } from '../src/index.js';
import { applyDiff, countChanges, diffTrees, LocalTreeFs, tempNameFor, walkTree } from '../src/transports/shared/tree.js';
import type { Manifest, TreeEntry, TreeFs } from '../src/transports/shared/tree.js';

const f = (size: number, mtime: number, mode = 0o644): TreeEntry => ({ kind: 'file', size, mtime, mode });
const d = (): TreeEntry => ({ kind: 'dir', size: 0, mtime: 1, mode: 0o755 });
const l = (target: string): TreeEntry => ({ kind: 'symlink', size: 0, mtime: 1, mode: 0o777, target });
const m = (o: Record<string, TreeEntry>): Manifest => new Map(Object.entries(o));

describe('tempNameFor', () => {
  it('hidden, next to the target, and no extension of the target survives (never executable)', () => {
    for (const rel of ['index.php', 'wp-admin/x.PHP', 'a/b/shell.php5.phtml', 'img.png']) {
      const t = tempNameFor(rel);
      expect(path.posix.dirname(t)).toBe(path.posix.dirname(rel));
      expect(path.posix.basename(t)).toMatch(/^\.[^.]+\.navette-[0-9a-f]{8}\.tmp$/);
      expect(t.toLowerCase()).not.toMatch(/\.(php|phtml|php5)/);
    }
    expect(tempNameFor('wp-admin/x.php')).toMatch(/^wp-admin\/\.x_php\.navette-[0-9a-f]{8}\.tmp$/);
  });
});

describe('diffTrees (rsync quick check)', () => {
  it('adds, updates on size or mtime, deletes only with delete', () => {
    const src = m({ a: f(1, 10), b: f(2, 10), c: f(3, 10), same: f(4, 10), dir: d(), 'dir/x': f(5, 10), link: l('a') });
    const dst = m({ b: f(9, 10), c: f(3, 11), same: f(4, 10), gone: f(1, 1), olddir: d(), 'olddir/y': f(1, 1), link: l('b') });
    const keep = diffTrees(src, dst, { delete: false });
    expect(keep.changes).toEqual([
      { path: 'a', action: 'add', kind: 'file', bytes: 1 },
      { path: 'b', action: 'update', kind: 'file', bytes: 2 },
      { path: 'c', action: 'update', kind: 'file', bytes: 3 },
      { path: 'dir/', action: 'add', kind: 'dir', bytes: 0 },
      { path: 'dir/x', action: 'add', kind: 'file', bytes: 5 },
      { path: 'link', action: 'update', kind: 'symlink', bytes: 0 },
    ]);
    expect(countChanges(keep.changes)).toEqual({ counts: { add: 2, update: 3, delete: 0, dirsAdded: 1, dirsDeleted: 0 }, bytes: 11 });

    const del = diffTrees(src, dst, { delete: true });
    expect(del.deletes).toEqual([
      { path: 'olddir/y', kind: 'file' },
      { path: 'gone', kind: 'file' },
      { path: 'olddir', kind: 'dir' },
    ]);
    expect(del.changes.filter((c) => c.action === 'delete').map((c) => c.path)).toEqual(['olddir/y', 'gone', 'olddir/']);
  });

  it('replaces entries of another type (dir in the way only when empty or deleting)', () => {
    const src = m({ x: f(1, 1), y: d(), z: f(1, 1) });
    const dst = m({ x: d(), 'x/inner': f(1, 1), y: f(1, 1), z: d() });
    const keep = diffTrees(src, dst, { delete: false });
    expect(keep.warnings).toEqual([expect.stringMatching(/Skipped x: a directory/)]);
    expect(keep.makeWay).toEqual([
      { path: 'y', kind: 'file' },
      { path: 'z', kind: 'dir' },
    ]);
    const del = diffTrees(src, dst, { delete: true });
    expect(del.makeWay).toEqual([
      { path: 'x/inner', kind: 'file' },
      { path: 'x', kind: 'dir' },
      { path: 'y', kind: 'file' },
      { path: 'z', kind: 'dir' },
    ]);
    expect(del.deletes).toEqual([]); // nothing deleted twice
    expect(del.files.map((x) => x.path)).toEqual(['x', 'z']);
    expect(del.mkdirs).toEqual(['y']);
  });
});

describe('walk + diff + apply (local → local)', () => {
  let base: string;
  let src: string;
  let dst: string;
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'navette-tree-'));
    src = path.join(base, 'src');
    dst = path.join(base, 'dst');
    await mkdir(src);
    await mkdir(dst);
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const put = async (root: string, rel: string, content: string, mtime = 1_700_000_000): Promise<void> => {
    const p = path.join(root, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
    await utimes(p, mtime, mtime);
  };
  const plan = async (filters: FilterRule[], del: boolean) => {
    const [a, b] = await Promise.all([walkTree(new LocalTreeFs(src), filters), walkTree(new LocalTreeFs(dst), filters)]);
    return { diff: diffTrees(a.manifest, b.manifest, { delete: del }), srcManifest: a.manifest };
  };
  const tempFiles = async (root: string): Promise<string[]> =>
    (await readdir(root, { recursive: true })).filter((n) => String(n).includes('.navette-'));

  it('transfers changed files with their mtime and mode, honours ignore rules, then plans nothing', async () => {
    await put(src, 'wp-content/themes/t/style.css', 'v2', 1_700_000_100); // same size, newer mtime
    await put(src, 'wp-content/themes/t/new.php', '<?php');
    await chmod(path.join(src, 'wp-content/themes/t/new.php'), 0o640);
    await put(src, 'wp-content/uploads/a.jpg', 'img');
    await put(src, 'wp-content/debug.log', 'log');
    await put(src, 'wp-config.php', 'local config');
    await symlink('themes/t', path.join(src, 'wp-content/current'));
    await put(dst, 'wp-content/themes/t/style.css', 'v1');
    await put(dst, 'wp-content/uploads/a.jpg', 'img'); // same size + mtime: untouched
    await put(dst, 'wp-content/old.txt', 'old');
    await put(dst, 'wp-content/keep.log', 'protected by the ignore rule');
    await put(dst, 'wp-config.php', 'remote config');

    const filters = buildFilterRules({ direction: 'push', ignoreFiles: [{ name: '.navette-ignore', text: '*.log\n' }], paths: [] });
    const { diff, srcManifest } = await plan(filters, true);
    expect(diff.changes.map((c) => `${c.action} ${c.path}`).sort()).toEqual(
      ['add wp-content/current', 'add wp-content/themes/t/new.php', 'delete wp-content/old.txt', 'update wp-content/themes/t/style.css'].sort(),
    );
    const res = await applyDiff(diff, srcManifest, new LocalTreeFs(src), new LocalTreeFs(dst), { signal: new AbortController().signal });
    expect(res.counts).toEqual({ add: 2, update: 1, delete: 1, dirsAdded: 0, dirsDeleted: 0 });
    expect(res.bytes).toBe(2 + 5);
    expect(await readFile(path.join(dst, 'wp-content/themes/t/style.css'), 'utf8')).toBe('v2');
    expect((await stat(path.join(dst, 'wp-content/themes/t/style.css'))).mtimeMs).toBe(1_700_000_100_000);
    expect((await stat(path.join(dst, 'wp-content/themes/t/new.php'))).mode & 0o777).toBe(0o640);
    expect(await readlink(path.join(dst, 'wp-content/current'))).toBe('themes/t');
    expect(await readFile(path.join(dst, 'wp-content/keep.log'), 'utf8')).toBe('protected by the ignore rule');
    expect(await readFile(path.join(dst, 'wp-config.php'), 'utf8')).toBe('remote config');
    await expect(lstat(path.join(dst, 'wp-content/old.txt'))).rejects.toThrow();
    expect(await tempFiles(dst)).toEqual([]);

    const again = await plan(filters, true);
    expect(again.diff.changes).toEqual([]);
  });

  it('path selection limits both the transfer and the deletions', async () => {
    await put(src, 'wp-content/themes/t/a.css', 'a');
    await put(src, 'index.php', 'new index');
    await put(dst, 'wp-content/themes/t/extra.css', 'x');
    await put(dst, 'wp-content/plugins/p/p.php', 'p');
    await put(dst, 'index.php', 'old index');
    const filters = buildFilterRules({ direction: 'push', ignoreFiles: [], paths: ['wp-content/themes/t'] });
    const { diff } = await plan(filters, true);
    expect(diff.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['add wp-content/themes/t/a.css', 'delete wp-content/themes/t/extra.css']);
  });

  it('a dry run (walk + diff) changes nothing', async () => {
    await put(src, 'a.txt', 'a');
    await put(dst, 'b.txt', 'b');
    const before = JSON.stringify([await readdir(src, { recursive: true }), await readdir(dst, { recursive: true })]);
    const { diff } = await plan([], true);
    expect(diff.changes.length).toBe(2);
    expect(JSON.stringify([await readdir(src, { recursive: true }), await readdir(dst, { recursive: true })])).toBe(before);
  });

  it('cancelling mid-file leaves no temp file and no partial target', async () => {
    await put(src, 'big.bin', 'x'.repeat(1024));
    await put(src, 'small.txt', 's');
    const ctrl = new AbortController();
    const local = new LocalTreeFs(src);
    // A source that aborts the job after the first chunk of big.bin.
    const slow: TreeFs = Object.assign(Object.create(local) as TreeFs, {
      async *read(rel: string, signal: AbortSignal): AsyncIterable<Buffer> {
        if (rel !== 'big.bin') {
          yield* local.read(rel, signal);
          return;
        }
        yield Buffer.alloc(100, 1);
        ctrl.abort(new Error('Cancelled'));
        await new Promise((r) => setTimeout(r, 20));
        yield Buffer.alloc(100, 2);
      },
    });
    const { diff, srcManifest } = await plan([], false);
    await expect(applyDiff(diff, srcManifest, slow, new LocalTreeFs(dst), { signal: ctrl.signal, concurrency: 1 })).rejects.toThrow(/Cancelled/);
    expect(await tempFiles(dst)).toEqual([]);
    await expect(lstat(path.join(dst, 'big.bin'))).rejects.toThrow();
  });

  it('a source file that vanishes is a warning, not a failure', async () => {
    await put(src, 'a.txt', 'a');
    await put(src, 'b.txt', 'b');
    const { diff, srcManifest } = await plan([], false);
    await rm(path.join(src, 'a.txt'));
    const res = await applyDiff(diff, srcManifest, new LocalTreeFs(src), new LocalTreeFs(dst), { signal: new AbortController().signal });
    expect(res.warnings).toEqual([expect.stringMatching(/a\.txt vanished/)]);
    expect(res.counts.add).toBe(1);
    expect(await tempFiles(dst)).toEqual([]);
  });

  it('refuses unsafe relative paths from a listing', () => {
    const t = new LocalTreeFs(dst);
    expect(() => t.abs('../etc/passwd')).toThrow(/Unsafe/);
    expect(() => t.abs('/abs')).toThrow(/Unsafe/);
  });
});
