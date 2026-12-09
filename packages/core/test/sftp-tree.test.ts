import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile, lstat, readlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildFilterRules } from '../src/index.js';
import type { FilterRule } from '../src/index.js';
import { applyDiff, countChanges, diffTrees, LocalTreeFs, restrictDiff, tempNameFor, walkTree } from '../src/transports/shared/tree.js';
import { detectLocalNameRules, localNameRules, nameCollisions, nameFold } from '../src/transports/shared/local-names.js';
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

describe('local name rules (case / Unicode normalization)', () => {
  const fold = (s: string): string => s.normalize('NFC').toLowerCase().normalize('NFC');

  it('diffTrees with a folding key: one local file per folded name (update in place, never add + delete)', () => {
    const src = m({ 'Logo.png': f(5, 10), Images: d(), 'Images/a.png': f(1, 10), 'Images/new': d(), 'Images/new/x.png': f(2, 10), 'cafe\u0301': f(3, 10) });
    const dst = m({ 'logo.png': f(4, 10), images: d(), 'images/a.png': f(1, 10), 'images/old.png': f(1, 1), 'caf\u00e9': f(3, 10) });
    const diff = diffTrees(src, dst, { delete: true, fold });
    expect(diff.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['add images/new/', 'add images/new/x.png', 'update logo.png', 'delete images/old.png']);
    expect(diff.files).toEqual([
      { path: 'images/new/x.png', action: 'add' },
      { path: 'logo.png', action: 'update' },
    ]);
    // where each destination path reads from on the source side
    expect(diff.sourceOf.get('logo.png')).toBe('Logo.png');
    expect(diff.sourceOf.get('images/new/x.png')).toBe('Images/new/x.png');
    // exact comparison without a key
    expect(diffTrees(src, dst, { delete: true }).changes.some((c) => c.path === 'Logo.png' && c.action === 'add')).toBe(true);
  });

  it('nameCollisions lists the names that fold to one local name', () => {
    const man = m({ 'Logo.png': f(1, 1), 'logo.png': f(1, 1), 'LOGO.PNG': f(1, 1), x: d(), 'x/cafe\u0301': f(1, 1), 'x/caf\u00e9': f(1, 1), ok: f(1, 1) });
    expect(nameCollisions(man, fold)).toEqual([
      ['LOGO.PNG', 'Logo.png', 'logo.png'],
      ['x/cafe\u0301', 'x/caf\u00e9'],
    ]);
    expect(nameCollisions(m({ a: f(1, 1), b: f(1, 1) }), fold)).toEqual([]);
  });

  /** The rules of the volume holding a scratch dir, by a probe written there by hand. */
  const handProbe = async (): Promise<{ caseInsensitive: boolean; normalizationInsensitive: boolean }> => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'navette-hand-probe-'));
    try {
      await writeFile(path.join(scratch, 'Probe-\u00e9'), '');
      const a = await lstat(path.join(scratch, 'Probe-\u00e9'));
      const same = (name: string) =>
        lstat(path.join(scratch, name)).then(
          (b) => b.ino === a.ino && b.dev === a.dev,
          () => false,
        );
      return { caseInsensitive: await same('pROBE-\u00e9'), normalizationInsensitive: await same('Probe-e\u0301') };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  const listing = async (dir: string): Promise<string[]> => (await readdir(dir)).sort();

  it('detects the rules from existing names, read-only (nothing written in the docroot or next to it), cached by volume', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'navette-names-'));
    const docroot = path.join(parent, 'public');
    try {
      await mkdir(docroot);
      await writeFile(path.join(docroot, 'Index.php'), '');
      await writeFile(path.join(docroot, 'caf\u00e9.txt'), '');
      const before = [await listing(parent), await listing(docroot)];
      // nothing can be written in the docroot or next to it: existing names decide
      await chmod(docroot, 0o555);
      await chmod(parent, 0o555);
      const found = await detectLocalNameRules(docroot);
      expect(found).toEqual({ rules: await handProbe(), source: 'names' });
      expect([await listing(parent), await listing(docroot)]).toEqual(before);
      const rules = await localNameRules(docroot);
      expect(rules).toEqual(found.rules);
      expect(await localNameRules(docroot)).toBe(rules);
      expect([await listing(parent), await listing(docroot)]).toEqual(before);
    } finally {
      await chmod(parent, 0o755);
      await chmod(docroot, 0o755);
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('no usable name: a probe file next to the docroot (removed), never in it; the macOS default when that fails', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'navette-names-'));
    const docroot = path.join(parent, '1234');
    try {
      await mkdir(docroot);
      await writeFile(path.join(docroot, '1.txt'), '');
      expect(await detectLocalNameRules(docroot)).toEqual({ rules: await handProbe(), source: 'probe' });
      expect(await listing(parent)).toEqual(['1234']);
      expect(await listing(docroot)).toEqual(['1.txt']);
      // the parent cannot be written either: insensitive (macOS default), and the docroot is left alone
      await chmod(parent, 0o555);
      expect(await detectLocalNameRules(docroot)).toEqual({ rules: { caseInsensitive: true, normalizationInsensitive: true }, source: 'default' });
      expect(await listing(docroot)).toEqual(['1.txt']);
    } finally {
      await chmod(parent, 0o755);
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('a name that decides the case only: the probe next to the docroot decides the normalization', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'navette-names-'));
    const docroot = path.join(parent, 'Public');
    try {
      await mkdir(docroot);
      const expected = await handProbe();
      expect(await detectLocalNameRules(docroot)).toEqual({ rules: expected, source: 'probe' });
      expect(await listing(parent)).toEqual(['Public']);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('folding keys', () => {
    expect(nameFold({ caseInsensitive: false, normalizationInsensitive: false })).toBeUndefined();
    expect(nameFold({ caseInsensitive: true, normalizationInsensitive: true })!('Cafe\u0301/LOGO.png')).toBe('caf\u00e9/logo.png');
    expect(nameFold({ caseInsensitive: false, normalizationInsensitive: true })!('Cafe\u0301')).toBe('Caf\u00e9');
    expect(nameFold({ caseInsensitive: true, normalizationInsensitive: false })!('Cafe\u0301')).toBe('cafe\u0301');
  });
});

