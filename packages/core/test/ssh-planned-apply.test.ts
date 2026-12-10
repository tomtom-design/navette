/*
 * T69: the SSH apply makes exactly the previewed plan. `transferFiles` with `allowed` re-checks every
 * planned path on both sides, deletes from the explicit list (never `rsync --delete`), and writes through
 * `rsync --files-from`; anything that changed since the preview is skipped and reported. The push backup
 * aborts with SYNC_BACKUP_FAILED when a file cannot be copied. Pulls onto a case-insensitive APFS directory
 * get T62's name rules.
 *
 * Runs end to end through the local fake WP Engine gateway (helpers/wpe-gateway.ts as `ssh`, real rsync on
 * both sides: openrsync on macOS) with a stub `wp` that runs the remote file helper with the local php.
 * Review follow-ups: writes before plain deletions (a fake rsync failure), unchanged / vanished writes
 * reported, the helper's root check and streamed answers (controls: WP_MODE, RSYNC_HOOK, RSYNC_FAIL).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentSchema, readSyncHistory, shQuote, SiteSchema, SshTransport, SyncSession } from '../src/index.js';
import type { Environment, FileChange, FileTransferResult, FileTransferSpec, JobContext, PlannedFileChanges, RemoteSiteInfo, Site } from '../src/index.js';
import { detectLocalNameRules, nameFold } from '../src/transports/shared/local-names.js';
import { foldPullChanges } from '../src/transports/ssh/planned.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal } from './helpers/fake-sync.js';

const run = promisify(execFile);
const RSYNC = ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync'].find((p) => existsSync(p));
const PHP = ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => existsSync(p));
const T0 = 1_700_000_000;
const E_ACUTE = String.fromCharCode(0xe9);

let tmp: string;
let remoteRoot: string;
let localRoot: string;
let sshBin: string;
let wpLog: string;
/** Local rsync wrapper (see fakeGateway): runs RSYNC_HOOK once before a --files-from run, fails one on RSYNC_FAIL. */
let rsyncBin: string;
/** Test controls read by the fake `wp` and the rsync wrapper (removed before each test). */
const control = (name: 'WP_MODE' | 'RSYNC_HOOK' | 'RSYNC_FAIL' | 'RSYNC_FAKE_VANISH'): string => path.join(tmp, name);
const clearControls = async (): Promise<void> => {
  for (const n of ['WP_MODE', 'RSYNC_HOOK', 'RSYNC_FAIL', 'RSYNC_FAKE_VANISH'] as const) await rm(control(n), { force: true });
};

const sshEnv = (): Environment => EnvironmentSchema.parse({ id: 'env-ssh', name: 'staging', host: { type: 'ssh', host: 'fake.test', user: 'deploy', root: remoteRoot } });

/** SshTransport through the fake gateway; `beforeApply` runs right before a transfer (after the backup). */
class GatewaySsh extends SshTransport {
  beforeApply: (() => Promise<void>) | undefined;
  override probe(): Promise<RemoteSiteInfo> {
    return Promise.resolve({ home: 'https://acme.com', siteUrl: 'https://acme.com', absPath: remoteRoot, root: remoteRoot, tablePrefix: 'wp_', multisite: false });
  }
  override flushCaches(): Promise<string[]> {
    return Promise.resolve([]);
  }
  override async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts?: Parameters<SshTransport['transferFiles']>[2]): Promise<FileTransferResult> {
    await this.beforeApply?.();
    return super.transferFiles(spec, ctx, opts);
  }
}

const transport = (opts: { rsync?: boolean } = {}): GatewaySsh =>
  new GatewaySsh(sshEnv(), { sshPath: sshBin, controlDir: path.join(tmp, 'cm'), tmpDir: path.join(tmp, 'scratch'), home: tmp, ...(opts.rsync ? { rsyncPath: rsyncBin } : {}) });

async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
    await utimes(p, T0, T0);
  }
}
const read = (root: string, rel: string): Promise<string> => readFile(path.join(root, rel), 'utf8');
const exists = (root: string, rel: string): Promise<boolean> => lstat(path.join(root, rel)).then(
  () => true,
  () => false,
);
const allowedOf = (changes: readonly FileChange[]): PlannedFileChanges => ({
  add: new Set(changes.filter((c) => c.action === 'add').map((c) => c.path)),
  update: new Set(changes.filter((c) => c.action === 'update').map((c) => c.path)),
  delete: new Set(changes.filter((c) => c.action === 'delete').map((c) => c.path)),
});
const shown = (changes: readonly FileChange[]): string[] => changes.map((c) => `${c.action} ${c.path}`).sort();

/** The spawning describes' current test promise (see `slowIt` below); awaited before cleanup can race it. */
let pending: Promise<unknown> | undefined;

/**
 * Budget of each `slowIt` test (T116): about a hundred times its usual run (under 1 s), so a machine many
 * times slower than usual cannot time it out; vitest.config.js's 20 s left only about twenty times.
 */
const SLOW_TEST_MS = 90_000;

