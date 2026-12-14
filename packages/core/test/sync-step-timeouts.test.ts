/*
 * T108 criteria 2, 3 and 4 (FTP, in-process server, DB bridge answered by a fake fetch: no network):
 * - every plan/sync step has its own named timeout (SYNC_STEP_TIMEOUT { step, seconds, endpoint }, the
 *   message names the step), which really cancels the operation (connection closed, request aborted),
 *   while a slow transfer that keeps moving is never cut;
 * - after a timed-out plan, the DB bridge is removed over a fresh connection with its own budget; one that
 *   still cannot be removed stays recorded, and the removal gives up within its budget;
 * - a sync preview (plan job) logs its steps like other jobs: connect, list, bridge upload, call, removal.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FtpSession, FtpTransport, JobManager, planSync, SiteSchema, SYNC_STEP_TIMEOUTS_MS, syncStepTimeoutError, transportDataFile } from '../src/index.js';
import type { Environment, FtpConnectOptions, FtpHost, FtpTransportOptions, JobEvent, Site, SyncStepName } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { DUMP, FakeLocal } from './helpers/fake-sync.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpOptions, MiniFtpServer } from './helpers/mini-ftp-server.js';

const PASSWORD = 'Step-Timeout-Test-Pw';
const PUBLIC_URL = 'https://staging.example.test';
const STEP_MS = 300;
const BRIDGE_RE = /^[a-z2-7]{32}\.php$/;

let base: string;
const servers: MiniFtpServer[] = [];
const rawServers: Server[] = [];

// ---------------------------------------------------------------------------
// Fake DB bridge (answers like bridge-php.ts would; `hang` actions never answer until aborted)
// ---------------------------------------------------------------------------

interface FakeBridge {
  fetch: typeof fetch;
  /** Actions requested, in order. */
  actions: string[];
  /** Signals of the requests that were left hanging. */
  hung: AbortSignal[];
}

function bridgeResponse(body: ConstructorParameters<typeof Response>[0], contentType = 'application/json'): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': contentType, 'x-navette-bridge': '1', 'x-navette-time': String(Math.floor(Date.now() / 1000)) },
  });
}

function fakeBridge(opts: { hang?: string[]; exportBody?: () => ReadableStream<Uint8Array> } = {}): FakeBridge {
  const actions: string[] = [];
  const hung: AbortSignal[] = [];
  const answers: Record<string, unknown> = {
    ping: { ok: true },
    probe: { ok: true, home: PUBLIC_URL, siteurl: PUBLIC_URL, abspath: '/srv/public_html', prefix: 'wp_', multisite: false, version: '6.7', mysql: '8.0.36' },
    tables: { ok: true, tables: [{ name: 'wp_options', bytes: 100 }] },
    cleanup: { ok: true, deleted: false },
    import: { ok: true },
    flush: { ok: true, flushed: true },
  };
  const f = (_input: unknown, init?: RequestInit): Promise<Response> => {
    const action = new Headers(init?.headers).get('x-navette-action');
    if (!action) return Promise.reject(new TypeError('fetch failed (test: no network)'));
    actions.push(action);
    if (opts.hang?.includes(action)) {
      const signal = init?.signal ?? undefined;
      if (signal) hung.push(signal);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')), { once: true });
      });
    }
    if (action === 'export') return Promise.resolve(bridgeResponse(opts.exportBody?.() ?? new Blob([DUMP]).stream(), 'application/sql'));
    return Promise.resolve(bridgeResponse(JSON.stringify(answers[action] ?? { ok: true })));
  };
  return { fetch: f, actions, hung };
}

/** A dump body sent in `parts` pieces, `delayMs` apart (`stallAfter`: stops sending, never ends). */
function slowDump(parts: number, delayMs: number, stallAfter?: number): () => ReadableStream<Uint8Array> {
  return () => {
    const bytes = new TextEncoder().encode(DUMP);
    const size = Math.ceil(bytes.length / parts);
    let i = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (stallAfter !== undefined && i >= stallAfter) return new Promise<void>(() => undefined);
        if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
        const chunk = bytes.slice(i * size, (i + 1) * size);
        i++;
        if (chunk.length > 0) controller.enqueue(chunk);
        if (i * size >= bytes.length) controller.close();
      },
    });
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function newRemote(): Promise<string> {
  const remote = await mkdtemp(path.join(base, 'remote-'));
  await mkdir(path.join(remote, 'public_html/wp-content'), { recursive: true });
  await writeFile(path.join(remote, 'public_html/index.php'), '<?php // remote\n');
  await writeFile(path.join(remote, 'public_html/wp-content/big.bin'), Buffer.alloc(2048, 7));
  return remote;
}

