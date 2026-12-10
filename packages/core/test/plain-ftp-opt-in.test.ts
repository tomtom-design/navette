/*
 * T120 (contract ftp-transport changes, the owner's decision 2026-12-10): plain FTP is allowed on a protected
 * environment when the host opted in (`security: 'plain'` + `allowInsecureFtp: true`), never silently:
 *   - without the opt-in it is still FTP_INSECURE, on any environment (checkFtpSecurity);
 *   - protection is unchanged: typed confirmation, backups before any write;
 *   - plan, result, history entry and connection test carry `securityWarnings: [{ code: 'PLAIN_FTP', … }]`
 *     (not duplicated into `plan.warnings`);
 *   - every plan, sync and Test Connection job logs PLAIN_FTP_WARNING once as a WARN event.
 * Fakes for the engine (helpers/fake-sync.ts), an in-process plain FTP server for the transport and the test.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkFtpSecurity,
  enqueueFtpConnectionTest,
  executeSync,
  FtpSession,
  FtpTransport,
  isEnvironmentProtected,
  Job,
  JobManager,
  PLAIN_FTP_WARNING,
  planSync,
  readSyncHistory,
  SiteSchema,
  SyncHistoryEntrySchema,
  SyncSession,
  syncStepTimeoutError,
  testFtpConnection,
} from '../src/index.js';
import type { Environment, FtpHost, FtpTestHost, JobContext, JobEvent, RemoteSiteInfo, Site, SyncDeps, SyncRequest } from '../src/index.js';
import { warnPlainFtpOnce } from '../src/transports/ftp/ftp-transport.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpServer } from './helpers/mini-ftp-server.js';

const PLAIN = [{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }];
const NO_OPT_IN = 'Plain FTP sends the password and files unencrypted: use FTPS, or allow insecure FTP for this host explicitly';
const PASSWORD = 'Plain-Ftp-Opt-In-Pw';

const plainHost = (over: Partial<FtpHost> = {}): FtpHost => ({
  type: 'ftp',
  host: 'ftp.example.test',
  user: 'deploy',
  root: '/public_html',
  secretRef: 'keychain:navette.ftp/deploy@ftp.example.test:21',
  // FakeTransport's remote home is https://acme.com: the DB bridge's site check passes.
  publicUrl: 'https://acme.com',
  security: 'plain',
  allowInsecureFtp: true,
  ...over,
});

/** WARN events with PLAIN_FTP_WARNING in a job's log. */
const plainWarnings = (events: readonly JobEvent[]): number => events.filter((e) => e.type === 'log' && e.level === 'warn' && e.message === PLAIN_FTP_WARNING).length;
const plainLines = (lines: readonly string[]): number => lines.filter((l) => l === `[warn] ${PLAIN_FTP_WARNING}`).length;

describe('checkFtpSecurity (T120)', () => {
  it('plain FTP with the opt-in passes, whatever the protection; FTPS passes', () => {
    expect(checkFtpSecurity({ security: 'plain', allowInsecureFtp: true })).toBe(true);
    expect(checkFtpSecurity({ security: 'ftps-explicit' })).toBe(false);
    expect(checkFtpSecurity({ security: 'ftps-implicit' })).toBe(false);
    expect(checkFtpSecurity({})).toBe(false);
  });

  it('without the opt-in (a host that bypassed the schema): FTP_INSECURE, the opt-in text, no protected-only wording', () => {
    for (const host of [{ security: 'plain' as const }, { security: 'plain' as const, allowInsecureFtp: false }]) {
      let err: unknown;
      try {
        checkFtpSecurity(host);
      } catch (e) {
        err = e;
      }
      expect(err).toMatchObject({ code: 'FTP_INSECURE', message: NO_OPT_IN });
    }
  });
});