/**
 * `it`, shadowed inside a describe whose tests spawn real rsync/ssh (the fake gateway) child processes:
 * the whole test's promise is tracked in `pending` so a hook can wait for it even if the test itself
 * timed out (its own timeout: SLOW_TEST_MS), before touching files it may still be writing.
 */
function slowIt(name: string, fn: () => Promise<void>): void {
  it(
    name,
    () => {
      pending = fn();
      return pending;
    },
    SLOW_TEST_MS,
  );
}

describe.skipIf(!RSYNC || !PHP)('SSH apply of a previewed plan (fake gateway, real rsync)', () => {
  const it = slowIt; // every test here spawns rsync/ssh through the fake gateway (see slowIt)
  beforeAll(() => fakeGateway('nvpa-'));
  afterAll(async () => {
    if (pending) await pending.catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  beforeEach(async () => {
    // A previous test that timed out under load may still be running (and writing here): wait for it
    // before these directories are wiped and recreated for the next test.
    if (pending) await pending.catch(() => undefined);
    pending = undefined;
    remoteRoot = path.join(tmp, 'remote', 'site');
    localRoot = path.join(tmp, 'local', 'site');
    for (const d of [path.join(tmp, 'remote'), path.join(tmp, 'local'), path.join(tmp, 'outside')]) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const d of [remoteRoot, localRoot, path.join(tmp, 'outside')]) await mkdir(d, { recursive: true });
    await clearControls();
  });

  it('push with delete: transfers and deletes exactly the plan (names with spaces, accents); a remote file added since is untouched', async () => {
    const added = `new file ${E_ACUTE}.txt`;
    const old = `old file ${E_ACUTE}.txt`;
    await put(localRoot, { 'index.php': 'version two', [added]: 'n', 'wp-content/themes/t/style.css': 'css' });
    await put(remoteRoot, { 'index.php': 'v1', [old]: 'o', 'wp-content/themes/t/style.css': 'css' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual([`add ${added}`, `delete ${old}`, 'update index.php']);
    await put(remoteRoot, { 'wp-content/themes/t/late.txt': 'theirs', 'wp-content/late dir/x.txt': 'x' });

    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    await t.close();
    expect(await read(remoteRoot, 'index.php')).toBe('version two');
    expect(await read(remoteRoot, added)).toBe('n');
    expect(await exists(remoteRoot, old)).toBe(false);
    expect(await read(remoteRoot, 'wp-content/themes/t/late.txt')).toBe('theirs');
    expect(await read(remoteRoot, 'wp-content/late dir/x.txt')).toBe('x');
    expect(res.counts).toMatchObject({ add: 1, update: 1, delete: 1 });
    expect(res.skipped).toEqual([]);
    // The deletion went through the remote helper (paths on stdin), not rsync.
    expect((await readFile(wpLog, 'utf8')).trim().split('\n')).toContain('eval-file - --skip-wordpress');
  });

  it('push: what changed since the preview is skipped and reported; a skipped write withholds the plain deletions too (T87-2)', async () => {
    await put(localRoot, { 'a.txt': 'ours', 'b.txt': 'b two', 'c.txt': 'c two' });
    await put(remoteRoot, { 'b.txt': 'b1', 'c.txt': 'c1', 'd.txt': 'd', 'e.txt': 'e', 'f.txt': 'f' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['add a.txt', 'delete d.txt', 'delete e.txt', 'delete f.txt', 'update b.txt', 'update c.txt']);
    await put(remoteRoot, { 'a.txt': 'theirs' }); // planned add: the server has it now
    await rm(path.join(localRoot, 'b.txt')); // planned update: the source vanished
    await rm(path.join(remoteRoot, 'e.txt')); // planned delete: already gone
    await put(localRoot, { 'f.txt': 'f is back' }); // planned delete: the source has it again

    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    await t.close();
    expect(await read(remoteRoot, 'a.txt')).toBe('theirs');
    expect(await read(remoteRoot, 'b.txt')).toBe('b1');
    expect(await read(remoteRoot, 'c.txt')).toBe('c two');
    // b.txt's update was skipped as gone: d.txt's plain deletion is withheld, not applied.
    expect(await read(remoteRoot, 'd.txt')).toBe('d');
    expect(await read(remoteRoot, 'f.txt')).toBe('f');
    expect(res.skipped?.map((s) => `${s.action} ${s.path} ${s.reason}`).sort()).toEqual([
      'add a.txt exists',
      'delete d.txt blocked',
      'delete e.txt gone',
      'delete f.txt changed',
      'update b.txt gone',
    ]);
    expect(res.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
    expect(res.counts).toMatchObject({ add: 0, update: 1, delete: 0 });
  });

  it('pull with delete: a planned folder that gained a file is kept (with the file); a symlinked folder is never written through', async () => {
    await put(remoteRoot, { 'keep/a.txt': 'a two', 'media/pic.jpg': 'jpg' });
    await put(localRoot, { 'keep/a.txt': 'a1', 'old/x.txt': 'x', 'old/y.txt': 'y' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'pull', localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['add media/', 'add media/pic.jpg', 'delete old/', 'delete old/x.txt', 'delete old/y.txt', 'update keep/a.txt']);
    await put(localRoot, { 'old/new.txt': 'mine' });
    await symlink(path.join(tmp, 'outside'), path.join(localRoot, 'media'));

    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    await t.close();
    expect(await read(localRoot, 'keep/a.txt')).toBe('a two');
    expect((await readdir(path.join(localRoot, 'old'))).sort()).toEqual(['new.txt']);
    expect(await readlink(path.join(localRoot, 'media'))).toBe(path.join(tmp, 'outside'));
    expect(await readdir(path.join(tmp, 'outside'))).toEqual([]);
    expect(res.skipped?.map((s) => `${s.action} ${s.path} ${s.reason}`).sort()).toEqual(['add media/ exists', 'add media/pic.jpg exists', 'delete old/ exists']);
    expect(res.counts).toMatchObject({ add: 0, update: 1, delete: 2, dirsDeleted: 0 });
  });

  it('push backup: a file that exists but cannot be copied aborts (SYNC_BACKUP_FAILED); a file gone since is listed as missing', async () => {
    await put(remoteRoot, { 'a.txt': 'a', 'sub/b.txt': 'b', 'locked.txt': 'secret' });
    const t = transport();
    const ctx = createTestContext();
    const ok = await t.downloadFiles(['a.txt', 'gone.txt', 'sub/b.txt'], path.join(tmp, 'backup1'), ctx);
    expect(ok).toEqual({ warnings: [], missing: ['gone.txt'] });
    expect(await read(path.join(tmp, 'backup1'), 'sub/b.txt')).toBe('b');

    await chmod(path.join(remoteRoot, 'locked.txt'), 0o000);
    try {
      await expect(t.downloadFiles(['a.txt', 'locked.txt'], path.join(tmp, 'backup2'), ctx)).rejects.toMatchObject({
        code: 'SYNC_BACKUP_FAILED',
        details: { path: 'locked.txt' },
      });
    } finally {
      await chmod(path.join(remoteRoot, 'locked.txt'), 0o644);
      await t.close();
    }
  });

  // (6) Order: writes first, plain deletions last; a failed write leaves no planned deletion applied.
  for (const direction of ['push', 'pull'] as const) {
    it(`${direction}: a failed write (fake rsync failure) leaves no planned deletion applied`, async () => {
      const [source, dest] = direction === 'push' ? [localRoot, remoteRoot] : [remoteRoot, localRoot];
      await put(source, { 'a.txt': 'new', 'b.txt': 'b two' });
      await put(dest, { 'b.txt': 'b1', 'd.txt': 'd' });
      const t = transport({ rsync: true });
      const ctx = createTestContext();
      const spec: FileTransferSpec = { direction, localRoot, filters: [], delete: true };
      const plan = await t.planFiles(spec, ctx);
      expect(shown(plan.changes)).toEqual(['add a.txt', 'delete d.txt', 'update b.txt']);
      await writeFile(control('RSYNC_FAIL'), 'a.txt');
      try {
        await expect(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) })).rejects.toMatchObject({ code: 'RSYNC_FAILED' });
      } finally {
        await t.close();
      }
      expect(await read(dest, 'd.txt')).toBe('d');
      expect(await read(dest, 'b.txt')).toBe('b1');
    });
  }

  it('push: a kind change deletes only the entry it replaces, right before its write; plain deletions run last', async () => {
    await put(localRoot, { 'x/a.txt': 'inside', 'n.txt': 'n' });
    await put(remoteRoot, { 'x': 'a file named x', 'old.txt': 'old' });
    const allowed: PlannedFileChanges = { add: new Set(['x/', 'x/a.txt', 'n.txt']), update: new Set(), delete: new Set(['x', 'old.txt']) };
    const t = transport();
    const ctx = createTestContext();
    const res = await t.transferFiles({ direction: 'push', localRoot, filters: [], delete: true }, ctx, { allowed });
    await t.close();
    expect(await read(remoteRoot, 'x/a.txt')).toBe('inside');
    expect(await read(remoteRoot, 'n.txt')).toBe('n');
    expect(await exists(remoteRoot, 'old.txt')).toBe(false);
    expect(res.skipped).toEqual([]);
    const at = (line: string): number => ctx.lines.indexOf(`[info] ${line}`);
    expect(at('added n.txt')).toBeGreaterThan(-1);
    expect(at('added n.txt')).toBeLessThan(at('deleted x'));
    expect(at('deleted x')).toBeLessThan(at('added x/a.txt'));
    expect(at('added x/a.txt')).toBeLessThan(at('deleted old.txt'));
  });

  it('push: when the write a kind change needs fails, only its own deletion was made', async () => {
    await put(localRoot, { 'x/a.txt': 'inside', 'n.txt': 'n' });
    await put(remoteRoot, { 'x': 'a file named x', 'old.txt': 'old' });
    const allowed: PlannedFileChanges = { add: new Set(['x/', 'x/a.txt', 'n.txt']), update: new Set(), delete: new Set(['x', 'old.txt']) };
    await writeFile(control('RSYNC_FAIL'), 'x/a.txt');
    const t = transport({ rsync: true });
    try {
      await expect(t.transferFiles({ direction: 'push', localRoot, filters: [], delete: true }, createTestContext(), { allowed })).rejects.toMatchObject({ code: 'RSYNC_FAILED' });
    } finally {
      await t.close();
    }
    expect(await read(remoteRoot, 'n.txt')).toBe('n');
    expect(await exists(remoteRoot, 'x')).toBe(false);
    expect(await read(remoteRoot, 'old.txt')).toBe('old');
  });

  // (7) Every planned write rsync did not make is reported; a vanished listed source file is not a failure.
  it('push: a planned update the destination already matches (size + time) is reported as unchanged', async () => {
    await put(localRoot, { 'b.txt': 'b two', 'c.txt': 'c two' });
    await put(remoteRoot, { 'b.txt': 'b1', 'c.txt': 'c1' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['update b.txt', 'update c.txt']);
    await put(remoteRoot, { 'b.txt': 'XXXXX' }); // same size and time as the local b.txt: rsync's quick check skips it
    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    await t.close();
    expect(await read(remoteRoot, 'b.txt')).toBe('XXXXX');
    expect(await read(remoteRoot, 'c.txt')).toBe('c two');
    expect(res.skipped).toEqual([{ path: 'b.txt', action: 'update', kind: 'file', reason: 'unchanged' }]);
    expect(res.counts).toMatchObject({ update: 1 });
  });

  it('push: a listed source file that vanishes before rsync reads it (openrsync exit 23) is reported gone; the plain deletion is withheld (T87-2)', async () => {
    await put(localRoot, { 'c.txt': 'c', 'gone.txt': 'g', 'sub/b.txt': 'b' });
    await put(remoteRoot, { 'old.txt': 'old' });
    const t = transport({ rsync: true });
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['add c.txt', 'add gone.txt', 'add sub/', 'add sub/b.txt', 'delete old.txt']);
    await writeFile(control('RSYNC_HOOK'), `rm -f ${shQuote(path.join(localRoot, 'gone.txt'))}\n`);
    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    await t.close();
    expect(await read(remoteRoot, 'c.txt')).toBe('c');
    // openrsync drops the entries in subfolders after a missing top-level one: they are sent again.
    expect(await read(remoteRoot, 'sub/b.txt')).toBe('b');
    expect(await exists(remoteRoot, 'gone.txt')).toBe(false);
    // gone.txt's add was skipped as gone: old.txt's plain deletion is withheld, not applied.
    expect(await read(remoteRoot, 'old.txt')).toBe('old');
    expect(res.skipped?.map((s) => `${s.action} ${s.path} ${s.reason}`).sort()).toEqual(['add gone.txt gone', 'delete old.txt blocked']);
    expect(res.warnings.join('\n')).toMatch(/vanished/);
    expect(res.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
    expect(res.counts).toMatchObject({ add: 2, delete: 0 });
  });

  it('pull: a listed remote file that vanishes before rsync reads it is reported gone; the rest is applied', async () => {
    await put(remoteRoot, { 'keep.txt': 'k', 'gone.txt': 'g' });
    const t = transport({ rsync: true });
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'pull', localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['add gone.txt', 'add keep.txt']);
    await writeFile(control('RSYNC_HOOK'), `rm -f ${shQuote(path.join(remoteRoot, 'gone.txt'))}\n`);
    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    await t.close();
    expect(await read(localRoot, 'keep.txt')).toBe('k');
    expect(res.skipped).toEqual([{ path: 'gone.txt', action: 'add', kind: 'file', reason: 'gone' }]);
  });

  it('push: any other rsync exit 23 (an unreadable source file) still fails', async () => {
    await put(localRoot, { 'locked.txt': 'new l' });
    await put(remoteRoot, { 'locked.txt': 'old' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    await chmod(path.join(localRoot, 'locked.txt'), 0o000);
    try {
      await expect(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) })).rejects.toMatchObject({ code: 'RSYNC_FAILED', details: { exitCode: 23 } });
    } finally {
      await chmod(path.join(localRoot, 'locked.txt'), 0o644);
      await t.close();
    }
  });

  // (T87-1) A path rsync reports vanished (exit 23) is re-checked on the source before it is accepted as
  // gone: a false report (the path is still there) fails instead of silently skipping it.
  it('push: a listed source file rsync claims vanished but is still there fails, with the path in the details', async () => {
    await put(localRoot, { 'a.txt': 'still here' });
    const t = transport({ rsync: true });
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['add a.txt']);
    await writeFile(control('RSYNC_FAKE_VANISH'), 'a.txt');
    try {
      await expect(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) })).rejects.toMatchObject({ code: 'RSYNC_FAILED', details: { path: 'a.txt' } });
    } finally {
      await t.close();
    }
    expect(await read(localRoot, 'a.txt')).toBe('still here');
    expect(await exists(remoteRoot, 'a.txt')).toBe(false);
  });

  it('pull: a listed remote file rsync claims vanished but is still there fails, with the path in the details', async () => {
    await put(remoteRoot, { 'a.txt': 'still here' });
    const t = transport({ rsync: true });
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'pull', localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['add a.txt']);
    await writeFile(control('RSYNC_FAKE_VANISH'), 'a.txt');
    try {
      await expect(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) })).rejects.toMatchObject({ code: 'RSYNC_FAILED', details: { path: 'a.txt' } });
    } finally {
      await t.close();
    }
    expect(await read(remoteRoot, 'a.txt')).toBe('still here');
    expect(await exists(localRoot, 'a.txt')).toBe(false);
  });

  // (T87-2) A skipped write ('gone'/'changed') withholds the plain deletions of this apply: a rename whose
  // add was skipped never loses its old file to the matching delete.
  it('push: a rename whose add was skipped (source gone) withholds the delete of its old file, reported, not applied', async () => {
    await put(localRoot, { 'new.txt': 'moved' });
    await put(remoteRoot, { 'old.txt': 'moved' });
    const allowed: PlannedFileChanges = { add: new Set(['new.txt']), update: new Set(), delete: new Set(['old.txt']) };
    await rm(path.join(localRoot, 'new.txt')); // the add's source is gone by the time the apply re-checks it
    const t = transport();
    const ctx = createTestContext();
    const res = await t.transferFiles({ direction: 'push', localRoot, filters: [], delete: true }, ctx, { allowed });
    await t.close();
    expect(await read(remoteRoot, 'old.txt')).toBe('moved'); // withheld: the rename's old side is not lost
    expect(res.skipped?.map((s) => `${s.action} ${s.path} ${s.reason}`).sort()).toEqual(['add new.txt gone', 'delete old.txt blocked']);
    expect(res.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
  });

  it('pull: a rename whose add was skipped (source gone) withholds the delete of its old file, reported, not applied', async () => {
    await put(remoteRoot, { 'new.txt': 'moved' });
    await put(localRoot, { 'old.txt': 'moved' });
    const allowed: PlannedFileChanges = { add: new Set(['new.txt']), update: new Set(), delete: new Set(['old.txt']) };
    await rm(path.join(remoteRoot, 'new.txt')); // the add's source is gone by the time the apply re-checks it
    const t = transport();
    const ctx = createTestContext();
    const res = await t.transferFiles({ direction: 'pull', localRoot, filters: [], delete: true }, ctx, { allowed });
    await t.close();
    expect(await read(localRoot, 'old.txt')).toBe('moved'); // withheld: the rename's old side is not lost
    expect(res.skipped?.map((s) => `${s.action} ${s.path} ${s.reason}`).sort()).toEqual(['add new.txt gone', 'delete old.txt blocked']);
    expect(res.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
  });

  // (8) The remote helper checks where it runs and streams its answers.
  it('the remote helper refuses to act outside the site root (realpath of its directory): nothing changes', async () => {
    await put(localRoot, { 'a.txt': 'new' });
    await put(remoteRoot, { 'd.txt': 'd' });
    await put(path.join(tmp, 'outside'), { 'd.txt': 'not ours' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    await writeFile(control('WP_MODE'), `chdir ${path.join(tmp, 'outside')}`);
    try {
      const err = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'REMOTE_HELPER_FAILED' });
      expect((err as Error).message).toContain(remoteRoot);
      expect((err as Error).message).toMatch(/nothing was changed/i);
    } finally {
      await t.close();
    }
    expect(await read(remoteRoot, 'd.txt')).toBe('d');
    expect(await exists(remoteRoot, 'a.txt')).toBe(false);
    expect(await read(path.join(tmp, 'outside'), 'd.txt')).toBe('not ours');
  });

  it('the root check follows symlinks: a site root reached through a symlink is accepted', async () => {
    await put(remoteRoot, { 'd.txt': 'd' });
    const real = remoteRoot;
    remoteRoot = path.join(tmp, 'remote', 'link');
    await symlink(real, remoteRoot);
    try {
      const t = transport();
      const ctx = createTestContext();
      const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: true };
      const plan = await t.planFiles(spec, ctx);
      const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
      await t.close();
      expect(res.counts).toMatchObject({ delete: 1 });
      expect(await exists(real, 'd.txt')).toBe(false);
    } finally {
      remoteRoot = real;
    }
  });

  it('a delete helper that dies midway still reports what it already deleted, and which paths are unknown', async () => {
    await put(remoteRoot, { 'd1.txt': '1', 'd2.txt': '2', 'd3.txt': '3', 'd4.txt': '4' });
    const t = transport();
    const ctx = createTestContext();
    const spec: FileTransferSpec = { direction: 'push', localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    expect(shown(plan.changes)).toEqual(['delete d1.txt', 'delete d2.txt', 'delete d3.txt', 'delete d4.txt']);
    await writeFile(control('WP_MODE'), 'die-on-delete-after 3'); // a blank line, then two answers
    let err: unknown;
    try {
      err = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) }).catch((e: unknown) => e);
    } finally {
      await t.close();
    }
    expect(err).toMatchObject({ code: 'REMOTE_HELPER_FAILED', details: { done: 2 } });
    const { unknown, notTried } = (err as { details: { unknown: string[]; notTried: string[] } }).details;
    expect([...unknown, ...notTried].sort()).toEqual(['d3.txt', 'd4.txt']);
    expect(ctx.lines).toContain('[info] deleted d1.txt');
    expect(ctx.lines).toContain('[info] deleted d2.txt');
    expect(await exists(remoteRoot, 'd1.txt')).toBe(false);
    expect(await exists(remoteRoot, 'd2.txt')).toBe(false);
    // d3/d4: deleted or not, depending on how far PHP got before its output was cut (unknown state).
  });
});