async function server(remote: string, extra: Partial<MiniFtpOptions> = {}): Promise<MiniFtpServer> {
  const srv = await startMiniFtpServer({ root: remote, user: 'u', password: PASSWORD, security: 'plain', mlsd: true, mdtm: true, mfmt: true, chmod: true, ...extra });
  servers.push(srv);
  return srv;
}

function ftpEnv(port: number): Environment {
  const host: FtpHost = {
    type: 'ftp',
    host: '127.0.0.1',
    port,
    user: 'u',
    root: '/public_html',
    secretRef: 'keychain:navette.ftp/u@127.0.0.1:21',
    publicUrl: PUBLIC_URL,
    security: 'plain',
    allowInsecureFtp: true,
  };
  return { id: 'env-ftp', name: 'staging', host };
}

const label = (port: number): string => `ftp://u@127.0.0.1:${port}/public_html`;
// Bridge journal key (bridgeEndpointKey: host + port + user + root), not the display label above.
const journalKey = (port: number): string => `u@127.0.0.1:${port}/public_html`;

async function transportOpts(bridge: FakeBridge, steps: Partial<Record<SyncStepName, number>>, extra: Partial<FtpTransportOptions> = {}): Promise<FtpTransportOptions> {
  const home = await mkdtemp(path.join(base, 'home-'));
  return {
    home,
    tlsPinsFile: path.join(home, 'pins.json'),
    secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
    // basic-ftp's own inactivity timeout far above the step timeouts: the step timer must be what fires.
    timeoutMs: 20_000,
    fetch: bridge.fetch,
    stepTimeoutsMs: steps,
    ...extra,
  };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a failure');
    },
    (err: unknown) => err,
  );
}

function expectStepTimeout(err: unknown, step: SyncStepName, port: number, doing: string): void {
  expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step, seconds: STEP_MS / 1000, endpoint: label(port) } });
  expect((err as Error).message).toMatch(new RegExp(`^Timed out after 0\\.3 s (without progress )?while ${doing} ${label(port).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`));
}

async function until(cond: () => boolean | Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function bridgeFiles(remote: string): Promise<string[]> {
  return (await readdir(path.join(remote, 'public_html'))).filter((n) => BRIDGE_RE.test(n) || n.includes('.navette-tmp') || n.endsWith('.tmp'));
}

function journalOf(opts: FtpTransportOptions): Promise<{ endpoints: Record<string, unknown> }> {
  return readFile(opts.bridgeJournalFile ?? transportDataFile('ftp_bridges.json', { home: opts.home }), 'utf8').then(
    (t) => JSON.parse(t) as { endpoints: Record<string, unknown> },
    () => ({ endpoints: {} }),
  );
}

function site(env: Environment, docroot: string): Site {
  return SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: base,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [env],
  });
}

let localDir: string;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-step-timeouts-'));
  localDir = path.join(base, 'local');
  await mkdir(path.join(localDir, 'wp-content'), { recursive: true });
  await writeFile(path.join(localDir, 'index.php'), '<?php // local\n');
});

