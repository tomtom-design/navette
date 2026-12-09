/*
 * The sync engine applies only the previewed plan: SyncSession.execute passes the previewed changes (that
 * are still there at execute time, hence backed up) to the transport, and turns every change the apply
 * skipped into a warning (job log, SyncResult, history). Real SftpTransport file trees over a fake SFTP
 * session; the listing "glitches" between the backup and the apply. Also: a failed backup download aborts
 * before any write, empty remote folders are named in the preview, and a plan whose full change list is
 * no longer known (truncated, serialized) is refused before any write.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLAN_MAX_ENTRIES, readSyncHistory, SftpTransport, SiteSchema, SyncSession } from '../src/index.js';
import type { Environment, FileChange, FileTransferResult, FileTransferSpec, JobContext, RemoteSiteInfo, Site, SyncDeps } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { fakeSftpSession } from './helpers/fake-sftp.js';
import type { FakeSftpHooks } from './helpers/fake-sftp.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';

const T0 = 1_700_000_000;
const INFO: RemoteSiteInfo = {
  home: 'https://acme.com',
  siteUrl: 'https://acme.com',
  absPath: '/home/acme/public_html',
  root: '/public_html',
  tablePrefix: 'wp_',
  multisite: false,
};
const SFTP_ENV: Environment = {
  id: 'env-sftp',
  name: 'staging',
  host: { type: 'sftp', host: 'sftp.acme.com', user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@sftp.acme.com:22', publicUrl: 'https://acme.com' },
};

/** SftpTransport with the bridge parts faked, and a hook that runs right before the apply. */
class FilesOnlySftp extends SftpTransport {
  beforeApply: (() => Promise<void>) | undefined;
  lastAllowed: unknown;
  override probe(): Promise<RemoteSiteInfo> {
    return Promise.resolve({ ...INFO });
  }
  override flushCaches(): Promise<string[]> {
    return Promise.resolve([]);
  }
  override async transferFiles(spec: FileTransferSpec, ctx: JobContext, opts?: Parameters<SftpTransport['transferFiles']>[2]): Promise<FileTransferResult> {
    await this.beforeApply?.();
    return super.transferFiles(spec, ctx, opts);
  }
}

let dir: string;
let docroot: string;
let remoteFs: string;
let site: Site;
let local: FakeLocal;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-apply-guard-'));
  docroot = path.join(dir, 'public');
  remoteFs = path.join(dir, 'remote');
  await mkdir(docroot, { recursive: true });
  await mkdir(path.join(remoteFs, 'public_html'), { recursive: true });
  site = SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: dir,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [SFTP_ENV],
  });
  local = new FakeLocal(site, docroot);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const remote = (rel: string): string => path.join(remoteFs, 'public_html', rel);

async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
    await utimes(p, T0, T0);
  }
}

function sftp(hooks: FakeSftpHooks = {}): FilesOnlySftp {
  return new FilesOnlySftp(SFTP_ENV, {
    home: dir,
    bridgeJournalFile: path.join(dir, 'sftp_bridges.json'),
    secretResolver: { resolve: () => Promise.resolve('pw') },
    openSession: () => Promise.resolve(fakeSftpSession(remoteFs, hooks)),
  });
}

function deps(transport: SyncDeps['transport']): SyncDeps {
  return { site, env: SFTP_ENV, local, dataDir: path.join(dir, 'data'), transport, httpStatus: () => Promise.resolve(200) };
}

