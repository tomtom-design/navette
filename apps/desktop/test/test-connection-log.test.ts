/*
 * Test Connection's Show Log (T112): an FTP or SFTP test runs as a job whose steps core logs (T99 FTP, T114 SFTP), and
 * main saves that log like other job logs (kinds `ftp.test` and `sftp.test`, capped apart together: tests never push
 * another log out). The result names its job
 * (`jobId`, a failed test's `details.testJobId`); the renderer shows Show Log once the log is saved, and opens it over
 * the environment sheet, which stays as it is underneath (store-level: the same sheet, its unsaved flag untouched).
 */
import { mkdir, readdir, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JobManager, NavetteError } from '@navette/core';
import type { JobContext, JobSnapshot } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FtpBackend } from '../src/main/service/backends.js';
import { JOB_LOG_KEEP_TESTS, JobLogStore } from '../src/main/service/job-logs.js';
import { createRealFtpBackend } from '../src/main/service/real/ftp.js';
import { createRealSftpBackend } from '../src/main/service/real/sftp.js';
import { closeOverSheet, getState, hasSavedLog, openLogOverSheet, setState } from '../src/renderer/src/lib/store.js';
import type { Sheet } from '../src/renderer/src/lib/store.js';
import { FTP_TEST_JOB_KIND } from '../src/shared/ftp.js';
import type { FtpDraft } from '../src/shared/ftp.js';
import { isListedSavedLog, isLoggedJobKind, LOGGED_JOB_KINDS, testJobIdOf } from '../src/shared/job-logs.js';
import type { JobLogHeader } from '../src/shared/job-logs.js';
import { hostKeyDetailsOf, SFTP_TEST_JOB_KIND } from '../src/shared/sftp.js';
import type { SftpDraft } from '../src/shared/sftp.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { createTestService, siteInput } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function tempDir(): Promise<string> {
  const dir = path.join(tmpdir(), `nvt-t112-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const PASSWORD = 'Lantern-harbor-typed-42';
const HOST = 'ftp.lantern.example';

function draft(extra: Partial<FtpDraft> = {}): FtpDraft {
  return {
    host: HOST,
    user: 'keeper',
    root: '/public_html',
    publicUrl: 'https://lantern.example',
    security: 'ftps-explicit',
    protected: false,
    secret: { kind: 'keychain' },
    ...extra,
  };
}

async function service(opts: { ftpEnv?: NodeJS.ProcessEnv } = {}) {
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'lantern', [{ id: 'env_stg', name: 'staging', host: { type: 'ftp', host: HOST, user: 'keeper', root: '/public_html', secretRef: 'op://Private/Lantern FTP/password', publicUrl: 'https://lantern.example' } }])],
    jobLogs: {},
    ...(opts.ftpEnv ? { ftpEnv: opts.ftpEnv } : {}),
  });
  // Logs written first (dispose waits for them), then the fixture goes.
  cleanup.push(async () => {
    await t.service.dispose();
    await rm(t.fx.base, { recursive: true, force: true });
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const saved = () => events.flatMap((e) => (e.type === 'job-log-saved' ? [e.log] : []));
  return { t, saved };
}

async function failure(p: Promise<unknown>): Promise<NavetteError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(NavetteError);
  return err as NavetteError;
}

describe('a logged kind', () => {
  it('FTP and SFTP tests are saved (Test Connection, one file word), listed in Activity’s Earlier only when they failed', () => {
    expect(FTP_TEST_JOB_KIND).toBe('ftp.test');
    expect(isLoggedJobKind(FTP_TEST_JOB_KIND)).toBe(true);
    expect(LOGGED_JOB_KINDS[FTP_TEST_JOB_KIND]).toEqual({ word: 'test', label: 'Test Connection' });
    expect(SFTP_TEST_JOB_KIND).toBe('sftp.test');
    expect(isLoggedJobKind(SFTP_TEST_JOB_KIND)).toBe(true);
    expect(LOGGED_JOB_KINDS[SFTP_TEST_JOB_KIND]).toEqual({ word: 'test', label: 'Test Connection' });
    expect(isLoggedJobKind('wpe.test')).toBe(false);
    for (const kind of [FTP_TEST_JOB_KIND, SFTP_TEST_JOB_KIND]) {
      expect(isListedSavedLog({ kind, status: 'failed' })).toBe(true);
      expect(isListedSavedLog({ kind, status: 'succeeded' })).toBe(false);
      expect(isListedSavedLog({ kind, status: 'cancelled' })).toBe(false);
    }
    // Unchanged: previews (T109) and everything else.
    expect(isListedSavedLog({ kind: 'sync.plan', status: 'succeeded' })).toBe(false);
    expect(isListedSavedLog({ kind: 'sync.push', status: 'succeeded' })).toBe(true);
  });

  it('a failed test names its job in details.testJobId, never in details.jobId (SITE_BUSY’s job holding the site)', () => {
    expect(testJobIdOf({ details: { testJobId: 'job_abc123DEF456' } })).toBe('job_abc123DEF456');
    expect(testJobIdOf({ details: { jobId: 'job_abc123DEF456' } })).toBeUndefined();
    expect(testJobIdOf({ details: { testJobId: '../etc/passwd' } })).toBeUndefined();
    expect(testJobIdOf({ details: { testJobId: 42 } })).toBeUndefined();
    expect(testJobIdOf(undefined)).toBeUndefined();
  });
});

describe('rotation: tests are capped apart and never push another log out', () => {
  it(`keeps the newest ${JOB_LOG_KEEP_TESTS} tests (here 2) outside \`keep\`, previews and pulls untouched`, async () => {
    const dir = path.join(await tempDir(), 'logs', 'jobs');
    const manager = new JobManager({ retainFinished: 500 });
    const store = new JobLogStore({
      dir,
      job: (id) => manager.get(id),
      site: () => Promise.resolve({ name: 'Lantern', slug: 'lantern', environments: [] }),
      keep: 3,
      keepPreviews: 1,
      keepTests: 2,
      log: () => undefined,
    });
    manager.subscribe((e) => store.onEvent(e));
    const run = async (kind: string) => {
      const job = manager.enqueue(kind, (ctx) => Promise.resolve(ctx.info(`${kind} step`)), { title: kind, meta: { siteId: 'site_lantern' } });
      const snap: JobSnapshot = await job.done;
      await store.flush();
      return snap.id;
    };
    const pulls = [await run('sync.pull'), await run('sync.pull')];
    const previews = [await run('sync.plan'), await run('sync.plan')];
    // FTP and SFTP tests share the one cap.
    const tests = [await run('ftp.test'), await run('sftp.test'), await run('ftp.test'), await run('sftp.test')];
    const names = async () => (await readdir(dir)).filter((f) => f.endsWith('.log'));
    // Distinct mtimes (the rotation sorts by them), the tests newest.
    let t = Date.now() / 1000 - 1000;
    for (const id of [...pulls, ...previews, ...tests]) {
      const file = (await names()).find((f) => f.includes(id));
      if (file) await utimes(path.join(dir, file), t, (t += 10));
    }
    await store.prune();
    const kept = await names();
    // The 2 newest tests, plus `keep` (3) for the rest: both pulls and the newest preview (one preview kept).
    const keptTests = kept.filter((f) => /-test-job_\w+\.log$/.test(f));
    expect(keptTests).toHaveLength(2);
    expect(keptTests).toEqual(expect.arrayContaining([expect.stringContaining(tests[2]!), expect.stringContaining(tests[3]!)]));
    for (const id of pulls) expect(kept.some((f) => f.includes(id))).toBe(true);
    expect(kept.some((f) => f.includes(previews[1]!))).toBe(true);
    expect(kept).toHaveLength(5);
    expect(kept.every((f) => /^\d{8}-\d{6}-lantern-(pull|preview|test)-job_\w+\.log$/.test(f))).toBe(true);
    expect(JOB_LOG_KEEP_TESTS).toBe(50);
  });
});

