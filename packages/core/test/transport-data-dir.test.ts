/*
 * T108 criterion 5 (core part): one location for the FTP/SFTP transport files, Navette's data dir.
 * `TransportOptions.dataDir` gives the defaults of ftp_tls_pins.json, ftp_bridges.json, ftp_mtimes.json,
 * sftp_bridges.json and sftp_known_hosts.json (explicit per-file options still win); the files of
 * ~/.navette are copied there once (0600), the originals left alone. A pin or bridge record file the data dir
 * already has is merged entry by entry (T116 item 6: a union, newest wins per entry, atomic 0600); the
 * other files are never written over. Temp HOME and data dir only.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bridgeEndpointKey, createTransport, HOME_MIGRATION_MARKER, migrateTransportFilesFromHome, pendingBridgeLeftovers, TRANSPORT_DATA_FILES, transportDataFile } from '../src/index.js';
import type { Environment, FtpConnectOptions, FtpHost, FtpSession, FtpTransport, SftpConnectOptions, SftpSession, TransportOptions } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpServer } from './helpers/mini-ftp-server.js';

const PASSWORD = 'Data-Dir-Test-Pw';
const PUBLIC_URL = 'https://staging.example.test';

let base: string;

const ftpEnv = (port = 2121): Environment => ({
  id: 'env-ftp',
  name: 'staging',
  host: {
    type: 'ftp',
    host: '127.0.0.1',
    port,
    user: 'u',
    root: '/public_html',
    secretRef: 'keychain:navette.ftp/u@127.0.0.1:21',
    publicUrl: PUBLIC_URL,
    security: 'plain',
    allowInsecureFtp: true,
  },
});

const sftpEnv: Environment = {
  id: 'env-sftp',
  name: 'staging',
  host: { type: 'sftp', host: '127.0.0.1', port: 2222, user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@127.0.0.1:22', publicUrl: PUBLIC_URL },
};

const secretResolver = { resolve: () => Promise.resolve(PASSWORD) };

/** A fresh temp HOME (with ~/.navette) and data dir. */
async function dirs(): Promise<{ home: string; dataDir: string }> {
  const root = await mkdtemp(path.join(base, 'case-'));
  const home = path.join(root, 'home');
  await mkdir(path.join(home, '.navette'), { recursive: true });
  return { home, dataDir: path.join(root, 'Navette') };
}

class Stop extends Error {}

/** The options the transport would open its session with (the session itself is never opened). */
async function ftpConnectOptions(opts: TransportOptions): Promise<FtpConnectOptions> {
  let seen: FtpConnectOptions | undefined;
  const t = createTransport(ftpEnv(), {
    ...opts,
    ftp: {
      secretResolver,
      ...opts.ftp,
      openSession: (o: FtpConnectOptions): Promise<FtpSession> => {
        seen = o;
        return Promise.reject(new Stop('stop'));
      },
    },
  });
  await expect(t.planFiles({ direction: 'pull', localRoot: base, filters: [], delete: false }, createTestContext())).rejects.toBeInstanceOf(Stop);
  await t.close();
  return seen!;
}

async function sftpConnectOptions(opts: TransportOptions): Promise<SftpConnectOptions> {
  let seen: SftpConnectOptions | undefined;
  const t = createTransport(sftpEnv, {
    ...opts,
    sftp: {
      secretResolver,
      ...opts.sftp,
      openSession: (o: SftpConnectOptions): Promise<SftpSession> => {
        seen = o;
        return Promise.reject(new Stop('stop'));
      },
    },
  });
  await expect(t.planFiles({ direction: 'pull', localRoot: base, filters: [], delete: false }, createTestContext())).rejects.toBeInstanceOf(Stop);
  await t.close();
  return seen!;
}

const mode = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-transport-data-dir-'));
});

afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