afterAll(async () => {
  for (const s of servers) await s.close();
  for (const s of rawServers) await new Promise((r) => s.close(r));
  if (base) await rm(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe('SYNC_STEP_TIMEOUT (T108 criterion 3)', () => {
  it('names each step in its message', () => {
    const doing: Record<SyncStepName, string> = {
      connect: 'while connecting to',
      login: 'while logging in to',
      list: 'without progress while listing the files on',
      'upload-bridge': 'while uploading the DB bridge to',
      'call-bridge': 'while calling the DB bridge on',
      'remove-bridge': 'while removing the DB bridge from',
      transfer: 'without progress while transferring files with',
      'db-export': 'without progress while exporting the database from',
      'db-import': 'without progress while importing the database into',
      // T111 additions (SSH / WP Engine)
      probe: 'while reading the WordPress settings of',
      backup: 'without progress while backing up files from',
      'wpe-backup-point': 'while waiting for the WP Engine backup point of',
      'remote-delete': 'without progress while deleting files on',
      'cache-flush': 'while flushing the caches of',
      'cache-purge': 'while purging the WP Engine cache of',
      verify: 'while verifying',
    };
    for (const step of Object.keys(SYNC_STEP_TIMEOUTS_MS) as SyncStepName[]) {
      const err = syncStepTimeoutError(step, SYNC_STEP_TIMEOUTS_MS[step], 'ftpes://u@ftp.example.test/public_html');
      expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step, seconds: SYNC_STEP_TIMEOUTS_MS[step] / 1000, endpoint: 'ftpes://u@ftp.example.test/public_html' } });
      expect(err.message).toBe(`Timed out after ${SYNC_STEP_TIMEOUTS_MS[step] / 1000} s ${doing[step]} ftpes://u@ftp.example.test/public_html`);
    }
  });

  it('connect: a server that never greets', async () => {
    const sockets: Socket[] = [];
    let hungUp = 0;
    const raw = createServer((s) => {
      sockets.push(s);
      s.on('close', () => hungUp++);
      s.on('error', () => undefined);
      s.resume(); // read (and drop) whatever comes, so the client's FIN is seen
    });
    rawServers.push(raw);
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    const port = (raw.address() as { port: number }).port;
    const t = new FtpTransport(ftpEnv(port), await transportOpts(fakeBridge(), { connect: STEP_MS }));
    try {
      const t0 = Date.now();
      expectStepTimeout(await failure(t.planFiles({ direction: 'pull', localRoot: localDir, filters: [], delete: false }, createTestContext())), 'connect', port, 'connecting to');
      expect(Date.now() - t0).toBeLessThan(3_000);
      await until(() => sockets.length > 0 && hungUp === sockets.length); // the client hung up
    } finally {
      await t.close();
      for (const s of sockets) s.destroy();
    }
  });

  it('login: a server that never answers USER', async () => {
    const srv = await server(await newRemote(), { override: (verb) => (verb === 'USER' ? 'HANG' : undefined) });
    const t = new FtpTransport(ftpEnv(srv.port), await transportOpts(fakeBridge(), { login: STEP_MS }));
    try {
      expectStepTimeout(await failure(t.planFiles({ direction: 'pull', localRoot: localDir, filters: [], delete: false }, createTestContext())), 'login', srv.port, 'logging in to');
      await until(() => srv.controlConnections.open === 0);
    } finally {
      await t.close();
    }
  });

  it('list: a listing that stops answering; the connection is closed', async () => {
    const srv = await server(await newRemote(), { override: (verb) => (verb === 'MLSD' || verb === 'LIST' ? 'HANG' : undefined) });
    const t = new FtpTransport(ftpEnv(srv.port), await transportOpts(fakeBridge(), { list: STEP_MS }));
    try {
      expectStepTimeout(await failure(t.planFiles({ direction: 'pull', localRoot: localDir, filters: [], delete: false }, createTestContext())), 'list', srv.port, 'listing the files on');
      await until(() => srv.controlConnections.open === 0);
    } finally {
      await t.close();
    }
  });

  it('transfer: a download that stops; the connection is closed', async () => {
    const remote = await newRemote();
    const srv = await server(remote, { override: (verb) => (verb === 'RETR' ? 'HANG' : undefined) });
    const dest = await mkdtemp(path.join(base, 'pull-'));
    const t = new FtpTransport(ftpEnv(srv.port), await transportOpts(fakeBridge(), { transfer: STEP_MS }));
    try {
      expectStepTimeout(await failure(t.transferFiles({ direction: 'pull', localRoot: dest, filters: [], delete: false }, createTestContext())), 'transfer', srv.port, 'transferring files with');
      await until(() => srv.controlConnections.open === 0);
    } finally {
      await t.close();
    }
  });

  it('transfer: a slow download that keeps moving is never cut', async () => {
    const remote = await newRemote();
    // 2 KiB in 256-byte pieces 100 ms apart: about 0.8 s in all, well over the 0.3 s step timeout.
    const srv = await server(remote, { slowRetr: { chunk: 256, delayMs: 100 } });
    const dest = await mkdtemp(path.join(base, 'pull-slow-'));
    const t = new FtpTransport(ftpEnv(srv.port), await transportOpts(fakeBridge(), { transfer: STEP_MS }));
    try {
      const t0 = Date.now();
      await t.transferFiles({ direction: 'pull', localRoot: dest, filters: [], delete: false }, createTestContext());
      expect(Date.now() - t0).toBeGreaterThan(STEP_MS);
    } finally {
      await t.close();
    }
    expect((await readFile(path.join(dest, 'wp-content/big.bin'))).length).toBe(2048);
  });

  it('upload-bridge: an upload the server never answers; nothing left behind', async () => {
    const remote = await newRemote();
    const srv = await server(remote, { override: (verb) => (verb === 'STOR' ? 'HANG' : undefined) });
    const opts = await transportOpts(fakeBridge(), { 'upload-bridge': STEP_MS });
    const ctx = createTestContext();
    const t = new FtpTransport(ftpEnv(srv.port), opts);
    try {
      expectStepTimeout(await failure(t.dbTables(ctx)), 'upload-bridge', srv.port, 'uploading the DB bridge to');
    } finally {
      await t.close();
    }
    expect(await bridgeFiles(remote)).toEqual([]);
    expect((await journalOf(opts)).endpoints).toEqual({});
    expect(ctx.lines.join('\n')).not.toMatch(/Could not delete the DB bridge/);
  });

  it('call-bridge: a bridge request that never answers is aborted', async () => {
    const remote = await newRemote();
    const srv = await server(remote);
    const bridge = fakeBridge({ hang: ['tables'] });
    const opts = await transportOpts(bridge, { 'call-bridge': STEP_MS });
    const t = new FtpTransport(ftpEnv(srv.port), opts);
    try {
      expectStepTimeout(await failure(t.dbTables(createTestContext())), 'call-bridge', srv.port, 'calling the DB bridge on');
    } finally {
      await t.close();
    }
    expect(bridge.hung).toHaveLength(1);
    expect(bridge.hung[0]!.aborted).toBe(true);
    expect(await bridgeFiles(remote)).toEqual([]);
  });

  it('db-export: an export that stops sending is aborted; a slow one that keeps sending completes', async () => {
    const remote = await newRemote();
    const srv = await server(remote);
    const stalled = fakeBridge({ exportBody: slowDump(4, 50, 1) });
    let t = new FtpTransport(ftpEnv(srv.port), await transportOpts(stalled, { 'db-export': STEP_MS }));
    const dest = path.join(base, 'export', 'stalled.sql.gz');
    try {
      expectStepTimeout(await failure(t.dbExport(dest, createTestContext())), 'db-export', srv.port, 'exporting the database from');
    } finally {
      await t.close();
    }
    expect(await bridgeFiles(remote)).toEqual([]);

    // 8 pieces 100 ms apart: about 0.7 s in all, each piece within the 0.3 s step timeout.
    t = new FtpTransport(ftpEnv(srv.port), await transportOpts(fakeBridge({ exportBody: slowDump(8, 100) }), { 'db-export': STEP_MS }));
    const ok = path.join(base, 'export', 'slow.sql.gz');
    try {
      await t.dbExport(ok, createTestContext());
    } finally {
      await t.close();
    }
    expect((await readFile(ok)).length).toBeGreaterThan(0);
    expect(await bridgeFiles(remote)).toEqual([]);
  });

  it('db-import: an import request that never answers is aborted', async () => {
    const remote = await newRemote();
    const srv = await server(remote);
    const bridge = fakeBridge({ hang: ['import'] });
    const sql = path.join(base, 'import.sql');
    await writeFile(sql, DUMP);
    const t = new FtpTransport(ftpEnv(srv.port), await transportOpts(bridge, { 'db-import': STEP_MS }));
    try {
      // Past the point of no return (the request was sent): T136 says the database may be partly imported.
      const err = (await failure(t.dbImport(sql, createTestContext()))) as Error;
      expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'db-import', seconds: STEP_MS / 1000, endpoint: label(srv.port), importStarted: true } });
      const timeout = `Timed out after 0.3 s without progress while importing the database into ${label(srv.port)}`;
      expect(err.message).toBe(`${timeout}. The database on ${label(srv.port)} may be partially imported`);
    } finally {
      await t.close();
    }
    expect(bridge.hung.every((s) => s.aborted)).toBe(true);
    expect(await bridgeFiles(remote)).toEqual([]);
  });
});

