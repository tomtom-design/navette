/*
 * T108 criterion 5 (CLI part): `navette ftp trust <site> <env>` connects TLS-only (no login), shows the
 * certificate (SHA-256 fingerprint, subject, issuer, validity), asks the user to type "trust" and pins it in
 * <dataDir>/ftp_tls_pins.json (`--yes` for scripts); a host trusted through the system CAs pins nothing.
 * The CLI's transport options use the data dir, migrating from ~/.navette only for the default one.
 * In-process FTPS server (core test helper) and a fake prompt; temp data dir only.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultDataDir, ftpTlsPin, FtpSession, SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { ftpCliDeps } from '../src/commands/ftp.js';
import { cliTransportOptions } from '../src/commands/ssh.js';
import { cliDataDir } from '../src/context.js';
import type { CliIO } from '../src/io.js';
import { makeSelfSignedCert, startMiniFtpServer } from '../../core/test/helpers/mini-ftp-server.js';
import type { MiniFtpServer, TestCert } from '../../core/test/helpers/mini-ftp-server.js';

const PASSWORD = 'Trust-Cli-Test-Pw';

let dir: string;
let dataDir: string;
let cert: TestCert | undefined;
let srv: MiniFtpServer | undefined;
let prompts: string[];
let answers: string[];

function memoryIO(env: NodeJS.ProcessEnv = { NAVETTE_DATA_DIR: dataDir }): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env,
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

const pinsFile = (): string => path.join(dataDir, 'ftp_tls_pins.json');

beforeAll(async () => {
  cert = await makeSelfSignedCert('ftp.example.test');
  if (!cert) return;
  const remote = await mkdtemp(path.join(tmpdir(), 'navette-ftp-cli-remote-'));
  srv = await startMiniFtpServer({ root: remote, user: 'u', password: PASSWORD, security: 'explicit', cert });
});

afterAll(async () => {
  await srv?.close();
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-cli-'));
  dataDir = path.join(dir, 'data');
  const registry = new SiteRegistry({ dataDir });
  await registry.addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot: path.join(dir, 'acme', 'app', 'public'),
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      {
        name: 'staging',
        host: { type: 'ftp', host: '127.0.0.1', port: srv?.port ?? 2121, user: 'u', root: '/public_html', secretRef: 'keychain:navette.ftp/u@127.0.0.1:21', publicUrl: 'https://staging.example.test', security: 'ftps-explicit' },
      },
      {
        name: 'legacy',
        host: { type: 'ftp', host: '127.0.0.1', port: 2121, user: 'u', root: '/public_html', secretRef: 'keychain:navette.ftp/u@127.0.0.1:21', publicUrl: 'https://legacy.example.test', security: 'plain', allowInsecureFtp: true },
      },
      { name: 'production', host: { type: 'wpengine', install: 'acmeprod' } },
    ],
  });
  prompts = [];
  answers = [];
  ftpCliDeps.prompt = (q) => {
    prompts.push(q);
    return Promise.resolve(answers.shift() ?? '');
  };
});

afterEach(async () => {
  delete ftpCliDeps.prompt;
  delete ftpCliDeps.inspect;
  await rm(dir, { recursive: true, force: true });
});

describe('navette ftp trust (T108)', () => {
  it('shows the certificate, asks to type "trust", pins it in the data dir; no login', async () => {
    if (!cert || !srv) return; // no openssl
    const before = srv.commands.length;
    answers = ['trust'];
    const io = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'staging'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain(cert.fingerprint256);
    expect(out).toMatch(/Subject: +CN=ftp\.example\.test/);
    expect(out).toMatch(/Issuer: +CN=ftp\.example\.test/);
    expect(out).toMatch(/Valid: +\d{4}-\d\d-\d\dT.* to \d{4}-\d\d-\d\dT/);
    expect(out).toContain('self-signed');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"trust"');
    expect(out).toContain(`Pinned the certificate of 127.0.0.1:${srv.port} in ${pinsFile()}`);
    expect(await ftpTlsPin(pinsFile(), '127.0.0.1', srv.port)).toBe(cert.fingerprint256);
    expect((await stat(pinsFile())).mode & 0o777).toBe(0o600);
    const sent = srv.commands.slice(before);
    expect(sent).toContain('AUTH TLS');
    expect(sent.some((c) => /^(USER|PASS)\b/.test(c))).toBe(false);
    // The pin is the one transports use: a session now opens.
    const session = await FtpSession.open({ host: '127.0.0.1', port: srv.port, username: 'u', password: PASSWORD, security: 'ftps-explicit', tlsPinsFile: pinsFile() });
    expect(session.tls.trust).toBe('pinned');
    await session.end();

    // Asked again: already trusted, nothing to confirm.
    const again = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'staging'], again)).toBe(0);
    expect(again.stdout()).toContain('Already trusted');
    expect(prompts).toHaveLength(1);
  });

  it('anything but "trust" pins nothing', async () => {
    if (!cert || !srv) return;
    answers = ['yes'];
    const io = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'staging'], io)).toBe(0);
    expect(io.stdout()).toContain('Nothing pinned.');
    await expect(readFile(pinsFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('--yes pins without asking; without it, a non-interactive run refuses', async () => {
    if (!cert || !srv) return;
    delete ftpCliDeps.prompt; // not a TTY under vitest: no prompt
    const refused = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'staging'], refused)).toBe(1);
    expect(refused.stderr()).toContain('--yes');
    await expect(readFile(pinsFile())).rejects.toMatchObject({ code: 'ENOENT' });

    const io = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'staging', '--yes'], io)).toBe(0);
    expect(await ftpTlsPin(pinsFile(), '127.0.0.1', srv.port)).toBe(cert.fingerprint256);
  });

  it('a certificate valid through the system CAs: says so and pins nothing', async () => {
    ftpCliDeps.inspect = (o) =>
      Promise.resolve({
        host: o.host,
        port: o.port,
        security: 'ftps-explicit',
        authorized: true,
        cert: { fingerprint256: 'AB:'.repeat(31) + 'AB', subject: 'CN=ftp.example.test', issuer: 'CN=Example CA', validFrom: '2026-01-01T00:00:00.000Z', validTo: '2027-01-01T00:00:00.000Z' },
      });
    const io = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'staging', '--yes'], io)).toBe(0);
    expect(io.stdout()).toContain('trusted through the system certificate authorities: nothing to pin');
    expect(prompts).toEqual([]);
    await expect(readFile(pinsFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('plain FTP and non-FTP environments are refused', async () => {
    let called = false;
    ftpCliDeps.inspect = () => {
      called = true;
      return Promise.reject(new Error('not expected'));
    };
    const plain = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'legacy'], plain)).toBe(1);
    expect(plain.stderr()).toMatch(/plain FTP/);
    const wpe = memoryIO();
    expect(await runCli(['ftp', 'trust', 'acme', 'production'], wpe)).toBe(1);
    expect(wpe.stderr()).toMatch(/not an FTP environment/);
    expect(called).toBe(false);
  });
});

describe('CLI transport options: the data dir (T108)', () => {
  it('migrates from ~/.navette only for the default data dir', () => {
    expect(cliDataDir(memoryIO({ NAVETTE_DATA_DIR: '/tmp/navette-scratch' }))).toEqual({ dataDir: defaultDataDir({ NAVETTE_DATA_DIR: '/tmp/navette-scratch' }), isDefault: false });
    expect(cliDataDir(memoryIO({}), '/tmp/other')).toEqual({ dataDir: '/tmp/other', isDefault: false });
    expect(cliDataDir(memoryIO({}))).toEqual({ dataDir: defaultDataDir({}), isDefault: true });

    const io = memoryIO();
    const opts = cliTransportOptions(io, {}, cliDataDir(io));
    expect(opts).toMatchObject({ dataDir, migrateFromHome: false });
    expect(cliTransportOptions(memoryIO({}), {}, cliDataDir(memoryIO({})))).toMatchObject({ dataDir: defaultDataDir({}), migrateFromHome: true });
  });
});