describe('restrictDiff (apply only the previewed plan)', () => {
  const allowed = (o: { add?: string[]; update?: string[]; delete?: string[] }) => ({
    add: new Set(o.add ?? []),
    update: new Set(o.update ?? []),
    delete: new Set(o.delete ?? []),
  });

  it('keeps planned changes, skips the rest with a reason', () => {
    const src = m({ a: f(1, 1), b: f(2, 2), c: f(3, 3), n: d(), 'n/x': f(1, 1) });
    const dst = m({ b: f(1, 1), c: f(1, 1), gone: f(1, 1), keep: f(1, 1) });
    const diff = diffTrees(src, dst, { delete: true });
    const r = restrictDiff(diff, allowed({ add: ['b', 'n/x'], update: ['c'], delete: ['gone'] }));
    expect(r.diff.files).toEqual([
      { path: 'c', action: 'update' },
      { path: 'n/x', action: 'add' },
    ]);
    expect(r.diff.mkdirs).toEqual(['n']); // parent of a planned add
    expect(r.diff.deletes).toEqual([{ path: 'gone', kind: 'file' }]);
    expect(r.skipped).toEqual([
      { path: 'a', action: 'add', kind: 'file', reason: 'unplanned' },
      { path: 'b', action: 'update', kind: 'file', reason: 'exists' },
      { path: 'keep', action: 'delete', kind: 'file', reason: 'unplanned' },
    ]);
  });

  it('a replacement whose removal is not planned leaves the destination entry alone', () => {
    const diff = diffTrees(m({ x: f(1, 1) }), m({ x: d(), 'x/in': f(1, 1) }), { delete: true });
    const r = restrictDiff(diff, allowed({ add: ['x'] }));
    expect(r.diff.makeWay).toEqual([]);
    expect(r.diff.files).toEqual([]);
    expect(r.skipped.map((s) => `${s.action} ${s.path} ${s.reason}`)).toEqual(['delete x/in unplanned', 'delete x/ unplanned', 'add x exists']);
    const ok = restrictDiff(diff, allowed({ add: ['x'], delete: ['x/in', 'x/'] }));
    expect(ok.skipped).toEqual([]);
    expect(ok.diff.makeWay.length).toBe(2);
  });
});

describe('emptySourceDirs', () => {
  it('names the source directories listed empty whose destination files a delete removes', () => {
    const src = m({ 'wp-content': d(), 'wp-content/uploads': d(), 'wp-content/i.php': f(1, 1), empty: d() });
    const dst = m({
      'wp-content': d(),
      'wp-content/i.php': f(1, 1),
      'wp-content/uploads': d(),
      'wp-content/uploads/a.jpg': f(1, 1),
      'wp-content/uploads/2024': d(),
      'wp-content/uploads/2024/b.jpg': f(1, 1),
      empty: d(),
    });
    expect(diffTrees(src, dst, { delete: true }).emptySourceDirs).toEqual([{ path: 'wp-content/uploads/', deletes: 2 }]);
    expect(diffTrees(src, dst, { delete: false }).emptySourceDirs).toEqual([]);
    expect(diffTrees(m({}), m({ a: f(1, 1), b: f(1, 1) }), { delete: true }).emptySourceDirs).toEqual([{ path: '', deletes: 2 }]);
  });
});