describe('FtpTransport on a protected environment with the opt-in (T120)', () => {
  const fakeSession = (): FtpSession =>
    ({
      alive: true,
      tls: { security: 'plain', trust: 'none' },
      stat: () => Promise.resolve({ mode: 0o40755, size: 0, mtime: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }),
      lstatMaybe: () => Promise.resolve(undefined),
      end: () => Promise.resolve(),
    }) as unknown as FtpSession;

  for (const over of [{ name: 'production' }, { name: 'live', protected: true }] as const) {
    it(`${over.name}: connects over plain FTP and logs the warning once per job`, async () => {
      const env: Environment = { id: 'env-ftp', host: plainHost(), ...over };
      expect(isEnvironmentProtected(env)).toBe(true);
      const openSession = vi.fn(() => Promise.resolve(fakeSession()));
      const t = new FtpTransport(env, {
        secretResolver: { resolve: () => Promise.resolve('pw') },
        openSession,
        bridgeJournalFile: '/nonexistent/navette-test/ftp_bridges.json',
        migrateFromHome: false,
      });
      const ctx = createTestContext();
      try {
        warnPlainFtpOnce(ctx); // the engine warns first (plan / sync job): the transport does not repeat it
        await t.connect(ctx);
        await t.connect(ctx);
      } finally {
        await t.close();
      }
      expect(openSession).toHaveBeenCalledTimes(1);
      expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ security: 'plain' }));
      expect(plainLines(ctx.lines)).toBe(1);
    });
  }
});

