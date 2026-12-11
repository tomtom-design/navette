/*
 * T135 criterion 4: `navette env test <slug> <env>` runs the connection test of the environment's host type
 * (SSH, WP Engine, SFTP or FTP), prints it (or `--json`), and exits non-zero when the test throws, when the
 * root is missing or not WordPress, or (SSH / WP Engine) when WP-CLI is missing. The tests are injected
 * fakes (no connection), except one through core's real SSH test with a fake ssh binary. Temp data dir only.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NavetteError, SiteRegistry } from '@navette/core';
import type { FtpConnectionTest, JobContext, SftpConnectionTest, SshConnectionTest } from '@navette/core';
import { envCliDeps } from '../src/commands/env.js';
import { sshCliDeps } from '../src/commands/ssh.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let dir: string;
let dataDir: string;
let calls: Array<{ type: string; host: Record<string, unknown>; opts: Record<string, unknown>; ctx: boolean }>;

function memoryIO(env: NodeJS.ProcessEnv = { NAVETTE_DATA_DIR: dataDir }): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

const WP_ROOT = { path: '/sites/acme', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] };
const SSH_OK: SshConnectionTest = { hostKey: { status: 'known', fingerprint: 'SHA256:abc' }, root: WP_ROOT, wpCli: { ok: true, version: '3.0.1' } };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nv env test '));
  dataDir = path.join(dir, 'data');
  sshCliDeps.home = path.join(dir, 'home');
  calls = [];
  await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot: path.join(dir, 'acme', 'app', 'public'),
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'dev', host: { type: 'ssh', host: 'vps.example.test', port: 2222, user: 'deploy', root: '/sites/acme' } },
      { name: 'production', host: { type: 'wpengine', install: 'acmeprod' } },
      {
        name: 'cheap',
        host: { type: 'sftp', host: 'sftp.example.test', user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@sftp.example.test:22', publicUrl: 'https://cheap.example.test' },
      },
      {
        name: 'legacy',
        protected: true,
        host: { type: 'ftp', host: 'ftp.example.test', user: 'u', root: '/public_html', secretRef: 'keychain:navette.ftp/u@ftp.example.test:21', publicUrl: 'https://legacy.example.test' },
      },
    ],
  });
});

afterEach(async () => {
  for (const k of Object.keys(envCliDeps) as Array<keyof typeof envCliDeps>) delete envCliDeps[k];
  delete sshCliDeps.home;
  await rm(dir, { recursive: true, force: true });
});

function fakeSsh(result: SshConnectionTest | Error): void {
  envCliDeps.testSsh = (host, opts, ctx?: JobContext) => {
    calls.push({ type: 'ssh', host: { ...host }, opts: { ...opts }, ctx: ctx !== undefined });
    ctx?.info('Connecting (fake)');
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };
}

describe('navette env test', () => {
  it('SSH: runs the SSH test as a job with the identity settings from the environment, prints the result', async () => {
    fakeSsh(SSH_OK);
    const io = memoryIO({ NAVETTE_DATA_DIR: dataDir, NAVETTE_SSH_PUBKEY: '/keys/navette.pub' });
    expect(await runCli(['env', 'test', 'acme', 'dev'], io)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ type: 'ssh', host: { type: 'ssh', host: 'vps.example.test', root: '/sites/acme' }, ctx: true });
    expect(calls[0]!.opts.identity).toEqual({ publicKeyPath: '/keys/navette.pub' });
    expect(calls[0]!.opts.home).toBe(path.join(dir, 'home'));
    expect(io.stderr()).toContain('Connecting (fake)');
    const out = io.stdout();
    expect(out).toMatch(/Host key:\s+SHA256:abc \(known\)/);
    expect(out).toMatch(/Root:\s+\/sites\/acme: WordPress/);
    expect(out).toMatch(/WP-CLI:\s+3\.0\.1/);
    expect(out).toMatch(/^OK/m);
  });

  it('WP Engine: the SSH test too; --json prints ok, the host type and the result', async () => {
    fakeSsh({ ...SSH_OK, hostKey: { status: 'added', fingerprint: 'SHA256:new' } });
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'production', '--json'], io)).toBe(0);
    expect(calls[0]!.host).toMatchObject({ type: 'wpengine', install: 'acmeprod' });
    const json = JSON.parse(io.stdout()) as Record<string, unknown>;
    expect(json).toEqual({
      ok: true,
      site: 'acme',
      env: 'production',
      hostType: 'wpengine',
      problems: [],
      result: { ...SSH_OK, hostKey: { status: 'added', fingerprint: 'SHA256:new' } },
    });
  });

  it('SSH: says which known_hosts file a new key was saved to (or the known key was found in)', async () => {
    const kh = path.join(dir, 'home', '.ssh', 'known_hosts');
    fakeSsh({ ...SSH_OK, hostKey: { status: 'added', fingerprint: 'SHA256:new', knownHostsFile: kh } });
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'dev'], io)).toBe(0);
    expect(io.stdout()).toMatch(/Host key:\s+SHA256:new \(new: saved in ~\/\.ssh\/known_hosts\)/);

    fakeSsh({ ...SSH_OK, hostKey: { status: 'known', fingerprint: 'SHA256:abc', knownHostsFile: '/scratch/kh' } });
    const io2 = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'dev'], io2)).toBe(0);
    expect(io2.stdout()).toMatch(/Host key:\s+SHA256:abc \(known, in \/scratch\/kh\)/);
  });

  it('SFTP and FTP: their own tests with the data dir pin files and the environment protection', async () => {
    const sftpResult: SftpConnectionTest = { hostKey: { fingerprint: 'SHA256:sftp', pinned: 'new' }, root: { ...WP_ROOT, path: '/public_html' }, secret: { provider: 'keychain', value: 'ok' } };
    const ftpResult: FtpConnectionTest = {
      tls: { security: 'ftps-explicit', trust: 'pinned', protocol: 'TLSv1.3', fingerprint256: 'AB:CD' },
      root: { ...WP_ROOT, path: '/public_html' },
      secret: { provider: 'keychain', value: 'ok' },
    };
    envCliDeps.testSftp = (host, opts, ctx) => {
      calls.push({ type: 'sftp', host: { ...host }, opts: { ...opts }, ctx: ctx !== undefined });
      return Promise.resolve(sftpResult);
    };
    envCliDeps.testFtp = (host, opts, ctx) => {
      calls.push({ type: 'ftp', host: { ...host }, opts: { ...opts }, ctx: ctx !== undefined });
      return Promise.resolve(ftpResult);
    };
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'cheap'], io)).toBe(0);
    expect(calls[0]).toMatchObject({ type: 'sftp', host: { type: 'sftp', host: 'sftp.example.test' }, ctx: true });
    expect(calls[0]!.opts).toEqual({ knownHostsFile: path.join(dataDir, 'sftp_known_hosts.json'), protected: false });
    expect(io.stdout()).toMatch(/Host key:\s+SHA256:sftp \(new: pinned\)/);
    expect(io.stdout()).toMatch(/Password:\s+from the Keychain/);

    const io2 = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'legacy', '--json'], io2)).toBe(0);
    expect(calls[1]).toMatchObject({ type: 'ftp', host: { type: 'ftp' }, ctx: true });
    expect(calls[1]!.opts).toEqual({ tlsPinsFile: path.join(dataDir, 'ftp_tls_pins.json'), protected: true });
    expect(JSON.parse(io2.stdout())).toMatchObject({ ok: true, hostType: 'ftp', result: ftpResult });
  });

  it('exit code 1 when the root is missing, not WordPress, or WP-CLI is missing (SSH)', async () => {
    const cases: Array<[SshConnectionTest, RegExp]> = [
      [{ ...SSH_OK, root: { path: '/sites/acme', exists: false, looksLikeWordPress: false, found: [] } }, /\/sites\/acme does not exist/],
      [{ ...SSH_OK, root: { path: '/sites/acme', exists: true, looksLikeWordPress: false, found: ['wp-content'] } }, /\/sites\/acme is not a WordPress folder/],
      [{ ...SSH_OK, wpCli: { ok: false, problem: 'WP-CLI (wp) was not found on deploy@vps.example.test:2222.' } }, /WP-CLI \(wp\) was not found/],
    ];
    for (const [result, problem] of cases) {
      fakeSsh(result);
      const io = memoryIO();
      expect(await runCli(['env', 'test', 'acme', 'dev'], io)).toBe(1);
      expect(io.stdout()).toMatch(/^FAILED/m);
      expect(io.stdout()).toMatch(problem);
      expect(io.stderr()).toMatch(/^navette: connection test of acme\/dev failed/m);

      const json = memoryIO();
      expect(await runCli(['env', 'test', 'acme', 'dev', '--json'], json)).toBe(1);
      const parsed = JSON.parse(json.stdout()) as { ok: boolean; problems: string[] };
      expect(parsed.ok).toBe(false);
      expect(parsed.problems.join('\n')).toMatch(problem);
    }
  });

  it('a root that is not WordPress fails SFTP and FTP too (no WP-CLI there)', async () => {
    envCliDeps.testSftp = () => Promise.resolve({ hostKey: { fingerprint: 'SHA256:s', pinned: 'known' }, root: { path: '/', exists: true, looksLikeWordPress: false, found: [], suggestedRoots: ['/public_html'] } });
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'cheap'], io)).toBe(1);
    expect(io.stdout()).toMatch(/WordPress found in \/public_html/);
  });

  it('a test that throws: exit 1, the error code; --json prints it', async () => {
    fakeSsh(new NavetteError('SSH_AUTH_FAILED', 'deploy@vps.example.test:2222 refused the SSH key', {}));
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'dev'], io)).toBe(1);
    expect(io.stderr()).toMatch(/navette: SSH_AUTH_FAILED: deploy@vps\.example\.test:2222 refused the SSH key/);

    fakeSsh(new NavetteError('SSH_HOSTKEY_CHANGED', 'The host key changed', { details: { got: 'SHA256:a', expected: 'SHA256:b' } }));
    const json = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'dev', '--json'], json)).toBe(1);
    expect(JSON.parse(json.stdout())).toEqual({
      ok: false,
      site: 'acme',
      env: 'dev',
      hostType: 'ssh',
      error: { code: 'SSH_HOSTKEY_CHANGED', message: 'The host key changed', details: { got: 'SHA256:a', expected: 'SHA256:b' } },
    });
  });

  it('an unknown environment fails', async () => {
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'nope'], io)).toBe(1);
    expect(io.stderr()).toContain('has no environment "nope"');
  });

  it("without injected tests: core's SSH test, through a fake ssh binary", async () => {
    const bin = path.join(dir, 'ssh');
    await writeFile(
      bin,
      [
        '#!/bin/bash',
        'cat > /dev/null',
        "printf 'NAVETTE_TEST:shell\\nNAVETTE_TEST:exists\\nNAVETTE_TEST:dir\\nNAVETTE_TEST:wp-config.php\\nNAVETTE_TEST:wp-includes\\nNAVETTE_TEST:wp-content\\n\\nNAVETTE_WPCLI:3.0.1\\n'",
        `printf "debug1: Server host key: ssh-ed25519 SHA256:fake\\nWarning: Permanently added '[vps.example.test]:2222' (ED25519) to the list of known hosts.\\n" >&2`,
      ].join('\n') + '\n',
    );
    await chmod(bin, 0o755);
    envCliDeps.ssh = { sshPath: bin };
    const io = memoryIO();
    expect(await runCli(['env', 'test', 'acme', 'dev', '--json'], io)).toBe(0);
    expect(JSON.parse(io.stdout())).toMatchObject({ ok: true, result: { hostKey: { status: 'added', fingerprint: 'SHA256:fake' }, wpCli: { ok: true, version: '3.0.1' } } });
    expect(io.stderr()).toContain('Logged in as deploy');
  });
});