describe('DB bridge cleanup after a timeout (T108 criterion 4)', () => {
  it('a timed-out plan: the bridge is removed over a fresh connection', async () => {
    const remote = await newRemote();
    const srv = await server(remote);
    const bridge = fakeBridge({ hang: ['probe'] });
    const opts = await transportOpts(bridge, { 'call-bridge': STEP_MS });
    const env = ftpEnv(srv.port);
    const s = site(env, localDir);
    const ctx = createTestContext();
    let deployed = '';
    const t0 = Date.now();
    const err = await failure(
      planSync(
        { siteId: s.id, envId: env.id, direction: 'pull', files: { paths: [] }, db: { mode: 'full' } },
        {
          site: s,
          env: s.environments[0]!,
          local: new FakeLocal(s, localDir),
          dataDir: path.join(base, 'data'),
          transportOptions: { ftp: { ...opts, onBridgeDeployed: (p) => void (deployed = p) } },
        },
        ctx,
      ),
    );
    expectStepTimeout(err, 'call-bridge', srv.port, 'calling the DB bridge on');
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(path.posix.basename(deployed)).toMatch(BRIDGE_RE);
    expect(bridge.hung[0]!.aborted).toBe(true);
    // Removed over a new connection (the plan's own was closed first), and verified gone.
    expect(srv.controlConnections.total).toBeGreaterThanOrEqual(2);
    expect(ctx.lines).toContain('[info] Removing the DB bridge over a new connection');
    expect(ctx.lines).toContain('[info] DB bridge removed');
    expect(await bridgeFiles(remote)).toEqual([]);
    expect((await journalOf(opts)).endpoints).toEqual({});
    await until(() => srv.controlConnections.open === 0);
  });

  it('a bridge that cannot be removed in its budget stays recorded; the removal gives up on time', async () => {
    const remote = await newRemote();
    // Neither the bridge's own cleanup nor DELE ever answers.
    const srv = await server(remote, { override: (verb, arg) => (verb === 'DELE' && BRIDGE_RE.test(path.posix.basename(arg)) ? 'HANG' : undefined) });
    const bridge = fakeBridge({ hang: ['cleanup'] });
    const REMOVE_MS = 500;
    const opts = await transportOpts(bridge, { 'remove-bridge': REMOVE_MS });
    const ctx = createTestContext();
    const t = new FtpTransport(ftpEnv(srv.port), opts);
    let tables: unknown;
    const t0 = Date.now();
    try {
      tables = await t.dbTables(ctx);
    } finally {
      await t.close().catch(() => undefined);
    }
    expect(tables).toEqual([{ name: 'wp_options', bytes: 100 }]);
    expect(Date.now() - t0).toBeLessThan(REMOVE_MS * 3 + 3_000);
    const error = ctx.lines.find((l) => l.startsWith('[error]') && l.includes('Could not delete the DB bridge'));
    expect(error).toContain(`Timed out after 0.5 s while removing the DB bridge from ${label(srv.port)}`);
    const journal = await journalOf(opts);
    expect(Object.keys(journal.endpoints)).toEqual([journalKey(srv.port)]);
    for (const n of await bridgeFiles(remote)) await rm(path.join(remote, 'public_html', n), { force: true });
  });
});

