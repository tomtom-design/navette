/*
 * T136 follow-up: an SFTP/FTP (DB bridge) import that stops once its first statements were sent may have left
 * the remote database half imported. Its error says so (`details.importStarted`, as over SSH), so a push names
 * the database backup taken before it and the remote restore command. FTP through the in-process mini server,
 * the DB bridge answered by a fake fetch: no network, no real host.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeSync, FtpTransport, NavetteError, planSync, readSyncHistory, SiteSchema } from '../src/index.js';
import type { Environment, FtpHost, FtpTransportOptions, Site } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { DUMP, FakeLocal } from './helpers/fake-sync.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpServer } from './helpers/mini-ftp-server.js';

const PASSWORD = 'Import-Started-Test-Pw';
const PUBLIC_URL = 'https://staging.example.test';

/** A dump of many statements: several import requests at a small chunk size. */
const LONG_DUMP = ['CREATE TABLE `wp_x` (id int);', ...Array.from({ length: 40 }, (_, i) => `INSERT INTO \`wp_x\` VALUES (${i});`), '-- Dump completed on 2026-12-12', ''].join('\n');

let base: string;
const servers: MiniFtpServer[] = [];

function bridgeResponse(body: string | ReadableStream<Uint8Array>, status = 200, contentType = 'application/json'): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType, 'x-navette-bridge': '1', 'x-navette-time': String(Math.floor(Date.now() / 1000)) },
  });
}

/** A DB bridge whose `failAt`-th import request (1-based) answers HTTP 500. */
function fakeBridge(failAt: number): { fetch: typeof fetch; imports: () => number } {
  let imports = 0;
  const answers: Record<string, unknown> = {
    ping: { ok: true },
    probe: { ok: true, home: PUBLIC_URL, siteurl: PUBLIC_URL, abspath: '/srv/public_html', prefix: 'wp_', multisite: false, version: '6.7', mysql: '8.0.36' },
    tables: { ok: true, tables: [{ name: 'wp_options', bytes: 100 }] },
    cleanup: { ok: true, deleted: false },
    flush: { ok: true, flushed: true },
  };
  const f = (_input: unknown, init?: RequestInit): Promise<Response> => {
    const action = new Headers(init?.headers).get('x-navette-action');
    if (!action) return Promise.reject(new TypeError('fetch failed (test: no network)'));
    if (action === 'export') return Promise.resolve(bridgeResponse(new Blob([DUMP]).stream(), 200, 'application/sql'));
    if (action === 'import') {
      imports++;
      if (imports === failAt) return Promise.resolve(bridgeResponse(JSON.stringify({ ok: false, error: 'MySQL server has gone away' }), 500));
      return Promise.resolve(bridgeResponse(JSON.stringify({ ok: true })));
    }
    return Promise.resolve(bridgeResponse(JSON.stringify(answers[action] ?? { ok: true })));
  };
  return { fetch: f, imports: () => imports };
}

async function remoteRoot(): Promise<string> {
  const remote = await mkdtemp(path.join(base, 'remote-'));
  await mkdir(path.join(remote, 'public_html/wp-content'), { recursive: true });
  await writeFile(path.join(remote, 'public_html/index.php'), '<?php // remote\n');
  return remote;
}

async function ftpEnv(): Promise<Environment> {
  const srv = await startMiniFtpServer({ root: await remoteRoot(), user: 'u', password: PASSWORD, security: 'plain', mlsd: true, mdtm: true, mfmt: true, chmod: true });
  servers.push(srv);
  const host: FtpHost = {
    type: 'ftp',
    host: '127.0.0.1',
    port: srv.port,
    user: 'u',
    root: '/public_html',
    secretRef: 'keychain:navette.ftp/u@127.0.0.1:21',
    publicUrl: PUBLIC_URL,
    security: 'plain',
    allowInsecureFtp: true,
  };
  return { id: 'env-ftp', name: 'staging', host };
}

