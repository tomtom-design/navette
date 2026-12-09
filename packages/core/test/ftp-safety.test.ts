/*
 * FtpTransport safety against the in-process FTP server: listings the server reports as successful but
 * failed or truncated (FTP_LIST_FAILED), empty listings confirmed before they justify deletions or
 * overwrites, remote entries without a type Navette can copy (symlinks without a visible target), local
 * dot-files probed on a server whose listing hides them (preview + backup), the connection lost once a
 * file is moved aside, and the DB bridge's temp upload journaled before it starts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FtpTransport } from '../src/index.js';
import type { Environment, FileTransferSpec, FtpHost, FtpTransportOptions } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer } from './helpers/mini-ftp-server.js';
import { PHP_BIN, startPhpHost } from './helpers/php-bridge-host.js';
import type { PhpHost } from './helpers/php-bridge-host.js';

const PASSWORD = 'ftp-safety-pw';
const TEMP_RE = /\/\.[^/]*\.navette-[0-9a-f]+\.tmp$/;

let base: string;
let remoteFs: string;
let local: string;
let srv: MiniFtpServer | undefined;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-ftp-safety-'));
  remoteFs = path.join(base, 'remote');
  local = path.join(base, 'local');
  await mkdir(path.join(remoteFs, 'public_html'), { recursive: true });
  await mkdir(local, { recursive: true });
});

afterEach(async () => {
  await srv?.close();
  srv = undefined;
  await rm(base, { recursive: true, force: true });
});

const remote = (rel: string): string => path.join(remoteFs, 'public_html', rel);
const localPath = (rel: string): string => path.join(local, rel);

/** Write files (path → content) under a root, creating directories. */
async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), content);
  }
}

async function start(o: Partial<MiniFtpOptions>): Promise<{ env: Environment; opts: FtpTransportOptions }> {
  srv = await startMiniFtpServer({ root: remoteFs, user: 'ftpuser', password: PASSWORD, security: 'plain', ...o });
  const host: FtpHost = {
    type: 'ftp',
    host: '127.0.0.1',
    port: srv.port,
    user: 'ftpuser',
    root: '/public_html',
    secretRef: 'keychain:navette.ftp/ftpuser@127.0.0.1:21',
    publicUrl: 'https://staging.example.test',
    security: 'plain',
    allowInsecureFtp: true,
  };
  return {
    env: { id: 'env-ftp', name: 'staging', host },
    opts: {
      home: base,
      mtimeRecordFile: path.join(base, 'ftp_mtimes.json'),
      bridgeJournalFile: path.join(base, 'ftp_bridges.json'),
      secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
      timeoutMs: 5000,
    },
  };
}

const spec = (direction: 'push' | 'pull', del: boolean): FileTransferSpec => ({ direction, localRoot: local, filters: [], delete: del });
const changesOf = (plan: { changes: Array<{ action: string; path: string }> }): string[] => plan.changes.map((c) => `${c.action} ${c.path}`).sort();
const errorOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e);

async function withTransport<T>(env: Environment, opts: FtpTransportOptions, fn: (t: FtpTransport) => Promise<T>): Promise<T> {
  const t = new FtpTransport(env, opts);
  try {
    return await fn(t);
  } finally {
    await t.close();
  }
}