describe('transport files in the data dir (T108 criterion 5)', () => {
  it('FTP pins and SFTP known hosts default to the data dir; explicit files still win', async () => {
    const { home, dataDir } = await dirs();
    const ftp = await ftpConnectOptions({ dataDir, migrateFromHome: false, ftp: { home } });
    expect(ftp.tlsPinsFile).toBe(path.join(dataDir, 'ftp_tls_pins.json'));
    const sftp = await sftpConnectOptions({ dataDir, migrateFromHome: false, sftp: { home } });
    expect(sftp.knownHostsFile).toBe(path.join(dataDir, 'sftp_known_hosts.json'));

    const explicit = path.join(base, 'explicit-pins.json');
    expect((await ftpConnectOptions({ dataDir, ftp: { home, tlsPinsFile: explicit } })).tlsPinsFile).toBe(explicit);
  });

  it('FTP bridge records and modification times are written to the data dir', async () => {
    const { home, dataDir } = await dirs();
    const remote = await mkdtemp(path.join(base, 'remote-'));
    await mkdir(path.join(remote, 'public_html'), { recursive: true });
    const local = await mkdtemp(path.join(base, 'local-'));
    await writeFile(path.join(local, 'index.php'), '<?php // local\n');
    // No MFMT: the server cannot keep modification times, Navette records them (ftp_mtimes.json).
    const srv: MiniFtpServer = await startMiniFtpServer({ root: remote, user: 'u', password: PASSWORD, security: 'plain', mlsd: true, mdtm: true, chmod: true });
    let journalAtDeploy = '';
    const bridgeFetch = ((_u: unknown, init?: RequestInit) => {
      const action = new Headers(init?.headers).get('x-navette-action');
      if (!action) return Promise.reject(new TypeError('fetch failed (test: no network)'));
      const body = action === 'tables' ? { ok: true, tables: [] } : { ok: true };
      return Promise.resolve(
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'x-navette-bridge': '1', 'x-navette-time': String(Math.floor(Date.now() / 1000)) } }),
      );
    }) as typeof fetch;
    const t = createTransport(ftpEnv(srv.port), {
      dataDir,
      migrateFromHome: false,
      ftp: {
        home,
        secretResolver,
        fetch: bridgeFetch,
        onBridgeDeployed: async () => {
          journalAtDeploy = await readFile(path.join(dataDir, 'ftp_bridges.json'), 'utf8');
        },
      },
    }) as FtpTransport;
    try {
      await t.transferFiles({ direction: 'push', localRoot: local, filters: [], delete: false }, createTestContext());
      await t.dbTables(createTestContext());
    } finally {
      await t.close();
      await srv.close();
    }
    expect(journalAtDeploy).toMatch(/[a-z2-7]{32}\.php/);
    expect(await readFile(path.join(dataDir, 'ftp_mtimes.json'), 'utf8')).toContain('index.php');
    for (const name of ['ftp_bridges.json', 'ftp_mtimes.json']) {
      await expect(stat(path.join(home, '.navette', name))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('migration: copies the ~/.navette files the data dir lacks, once, 0600, never overwriting, originals kept', async () => {
    const { home, dataDir } = await dirs();
    const homeFile = (n: string): string => path.join(home, '.navette', n);
    await writeFile(homeFile('ftp_tls_pins.json'), '{"version":1,"pins":{"127.0.0.1:21":{"fingerprint256":"AA","addedAt":"2026-01-01T00:00:00.000Z"}}}\n', { mode: 0o644 });
    await writeFile(homeFile('sftp_known_hosts.json'), '{"from":"home"}\n');
    await writeFile(homeFile('ftp_mtimes.json'), '{"from":"home mtimes"}\n');
    await writeFile(homeFile('unrelated.json'), '{}\n');
    await mkdir(dataDir, { recursive: true });
    // ftp_mtimes.json is per-file state, never merged: an existing one is kept as it is.
    await writeFile(path.join(dataDir, 'ftp_mtimes.json'), '{"from":"data dir"}\n');

    // Through a transport: before its first connection.
    await ftpConnectOptions({ dataDir, ftp: { home } });

    expect(await readFile(path.join(dataDir, 'ftp_tls_pins.json'), 'utf8')).toBe(await readFile(homeFile('ftp_tls_pins.json'), 'utf8'));
    expect(await mode(path.join(dataDir, 'ftp_tls_pins.json'))).toBe(0o600);
    expect(await readFile(path.join(dataDir, 'sftp_known_hosts.json'), 'utf8')).toBe('{"from":"home"}\n');
    expect(await mode(path.join(dataDir, 'sftp_known_hosts.json'))).toBe(0o600);
    expect(await readFile(path.join(dataDir, 'ftp_mtimes.json'), 'utf8')).toBe('{"from":"data dir"}\n'); // not overwritten
    await expect(stat(path.join(dataDir, 'unrelated.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    // Originals left alone.
    expect(await readFile(homeFile('ftp_mtimes.json'), 'utf8')).toBe('{"from":"home mtimes"}\n');
    expect(await mode(homeFile('ftp_tls_pins.json'))).toBe(0o644);

    // Once: a file removed from the data dir later is not copied again.
    await unlink(path.join(dataDir, 'sftp_known_hosts.json'));
    expect((await migrateTransportFilesFromHome(dataDir, { home })).copied).toEqual([]);
    await sftpConnectOptions({ dataDir, sftp: { home } });
    await expect(stat(path.join(dataDir, 'sftp_known_hosts.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('migration merges pins and bridge records into the data dir files that exist (T116 item 6): a union, newest wins per entry, atomic 0600', async () => {
    const { home, dataDir } = await dirs();
    const homeFile = (n: string): string => path.join(home, '.navette', n);
    const dataFile = (n: string): string => path.join(dataDir, n);
    const OLD = '2026-01-01T00:00:00.000Z';
    const MID = '2026-03-01T00:00:00.000Z';
    const NEW = '2026-06-01T00:00:00.000Z';
    // SFTP host keys: a pinned only by the CLI (home), d only by the app (data dir); b newer at home, c newer in the data dir.
    await writeFile(
      homeFile('sftp_known_hosts.json'),
      JSON.stringify({
        version: 1,
        hosts: {
          '[a.example.test]:22': { fingerprint: 'SHA256:home-a', addedAt: OLD },
          '[b.example.test]:22': { fingerprint: 'SHA256:home-b', addedAt: NEW },
          '[c.example.test]:22': { fingerprint: 'SHA256:home-c', addedAt: OLD },
        },
      }),
    );
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      dataFile('sftp_known_hosts.json'),
      JSON.stringify({
        version: 1,
        hosts: {
          '[b.example.test]:22': { fingerprint: 'SHA256:data-b', addedAt: MID },
          '[c.example.test]:22': { fingerprint: 'SHA256:data-c', addedAt: NEW },
          '[d.example.test]:22': { fingerprint: 'SHA256:data-d', addedAt: MID },
        },
      }),
      { mode: 0o644 },
    );
    // FTPS pins: one only at home, one older at home.
    await writeFile(
      homeFile('ftp_tls_pins.json'),
      JSON.stringify({ version: 1, pins: { '[a.example.test]:21': { fingerprint256: 'AA', addedAt: OLD }, '[b.example.test]:21': { fingerprint256: 'B0', addedAt: OLD } } }),
    );
    await writeFile(dataFile('ftp_tls_pins.json'), JSON.stringify({ version: 1, pins: { '[b.example.test]:21': { fingerprint256: 'B1', addedAt: NEW } } }));
    // Bridge records: home still under the pre-T108 label; one path in both (newest wins), one in each.
    const key = bridgeEndpointKey({ host: 'files.example.test', port: 21, user: 'deploy', root: '/public_html' });
    const rec = (c: string, recordedAt: string, pid: number): Record<string, unknown> => ({
      path: `/public_html/${c.repeat(32)}.php`,
      stateFile: `.nvb-${'a'.repeat(32)}`,
      expires: 1,
      pid,
      recordedAt,
    });
    await writeFile(
      homeFile('ftp_bridges.json'),
      JSON.stringify({ version: 1, endpoints: { 'ftpes://deploy@files.example.test/public_html': [rec('x', OLD, 1), rec('y', OLD, 1)] } }),
    );
    await writeFile(dataFile('ftp_bridges.json'), JSON.stringify({ version: 1, endpoints: { [key]: [rec('x', NEW, 2), rec('z', MID, 2)] } }));

    const res = await migrateTransportFilesFromHome(dataDir, { home });
    expect(res.errors).toEqual([]);
    expect([...res.merged].sort()).toEqual(['ftp_bridges.json', 'ftp_tls_pins.json', 'sftp_known_hosts.json']);

    const known = JSON.parse(await readFile(dataFile('sftp_known_hosts.json'), 'utf8')) as { hosts: Record<string, { fingerprint: string }> };
    expect(Object.fromEntries(Object.entries(known.hosts).map(([k, v]) => [k, v.fingerprint]))).toEqual({
      '[a.example.test]:22': 'SHA256:home-a',
      '[b.example.test]:22': 'SHA256:home-b',
      '[c.example.test]:22': 'SHA256:data-c',
      '[d.example.test]:22': 'SHA256:data-d',
    });
    const pins = JSON.parse(await readFile(dataFile('ftp_tls_pins.json'), 'utf8')) as { pins: Record<string, { fingerprint256: string }> };
    expect(Object.fromEntries(Object.entries(pins.pins).map(([k, v]) => [k, v.fingerprint256]))).toEqual({ '[a.example.test]:21': 'AA', '[b.example.test]:21': 'B1' });
    const bridges = JSON.parse(await readFile(dataFile('ftp_bridges.json'), 'utf8')) as { endpoints: Record<string, Array<{ path: string; pid: number }>> };
    expect(Object.keys(bridges.endpoints)).toEqual([key]);
    expect(Object.fromEntries(bridges.endpoints[key]!.map((e) => [path.posix.basename(e.path, '.php')[0], e.pid]))).toEqual({ x: 2, y: 1, z: 2 });
    for (const n of ['sftp_known_hosts.json', 'ftp_tls_pins.json', 'ftp_bridges.json']) expect(await mode(dataFile(n))).toBe(0o600);
    // What the transports read.
    const ftpHost: FtpHost = { type: 'ftp', host: 'files.example.test', user: 'deploy', root: '/public_html', secretRef: 'keychain:navette.ftp/deploy@files.example.test:21', publicUrl: PUBLIC_URL };
    expect(await pendingBridgeLeftovers(ftpHost, { dataDir })).toHaveLength(3);

    // Once.
    expect(await migrateTransportFilesFromHome(dataDir, { home })).toEqual({ copied: [], merged: [], errors: [] });
  });

  it('migration never merges a damaged pin file: reported, the data dir file untouched, tried again next time', async () => {
    const { home, dataDir } = await dirs();
    await writeFile(path.join(home, '.navette', 'sftp_known_hosts.json'), '{"from":"home"}\n');
    await mkdir(dataDir, { recursive: true });
    const good = JSON.stringify({ version: 1, hosts: { '[d.example.test]:22': { fingerprint: 'SHA256:data-d', addedAt: '2026-03-01T00:00:00.000Z' } } });
    await writeFile(path.join(dataDir, 'sftp_known_hosts.json'), good);
    const res = await migrateTransportFilesFromHome(dataDir, { home });
    expect(res.errors).toEqual([expect.stringMatching(/^cannot merge .*sftp_known_hosts\.json into .*: the ~\/\.navette copy is not a valid pin file \(version: /)]);
    expect(res.merged).toEqual([]);
    expect(await readFile(path.join(dataDir, 'sftp_known_hosts.json'), 'utf8')).toBe(good);
    await expect(stat(path.join(dataDir, HOME_MIGRATION_MARKER))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('migration off (migrateFromHome: false), and the list of files it covers', async () => {
    const { home, dataDir } = await dirs();
    await writeFile(path.join(home, '.navette', 'ftp_tls_pins.json'), '{}\n');
    await ftpConnectOptions({ dataDir, migrateFromHome: false, ftp: { home } });
    await expect(stat(path.join(dataDir, 'ftp_tls_pins.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect([...TRANSPORT_DATA_FILES].sort()).toEqual(['ftp_bridges.json', 'ftp_mtimes.json', 'ftp_tls_pins.json', 'sftp_bridges.json', 'sftp_known_hosts.json']);
  });
});

describe('no data dir given: the default data dir, the one the app and the CLI share (T108 review #8)', () => {
  /** The default data dir under a (test) home. */
  const appSupport = (home: string): string => path.join(home, 'Library', 'Application Support', 'Navette');

  /** Runs `fn` with HOME and NAVETTE_DATA_DIR set (restored afterwards): nothing reaches the real ones. */
  async function withEnv<T>(env: { HOME: string; NAVETTE_DATA_DIR?: string }, fn: () => Promise<T>): Promise<T> {
    const prev = { HOME: process.env.HOME, NAVETTE_DATA_DIR: process.env.NAVETTE_DATA_DIR };
    process.env.HOME = env.HOME;
    if (env.NAVETTE_DATA_DIR === undefined) delete process.env.NAVETTE_DATA_DIR;
    else process.env.NAVETTE_DATA_DIR = env.NAVETTE_DATA_DIR;
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it('the transport files default to the default data dir (not ~/.navette), and ~/.navette is migrated there once', async () => {
    const { home } = await dirs();
    await writeFile(path.join(home, '.navette', 'ftp_tls_pins.json'), '{"from":"home"}\n');
    const ftp = await ftpConnectOptions({ ftp: { home } });
    expect(ftp.tlsPinsFile).toBe(path.join(appSupport(home), 'ftp_tls_pins.json'));
    expect(await readFile(path.join(appSupport(home), 'ftp_tls_pins.json'), 'utf8')).toBe('{"from":"home"}\n');
    expect(await mode(path.join(appSupport(home), HOME_MIGRATION_MARKER))).toBe(0o600);
    const sftp = await sftpConnectOptions({ sftp: { home } });
    expect(sftp.knownHostsFile).toBe(path.join(appSupport(home), 'sftp_known_hosts.json'));
    expect(transportDataFile('ftp_bridges.json', { home })).toBe(path.join(appSupport(home), 'ftp_bridges.json'));
  });

  it('NAVETTE_DATA_DIR set: the files go there, and it never receives the ~/.navette files', async () => {
    const { home } = await dirs();
    await writeFile(path.join(home, '.navette', 'ftp_tls_pins.json'), '{}\n');
    const scratch = await mkdtemp(path.join(base, 'scratch-data-'));
    await withEnv({ HOME: home, NAVETTE_DATA_DIR: scratch }, async () => {
      expect((await ftpConnectOptions({})).tlsPinsFile).toBe(path.join(scratch, 'ftp_tls_pins.json'));
      expect((await sftpConnectOptions({})).knownHostsFile).toBe(path.join(scratch, 'sftp_known_hosts.json'));
    });
    expect(await readdir(scratch)).toEqual([]);
  });

  it('a transport whose files are all explicit never touches the default data dir', async () => {
    const { home } = await dirs();
    await writeFile(path.join(home, '.navette', 'ftp_tls_pins.json'), '{}\n');
    const own = (n: string): string => path.join(base, `explicit-${n}`);
    await ftpConnectOptions({ ftp: { home, tlsPinsFile: own('pins'), bridgeJournalFile: own('bridges'), mtimeRecordFile: own('mtimes') } });
    await expect(stat(appSupport(home))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('pendingBridgeLeftovers reads the same default record as the transports', async () => {
    const { home } = await dirs();
    const scratch = await mkdtemp(path.join(base, 'scratch-leftovers-'));
    const host = ftpEnv().host as FtpHost;
    const e = { path: `/public_html/${'a'.repeat(32)}.php`, stateFile: `.nvb-${'a'.repeat(32)}`, expires: 1, pid: 1, recordedAt: '2026-12-01T00:00:00.000Z' };
    const key = bridgeEndpointKey({ host: host.host, port: host.port!, user: host.user, root: host.root });
    await writeFile(path.join(scratch, 'ftp_bridges.json'), JSON.stringify({ version: 1, endpoints: { [key]: [e] } }));
    await withEnv({ HOME: home, NAVETTE_DATA_DIR: scratch }, async () => {
      expect(await pendingBridgeLeftovers(host)).toEqual([{ path: e.path, recordedAt: e.recordedAt }]);
    });
  });
});