describe('testFtpConnection on a protected environment with the opt-in (T120)', () => {
  let dir: string;
  let srv: MiniFtpServer;
  const host = (over: Partial<FtpTestHost> = {}): FtpTestHost => {
    const { secretRef: _s, ...h } = plainHost({ host: '127.0.0.1', port: srv.port, user: 'u', root: '/wp' });
    return { ...h, ...over };
  };
  const options = (prot: boolean) => ({ tlsPinsFile: path.join(dir, 'none.json'), protected: prot, password: PASSWORD, timeoutMs: 10_000 });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'navette-plain-ftp-'));
    const root = path.join(dir, 'remote');
    await mkdir(path.join(root, 'wp/wp-includes'), { recursive: true });
    await mkdir(path.join(root, 'wp/wp-content'), { recursive: true });
    await writeFile(path.join(root, 'wp/wp-config.php'), '<?php\n');
    srv = await startMiniFtpServer({ root, user: 'u', password: PASSWORD, security: 'plain', mlsd: true });
  });
  afterAll(async () => {
    await srv?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('protected or not: accepted, securityWarnings PLAIN_FTP on the result, one WARN in the log', async () => {
    for (const prot of [true, false]) {
      const ctx = createTestContext();
      const res = await testFtpConnection(host(), options(prot), ctx);
      expect(res.tls).toEqual({ security: 'plain', trust: 'none' });
      expect(res.root.looksLikeWordPress).toBe(true);
      expect(res.securityWarnings).toEqual(PLAIN);
      expect(plainLines(ctx.lines)).toBe(1);
    }
  });

  it('the Test Connection job (ftp.test) logs PLAIN_FTP_WARNING once as a WARN event', async () => {
    const job = enqueueFtpConnectionTest(new JobManager(), host(), options(true));
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toMatchObject({ securityWarnings: PLAIN });
    expect(plainWarnings(job.getEvents())).toBe(1);
  });

  it('without the opt-in: FTP_INSECURE before connecting, protected or not', async () => {
    const open = vi.spyOn(FtpSession, 'open');
    for (const prot of [true, false]) {
      await expect(testFtpConnection(host({ allowInsecureFtp: false }), options(prot))).rejects.toMatchObject({ code: 'FTP_INSECURE', message: NO_OPT_IN });
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('FTPS refused by the server: FTP_TLS_UNSUPPORTED, never retried as plain FTP (no login sent), no plain-FTP warning', async () => {
    const ctx = createTestContext();
    const open = vi.spyOn(FtpSession, 'open');
    const before = srv.commands.length;
    // An FTPS test against the plain-only server fails (AUTH TLS refused): nothing is tried without TLS.
    await expect(testFtpConnection(host({ security: 'ftps-explicit' }), options(true), ctx)).rejects.toMatchObject({ code: 'FTP_TLS_UNSUPPORTED' });
    expect(open.mock.calls.map(([o]) => o.security)).toEqual(['ftps-explicit']);
    const sent = srv.commands.slice(before);
    expect(sent).toContain('AUTH TLS');
    expect(sent.some((c) => /^(USER|PASS)\b/.test(c))).toBe(false);
    expect(plainLines(ctx.lines)).toBe(0);
  });
});

describe('sync engine: plain FTP on a protected environment (T120)', () => {
  let dir: string;
  let docroot: string;
  let site: Site;
  let transport: FakeTransport;
  let local: FakeLocal;
  const PROD_PLAIN: Environment = { id: 'env-ftp-prod', name: 'production', host: plainHost() };
  const { allowInsecureFtp: _optIn, ...ftpsHost } = plainHost({ security: 'ftps-explicit' });
  const PROD_FTPS: Environment = { id: 'env-ftps-prod', name: 'live', protected: true, host: ftpsHost };
  const STG_PLAIN: Environment = { id: 'env-ftp-stg', name: 'staging', host: plainHost() };

  const deps = (envId: string, extra: Partial<SyncDeps> = {}): SyncDeps => {
    const env = site.environments.find((e) => e.id === envId)!;
    return { site, env, local, dataDir: path.join(dir, 'data'), transport, httpStatus: () => Promise.resolve(200), ...extra };
  };
  const req = (envId: string, direction: 'pull' | 'push'): SyncRequest => ({
    siteId: site.id,
    envId,
    direction,
    files: { paths: [], delete: true },
    db: { mode: 'full' },
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'navette-plain-ftp-engine-'));
    docroot = path.join(dir, 'public');
    await mkdir(path.join(docroot, 'wp-content/themes/acme'), { recursive: true });
    await writeFile(path.join(docroot, 'wp-content/themes/acme/style.css'), 'old');
    await writeFile(path.join(docroot, 'wp-content/themes/acme/old.php'), 'old');
    site = SiteSchema.parse({
      id: 'site-acme',
      slug: 'acme',
      name: 'Acme',
      root: dir,
      docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [PROD_PLAIN, PROD_FTPS, STG_PLAIN],
    });
    transport = new FakeTransport();
    local = new FakeLocal(site, docroot);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('push and pull plans carry securityWarnings (not in plan.warnings); the push still needs the typed confirmation', async () => {
    for (const direction of ['push', 'pull'] as const) {
      const ctx = createTestContext();
      const plan = await planSync(req(PROD_PLAIN.id, direction), deps(PROD_PLAIN.id), ctx);
      expect(plan.env).toMatchObject({ hostType: 'ftp', protected: true });
      expect(plan.blockers).toEqual([]);
      expect(plan.securityWarnings).toEqual(PLAIN);
      expect(plan.warnings).not.toContain(PLAIN_FTP_WARNING);
      expect(plan.warnings.join('\n')).not.toMatch(/plain FTP/i);
      expect(plan.requiresConfirmation).toBe(direction === 'push');
      expect(plainLines(ctx.lines)).toBe(1);
      expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    }
    // Any environment, not only protected ones.
    const stg = await planSync(req(STG_PLAIN.id, 'pull'), deps(STG_PLAIN.id), createTestContext());
    expect(stg.securityWarnings).toEqual(PLAIN);
  });

  it('FTPS: no securityWarnings anywhere, no plain-FTP warning', async () => {
    const ctx = createTestContext();
    const plan = await planSync(req(PROD_FTPS.id, 'push'), deps(PROD_FTPS.id), ctx);
    expect(plan.securityWarnings).toBeUndefined();
    const result = await executeSync(plan, ctx, { ...deps(PROD_FTPS.id), confirmation: 'acme' });
    expect(result.securityWarnings).toBeUndefined();
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry!.securityWarnings).toBeUndefined();
    expect(plainLines(ctx.lines)).toBe(0);
  });

  it('push: refused without the typed phrase before touching anything; with it, backups first, securityWarnings on the result and the history entry', async () => {
    const plan = await planSync(req(PROD_PLAIN.id, 'push'), deps(PROD_PLAIN.id), createTestContext());
    expect(plan.confirmationPhrase).toBe('acme');
    transport.calls = [];
    await expect(executeSync(plan, createTestContext(), deps(PROD_PLAIN.id))).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    await expect(executeSync({ ...plan, requiresConfirmation: false }, createTestContext(), deps(PROD_PLAIN.id))).rejects.toMatchObject({
      code: 'SYNC_CONFIRMATION_REQUIRED',
    });
    await expect(executeSync(plan, createTestContext(), { ...deps(PROD_PLAIN.id), confirmation: 'wrong' })).rejects.toMatchObject({
      code: 'SYNC_CONFIRMATION_MISMATCH',
    });
    expect(transport.calls).toEqual([]);

    const ctx = createTestContext();
    const result = await executeSync(plan, ctx, { ...deps(PROD_PLAIN.id), confirmation: 'acme' });
    const order = transport.calls.map((c) => c.split(':')[0]);
    // The remote DB dump and the touched files are backed up before anything is written.
    expect(order.indexOf('dbExport')).toBeGreaterThan(-1);
    expect(order.indexOf('downloadFiles')).toBeGreaterThan(-1);
    expect(order.indexOf('dbExport')).toBeLessThan(order.indexOf('transferFiles'));
    expect(order.indexOf('downloadFiles')).toBeLessThan(order.indexOf('transferFiles'));
    expect(result.backups.map((b) => b.kind).sort()).toEqual(['remote-db', 'remote-files']);
    expect(result.securityWarnings).toEqual(PLAIN);
    expect(result.warnings).not.toContain(PLAIN_FTP_WARNING);
    expect(plainLines(ctx.lines)).toBe(1);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'succeeded', envName: 'production', securityWarnings: PLAIN });
    expect(entry!.warnings).not.toContain(PLAIN_FTP_WARNING);
  });

  it('pull: the local snapshot is taken first; securityWarnings on the result and the history entry', async () => {
    const plan = await planSync(req(PROD_PLAIN.id, 'pull'), deps(PROD_PLAIN.id), createTestContext());
    const result = await executeSync(plan, createTestContext(), deps(PROD_PLAIN.id));
    expect(result.backups.map((b) => b.kind)).toContain('local-db-snapshot');
    expect(result.securityWarnings).toEqual(PLAIN);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'succeeded', direction: 'pull', securityWarnings: PLAIN });
  });

  it("a failed sync's history entry carries securityWarnings too", async () => {
    const plan = await planSync(req(PROD_PLAIN.id, 'push'), deps(PROD_PLAIN.id), createTestContext());
    const stalled = syncStepTimeoutError('transfer', 120_000, transport.label);
    vi.spyOn(transport, 'transferFiles').mockRejectedValueOnce(stalled);
    await expect(executeSync(plan, createTestContext(), { ...deps(PROD_PLAIN.id), confirmation: 'acme' })).rejects.toBe(stalled);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_STEP_TIMEOUT' }, securityWarnings: PLAIN });
  });

  it('the plan job and the sync job (one shared session, as the CLI and desktop do) each log one WARN, also when the transport warns too', async () => {
    /** The real FtpTransport warns when it connects (same once-per-job guard as the engine). */
    class WarningTransport extends FakeTransport {
      override probe(ctx: JobContext, opts?: { refresh?: boolean }): Promise<RemoteSiteInfo> {
        warnPlainFtpOnce(ctx);
        return super.probe(ctx, opts);
      }
    }
    for (const t of [new FakeTransport(), new WarningTransport()]) {
      transport = t;
      const session = new SyncSession(deps(PROD_PLAIN.id));
      try {
        const planJob = new Job<Awaited<ReturnType<SyncSession['plan']>>>({ kind: 'push.plan' });
        const planned = await planJob.run((ctx) => session.plan(req(PROD_PLAIN.id, 'push'), ctx));
        expect(planned.status).toBe('succeeded');
        expect(plainWarnings(planJob.getEvents())).toBe(1);
        const syncJob = new Job({ kind: 'sync.push' });
        const synced = await syncJob.run((ctx) => session.execute(planJob.result!, ctx, { confirmation: 'acme' }));
        expect(synced.status).toBe('succeeded');
        expect(plainWarnings(syncJob.getEvents())).toBe(1);
      } finally {
        await session.close();
      }
    }
  });

  it('history: an entry with securityWarnings round-trips; an older entry without it still parses', () => {
    const base = {
      id: 'sync-1',
      planId: 'plan-1',
      siteId: 'site-acme',
      siteSlug: 'acme',
      envId: 'env-ftp-prod',
      envName: 'production',
      direction: 'push',
      status: 'succeeded',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
      backups: [],
      warnings: [],
    };
    expect(SyncHistoryEntrySchema.parse(base).securityWarnings).toBeUndefined();
    expect(SyncHistoryEntrySchema.parse({ ...base, securityWarnings: PLAIN }).securityWarnings).toEqual(PLAIN);
  });
});