describe('listings that failed although the server reported success (FTP_LIST_FAILED)', () => {
  const UPLOADS = { 'wp-content/uploads/2026/a.jpg': 'a', 'wp-content/uploads/2026/b.jpg': 'b', 'index.php': '<?php // x' };

  it("vsftpd '226 Transfer done (but failed to open directory)': the pull with delete aborts, nothing is deleted", async () => {
    await put(path.join(remoteFs, 'public_html'), UPLOADS);
    await put(local, UPLOADS);
    const failedOpen = '226 Transfer done (but failed to open directory).';
    const { env, opts } = await start({ mlsd: false, mdtm: true, listing: (d) => (d === '/public_html/wp-content/uploads' ? { keep: 0, final: failedOpen } : undefined) });
    await withTransport(env, opts, async (t) => {
      const expected = { code: 'FTP_LIST_FAILED', details: { path: '/public_html/wp-content/uploads', reply: failedOpen } };
      await expect(t.planFiles(spec('pull', true), createTestContext())).rejects.toMatchObject(expected);
      await expect(t.transferFiles(spec('pull', true), createTestContext())).rejects.toMatchObject(expected);
    });
    expect(existsSync(localPath('wp-content/uploads/2026/a.jpg'))).toBe(true);
    expect(existsSync(localPath('wp-content/uploads/2026/b.jpg'))).toBe(true);
  });

  it("Pure-FTPd '226-Output truncated': the pull with delete aborts (MLSD)", async () => {
    await put(path.join(remoteFs, 'public_html'), UPLOADS);
    await put(local, UPLOADS);
    const { env, opts } = await start({
      mlsd: true,
      mfmt: true,
      listing: (d) => (d === '/public_html/wp-content/uploads/2026' ? { keep: 1, final: '226-Output truncated to 1 matches\r\n226 1 matches total' } : undefined),
    });
    await withTransport(env, opts, async (t) => {
      const err = await errorOf(t.transferFiles(spec('pull', true), createTestContext()));
      expect(err).toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html/wp-content/uploads/2026', reply: expect.stringContaining('Output truncated') } });
    });
    expect(existsSync(localPath('wp-content/uploads/2026/b.jpg'))).toBe(true);
  });

  it('a listing cut mid-line aborts the plan', async () => {
    await put(path.join(remoteFs, 'public_html'), UPLOADS);
    await put(local, UPLOADS);
    const { env, opts } = await start({ mlsd: true, listing: (d) => (d === '/public_html/wp-content/uploads/2026' ? { cut: true } : undefined) });
    await withTransport(env, opts, async (t) => {
      await expect(t.planFiles(spec('pull', true), createTestContext())).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html/wp-content/uploads/2026' } });
    });
  });
});

describe('an empty listing is confirmed (CWD + MLST / second listing) before it justifies deletions or overwrites', () => {
  const DIR = '/public_html/wp-content/uploads/2026';
  const FILES = { 'wp-content/uploads/2026/a.jpg': 'a', 'wp-content/uploads/2026/b.jpg': 'b' };
  /** The first listing of DIR (path argument) comes back empty with a clean 226; listing it from inside is right. */
  const emptyOnce = (d: string, info: { viaCwd: boolean }): { keep: number } | undefined => (d === DIR && !info.viaCwd ? { keep: 0 } : undefined);

  it.each([{ mlsd: true }, { mlsd: false }])('pull with delete: listings that disagree abort, nothing is deleted (MLSD: $mlsd)', async ({ mlsd }) => {
    await put(path.join(remoteFs, 'public_html'), FILES);
    await put(local, FILES);
    const { env, opts } = await start({ mlsd, mdtm: true, listing: emptyOnce });
    await withTransport(env, opts, async (t) => {
      await expect(t.transferFiles(spec('pull', true), createTestContext())).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: DIR } });
    });
    expect(srv!.commands).toContain(`CWD ${DIR}`);
    if (mlsd) expect(srv!.commands).toContain(`MLST ${DIR}`);
    expect(existsSync(localPath('wp-content/uploads/2026/a.jpg'))).toBe(true);
  });

  it('push: a falsely empty remote listing aborts instead of overwriting files that were never backed up', async () => {
    await put(path.join(remoteFs, 'public_html'), { 'wp-content/uploads/2026/a.jpg': 'remote a' });
    await put(local, { 'wp-content/uploads/2026/a.jpg': 'local a, newer' });
    const { env, opts } = await start({ mlsd: true, mfmt: true, listing: emptyOnce });
    await withTransport(env, opts, async (t) => {
      await expect(t.planFiles(spec('push', false), createTestContext())).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: DIR } });
      await expect(t.transferFiles(spec('push', false), createTestContext())).rejects.toMatchObject({ code: 'FTP_LIST_FAILED' });
    });
    expect(await readFile(remote('wp-content/uploads/2026/a.jpg'), 'utf8')).toBe('remote a');
  });

  it('a directory that cannot be entered (CWD refused) is not confirmed empty', async () => {
    await mkdir(remote('wp-content/cache'), { recursive: true });
    await put(local, { 'wp-content/cache/page.html': 'cached' });
    const { env, opts } = await start({ mlsd: true, override: (verb) => (verb === 'CWD' ? '550 Permission denied' : undefined) });
    await withTransport(env, opts, async (t) => {
      await expect(t.planFiles(spec('pull', true), createTestContext())).rejects.toMatchObject({ code: 'FTP_LIST_FAILED', details: { path: '/public_html/wp-content/cache' } });
    });
    expect(existsSync(localPath('wp-content/cache/page.html'))).toBe(true);
  });

  it('a directory that is really empty is confirmed: the pull with delete deletes what is under it locally', async () => {
    await mkdir(remote('wp-content/cache'), { recursive: true });
    await put(local, { 'wp-content/cache/page.html': 'cached' });
    const { env, opts } = await start({ mlsd: false, mdtm: true });
    await withTransport(env, opts, async (t) => {
      const plan = await t.planFiles(spec('pull', true), createTestContext());
      expect(changesOf(plan)).toEqual(['delete wp-content/cache/page.html']);
      await t.transferFiles(spec('pull', true), createTestContext());
    });
    expect(srv!.commands).toContain('CWD /public_html/wp-content/cache');
    expect(existsSync(localPath('wp-content/cache/page.html'))).toBe(false);
  });
});