/** A fresh fake gateway in a new temp dir: the `ssh` wrapper and a `wp` stub that only runs the file helper. */
async function fakeGateway(prefix: string): Promise<void> {
  tmp = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const bin = path.join(tmp, 'remote-bin');
  await mkdir(bin, { recursive: true });
  wpLog = path.join(tmp, 'wp-calls.log');
  // Stub WP-CLI: only the remote file helper (`eval-file - --skip-wordpress`, PHP on stdin), run in the root.
  // WP_MODE `chdir <dir>`: runs it in another directory; `die-on-delete-after <n>`: a delete helper whose
  // output stops after n lines (then it is killed by SIGPIPE, exit 1).
  const php = shQuote(PHP!);
  await writeFile(
    path.join(bin, 'wp'),
    [
      '#!/bin/bash',
      `printf '%s\\n' "$*" >> ${shQuote(wpLog)}`,
      '[ "$*" = "eval-file - --skip-wordpress" ] || { echo "wp: unexpected $*" >&2; exit 1; }',
      'code=$(cat; echo x); code=${code%x}',
      `mode=$(cat ${shQuote(control('WP_MODE'))} 2>/dev/null)`,
      'case "$mode" in',
      '  "chdir "*) cd "${mode#chdir }" || exit 1 ;;',
      `  "die-on-delete-after "*) if printf '%s' "$code" | grep -q '^// Navette (SSH sync): delete'; then printf '%s' "$code" | ${php} | head -n "\${mode#die-on-delete-after }"; exit 1; fi ;;`,
      'esac',
      `printf '%s' "$code" | ${php}`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  // Local rsync wrapper: before a --files-from run, runs RSYNC_HOOK once (bash), fails the run (exit 12) when
  // its list has the path in RSYNC_FAIL, and (RSYNC_FAKE_VANISH) claims a listed path vanished (openrsync's
  // own wording, exit 23) without touching it: the path stays exactly as it was on both sides.
  rsyncBin = path.join(tmp, 'rsync-wrapper');
  await writeFile(
    rsyncBin,
    [
      '#!/bin/bash',
      'list=""',
      'for a in "$@"; do case "$a" in --files-from=*) list="${a#--files-from=}" ;; esac; done',
      'if [ -n "$list" ]; then',
      `  if [ -f ${shQuote(control('RSYNC_HOOK'))} ]; then bash ${shQuote(control('RSYNC_HOOK'))}; rm -f ${shQuote(control('RSYNC_HOOK'))}; fi`,
      `  if [ -f ${shQuote(control('RSYNC_FAIL'))} ] && tr '\\0' '\\n' < "$list" | grep -qxF -- "$(cat ${shQuote(control('RSYNC_FAIL'))})"; then echo "rsync: simulated failure" >&2; exit 12; fi`,
      `  if [ -f ${shQuote(control('RSYNC_FAKE_VANISH'))} ] && tr '\\0' '\\n' < "$list" | grep -qxF -- "$(cat ${shQuote(control('RSYNC_FAKE_VANISH'))})"; then`,
      `    p="$(cat ${shQuote(control('RSYNC_FAKE_VANISH'))})"; rm -f ${shQuote(control('RSYNC_FAKE_VANISH'))}`,
      '    echo "rsync(12345): error: $p: stat: No such file or directory" >&2',
      '    exit 23',
      '  fi',
      'fi',
      `exec ${shQuote(RSYNC!)} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const helper = fileURLToPath(new URL('./helpers/wpe-gateway.ts', import.meta.url));
  sshBin = path.join(tmp, 'ssh');
  await writeFile(
    sshBin,
    `#!/bin/bash\nexport NAVETTE_FAKE_REMOTE_HOME=${shQuote(tmp)}\nexport NAVETTE_FAKE_REMOTE_PATH=${shQuote(`${bin}:/usr/bin:/bin:/usr/sbin:/sbin`)}\nexec ${shQuote(process.execPath)} ${shQuote(helper)} "$@"\n`,
    { mode: 0o755 },
  );
}

describe('SSH pull name rules on an insensitive local disk (T62 rules, foldPullChanges)', () => {
  const fold = nameFold({ caseInsensitive: true, normalizationInsensitive: true })!;
  const same = (rel: string): Promise<string> => Promise.resolve(rel);

  it('remote names that would merge into one local file refuse the pull (SYNC_NAME_COLLISION), case or accent encoding', async () => {
    const nfc = `caf${E_ACUTE}.txt`;
    const nfd = `cafe${String.fromCharCode(0x301)}.txt`;
    const entries = [
      { path: 'Logo.png', kind: 'file' as const },
      { path: 'logo.png', kind: 'file' as const },
      { path: `img/${nfc}`, kind: 'file' as const },
      { path: `img/${nfd}`, kind: 'file' as const },
      { path: 'img/', kind: 'dir' as const },
    ];
    await expect(foldPullChanges([], entries, fold, same, 'deploy@fake.test:/r')).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { paths: [['Logo.png', 'logo.png'], [`img/${nfc}`, `img/${nfd}`].sort()] },
    });
  });

  it('a local entry that folds to a remote name is never deleted; writes carry the local spelling', async () => {
    const changes: FileChange[] = [
      { path: 'images/x.png', action: 'delete', kind: 'file', bytes: 0 },
      { path: 'images/', action: 'delete', kind: 'dir', bytes: 0 },
      { path: 'logo.png', action: 'delete', kind: 'file', bytes: 0 },
      { path: 'stale.txt', action: 'delete', kind: 'file', bytes: 0 },
      { path: 'Logo.png', action: 'update', kind: 'file', bytes: 9 },
      { path: 'Images/new.png', action: 'add', kind: 'file', bytes: 5 },
    ];
    const entries = ['Logo.png', 'Images/', 'Images/x.png', 'Images/new.png'].map((p) => ({ path: p, kind: p.endsWith('/') ? ('dir' as const) : ('file' as const) }));
    const local = (rel: string): Promise<string> => Promise.resolve(rel.replace(/^Logo\.png$/, 'logo.png').replace(/^Images\//, 'images/'));
    const out = await foldPullChanges(changes, entries, fold, local, 'r');
    expect(out.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['delete stale.txt', 'update logo.png', 'add images/new.png']);
    expect([...out.sourceOf]).toEqual([
      ['logo.png', 'Logo.png'],
      ['images/new.png', 'Images/new.png'],
    ]);
  });
});

describe.skipIf(!RSYNC || !PHP)('SSH pull onto a case-insensitive APFS directory (openrsync)', () => {
  let insensitive = false;
  beforeAll(async () => {
    await fakeGateway('nvpa-names-');
    remoteRoot = path.join(tmp, 'remote', 'site');
    localRoot = path.join(tmp, 'local', 'site');
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(localRoot, { recursive: true });
    insensitive = (await detectLocalNameRules(localRoot)).rules.caseInsensitive;
  });
  afterAll(async () => {
    if (pending) await pending.catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('remote Logo.png over local logo.png (pull with delete): one update in place, the local spelling kept, never missing', (tc) => {
    // Spawns rsync/ssh through the fake gateway (slow under load): tracked in `pending` so afterAll
    // can wait for it even if this test times out.
    const run = async (): Promise<void> => {
      if (!insensitive) tc.skip();
      await put(remoteRoot, { 'Logo.png': 'new logo!', 'Images/x.png': 'img', 'Images/new.png': 'added', 'Same.txt': 'same' });
      await put(localRoot, { 'logo.png': 'old', 'images/x.png': 'img', 'same.txt': 'same', 'stale.txt': 's' });
      const t = transport();
      const ctx = createTestContext();
      const spec: FileTransferSpec = { direction: 'pull', localRoot, filters: [], delete: true };
      const plan = await t.planFiles(spec, ctx);
      expect(shown(plan.changes)).toEqual(['add images/new.png', 'delete stale.txt', 'update logo.png']);

      const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
      await t.close();
      expect(res.skipped).toEqual([]);
      expect((await readdir(localRoot)).sort()).toEqual(['images', 'logo.png', 'same.txt']);
      expect(await read(localRoot, 'logo.png')).toBe('new logo!');
      expect((await readdir(path.join(localRoot, 'images'))).sort()).toEqual(['new.png', 'x.png']);
      expect(await read(localRoot, 'same.txt')).toBe('same');
    };
    pending = run();
    return pending;
  });
});

describe.skipIf(!RSYNC || !PHP)('SyncSession over SSH applies only the preview (fake gateway)', () => {
  const it = slowIt; // every test here spawns rsync/ssh through the fake gateway (see slowIt)
  let site: Site;
  let local: FakeLocal;
  let dataDir: string;
  beforeAll(() => fakeGateway('nvpa-engine-'));
  afterAll(async () => {
    if (pending) await pending.catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  beforeEach(async () => {
    const dir = await mkdtemp(path.join(tmp, 'case-'));
    remoteRoot = path.join(dir, 'remote');
    localRoot = path.join(dir, 'public');
    dataDir = path.join(dir, 'data');
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(localRoot, { recursive: true });
    site = SiteSchema.parse({
      id: 'site-acme',
      slug: 'acme',
      name: 'Acme',
      root: dir,
      docroot: localRoot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [sshEnv()],
    });
    local = new FakeLocal(site, localRoot);
  });

  const session = (t: GatewaySsh): SyncSession => new SyncSession({ site, env: sshEnv(), local, dataDir, transport: t, httpStatus: () => Promise.resolve(200) });

  it('pull with delete: changes made after the preview are left alone and reported (job, result, history); a skipped write withholds the plain deletion (T87-2)', async () => {
    await put(remoteRoot, { 'index.php': 'version two', 'b.txt': 'b two', 'new.php': 'n', 'wp-content/uploads/1.jpg': 'one' });
    await put(localRoot, { 'index.php': 'v1', 'b.txt': 'b1', 'wp-content/uploads/1.jpg': 'one', 'stale.txt': 'x' });
    const t = transport();
    const s = session(t);
    const plan = await s.plan({ siteId: site.id, envId: 'env-ssh', direction: 'pull', files: { paths: [], delete: true } }, createTestContext());
    expect(plan.files!.entries.map((c) => `${c.action} ${c.path}`).sort()).toEqual(['add new.php', 'delete stale.txt', 'update b.txt', 'update index.php']);
    // Between the preview and the execute: seen by the refreshed list.
    await put(localRoot, { 'wp-content/uploads/mine.jpg': 'mine' }); // rsync --delete would delete it
    await rm(path.join(remoteRoot, 'new.php')); // a previewed add that is gone
    await put(remoteRoot, { 'late.php': 'late' }); // not previewed
    // After the backup, right before the apply: seen by the transport's re-check.
    t.beforeApply = () => rm(path.join(remoteRoot, 'b.txt'));
    const ctx = createTestContext();
    const result = await s.execute(plan, ctx);
    await s.close();

    expect(await read(localRoot, 'index.php')).toBe('version two');
    // b.txt's update is skipped as gone (its remote source vanished right before the apply): stale.txt's
    // plain deletion is withheld, not applied (T87-2).
    expect(await read(localRoot, 'stale.txt')).toBe('x');
    expect(await read(localRoot, 'wp-content/uploads/mine.jpg')).toBe('mine');
    expect(await read(localRoot, 'b.txt')).toBe('b1');
    expect(await exists(localRoot, 'late.php')).toBe(false);
    expect(await exists(localRoot, 'new.php')).toBe(false);
    expect(result.files!.counts).toMatchObject({ add: 0, update: 1, delete: 0 });
    const text = result.warnings.join('\n');
    expect(text).toMatch(/not in the preview.*deleting wp-content\/uploads\/mine\.jpg/);
    expect(text).toMatch(/not in the preview.*adding late\.php/);
    expect(text).toMatch(/changed since the preview.*adding new\.php/);
    expect(text).toMatch(/gone since the preview.*updating b\.txt/);
    expect(text).toMatch(/source changed during the sync: run it again/);
    expect(text).not.toMatch(/More deletions than planned/);
    expect(ctx.lines.filter((l) => l.startsWith('[warn]')).join('\n')).toMatch(/Skipped deleting wp-content\/uploads\/mine\.jpg: not in the preview/);
    expect(ctx.lines.filter((l) => l.startsWith('[warn]')).join('\n')).toMatch(/Skipped deleting stale\.txt: source changed during the sync: run it again/);
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry!.warnings.join('\n')).toMatch(/mine\.jpg/);
    // The backup holds exactly the planned local files the pull overwrites or deletes.
    const tarball = result.backups.find((b) => b.kind === 'local-files')!.path!;
    const { stdout } = await run('tar', ['-tzf', tarball]);
    expect(stdout.trim().split('\n').sort()).toEqual(['b.txt', 'index.php', 'stale.txt']);
  });

  it('push: a remote file that cannot be backed up stops the sync before any write (SYNC_BACKUP_FAILED)', async () => {
    await put(localRoot, { 'a.txt': 'new a', 'locked.txt': 'new l' });
    await put(remoteRoot, { 'a.txt': 'old a!', 'locked.txt': 'old l!' });
    const t = transport();
    const s = session(t);
    const plan = await s.plan({ siteId: site.id, envId: 'env-ssh', direction: 'push', files: { paths: [], delete: false } }, createTestContext());
    expect(plan.files!.entries.map((c) => `${c.action} ${c.path}`).sort()).toEqual(['update a.txt', 'update locked.txt']);
    await chmod(path.join(remoteRoot, 'locked.txt'), 0o000);
    try {
      await expect(s.execute(plan, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BACKUP_FAILED', details: { path: 'locked.txt' } });
    } finally {
      await chmod(path.join(remoteRoot, 'locked.txt'), 0o644);
      await s.close();
    }
    expect(await read(remoteRoot, 'a.txt')).toBe('old a!');
    expect(await read(remoteRoot, 'locked.txt')).toBe('old l!');
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_BACKUP_FAILED' } });
  });
});