describe('Test Connection on the demo backend: its log is saved, its result names it', () => {
  it('a good test: the steps core logs (password source, connect, TLS, login, listing, markers), never the typed password', async () => {
    const { t, saved } = await service();
    const result = await t.service.environments.testFtp('site_lantern', draft(), { password: PASSWORD, envId: 'env_stg' });
    expect(result.jobId).toMatch(/^job_\w+$/);
    const view = await t.service.logs.read(result.jobId!);
    expect(view?.header).toMatchObject({
      jobId: result.jobId,
      kind: 'ftp.test',
      operation: 'Test Connection',
      title: `Test FTP connection to ${HOST}`,
      status: 'succeeded',
      site: 'Lantern',
      environment: 'staging',
    });
    expect(view?.lines.map((l) => l.text)).toEqual([
      'Password: typed in the form',
      `Connecting to keeper@${HOST}:21 (FTPS explicit)`,
      `TLSv1.3: certificate of ${HOST}:21 valid (system CAs)`,
      'Logged in as keeper',
      'Listed /public_html: 21 entries',
      'WordPress markers in /public_html: found wp-config.php, wp-includes, wp-content: looks like WordPress',
      'Finished',
    ]);
    await t.service.dispose();
    expect(saved().map((h) => h.jobId)).toEqual([result.jobId]);
    const files = await readdir(path.join(t.fx.dataDir, 'logs', 'jobs'));
    expect(files).toEqual([expect.stringMatching(new RegExp(`^\\d{8}-\\d{6}-lantern-test-${result.jobId}\\.log$`))]);
    const text = await readFile(path.join(t.fx.dataDir, 'logs', 'jobs', files[0]!), 'utf8');
    expect(text).not.toContain(PASSWORD);
  });

  it('a failed test: details.testJobId, its log ends on the error; a backend that echoes the typed password is masked', async () => {
    const { t } = await service({ ftpEnv: { NAVETTE_DEMO_FTP: 'data-unreachable' } });
    const err = await failure(t.service.environments.testFtp('site_lantern', draft({ host: 'ftp2.lantern.example' }), { password: PASSWORD }));
    expect(err.code).toBe('FTP_DATA_UNREACHABLE');
    expect(err.details).toMatchObject({ testJobId: expect.stringMatching(/^job_\w+$/) as unknown });
    const id = testJobIdOf(err)!;
    const view = await t.service.logs.read(id);
    expect(view?.header).toMatchObject({ kind: 'ftp.test', status: 'failed', site: 'Lantern', error: { code: 'FTP_DATA_UNREACHABLE', details: { security: 'ftps-explicit' } } });
    expect(view?.header.environment).toBeUndefined(); // a new environment: not saved yet
    const texts = view!.lines.map((l) => l.text);
    expect(texts.slice(0, 4)).toEqual([
      'Password: typed in the form',
      'Connecting to keeper@ftp2.lantern.example:21 (FTPS explicit)',
      'TLSv1.3: certificate of ftp2.lantern.example:21 valid (system CAs)',
      'Logged in as keeper',
    ]);
    expect(view!.lines.at(-2)).toMatchObject({ level: 'error', text: expect.stringMatching(/^Connection test failed: FTP_DATA_UNREACHABLE: /) as unknown });
    expect(view!.lines.at(-1)).toMatchObject({ level: 'error', text: expect.stringMatching(/^Failed: FTP_DATA_UNREACHABLE: /) as unknown });

    // A certificate to trust: its trust id and its test's job, side by side.
    const cert = await failure(t.service.environments.testFtp('site_lantern', draft({ host: 'self-signed.lantern.example' }), { password: PASSWORD }));
    expect(cert.code).toBe('FTP_TLS_UNTRUSTED');
    expect(cert.details).toMatchObject({ testId: expect.any(String) as unknown, testJobId: expect.any(String) as unknown });
    expect((await t.service.logs.read(testJobIdOf(cert)!))?.lines.some((l) => l.text.includes('FTP_TLS_UNTRUSTED'))).toBe(true);

    // A secret failure before any connection is logged too (no password line: none was read).
    const missing = await failure(t.service.environments.testFtp('site_lantern', draft({ host: 'ftp3.lantern.example' })));
    expect(missing.code).toBe('SECRET_NOT_FOUND');
    expect((await t.service.logs.read(testJobIdOf(missing)!))?.lines.map((l) => l.text)).toEqual([
      expect.stringMatching(/^Connection test failed: SECRET_NOT_FOUND: No Keychain password/),
      expect.stringMatching(/^Failed: SECRET_NOT_FOUND: /),
    ]);

    const echoing: FtpBackend = {
      test: (_h, o, ctx) => {
        ctx?.info(`trying ${o.password ?? ''}`);
        return Promise.reject(new NavetteError('FTP_AUTH_FAILED', `530 password ${o.password ?? ''} refused`));
      },
      pinCertificate: () => Promise.resolve(),
      forgetPin: () => Promise.resolve(false),
      keychainSetPassword: () => Promise.resolve(),
      keychainDeletePassword: () => Promise.resolve(false),
    };
    const echo = await createTestService({ sites: (fx) => [siteInput(fx, 'lantern')], jobLogs: {}, ftp: () => echoing });
    cleanup.push(async () => {
      await echo.service.dispose();
      await rm(echo.fx.base, { recursive: true, force: true });
    });
    const refused = await failure(echo.service.environments.testFtp('site_lantern', draft(), { password: PASSWORD }));
    const echoed = JSON.stringify(await echo.service.logs.read(testJobIdOf(refused)!));
    expect(echoed).toContain('trying ***');
    expect(echoed).toContain('530 password *** refused');
    expect(echoed).not.toContain(PASSWORD);
  });

  it('the real adapter gives core’s testFtpConnection the job (its steps and secrets go to the job)', async () => {
    const seen: Array<JobContext | undefined> = [];
    const backend = createRealFtpBackend({
      testFtpConnection: (_host, _o, ctx) => {
        seen.push(ctx);
        ctx?.info('Connecting to keeper@ftp.lantern.example:21 (FTPS explicit)');
        return Promise.reject(new NavetteError('FTP_CONNECT_FAILED', 'Cannot connect'));
      },
    });
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'lantern')], ftp: () => backend, jobLogs: {} });
    cleanup.push(async () => {
      await t.service.dispose();
      await rm(t.fx.base, { recursive: true, force: true });
    });
    const err = await failure(t.service.environments.testFtp('site_lantern', draft(), { password: PASSWORD }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.jobId).toBe(testJobIdOf(err));
    expect((await t.service.logs.read(testJobIdOf(err)!))?.lines[0]?.text).toBe('Connecting to keeper@ftp.lantern.example:21 (FTPS explicit)');
  });
});