describe("a remote entry of kind 'other' (symlink without a visible target) protects everything under it on pull", () => {
  it.each([{ mlsd: true }, { mlsd: false }])('pull with delete keeps the local path and its contents, with one warning (MLSD: $mlsd)', async ({ mlsd }) => {
    await put(path.join(remoteFs, 'shared'), { 'uploads/2026/a.jpg': 'shared a' });
    await put(path.join(remoteFs, 'public_html'), { 'index.php': '<?php // remote' });
    await mkdir(remote('wp-content'), { recursive: true });
    await symlink('../../shared/uploads', remote('wp-content/uploads'));
    await put(local, { 'wp-content/uploads/2026/a.jpg': 'local a', 'wp-content/uploads/2026/b.jpg': 'local b', 'local-only.txt': 'x' });
    const { env, opts } = await start({ mlsd, mdtm: true, hideLinkTargets: true });
    const ctx = createTestContext();
    await withTransport(env, opts, async (t) => {
      const plan = await t.planFiles(spec('pull', true), ctx);
      expect(plan.changes.filter((c) => c.action === 'delete').map((c) => c.path)).toEqual(['local-only.txt']);
      await t.transferFiles(spec('pull', true), createTestContext());
    });
    const warnings = ctx.lines.filter((l) => l.startsWith('[warn]') && l.includes('wp-content/uploads'));
    expect(warnings).toHaveLength(1);
    expect(await readFile(localPath('wp-content/uploads/2026/a.jpg'), 'utf8')).toBe('local a');
    expect(existsSync(localPath('wp-content/uploads/2026/b.jpg'))).toBe(true);
    expect(existsSync(localPath('local-only.txt'))).toBe(false);
  });
});