describe('sync previews log like other jobs (T108 criterion 2)', () => {
  it('a plan job logs connect, list, bridge upload, call and removal (not as debug)', async () => {
    const remote = await newRemote();
    const srv = await server(remote);
    const opts = await transportOpts(fakeBridge(), {});
    const env = ftpEnv(srv.port);
    const s = site(env, localDir);
    const jobs = new JobManager();
    const events: JobEvent[] = [];
    jobs.subscribe((e) => events.push(e));
    const job = jobs.enqueue(
      'sync.plan',
      (ctx) =>
        planSync(
          { siteId: s.id, envId: env.id, direction: 'pull', files: { paths: [] }, db: { mode: 'full' } },
          { site: s, env: s.environments[0]!, local: new FakeLocal(s, localDir), dataDir: path.join(base, 'data'), transportOptions: { ftp: opts } },
          ctx,
        ),
      { title: 'Plan pull acme staging' },
    );
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    const log = events.flatMap((e) => (e.type === 'log' && e.level !== 'debug' ? [e.message] : []));
    const text = log.join('\n');
    expect(text).toContain(`Connecting to ${label(srv.port)}`);
    expect(text).toContain(`Listing files on ${label(srv.port)}`);
    expect(text).toMatch(/Listed \d+ entries on /);
    expect(text).toContain(`Uploading the DB bridge to ${label(srv.port)}`);
    expect(text).toContain('Calling the DB bridge: probe');
    expect(text).toContain('DB bridge removed');
    expect(await bridgeFiles(remote)).toEqual([]);
  });
});

