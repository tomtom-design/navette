/*
 * T135 / T176 CLI e2e: `navette env test` against test/remotes. SSH and WP Engine through core's real SSH
 * test (ssh-wp, as a generic SSH host and as the fake WP Engine gateway); SFTP (sftp-wp) and FTP (ftp-wp,
 * ftp-strict) through core's real SFTP and FTP tests, with the password passed in (no Keychain entry).
 * Gated by NAVETTE_E2E=1; expects the remotes to be up. Under NAVETTE_E2E=1 a connection.json without its
 * `sftpWp` / `ftpWp` / `ftpStrict` entry FAILS the SFTP / FTP parts (re-run test/remotes/up.sh), never
 * skips them. Read-only on the remotes; host keys and pins go to a scratch data dir and a scratch
 * known_hosts file.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinFtpTlsCertificate, SiteRegistry, testFtpConnection, testSftpConnection } from '@navette/core';
import { envCliDeps } from '../src/commands/env.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';
import { composeFile, localSiteFixture } from '../../core/test/helpers/docker-local-target.js';

const E2E = process.env.NAVETTE_E2E === '1';

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string };
  sftpWp?: { host: string; port: number; user: string; password: string; root: string; url: string };
  ftpWp?: { host: string; port: number; user: string; password: string; root: string; url: string; tlsFingerprint256: string };
  ftpStrict?: { host: string; port: number; user: string; password: string; root: string; tlsFingerprint256: string };
}

function readConn(): Partial<Conn> {
  try {
    return JSON.parse(readFileSync(path.join(path.dirname(composeFile), 'connection.json'), 'utf8')) as Partial<Conn>;
  } catch {
    return {};
  }
}

const CONN = E2E ? readConn() : {};

/** The connection.json entry a suite needs: missing under NAVETTE_E2E=1 is a failure, not a skip. */
function requireConn<K extends keyof Conn>(key: K): NonNullable<Conn[K]> {
  const entry = CONN[key];
  if (!entry) throw new Error(`test/remotes connection.json has no "${key}" entry: re-run test/remotes/up.sh`);
  return entry;
}

type MemoryIO = CliIO & { stdout: () => string; stderr: () => string };

/** A scratch dir and data dir with the site `e2e-local` and the environments made for that dir. */
async function scratchSite(prefix: string, environments: (dir: string) => Array<Record<string, unknown>>): Promise<{ dir: string; dataDir: string; io: () => MemoryIO }> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const dataDir = path.join(dir, 'data');
  const { id: _id, environments: _e, createdAt: _c, updatedAt: _u, ...base } = localSiteFixture();
  await new SiteRegistry({ dataDir }).addSite({ ...base, environments: environments(dir) } as Parameters<SiteRegistry['addSite']>[0]);
  const io = (): MemoryIO => {
    const out: string[] = [];
    const err: string[] = [];
    return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
  };
  return { dir, dataDir, io };
}

describe.skipIf(!E2E)('navette env test e2e (ssh-wp)', () => {
  let dir: string;
  let io: () => MemoryIO;

  beforeAll(async () => {
    const conn = readConn() as Conn;
    // A scratch dir WITH a space: the known_hosts path is passed to ssh as one path (T176).
    ({ dir, io } = await scratchSite('nv env test e2e ', (d) => {
      const ssh = { identityFile: conn.sshWp.keyPath, options: { IdentityAgent: 'none', UserKnownHostsFile: path.join(d, 'known_hosts') } };
      const generic = { type: 'ssh' as const, host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user, root: conn.sshWp.root, ssh };
      return [
        { name: 'staging', host: { type: 'wpengine', install: 'testsite', gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user }, ssh } },
        { name: 'development', host: generic },
        { name: 'nocli', host: { ...generic, wpCliPath: 'navette-no-wp' } },
      ];
    }));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('a WP Engine and a generic SSH environment pass (exit 0)', async () => {
    const t = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging'], t)).toBe(0);
    expect(t.stdout(), t.stderr()).toMatch(/Host key:\s+SHA256:\S+ \(new: saved in /);
    expect(t.stdout()).toContain(`(new: saved in ${path.join(dir, 'known_hosts')})`);
    expect(t.stdout()).toMatch(/^OK/m);

    const j = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'development', '--json'], j)).toBe(0);
    expect(JSON.parse(j.stdout())).toMatchObject({
      ok: true,
      hostType: 'ssh',
      result: { hostKey: { status: 'known', knownHostsFile: path.join(dir, 'known_hosts') }, root: { looksLikeWordPress: true }, wpCli: { ok: true } },
    });
  });

  it('no WP-CLI: exit 1 with the reason', async () => {
    const t = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'nocli'], t)).toBe(1);
    expect(t.stdout()).toMatch(/WP-CLI \(navette-no-wp\) was not found/);
  });
});