async function ftpOptions(bridge: { fetch: typeof fetch }): Promise<FtpTransportOptions> {
  const home = await mkdtemp(path.join(base, 'home-'));
  return {
    home,
    tlsPinsFile: path.join(home, 'pins.json'),
    secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
    timeoutMs: 20_000,
    fetch: bridge.fetch,
    importChunkBytes: 120,
  };
}

class LongExportLocal extends FakeLocal {
  override async exportWithReplacements(_pairs: { from: string; to: string }[], destFile: string): Promise<void> {
    await writeFile(destFile, LONG_DUMP);
  }
}

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-import-started-'));
});

afterAll(async () => {
  for (const s of servers) await s.close();
  if (base) await rm(base, { recursive: true, force: true });
});

describe('a DB bridge import interrupted once started (SFTP/FTP)', () => {
  it('fails on its second request: importStarted, and the message says the database may be partly imported', async () => {
    const env = await ftpEnv();
    const bridge = fakeBridge(2);
    const sql = path.join(base, 'import.sql');
    await writeFile(sql, LONG_DUMP);
    const t = new FtpTransport(env, await ftpOptions(bridge));
    let err: unknown;
    try {
      await t.dbImport(sql, createTestContext()).catch((e: unknown) => (err = e));
    } finally {
      await t.close();
    }
    expect(bridge.imports()).toBe(2);
    expect(err).toBeInstanceOf(NavetteError);
    expect(err).toMatchObject({ code: 'DB_IMPORT_FAILED', details: { importStarted: true } });
    expect((err as Error).message).toMatch(/^Remote database import failed after \d+ statement\(s\): .*\. The database on .* may be partially imported$/);
  });

  it('an import refused before its first request is not flagged (nothing was sent)', async () => {
    const env = await ftpEnv();
    const bridge = fakeBridge(1);
    const sql = path.join(base, 'empty.sql');
    await writeFile(sql, '-- nothing here\n');
    const t = new FtpTransport(env, await ftpOptions(bridge));
    let err: NavetteError | undefined;
    try {
      await t.dbImport(sql, createTestContext()).catch((e: unknown) => (err = e as NavetteError));
    } finally {
      await t.close();
    }
    expect(err).toMatchObject({ code: 'DB_IMPORT_FAILED' });
    expect(err?.details?.importStarted).toBeUndefined();
  });

  it('a push whose bridged import stops midway names its database backup and the remote restore command', async () => {
    const env = await ftpEnv();
    const bridge = fakeBridge(2);
    const docroot = path.join(base, 'local');
    await mkdir(docroot, { recursive: true });
    const site: Site = SiteSchema.parse({
      id: 'site-acme',
      slug: 'acme',
      name: 'Acme',
      root: base,
      docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [env],
    });
    const dataDir = path.join(base, 'data');
    const deps = {
      site,
      env: site.environments[0]!,
      local: new LongExportLocal(site, docroot),
      dataDir,
      transportOptions: { ftp: await ftpOptions(bridge) },
      httpStatus: () => Promise.resolve(200),
    };
    const plan = await planSync({ siteId: site.id, envId: env.id, direction: 'push', db: { mode: 'full' } }, deps, createTestContext());
    expect(plan.blockers).toEqual([]);
    const err = (await executeSync(plan, createTestContext(), deps).catch((e: unknown) => e)) as NavetteError;
    const [entry] = await readSyncHistory(dataDir, site.id);
    const backup = entry!.backups.find((b) => b.kind === 'remote-db')!.path!;
    expect(err).toMatchObject({ code: 'DB_IMPORT_FAILED', details: { importStarted: true, backup, remoteRestore: { historyEntryId: entry!.id } } });
    expect(err.message).toContain(`Its database from before the push is backed up in ${backup}`);
    expect(err.message).toContain(`To put it back: navette backups restore acme ${entry!.id} --remote`);
  });
});