describe('push to a server whose listing hides dot-files (no MLSD, LIST -a refused)', () => {
  const HIDING: Partial<MiniFtpOptions> = { mlsd: false, mdtm: true, refuseListA: true };

  it('local dot-files that exist remotely are updates (preview), backed up before they are overwritten', async () => {
    await put(path.join(remoteFs, 'public_html'), { 'index.php': '<?php // remote', '.htaccess': '# remote rules\n', '.well-known/acme/token': 'remote-token' });
    await put(local, { '.htaccess': '# local rules, longer\n', '.well-known/acme/token': 'local-token', '.user.ini': 'memory_limit=1G\n' });
    const { env, opts } = await start(HIDING);
    await withTransport(env, opts, async (t) => {
      const plan = await t.planFiles(spec('push', false), createTestContext());
      expect(plan.changes.filter((c) => c.kind === 'file').map((c) => `${c.action} ${c.path}`).sort()).toEqual([
        'add .user.ini',
        'update .htaccess',
        'update .well-known/acme/token',
      ]);
      // What the sync engine backs up before the transfer: every file updated or deleted.
      const touched = plan.changes.filter((c) => (c.action === 'update' || c.action === 'delete') && c.kind !== 'dir').map((c) => c.path);
      const backup = path.join(base, 'backup');
      const res = await t.downloadFiles(touched, backup, createTestContext());
      expect(res.warnings).toEqual([]);
      expect(await readFile(path.join(backup, '.htaccess'), 'utf8')).toBe('# remote rules\n');
      expect(await readFile(path.join(backup, '.well-known/acme/token'), 'utf8')).toBe('remote-token');

      await t.transferFiles(spec('push', false), createTestContext());
      expect(await readFile(remote('.htaccess'), 'utf8')).toBe('# local rules, longer\n');
      expect(await readFile(remote('.well-known/acme/token'), 'utf8')).toBe('local-token');
      expect(await readFile(remote('.user.ini'), 'utf8')).toBe('memory_limit=1G\n');
      // Probed again: nothing left to send.
      expect((await t.planFiles(spec('push', false), createTestContext())).changes.filter((c) => c.kind === 'file')).toEqual([]);
    });
    expect(srv!.commands).toContain('SIZE /public_html/.htaccess');
  });

  it('a dot-file whose presence the server cannot tell (no SIZE, MDTM or MLST) is left out of the push, with a warning', async () => {
    await put(path.join(remoteFs, 'public_html'), { '.htaccess': '# remote rules\n' });
    await put(local, { '.htaccess': '# local rules\n', 'index.php': '<?php // local' });
    const { env, opts } = await start({ ...HIDING, mdtm: false, override: (verb) => (verb === 'SIZE' ? '502 Command not implemented' : undefined) });
    const ctx = createTestContext();
    await withTransport(env, opts, async (t) => {
      const plan = await t.planFiles(spec('push', false), ctx);
      expect(changesOf(plan)).toEqual(['add index.php']);
      await t.transferFiles(spec('push', false), createTestContext());
    });
    expect(ctx.lines.filter((l) => l.startsWith('[warn]') && l.includes('.htaccess'))).toHaveLength(1);
    expect(await readFile(remote('.htaccess'), 'utf8')).toBe('# remote rules\n');
  });
});

describe('connection lost while a file is replaced through an aside copy (server refuses RNTO onto an existing file)', () => {
  const remoteNames = async (): Promise<string[]> => (await readdir(path.join(remoteFs, 'public_html'))).sort();
  const refuseOverwrite: MiniFtpOptions['override'] = (verb, arg, st) =>
    verb === 'RNTO' && st.renameFrom !== undefined && TEMP_RE.test(st.renameFrom) && existsSync(path.join(remoteFs, arg)) ? '553 Rename failed: file exists' : undefined;

  async function setup(dropAfter: MiniFtpOptions['dropAfter']): Promise<{ env: Environment; opts: FtpTransportOptions }> {
    await put(path.join(remoteFs, 'public_html'), { 'index.php': 'remote old' });
    await put(local, { 'index.php': 'local new version' });
    let dropped = false;
    return start({
      mlsd: true,
      mfmt: true,
      override: refuseOverwrite,
      dropAfter: (verb, arg, st) => {
        if (dropped || !dropAfter?.(verb, arg, st)) return false;
        dropped = true;
        return true;
      },
    });
  }

  it('lost right after the target was renamed aside: the aside copy is never deleted and is put back over a new connection', async () => {
    const { env, opts } = await setup((verb, arg) => verb === 'RNTO' && arg.includes('/.navette-old-'));
    const err = await withTransport(env, opts, (t) => errorOf(t.transferFiles(spec('push', false), createTestContext())));
    expect(err).toMatchObject({ code: 'FTP_DISCONNECTED' });
    expect((err as Error).message).toContain('its previous version was put back over a new connection');
    expect(await readFile(remote('index.php'), 'utf8')).toBe('remote old');
    expect(await remoteNames()).toEqual(['index.php']);
  });

  it('lost right after the new version was renamed into place: nothing is put back over it, the aside copy is kept and named', async () => {
    const { env, opts } = await setup((verb, _arg, st) => verb === 'RNTO' && st.renameFrom !== undefined && TEMP_RE.test(st.renameFrom));
    const err = await withTransport(env, opts, (t) => errorOf(t.transferFiles(spec('push', false), createTestContext())));
    expect(err).toMatchObject({ code: 'FTP_DISCONNECTED' });
    expect(await readFile(remote('index.php'), 'utf8')).toBe('local new version');
    const names = await remoteNames();
    const aside = names.find((n) => n.startsWith('.navette-old-'));
    expect(aside).toBeDefined();
    expect(names).toEqual([aside, 'index.php']);
    expect(await readFile(remote(aside!), 'utf8')).toBe('remote old');
    expect((err as Error).message).toContain(aside);
  });
});