const SFTP_HOST = 'sftp.lantern.example';

function sftpDraft(extra: Partial<SftpDraft> = {}): SftpDraft {
  return { host: SFTP_HOST, user: 'keeper', root: '/var/www/lantern', publicUrl: 'https://lantern.example', protected: false, secret: { kind: 'keychain' }, ...extra };
}

async function sftpService(opts: { sftpEnv?: NodeJS.ProcessEnv } = {}) {
  const t = await createTestService({
    sites: (fx) => [
      siteInput(fx, 'lantern', [
        { id: 'env_prod', name: 'production', host: { type: 'sftp', host: SFTP_HOST, user: 'keeper', root: '/var/www/lantern', secretRef: 'op://Private/Lantern SFTP/password', publicUrl: 'https://lantern.example' } },
      ]),
    ],
    jobLogs: {},
    ...(opts.sftpEnv ? { sftpEnv: opts.sftpEnv } : {}),
  });
  cleanup.push(async () => {
    await t.service.dispose();
    await rm(t.fx.base, { recursive: true, force: true });
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const saved = () => events.flatMap((e) => (e.type === 'job-log-saved' ? [e.log] : []));
  return { t, saved };
}

describe('SFTP Test Connection on the demo backend: its log is saved, its result names it', () => {
  it('a good test: the steps core logs (public URL, password source, connect, host key, login, markers), never the typed password', async () => {
    const { t, saved } = await sftpService();
    const result = await t.service.environments.testSftp('site_lantern', sftpDraft(), { password: PASSWORD, envId: 'env_prod' });
    expect(result.jobId).toMatch(/^job_\w+$/);
    const view = await t.service.logs.read(result.jobId!);
    expect(view?.header).toMatchObject({
      jobId: result.jobId,
      kind: 'sftp.test',
      operation: 'Test Connection',
      title: `Test SFTP connection to ${SFTP_HOST}`,
      status: 'succeeded',
      site: 'Lantern',
      environment: 'production',
    });
    expect(view?.lines.map((l) => l.text)).toEqual([
      'Public URL: https://lantern.example',
      'Password: typed in the form',
      `Connecting to keeper@${SFTP_HOST}:22`,
      `Pinned the host key of [${SFTP_HOST}]:22 on first use (${result.hostKey.fingerprint})`,
      `Host key ${result.hostKey.fingerprint}: pinned on first use`,
      'Logged in as keeper',
      'WordPress markers in /var/www/lantern: found wp-config.php, wp-includes, wp-content: looks like WordPress',
      'Finished',
    ]);
    // A second test finds the pinned key.
    const again = await t.service.environments.testSftp('site_lantern', sftpDraft(), { password: PASSWORD, envId: 'env_prod' });
    expect((await t.service.logs.read(again.jobId!))?.lines.map((l) => l.text)).toContain(`Host key ${again.hostKey.fingerprint}: matches the pinned key`);
    await t.service.dispose();
    expect(saved().map((h) => h.jobId)).toEqual([result.jobId, again.jobId]);
    const files = (await readdir(path.join(t.fx.dataDir, 'logs', 'jobs'))).sort();
    expect(files).toHaveLength(2);
    expect(files.every((f) => /^\d{8}-\d{6}-lantern-test-job_\w+\.log$/.test(f))).toBe(true);
    for (const f of files) expect(await readFile(path.join(t.fx.dataDir, 'logs', 'jobs', f), 'utf8')).not.toContain(PASSWORD);
  });

  it('a failed test: details.testJobId, its log ends on the error (login refused, host key changed, secret missing)', async () => {
    const { t } = await sftpService();
    const refused = await failure(t.service.environments.testSftp('site_lantern', sftpDraft({ user: 'invalid-keeper' }), { password: PASSWORD }));
    expect(refused.code).toBe('SFTP_AUTH_FAILED');
    const id = testJobIdOf(refused)!;
    expect(id).toMatch(/^job_\w+$/);
    expect(refused.details).toMatchObject({ secret: { provider: 'typed', value: 'ok' } }); // what the test used, kept next to it
    const view = await t.service.logs.read(id);
    expect(view?.header).toMatchObject({ kind: 'sftp.test', status: 'failed', site: 'Lantern', error: { code: 'SFTP_AUTH_FAILED' } });
    expect(view?.header.environment).toBeUndefined(); // a new environment: not saved yet
    // As core: the session never opened, so no host key nor login line.
    expect(view!.lines.map((l) => l.text).slice(0, 3)).toEqual(['Public URL: https://lantern.example', 'Password: typed in the form', `Connecting to invalid-keeper@${SFTP_HOST}:22`]);
    expect(view!.lines.some((l) => l.text.startsWith('Host key') || l.text.startsWith('Logged in'))).toBe(false);
    expect(view!.lines.at(-2)).toMatchObject({ level: 'error', text: expect.stringMatching(/^Connection test failed: SFTP_AUTH_FAILED: /) as unknown });
    expect(view!.lines.at(-1)).toMatchObject({ level: 'error', text: expect.stringMatching(/^Failed: SFTP_AUTH_FAILED: /) as unknown });

    // An unreachable server.
    const down = await failure(t.service.environments.testSftp('site_lantern', sftpDraft({ host: 'unreachable.lantern.example' }), { password: PASSWORD }));
    expect(down.code).toBe('SFTP_CONNECT_FAILED');
    expect((await t.service.logs.read(testJobIdOf(down)!))?.lines.at(-2)?.text).toMatch(/^Connection test failed: SFTP_CONNECT_FAILED: Cannot connect/);

    // A secret failure before any connection is logged too (no password line: none was read).
    const missing = await failure(t.service.environments.testSftp('site_lantern', sftpDraft({ host: 'sftp3.lantern.example' })));
    expect(missing.code).toBe('SECRET_NOT_FOUND');
    expect((await t.service.logs.read(testJobIdOf(missing)!))?.lines.map((l) => l.text)).toEqual([
      'Public URL: https://lantern.example',
      expect.stringMatching(/^Connection test failed: SECRET_NOT_FOUND: No Keychain password/),
      expect.stringMatching(/^Failed: SECRET_NOT_FOUND: /),
    ]);
  });

  it('a changed host key: its trust id and its test’s job side by side; the renderer’s details keep the trust id', async () => {
    const { t } = await sftpService({ sftpEnv: { NAVETTE_DEMO_SFTP: 'hostkey-changed' } });
    const changed = await failure(t.service.environments.testSftp('site_lantern', sftpDraft(), { password: PASSWORD }));
    expect(changed.code).toBe('SFTP_HOSTKEY_MISMATCH');
    expect(changed.details).toMatchObject({ testId: expect.any(String) as unknown, testJobId: expect.stringMatching(/^job_\w+$/) as unknown });
    expect(hostKeyDetailsOf(changed)?.testId).toBe(changed.details!.testId);
    const lines = (await t.service.logs.read(testJobIdOf(changed)!))!.lines;
    expect(lines.at(-2)?.text).toMatch(/^Connection test failed: SFTP_HOSTKEY_MISMATCH: Host key of sftp\.lantern\.example:22 changed/);
  });

  it('a backend that echoes the typed password: masked in the saved log', async () => {
    const echo = await createTestService({
      sites: (fx) => [siteInput(fx, 'lantern')],
      jobLogs: {},
      sftp: (demo) => ({
        test: (_h, o, ctx) => {
          ctx?.info(`trying ${o.password ?? ''}`);
          return Promise.reject(new NavetteError('SFTP_AUTH_FAILED', `password ${o.password ?? ''} refused`));
        },
        forgetHostKey: (...a) => demo.forgetHostKey(...a),
        keychainSetPassword: (...a) => demo.keychainSetPassword(...a),
        keychainDeletePassword: (...a) => demo.keychainDeletePassword(...a),
      }),
    });
    cleanup.push(async () => {
      await echo.service.dispose();
      await rm(echo.fx.base, { recursive: true, force: true });
    });
    const refused = await failure(echo.service.environments.testSftp('site_lantern', sftpDraft(), { password: PASSWORD }));
    expect(refused.message).not.toContain(PASSWORD);
    const echoed = JSON.stringify(await echo.service.logs.read(testJobIdOf(refused)!));
    expect(echoed).toContain('trying ***');
    expect(echoed).toContain('password *** refused');
    expect(echoed).not.toContain(PASSWORD);
  });

  it('the real adapter gives core’s testSftpConnection the job (its steps and secrets go to the job)', async () => {
    const seen: Array<JobContext | undefined> = [];
    const backend = createRealSftpBackend({
      testSftpConnection: (_host, _o, ctx) => {
        seen.push(ctx);
        ctx?.info(`Connecting to keeper@${SFTP_HOST}:22`);
        return Promise.reject(new NavetteError('SFTP_CONNECT_FAILED', 'Cannot connect'));
      },
    });
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'lantern')], sftp: () => backend, jobLogs: {} });
    cleanup.push(async () => {
      await t.service.dispose();
      await rm(t.fx.base, { recursive: true, force: true });
    });
    const err = await failure(t.service.environments.testSftp('site_lantern', sftpDraft(), { password: PASSWORD }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.jobId).toBe(testJobIdOf(err));
    expect((await t.service.logs.read(testJobIdOf(err)!))?.lines[0]?.text).toBe(`Connecting to keeper@${SFTP_HOST}:22`);
  });
});