describe('a transfer timeout during a replace-by-move-aside (T108 review #5)', () => {
  it('the put-back over a fresh connection is awaited (past the 5 s settle time) and its report reaches the error', async () => {
    const remote = await newRemote();
    // RNTO over the existing index.php is refused (the server wants it moved aside); moving it aside hangs.
    const srv = await server(remote, {
      override: (verb, arg) => (verb === 'RNTO' ? (arg.includes('.navette-old-') ? 'HANG' : arg.endsWith('/index.php') ? '553 File exists' : undefined) : undefined),
    });
    const local = await mkdtemp(path.join(base, 'push-aside-'));
    await writeFile(path.join(local, 'index.php'), '<?php // local, newer\n');
    let opened = 0;
    const openSession = async (o: FtpConnectOptions): Promise<FtpSession> => {
      // The fresh connection of the put-back is slow: longer than the 5 s the step used to wait.
      if (opened++ > 0) await new Promise((r) => setTimeout(r, 5_500));
      return FtpSession.open(o);
    };
    const t = new FtpTransport(ftpEnv(srv.port), await transportOpts(fakeBridge(), { transfer: STEP_MS }, { openSession }));
    const t0 = Date.now();
    let err: unknown;
    try {
      err = await failure(t.transferFiles({ direction: 'push', localRoot: local, filters: [], delete: false }, createTestContext()));
    } finally {
      await t.close();
    }
    expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'transfer', previous: expect.stringMatching(/\/\.navette-old-[0-9a-f]{8}-index_php$/) } });
    expect((err as Error).message).toMatch(/^Timed out after 0\.3 s without progress while transferring files with .*index\.php is on the server, and its previous version may remain as \.navette-old-/);
    expect(Date.now() - t0).toBeGreaterThan(5_000);
    expect(opened).toBe(2);
    // The put-back's connection removed the temp file too: only the untouched original is there.
    expect((await readdir(path.join(remote, 'public_html'))).filter((n) => n.includes('.navette-'))).toEqual([]);
    expect(await readFile(path.join(remote, 'public_html/index.php'), 'utf8')).toBe('<?php // remote\n');
  }, 20_000);
});

describe('the leftover-bridge sweep at connect (T108 review #7)', () => {
  it('a sweep that times out does not fail the connection; the leftovers stay recorded and are removed at the next connection', async () => {
    const remote = await newRemote();
    let hang = true;
    const srv = await server(remote, { override: (verb) => (verb === 'DELE' && hang ? 'HANG' : undefined) });
    const name = `${'b'.repeat(32)}.php`;
    await writeFile(path.join(remote, 'public_html', name), '<?php // leftover bridge\n');
    const opts = await transportOpts(fakeBridge(), { 'remove-bridge': STEP_MS });
    opts.bridgeJournalFile = path.join(opts.home!, 'ftp_bridges.json');
    const entry = { path: `/public_html/${name}`, stateFile: `.nvb-${'c'.repeat(32)}`, expires: 1, pid: process.pid, recordedAt: new Date().toISOString() };
    await writeFile(opts.bridgeJournalFile, JSON.stringify({ version: 1, endpoints: { [journalKey(srv.port)]: [entry] } }));
    const t = new FtpTransport(ftpEnv(srv.port), opts);
    try {
      const ctx = createTestContext();
      await t.connect(ctx); // resolves: the sweep is best effort
      expect(ctx.lines.join('\n')).toMatch(/Removing the DB bridges left behind by an earlier run on .* timed out: .*next connection/);
      expect((await journalOf(opts)).endpoints[journalKey(srv.port)]).toEqual([entry]);
      // The connection it returns works.
      await t.planFiles({ direction: 'pull', localRoot: localDir, filters: [], delete: false }, ctx);

      // The next connection of this transport sweeps again.
      hang = false;
      await (t as unknown as { session: FtpSession }).session.end();
      const ctx2 = createTestContext();
      await t.connect(ctx2);
      expect(ctx2.lines.join('\n')).toMatch(/Deleted a DB bridge left behind by an earlier run/);
    } finally {
      await t.close();
    }
    expect((await journalOf(opts)).endpoints).toEqual({});
    expect(await readdir(path.join(remote, 'public_html'))).not.toContain(name);
  });
});