describe.skipIf(!E2E)('navette env test e2e (sftp-wp)', () => {
  let dir: string;
  let dataDir: string;
  let io: () => MemoryIO;
  let sftp: NonNullable<Conn['sftpWp']>;

  beforeAll(async () => {
    sftp = requireConn('sftpWp');
    ({ dir, dataDir, io } = await scratchSite('nv-env-test-sftp-e2e-', () => [
      {
        name: 'staging',
        host: { type: 'sftp', host: sftp.host, port: sftp.port, user: sftp.user, root: sftp.root, secretRef: 'keychain:navette-e2e/sftpuser', publicUrl: sftp.url },
      },
    ]));
    // The password goes straight to core's real test: no Keychain entry.
    envCliDeps.testSftp = (host, opts, ctx) => testSftpConnection(host, { ...opts, password: sftp.password }, ctx);
  });

  afterAll(async () => {
    delete envCliDeps.testSftp;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('a new host key is pinned in the data dir (exit 0), then known; a changed key fails with SFTP_HOSTKEY_MISMATCH (exit 1)', async () => {
    const first = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging'], first), first.stderr()).toBe(0);
    expect(first.stdout()).toMatch(/Host key:\s+SHA256:\S+ \(new: pinned\)/);
    expect(first.stdout()).toMatch(/Password:\s+typed/);
    expect(first.stdout()).toMatch(/^OK/m);

    const again = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging', '--json'], again)).toBe(0);
    const res = JSON.parse(again.stdout()) as { ok: boolean; result: { hostKey: { fingerprint: string; pinned: string }; root: { looksLikeWordPress: boolean } } };
    expect(res).toMatchObject({ ok: true, hostType: 'sftp', result: { hostKey: { pinned: 'known' }, root: { looksLikeWordPress: true } } });

    const pinsFile = path.join(dataDir, 'sftp_known_hosts.json');
    const pins = JSON.parse(await readFile(pinsFile, 'utf8')) as { hosts: Record<string, { fingerprint: string }> };
    const forged = `SHA256:${'A'.repeat(43)}`;
    pins.hosts[`[${sftp.host}]:${sftp.port}`]!.fingerprint = forged;
    await writeFile(pinsFile, JSON.stringify(pins));

    const changed = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging'], changed)).toBe(1);
    expect(changed.stderr()).toMatch(/navette: SFTP_HOSTKEY_MISMATCH: /);
    const json = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging', '--json'], json)).toBe(1);
    expect(JSON.parse(json.stdout())).toMatchObject({
      ok: false,
      hostType: 'sftp',
      error: { code: 'SFTP_HOSTKEY_MISMATCH', details: { expectedFingerprint: forged, actualFingerprint: res.result.hostKey.fingerprint } },
    });
  });
});

describe.skipIf(!E2E)('navette env test e2e (ftp-wp, ftp-strict)', () => {
  let dir: string;
  let dataDir: string;
  let io: () => MemoryIO;
  let ftp: NonNullable<Conn['ftpWp']>;
  let strict: NonNullable<Conn['ftpStrict']>;

  beforeAll(async () => {
    ftp = requireConn('ftpWp');
    strict = requireConn('ftpStrict');
    const environments: Array<Record<string, unknown>> = [
      { name: 'staging', host: { type: 'ftp', host: ftp.host, port: ftp.port, user: ftp.user, root: ftp.root, secretRef: 'keychain:navette-e2e/ftpuser', publicUrl: ftp.url } },
      {
        name: 'strict',
        host: { type: 'ftp', host: strict.host, port: strict.port, user: strict.user, root: strict.root, secretRef: 'keychain:navette-e2e/ftpstrict', publicUrl: ftp.url },
      },
    ];
    ({ dir, dataDir, io } = await scratchSite('nv-env-test-ftp-e2e-', () => environments));
    // The password goes straight to core's real test: no Keychain entry.
    envCliDeps.testFtp = (host, opts, ctx) => testFtpConnection(host, { ...opts, password: host.port === strict.port ? strict.password : ftp.password }, ctx);
  });

  afterAll(async () => {
    delete envCliDeps.testFtp;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('ftp-wp: an unpinned certificate fails with FTP_TLS_UNTRUSTED (exit 1, nothing pinned); pinned, it passes (exit 0)', async () => {
    const untrusted = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging'], untrusted)).toBe(1);
    expect(untrusted.stderr()).toMatch(/navette: FTP_TLS_UNTRUSTED: /);
    const json = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging', '--json'], json)).toBe(1);
    expect(JSON.parse(json.stdout())).toMatchObject({
      ok: false,
      hostType: 'ftp',
      error: { code: 'FTP_TLS_UNTRUSTED', details: { host: ftp.host, port: ftp.port, fingerprint256: ftp.tlsFingerprint256 } },
    });

    const pinsFile = path.join(dataDir, 'ftp_tls_pins.json');
    await pinFtpTlsCertificate(pinsFile, ftp.host, ftp.port, ftp.tlsFingerprint256);
    const ok = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging'], ok), ok.stderr()).toBe(0);
    expect(ok.stdout()).toMatch(/Security:\s+FTPS explicit, TLSv1\.\d, certificate \S+ \(pinned\)/);
    expect(ok.stdout()).toMatch(/^OK/m);
    const okJson = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging', '--json'], okJson)).toBe(0);
    expect(JSON.parse(okJson.stdout())).toMatchObject({
      ok: true,
      hostType: 'ftp',
      result: { tls: { security: 'ftps-explicit', trust: 'pinned', fingerprint256: ftp.tlsFingerprint256 }, root: { looksLikeWordPress: true } },
    });
  });

  it('ftp-strict (TLS session reuse required): pinned, the connection and the root listing pass; exit 1 only for its root, not a WordPress folder', async () => {
    // ftp-strict has no database, hence no wp-config.php: the test connects and lists the root, then
    // reports the root as not WordPress (the CLI contract: exit 1), and nothing else.
    await pinFtpTlsCertificate(path.join(dataDir, 'ftp_tls_pins.json'), strict.host, strict.port, strict.tlsFingerprint256);
    const json = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'strict', '--json'], json), json.stderr()).toBe(1);
    expect(json.stderr()).not.toMatch(/navette: FTP_/);
    expect(JSON.parse(json.stdout())).toMatchObject({
      ok: false,
      hostType: 'ftp',
      problems: [expect.stringMatching(/^\/public_html is not a WordPress folder \(found only wp-includes, wp-content\)/)],
      result: {
        tls: { security: 'ftps-explicit', trust: 'pinned', fingerprint256: strict.tlsFingerprint256 },
        root: { path: strict.root, exists: true, looksLikeWordPress: false, found: ['wp-includes', 'wp-content'] },
      },
    });
  });
});