describe('renderer store: the log over the environment sheet', () => {
  const header = (jobId: string): JobLogHeader => ({ jobId, kind: 'ftp.test', operation: 'Test Connection', title: 'Test FTP connection', status: 'failed' });

  it('Show Log is hidden until main announced the test’s saved log', () => {
    setState({ jobLogs: {} });
    expect(hasSavedLog(getState(), undefined)).toBe(false);
    expect(hasSavedLog(getState(), 'job_t112a')).toBe(false); // an SFTP test, or an FTP test not saved yet
    setState((s) => ({ jobLogs: { ...s.jobLogs, job_t112a: header('job_t112a') } }));
    expect(hasSavedLog(getState(), 'job_t112a')).toBe(true);
    expect(hasSavedLog(getState(), 'constructor')).toBe(false);
  });

  it('opening and closing it keeps the environment sheet (same object) and its unsaved draft flag; it goes with that sheet', () => {
    const env: Sheet = { kind: 'env', siteId: 'site_lantern', envId: 'env_stg' };
    setState({ sheet: env, sheetUnsaved: true, overSheet: undefined });
    openLogOverSheet('job_t112a');
    expect(getState().sheet).toBe(env);
    expect(getState().sheetUnsaved).toBe(true);
    expect(getState().overSheet).toEqual({ kind: 'job-log', jobId: 'job_t112a' });
    // Unrelated updates (a log line, a site refresh) keep it.
    setState({ toasts: [] });
    setState({ sheet: env });
    expect(getState().overSheet).toEqual({ kind: 'job-log', jobId: 'job_t112a' });
    closeOverSheet();
    expect(getState().sheet).toBe(env);
    expect(getState().sheetUnsaved).toBe(true);
    expect(getState().overSheet).toBeUndefined();

    // Replaced or closed, the sheet below takes it along.
    openLogOverSheet('job_t112a');
    setState({ sheet: { kind: 'settings' } });
    expect(getState().overSheet).toBeUndefined();
    setState({ sheet: env });
    openLogOverSheet('job_t112a');
    setState({ sheet: undefined, sheetUnsaved: false });
    expect(getState().overSheet).toBeUndefined();

    // Without a sheet, the log is the sheet.
    openLogOverSheet('job_t112a');
    expect(getState().sheet).toEqual({ kind: 'job-log', jobId: 'job_t112a' });
    expect(getState().overSheet).toBeUndefined();
    setState({ sheet: undefined });
  });
});