describe('execute applies only the previewed plan', () => {
  it('pull with delete: deletions the apply-time listing adds are skipped and reported (job, result, history)', async () => {
    await put(remote(''), { 'wp-content/uploads/1.jpg': 'one', 'wp-content/uploads/2.jpg': 'two', 'index.php': 'version two' });
    await put(docroot, { 'wp-content/uploads/1.jpg': 'one', 'wp-content/uploads/2.jpg': 'two', 'index.php': 'v1', 'stale.txt': 'x' });
    const t = sftp();
    const session = new SyncSession(deps(t));
    const plan = await session.plan({ siteId: site.id, envId: SFTP_ENV.id, direction: 'pull', files: { paths: [], delete: true } }, createTestContext());
    expect(plan.files!.entries.map((c) => `${c.action} ${c.path}`)).toEqual(['delete stale.txt', 'update index.php']);
    // After the backup, the remote listing glitches: the uploads folder looks empty.
    t.beforeApply = async () => {
      await rm(remote('wp-content/uploads/1.jpg'));
      await rm(remote('wp-content/uploads/2.jpg'));
    };
    const ctx = createTestContext();
    const result = await session.execute(plan, ctx);
    await session.close();

    expect((await readdir(path.join(docroot, 'wp-content/uploads'))).sort()).toEqual(['1.jpg', '2.jpg']);
    expect(await readFile(path.join(docroot, 'index.php'), 'utf8')).toBe('version two');
    expect(result.files!.counts).toMatchObject({ update: 1, delete: 1 });
    const skippedWarnings = result.warnings.filter((w) => /not in the preview/.test(w));
    expect(skippedWarnings.join('\n')).toMatch(/wp-content\/uploads\/1\.jpg/);
    expect(skippedWarnings.join('\n')).toMatch(/wp-content\/uploads\/2\.jpg/);
    expect(ctx.lines.filter((l) => l.startsWith('[warn]') && /not in the preview/.test(l)).join('\n')).toMatch(/uploads\/1\.jpg/);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry!.warnings.join('\n')).toMatch(/not in the preview.*uploads\/[12]\.jpg/);
  });

  it('push: a file previewed as an add that exists on the server at apply time is not overwritten', async () => {
    await put(docroot, { 'new.php': 'ours', 'style.css': 'version two' });
    await put(remote(''), { 'style.css': 'v1' });
    const t = sftp();
    const session = new SyncSession(deps(t));
    const plan = await session.plan({ siteId: site.id, envId: SFTP_ENV.id, direction: 'push', files: { paths: [], delete: false } }, createTestContext());
    t.beforeApply = () => put(remote(''), { 'new.php': 'theirs' });
    const result = await session.execute(plan, createTestContext());
    await session.close();
    expect(await readFile(remote('new.php'), 'utf8')).toBe('theirs');
    expect(await readFile(remote('style.css'), 'utf8')).toBe('version two');
    expect(result.warnings.join('\n')).toMatch(/new\.php.*previewed as a new file.*never backed up/);
  });

  it('passes the previewed changes still present at execute time; a deletion that appears only at refresh is not among them, and a dropped write withholds the rest (T87-2)', async () => {
    const transport = new FakeTransport();
    transport.restrictsToPlan = true;
    const session = new SyncSession(deps(transport));
    const plan = await session.plan({ siteId: site.id, envId: SFTP_ENV.id, direction: 'push', files: { paths: [], delete: true } }, createTestContext());
    transport.changes = [...transport.changes.filter((c) => c.action !== 'add'), { path: 'extra.php', action: 'delete', kind: 'file', bytes: 0 }];
    const result = await session.execute(plan, createTestContext());
    // extra.php (unplanned) never becomes a candidate; old.php's otherwise-still-valid delete is withheld
    // too, because new.php's add was dropped as changed in this same apply (T87-2: a previewed write left
    // out as changed/gone withholds the plain deletes, so a rename's old side is never lost to its add alone).
    expect(transport.transferOptions?.allowed).toEqual({
      add: new Set(),
      update: new Set(['wp-content/themes/acme/style.css']),
      delete: new Set(),
    });
    const text = result.warnings.join('\n');
    expect(text).not.toMatch(/More deletions than planned/);
    expect(text).toMatch(/changed since the preview.*adding wp-content\/themes\/acme\/new\.php/);
    expect(text).toMatch(/not in the preview.*deleting extra\.php/);
    expect(text).toMatch(/source changed during the sync: run it again/);
  });

  it('a plan whose full change list is not known any more (truncated, then serialized) is refused before any write', async () => {
    const transport = new FakeTransport();
    transport.changes = Array.from({ length: PLAN_MAX_ENTRIES + 1 }, (_, i): FileChange => ({ path: `f${i}.txt`, action: 'add', kind: 'file', bytes: 1 }));
    const session = new SyncSession(deps(transport));
    const plan = await session.plan({ siteId: site.id, envId: SFTP_ENV.id, direction: 'pull', files: { paths: [], delete: false } }, createTestContext());
    expect(plan.files!.truncated).toBe(true);
    const copy = JSON.parse(JSON.stringify(plan)) as typeof plan;
    transport.calls = [];
    await expect(session.execute(copy, createTestContext())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(transport.calls).toEqual([]);
    // the plan object itself still knows its full list
    await session.execute(plan, createTestContext());
    expect(transport.calls.some((c) => c.startsWith('transferFiles'))).toBe(true);
  });
});

describe('backups and empty remote folders', () => {
  it('push: a remote file that cannot be backed up aborts the sync before any write (SYNC_BACKUP_FAILED)', async () => {
    await put(docroot, { 'a.txt': 'new a', 'b.txt': 'new b' });
    await put(remote(''), { 'a.txt': 'old a!', 'b.txt': 'old b!' });
    const t = sftp({ failRead: (p) => p.endsWith('/b.txt') });
    const session = new SyncSession(deps(t));
    const plan = await session.plan({ siteId: site.id, envId: SFTP_ENV.id, direction: 'push', files: { paths: [], delete: false } }, createTestContext());
    await expect(session.execute(plan, createTestContext())).rejects.toMatchObject({ code: 'SYNC_BACKUP_FAILED', details: { path: 'b.txt' } });
    await session.close();
    expect(await readFile(remote('a.txt'), 'utf8')).toBe('old a!');
    expect(await readFile(remote('b.txt'), 'utf8')).toBe('old b!');
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_BACKUP_FAILED' } });
  });

  it('pull with delete: the preview names a remote folder listed empty and how many local files it deletes', async () => {
    await put(remote(''), { 'wp-content/index.php': 'i' });
    await mkdir(remote('wp-content/uploads'));
    await put(docroot, { 'wp-content/index.php': 'i', 'wp-content/uploads/a.jpg': 'a', 'wp-content/uploads/2024/b.jpg': 'b' });
    const session = new SyncSession(deps(sftp()));
    const plan = await session.plan({ siteId: site.id, envId: SFTP_ENV.id, direction: 'pull', files: { paths: [], delete: true } }, createTestContext());
    await session.close();
    expect(plan.warnings).toContain('Remote folder wp-content/uploads/ was listed empty: 2 local file(s) under it will be DELETED');
  });
});
