/*
 * FtpTransport files through the shared manifest diff (walkTree / diffTrees / applyDiff), against the
 * in-process FTP server with three server profiles: MLSD + MFMT (Pure-FTPd/ProFTPD-like), LIST + MDTM
 * + `MDTM <time> <path>` (vsftpd-like), and LIST only (mtime record). Each must push, pull, honour
 * delete and leave nothing to transfer on the next plan. Plus the DB bridge cleanup over a fake FTP
 * session + `php -S` (same harness as SFTP).
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FtpTransport, pinFtpTlsCertificate } from '../src/index.js';
import type { Environment, FileTransferSpec, FilterRule, FtpHost, FtpSession, FtpTransportOptions } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { makeSelfSignedCert, startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer, TestCert } from './helpers/mini-ftp-server.js';
import { exists, PHP_BIN, startPhpHost } from './helpers/php-bridge-host.js';
import type { PhpHost } from './helpers/php-bridge-host.js';

const PASSWORD = 'ftp-transport-pw';
const FILTERS: FilterRule[] = [
  { type: 'exclude', pattern: '/wp-config.php', source: 'default' },
  { type: 'exclude', pattern: '.git/', source: 'default' },
];

let cert: TestCert | undefined;
beforeAll(async () => {
  cert = await makeSelfSignedCert('ftp-wp.test');
});

const PROFILES: Array<{ name: string; server: Partial<MiniFtpOptions>; mtime: 'set' | 'record' }> = [
  { name: 'MLSD + MFMT (FTPS)', server: { security: 'explicit', mlsd: true, mdtm: true, mfmt: true, chmod: true }, mtime: 'set' },
  { name: 'LIST + MDTM-set, vsftpd-like (FTPS)', server: { security: 'explicit', mlsd: false, mdtm: true, mdtmSet: true, chmod: true }, mtime: 'set' },
  { name: 'LIST only, no MDTM, no SITE CHMOD (plain)', server: { security: 'plain', mlsd: false, mdtm: false }, mtime: 'record' },
];

describe.each(PROFILES)('FtpTransport files: $name', (profile) => {
  let base: string;
  let remoteFs: string;
  let localA: string;
  let localB: string;
  let srv: MiniFtpServer;
  let env: Environment;
  let opts: FtpTransportOptions;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'navette-ftp-transport-'));
    remoteFs = path.join(base, 'remote');
    localA = path.join(base, 'local-a');
    localB = path.join(base, 'local-b');
    await mkdir(path.join(remoteFs, 'public_html'), { recursive: true });
    await writeFile(path.join(remoteFs, 'public_html', 'wp-config.php'), '<?php // remote config\n');
    await mkdir(path.join(localA, 'wp-content/themes/t'), { recursive: true });
    await mkdir(path.join(localB), { recursive: true });
    await writeFile(path.join(localA, 'wp-config.php'), '<?php // local config\n');
    await writeFile(path.join(localA, 'index.php'), '<?php echo "local";\n');
    await writeFile(path.join(localA, 'wp-content/themes/t/style.css'), 'body{}\n');
    await writeFile(path.join(localA, 'wp-content/themes/t/big.bin'), Buffer.alloc(200_000, 3));
    await utimes(path.join(localA, 'index.php'), 1_700_000_001, 1_700_000_001);
    await symlink('style.css', path.join(localA, 'wp-content/themes/t/alias.css'));
    srv = await startMiniFtpServer({ root: remoteFs, user: 'ftpuser', password: PASSWORD, cert, ...profile.server } as MiniFtpOptions);
    const security = profile.server.security === 'plain' ? 'plain' : 'ftps-explicit';
    const host: FtpHost = {
      type: 'ftp',
      host: '127.0.0.1',
      port: srv.port,
      user: 'ftpuser',
      root: '/public_html',
      secretRef: 'keychain:navette.ftp/ftpuser@127.0.0.1:21',
      publicUrl: 'https://staging.example.test',
      security,
      ...(security === 'plain' ? { allowInsecureFtp: true } : {}),
    };
    env = { id: 'env-ftp', name: 'staging', host };
    const tlsPinsFile = path.join(base, 'pins.json');
    if (cert) await pinFtpTlsCertificate(tlsPinsFile, '127.0.0.1', srv.port, cert.fingerprint256);
    opts = {
      home: base,
      tlsPinsFile,
      mtimeRecordFile: path.join(base, 'ftp_mtimes.json'),
      bridgeJournalFile: path.join(base, 'ftp_bridges.json'),
      secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
      timeoutMs: 5000,
    };
  });

  afterAll(async () => {
    await srv?.close();
    if (base) await rm(base, { recursive: true, force: true });
  });

  const spec = (direction: 'push' | 'pull', localRoot: string, del = false): FileTransferSpec => ({ direction, localRoot, filters: FILTERS, delete: del });
  const remotePath = (rel: string): string => path.join(remoteFs, 'public_html', rel);

  it('pushes (symlinks skipped with a warning), then has nothing left to push', async () => {
    const t = new FtpTransport(env, opts);
    const ctx = createTestContext();
    try {
      const plan = await t.planFiles(spec('push', localA), ctx);
      expect(plan.changes.map((c) => `${c.action} ${c.path}`).sort()).toEqual([
        'add index.php',
        'add wp-content/',
        'add wp-content/themes/',
        'add wp-content/themes/t/',
        'add wp-content/themes/t/big.bin',
        'add wp-content/themes/t/style.css',
      ]);
      const res = await t.transferFiles(spec('push', localA), ctx);
      expect(res.counts).toMatchObject({ add: 3, update: 0, delete: 0, dirsAdded: 3 });
      expect(await readFile(remotePath('index.php'), 'utf8')).toBe('<?php echo "local";\n');
      expect((await readFile(remotePath('wp-content/themes/t/big.bin'))).length).toBe(200_000);
      expect(await readFile(remotePath('wp-config.php'), 'utf8')).toBe('<?php // remote config\n');
      expect(await exists(remotePath('wp-content/themes/t/alias.css'))).toBe(false);
      expect(ctx.lines.some((l) => l.includes('FTP cannot create symlinks: 1 skipped (wp-content/themes/t/alias.css)'))).toBe(true);
      if (profile.mtime === 'set') expect((await stat(remotePath('index.php'))).mtimeMs / 1000).toBe(1_700_000_001);
      // no temp files left
      const all = await readdir(path.join(remoteFs, 'public_html'), { recursive: true });
      expect(all.filter((n) => String(n).includes('.navette-'))).toEqual([]);

      const again = await t.planFiles(spec('push', localA), createTestContext());
      expect(again.counts).toMatchObject({ add: 0, update: 0, delete: 0 });
    } finally {
      await t.close();
    }
    // A new transport (new session) agrees: the mtime record is persisted, or the server kept the times.
    const t2 = new FtpTransport(env, opts);
    try {
      expect((await t2.planFiles(spec('push', localA), createTestContext())).counts).toMatchObject({ add: 0, update: 0, delete: 0 });
    } finally {
      await t2.close();
    }
    expect(await exists(path.join(base, 'ftp_mtimes.json'))).toBe(profile.mtime === 'record');
  });

  it('a local change is pushed again; a remote change is seen', async () => {
    const t = new FtpTransport(env, opts);
    try {
      await writeFile(path.join(localA, 'wp-content/themes/t/style.css'), 'body{color:red}\n');
      const plan = await t.planFiles(spec('push', localA), createTestContext());
      expect(plan.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['update wp-content/themes/t/style.css']);
      await t.transferFiles(spec('push', localA), createTestContext());
      expect(await readFile(remotePath('wp-content/themes/t/style.css'), 'utf8')).toBe('body{color:red}\n');
      expect((await t.planFiles(spec('push', localA), createTestContext())).counts.update).toBe(0);

      // Changed on the server (another size): the record no longer applies.
      await writeFile(remotePath('index.php'), '<?php echo "changed on the server";\n');
      const after = await t.planFiles(spec('push', localA), createTestContext());
      expect(after.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['update index.php']);
      await t.transferFiles(spec('push', localA), createTestContext());
      expect((await t.planFiles(spec('push', localA), createTestContext())).counts.update).toBe(0);
    } finally {
      await t.close();
    }
  });

  it('pulls into an empty docroot, then has nothing left to pull', async () => {
    const t = new FtpTransport(env, opts);
    try {
      const res = await t.transferFiles(spec('pull', localB), createTestContext());
      expect(res.counts.add).toBe(3);
      expect(await readFile(path.join(localB, 'wp-content/themes/t/style.css'), 'utf8')).toBe('body{color:red}\n');
      expect(await exists(path.join(localB, 'wp-config.php'))).toBe(false);
      expect((await t.planFiles(spec('pull', localB), createTestContext())).counts).toMatchObject({ add: 0, update: 0, delete: 0 });
    } finally {
      await t.close();
    }
  });

  it('delete in both directions; excluded files are never deleted', async () => {
    const t = new FtpTransport(env, opts);
    try {
      await writeFile(remotePath('wp-content/themes/t/remote-only.txt'), 'x');
      await mkdir(remotePath('wp-content/remote-dir'));
      await writeFile(remotePath('wp-content/remote-dir/f.txt'), 'y');
      const plan = await t.planFiles(spec('push', localA, true), createTestContext());
      expect(plan.changes.filter((c) => c.action === 'delete').map((c) => c.path).sort()).toEqual([
        'wp-content/remote-dir/',
        'wp-content/remote-dir/f.txt',
        'wp-content/themes/t/remote-only.txt',
      ]);
      await t.transferFiles(spec('push', localA, true), createTestContext());
      expect(await exists(remotePath('wp-content/themes/t/remote-only.txt'))).toBe(false);
      expect(await exists(remotePath('wp-content/remote-dir'))).toBe(false);
      expect(await exists(remotePath('wp-config.php'))).toBe(true);

      await writeFile(path.join(localB, 'local-only.txt'), 'z');
      await t.transferFiles(spec('pull', localB, true), createTestContext());
      expect(await exists(path.join(localB, 'local-only.txt'))).toBe(false);
    } finally {
      await t.close();
    }
  });

  it('downloadFiles (backups) keeps contents and mtimes; missing files are counted', async () => {
    const t = new FtpTransport(env, opts);
    const dest = path.join(base, 'backup');
    const ctx = createTestContext();
    try {
      const res = await t.downloadFiles(['index.php', 'wp-content/themes/t/style.css', 'gone.txt'], dest, ctx);
      expect(res.warnings).toEqual([]);
      expect(await readFile(path.join(dest, 'index.php'), 'utf8')).toBe('<?php echo "local";\n');
      if (profile.mtime === 'set') expect((await lstat(path.join(dest, 'index.php'))).mtimeMs / 1000).toBe(1_700_000_001);
      expect(ctx.lines.some((l) => l.includes('1 file(s) to back up no longer exist'))).toBe(true);
    } finally {
      await t.close();
    }
  });
});

describe('FtpTransport: wrong password and missing root', () => {
  let base: string;
  let srv: MiniFtpServer;
  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'navette-ftp-errors-'));
    await mkdir(path.join(base, 'remote', 'public_html'), { recursive: true });
    srv = await startMiniFtpServer({ root: path.join(base, 'remote'), user: 'ftpuser', password: PASSWORD, security: 'plain', mlsd: true });
  });
  afterAll(async () => {
    await srv?.close();
    if (base) await rm(base, { recursive: true, force: true });
  });
  const envFor = (root: string): Environment => ({
    id: 'e',
    name: 'staging',
    host: { type: 'ftp', host: '127.0.0.1', port: srv.port, user: 'ftpuser', root, secretRef: 'keychain:navette.ftp/x', publicUrl: 'https://s.example.test', security: 'plain', allowInsecureFtp: true },
  });

  it('FTP_AUTH_FAILED, the password never logged', async () => {
    const wrong = 'not-the-password-42';
    const t = new FtpTransport(envFor('/public_html'), { home: base, secretResolver: { resolve: () => Promise.resolve(wrong) } });
    const ctx = createTestContext();
    const secrets: string[] = [];
    ctx.addSecret = (s) => {
      if (s) secrets.push(s);
    };
    await expect(t.connect(ctx)).rejects.toMatchObject({ code: 'FTP_AUTH_FAILED' });
    expect(secrets).toContain(wrong);
    expect(ctx.lines.join('\n')).not.toContain(wrong);
    await t.close();
  });

  it('REMOTE_ROOT_MISSING', async () => {
    const t = new FtpTransport(envFor('/nope'), { home: base, secretResolver: { resolve: () => Promise.resolve(PASSWORD) } });
    await expect(t.connect(createTestContext())).rejects.toMatchObject({ code: 'REMOTE_ROOT_MISSING' });
    await t.close();
  });
});

describe.skipIf(!PHP_BIN)('FtpTransport bridge cleanup (fake FTP session + php -S)', () => {
  let host: PhpHost;
  let home: string;
  let env: Environment;
  beforeAll(async () => {
    host = await startPhpHost();
    home = await mkdtemp(path.join(tmpdir(), 'navette-ftp-home-'));
    env = {
      id: 'env-ftp',
      name: 'staging',
      host: { type: 'ftp', host: '127.0.0.1', port: 1, user: 'u', root: host.remoteRoot, secretRef: 'keychain:navette.test/u', publicUrl: host.url },
    };
  });
  afterAll(async () => {
    await host?.stop();
    await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    expect(await host.extraFiles()).toEqual([]);
  });

  const transport = (extra: Partial<FtpTransportOptions> = {}, failUnlink = false): FtpTransport =>
    new FtpTransport(env, {
      home,
      secretResolver: { resolve: () => Promise.resolve('not-used') },
      openSession: () => Promise.resolve(host.session({ failUnlink }) as unknown as FtpSession),
      ...extra,
    });

  it('removes the bridge after a DB error (no database here); journal under ftp_bridges.json', async () => {
    const t = transport();
    const ctx = createTestContext();
    try {
      await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' });
      const dest = path.join(home, 'dump.sql.gz');
      await expect(t.dbExport(dest, ctx)).rejects.toThrow(/database/i);
      expect(await exists(dest)).toBe(false);
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(t.leftoverBridges).toEqual([]);
    expect(await exists(path.join(home, '.navette', 'ftp_bridges.json'))).toBe(true);
    expect(await exists(path.join(home, '.navette', 'sftp_bridges.json'))).toBe(false);
  });

  it('removes the bridge when the job is cancelled while it is deployed', async () => {
    const ctx = createTestContext();
    let seen = '';
    const t = transport({
      onBridgeDeployed: (p) => {
        seen = p;
        ctx.abort();
      },
    });
    try {
      await expect(t.dbTables(ctx)).rejects.toThrow();
    } finally {
      await t.close();
    }
    expect(seen).toMatch(/^\/public_html\/[a-z2-7]{32}\.php$/);
    expect(await host.extraFiles()).toEqual([]);
  });

  it('falls back to a signed cleanup request when the FTP delete fails', async () => {
    const ctx = createTestContext();
    const t = transport({ onBridgeDeployed: () => ctx.abort() }, true);
    try {
      await expect(t.dbTables(ctx)).rejects.toThrow();
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(t.leftoverBridges).toEqual([]);
  });

  it('plain HTTP public URL on a non-loopback host: FTP_INSECURE_HTTP', async () => {
    const t = new FtpTransport(
      { ...env, host: { ...(env.host as FtpHost), publicUrl: 'http://staging.example.test' } },
      { home, secretResolver: { resolve: () => Promise.resolve('x') }, openSession: () => Promise.resolve(host.session() as unknown as FtpSession) },
    );
    try {
      await expect(t.dbTables(createTestContext())).rejects.toMatchObject({ code: 'FTP_INSECURE_HTTP' });
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
  });
});