describe.skipIf(!PHP_BIN)('the DB bridge temp upload is journaled before it starts', () => {
  let host: PhpHost | undefined;
  afterEach(async () => {
    await host?.stop();
    host = undefined;
  });

  it('a connection dropped after the STOR leaves a temp file that the next connection sweeps', async () => {
    host = await startPhpHost();
    const journalFile = path.join(base, 'ftp_bridges.json');
    const BRIDGE_TEMP_RE = /^\/public_html\/\.[a-z2-7]{32}_php\.navette-[0-9a-f]{8}\.tmp$/;
    let journalAtStor = '';
    let dropped = false;
    let refuseLogins = false;
    srv = await startMiniFtpServer({
      root: path.dirname(host.docroot),
      user: 'ftpuser',
      password: PASSWORD,
      security: 'plain',
      mlsd: true,
      chmod: true,
      // After the drop, the reconnection fails too (as when the process dies): only the next run cleans up.
      override: (verb) => (verb === 'USER' && refuseLogins ? '530 Login refused (test)' : undefined),
      dropAfter: (verb, arg) => {
        if (dropped || verb !== 'STOR' || !BRIDGE_TEMP_RE.test(arg)) return false;
        dropped = true;
        refuseLogins = true;
        journalAtStor = existsSync(journalFile) ? readFileSync(journalFile, 'utf8') : '';
        return true;
      },
    });
    const env: Environment = {
      id: 'env-ftp',
      name: 'staging',
      host: {
        type: 'ftp',
        host: '127.0.0.1',
        port: srv.port,
        user: 'ftpuser',
        root: '/public_html',
        secretRef: 'keychain:navette.ftp/x',
        publicUrl: host.url,
        security: 'plain',
        allowInsecureFtp: true,
      },
    };
    const opts: FtpTransportOptions = { home: base, bridgeJournalFile: journalFile, secretResolver: { resolve: () => Promise.resolve(PASSWORD) }, timeoutMs: 5000 };

    await withTransport(env, opts, async (t) => {
      await expect(t.dbTables(createTestContext())).rejects.toThrow();
    });
    const temp = srv.commands.find((c) => c.startsWith('STOR '))!.slice(5);
    expect(temp).toMatch(BRIDGE_TEMP_RE);
    expect(journalAtStor).toContain(path.posix.basename(temp)); // recorded before the upload started
    expect(await host.extraFiles()).toEqual([path.posix.basename(temp)]); // the dropped upload's leftover

    refuseLogins = false;
    const ctx = createTestContext();
    await withTransport(env, opts, (t) => t.connect(ctx));
    expect(await host.extraFiles()).toEqual([]);
    expect(srv.commands).toContain(`DELE ${temp}`);
    expect(ctx.lines.some((l) => l.startsWith('[warn]') && l.includes('Deleted a DB bridge left behind'))).toBe(true);
    expect((JSON.parse(await readFile(journalFile, 'utf8')) as { endpoints: object }).endpoints).toEqual({});
  });
});
