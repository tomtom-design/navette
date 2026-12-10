/*
 * T109 (CONTRACTS.md#ftp-real-host-followups, #sync-skipped-structured): the app's side of engine T106/T108/T110/T111.
 *  - every transport core builds for the app gets Navette's data dir, and copies ~/.navette's files only on a launch a
 *    person made on the default data dir;
 *  - previews are saved logs (Activity › Show Log), kept apart in the rotation;
 *  - FTP_DATA_UNREACHABLE and SYNC_STEP_TIMEOUT (every step) in plain words;
 *  - the environment card's leftover DB bridges line (a local read, never a connection);
 *  - skipped changes from core's structured list, the "Skipped …" warnings only for older entries;
 *  - the demo backend's parity (NAVETTE_DEMO_SYNC / NAVETTE_DEMO_FTP scenarios).
 */
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  bridgeEndpointKey,
  ftpDataUnreachable,
  JobManager,
  NavetteError,
  serializeError,
  SYNC_STEP_TIMEOUTS_MS,
  syncStepTimeoutError,
} from '@navette/core';
import type { Environment, JobContext, JobSnapshot, SkippedFileChange, SyncDeps, SyncResult } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import { shortReason } from '../src/main/job-notification.js';
import { migratesTransportFilesFromHome } from '../src/main/launch-mode.js';
import type { LaunchMode } from '../src/main/launch-mode.js';
import { JOB_LOG_KEEP_PREVIEWS, JobLogStore, parseHeader } from '../src/main/service/job-logs.js';
import { CoreNewSiteBackend } from '../src/main/service/real/new-site.js';
import { CoreSyncBackend, transportOptions } from '../src/main/service/real/sync.js';
import { rendererJobError } from '../src/main/service/sftp.js';
import { DemoFtp } from '../src/main/service/demo/ftp.js';
import { demoBridgeKey, demoSkipped } from '../src/main/service/demo/sync.js';
import { ftpProblem } from '../src/shared/ftp.js';
import { isListedSavedLog, isLoggedJobKind, LOGGED_JOB_KINDS } from '../src/shared/job-logs.js';
import { SKIPPED_ITEMS_MAX, skippedChanges, skippedGroupsOf, structuredSkipped, syncSkippedGroups } from '../src/shared/sync-safety.js';
import {
  BRIDGE_LEFTOVER_PATHS_MAX,
  bridgeLeftoversLine,
  bridgeLeftoversView,
  describeSyncResult,
  isPlanOutOfDate,
  PLAN_OUT_OF_DATE_CODES,
  planOutOfDateNote,
  redactedBridgePath,
  syncProblem,
} from '../src/shared/sync-view.js';
import {
  ftpDataUnreachableDetailsOf,
  ftpDataUnreachableProblem,
  stepSeconds,
  stepTimeoutDetailsOf,
  SYNC_STEP_WORDS,
  transportErrorDetails,
} from '../src/shared/transport-errors.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function tempDir(): Promise<string> {
  const dir = path.join(tmpdir(), `nvt-t109-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const SFTP_ENV: Environment = {
  id: 'env_sftp',
  name: 'production',
  host: { type: 'sftp', host: 'files.harbor.example', user: 'harbor', root: '/var/www/harbor', secretRef: 'op://Private/Harbor SFTP/password', publicUrl: 'https://harbor.example' },
};
const FTP_ENV: Environment = {
  id: 'env_ftp',
  name: 'staging',
  host: { type: 'ftp', host: 'ftp.harbor.example', user: 'harborstg', root: '/staging', secretRef: 'op://Private/Harbor FTP/password', publicUrl: 'https://staging.harbor.example' },
};
const SSH_ENV: Environment = { id: 'env_dev', name: 'development', host: { type: 'ssh', host: 'dev.harbor.example', user: 'deploy', root: '/srv/www' } };

/** A serialized core error, as a job snapshot or the IPC envelope carries it. */
const ser = (err: NavetteError) => serializeError(err);

// ---------------------------------------------------------------------------
// 1. Data dir and ~/.navette migration
// ---------------------------------------------------------------------------

describe('transports get the data dir; ~/.navette is migrated only on a normal launch on the default data dir', () => {
  const mode = (m: Partial<LaunchMode> = {}): LaunchMode => ({ background: false, ...m });

  it('decision table', () => {
    const rows: Array<[LaunchMode, NodeJS.ProcessEnv, boolean]> = [
      [mode(), {}, true], // a person's launch, default data dir
      [mode(), { NAVETTE_DATA_DIR: '' }, true],
      [mode(), { NAVETTE_DATA_DIR: '   ' }, true], // blank = unset (core's defaultDataDir)
      [mode(), { NAVETTE_DATA_DIR: '/tmp/scratch' }, false], // a scratch data dir never receives ~/.navette's files
      [mode(), { NAVETTE_DATA_DIR: '~/Library/Application Support/Navette' }, false], // set at all: the CLI's rule
      [mode({ background: true }), {}, false], // agents, e2e
      [mode({ background: true }), { NAVETTE_DATA_DIR: '/tmp/e2e' }, false],
      [mode({ background: true, screenshotDir: '/tmp/shots' }), {}, false], // screenshot mode
      [mode({ background: false, screenshotDir: '/tmp/shots' }), {}, false],
    ];
    for (const [m, env, expected] of rows) expect([m, env, migratesTransportFilesFromHome(m, env)]).toEqual([m, env, expected]);
  });

  it('transportOptions: explicit pin files still win; the data dir covers the rest', () => {
    expect(transportOptions(undefined, undefined)).toEqual({});
    expect(transportOptions(undefined, '/d/sftp_known_hosts.json', '/d/ftp_tls_pins.json', { dataDir: '/d', migrateFromHome: true })).toEqual({
      transportOptions: { sftp: { knownHostsFile: '/d/sftp_known_hosts.json' }, ftp: { tlsPinsFile: '/d/ftp_tls_pins.json' }, dataDir: '/d', migrateFromHome: true },
    });
    expect(transportOptions(undefined, undefined, undefined, { dataDir: '/d', migrateFromHome: false })).toEqual({ transportOptions: { dataDir: '/d', migrateFromHome: false } });
  });

  it('every sync session (previews, table lists, runs) gets the data dir and the launch’s migration choice', async () => {
    for (const migrateFromHome of [undefined, false, true]) {
      const created: SyncDeps[] = [];
      const backend = new CoreSyncBackend({
        dataDir: '/data',
        localTarget: () => ({}) as never,
        sftpKnownHostsFile: '/data/sftp_known_hosts.json',
        ftpTlsPinsFile: '/data/ftp_tls_pins.json',
        ...(migrateFromHome !== undefined ? { migrateFromHome } : {}),
        createSession: (deps) => {
          created.push(deps);
          return { plan: () => Promise.reject(new Error('stop')), execute: () => Promise.reject(new Error('unused')), sourceTables: () => Promise.resolve([]), close: () => Promise.resolve() };
        },
      });
      const site = { id: 'site_h', slug: 'harbor', name: 'Harbor', docroot: '/d/harbor', environments: [FTP_ENV] } as never;
      await backend.tables({ site, env: FTP_ENV, direction: 'pull' }, {} as JobContext);
      expect(created[0]!.transportOptions).toEqual({
        sftp: { knownHostsFile: '/data/sftp_known_hosts.json' },
        ftp: { tlsPinsFile: '/data/ftp_tls_pins.json' },
        dataDir: '/data',
        migrateFromHome: migrateFromHome === true,
      });
    }
  });

  it('a new site copied from an environment connects like a sync (FTPS pins and data dir included)', async () => {
    const calls: unknown[] = [];
    const backend = new CoreNewSiteBackend(
      {} as never,
      { createSite: (...args) => (calls.push(args[3]), Promise.resolve({}) as never) },
      '/data/sftp_known_hosts.json',
      { dataDir: '/data', migrateFromHome: false, ftpTlsPinsFile: '/data/ftp_tls_pins.json' },
    );
    await backend.create({} as never, {} as never, {} as JobContext, { registry: {} as never, sitesRoot: '/Sites' });
    expect(calls[0]).toMatchObject({
      transportOptions: { sftp: { knownHostsFile: '/data/sftp_known_hosts.json' }, ftp: { tlsPinsFile: '/data/ftp_tls_pins.json' }, dataDir: '/data', migrateFromHome: false },
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Preview logs
// ---------------------------------------------------------------------------

describe('preview logs (T70 saved logs)', () => {
  it('previews are a logged kind, listed in Activity’s Earlier only when they failed', () => {
    expect(isLoggedJobKind('sync.plan')).toBe(true);
    expect(LOGGED_JOB_KINDS['sync.plan']).toEqual({ word: 'preview', label: 'Preview' });
    expect(isLoggedJobKind('sync.tables')).toBe(false);
    expect(isListedSavedLog({ kind: 'sync.plan', status: 'failed' })).toBe(true);
    expect(isListedSavedLog({ kind: 'sync.plan', status: 'succeeded' })).toBe(false);
    expect(isListedSavedLog({ kind: 'sync.plan', status: 'cancelled' })).toBe(false);
    expect(isListedSavedLog({ kind: 'sync.pull', status: 'succeeded' })).toBe(true);
  });

  it('a failed preview’s log is saved with its steps and error; previews never push other logs out of the rotation', async () => {
    const dir = path.join(await tempDir(), 'logs', 'jobs');
    const manager = new JobManager({ retainFinished: 500 });
    const store = new JobLogStore({
      dir,
      job: (id) => manager.get(id),
      site: () => Promise.resolve({ name: 'Harbor', slug: 'harbor', environments: [{ id: 'env_ftp', name: 'staging' }] }),
      keep: 5,
      keepPreviews: 2,
      log: () => undefined,
    });
    manager.subscribe((e) => store.onEvent(e));
    const run = async (kind: string, fail?: NavetteError) => {
      const job = manager.enqueue(
        kind,
        async (ctx) => {
          await ctx.step('Connect to staging', () => Promise.resolve(ctx.info('Connecting to ftpes://harborstg@ftp.harbor.example/staging')));
          if (fail) throw fail;
        },
        { title: kind === 'sync.plan' ? 'Preview pull from staging' : 'Pull staging → Local · Harbor', meta: { siteId: 'site_h', envId: 'env_ftp' } },
      );
      const snap: JobSnapshot = await job.done;
      await store.flush();
      return snap;
    };
    const failed = await run('sync.plan', syncStepTimeoutError('call-bridge', 60_000, 'ftpes://harborstg@ftp.harbor.example/staging'));
    const view = await store.read(failed.id);
    expect(view?.header).toMatchObject({ kind: 'sync.plan', operation: 'Preview', status: 'failed', site: 'Harbor', environment: 'staging', error: { code: 'SYNC_STEP_TIMEOUT' } });
    expect(view?.lines.map((l) => l.text)).toEqual(
      expect.arrayContaining(['▸ Connect to staging', 'Connecting to ftpes://harborstg@ftp.harbor.example/staging', expect.stringMatching(/^Failed: SYNC_STEP_TIMEOUT: Timed out after 60 s while calling the DB bridge/)]),
    );
    const names = async () => (await readdir(dir)).filter((f) => f.endsWith('.log'));
    expect(await names()).toEqual([expect.stringMatching(new RegExp(`-harbor-preview-${failed.id}\\.log$`))]);
    // The validated details are kept (a "Details:" header row), so the saved log's error reads like the live one.
    const details = { step: 'call-bridge', seconds: 60, endpoint: 'ftpes://harborstg@ftp.harbor.example/staging' };
    expect(view?.header.error).toEqual({ code: 'SYNC_STEP_TIMEOUT', message: 'Timed out after 60 s while calling the DB bridge on ftpes://harborstg@ftp.harbor.example/staging', details });
    const text = await readFile(path.join(dir, (await names())[0]!), 'utf8');
    expect(text).toContain(`Details:     ${JSON.stringify(details)}\n`);
    expect(parseHeader(text)?.error).toEqual(view?.header.error);
    expect(syncProblem(view!.header.error!.code, undefined, { details: view!.header.error!.details })?.title).toBe(
      'Timed out after 60 s while waiting for the database bridge to answer (ftpes://harborstg@ftp.harbor.example/staging)',
    );
    // A hand-edited or bad row is ignored; other errors never get one.
    expect(parseHeader(text.replace(/Details: .*\n/, 'Details:     {"step":"warp"}\n'))?.error?.details).toBeUndefined();
    expect(parseHeader(text.replace(/Details: .*\n/, 'Details:     not json\n'))?.error).toEqual({ code: 'SYNC_STEP_TIMEOUT', message: expect.any(String) });
    const other = await run('sync.pull', new NavetteError('SYNC_FAILED', 'boom', { details: { secret: 'x' } }));
    expect((await store.read(other.id))?.header.error).toEqual({ code: 'SYNC_FAILED', message: 'boom' });
    await rm(path.join(dir, (await names()).find((f) => f.includes(other.id))!));

    // Distinct mtimes (the rotation sorts by them), newest last.
    const pulls = [await run('sync.pull'), await run('sync.pull')];
    const previews = [await run('sync.plan'), await run('sync.plan'), await run('sync.plan')];
    let t = Date.now() / 1000 - 1000;
    for (const id of [failed.id, ...pulls.map((p) => p.id), ...previews.map((p) => p.id)]) {
      const file = (await names()).find((f) => f.includes(id));
      if (file) await utimes(path.join(dir, file), t, (t += 10));
    }
    await store.prune();
    const kept = await names();
    // The 2 newest previews and both pulls (5 slots, 3 used): the older previews went, the pulls stayed.
    expect(kept).toHaveLength(4);
    for (const p of pulls) expect(kept.some((f) => f.includes(p.id))).toBe(true);
    expect(kept.filter((f) => f.includes('-preview-'))).toEqual(
      expect.arrayContaining([expect.stringContaining(previews[1]!.id), expect.stringContaining(previews[2]!.id)]),
    );
    expect(JOB_LOG_KEEP_PREVIEWS).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// 3. FTP_DATA_UNREACHABLE and SYNC_STEP_TIMEOUT
// ---------------------------------------------------------------------------

describe('FTP_DATA_UNREACHABLE in plain words', () => {
  const ENCRYPTED = {
    title: 'The server accepted the login but its transfer ports can’t be reached',
    fix: 'This is usually the host’s firewall: ask them to open the passive port range for encrypted FTP, or to give you SFTP.',
    replacesMessage: true,
  };

  it('FTPS says "encrypted FTP"; plain FTP drops "encrypted"; an unknown security says FTP', () => {
    expect(ftpDataUnreachableProblem('ftps-explicit')).toEqual(ENCRYPTED);
    expect(ftpDataUnreachableProblem('ftps-implicit')).toEqual(ENCRYPTED);
    expect(ftpDataUnreachableProblem('plain').fix).toBe('This is usually the host’s firewall: ask them to open the passive port range for FTP, or to give you SFTP.');
    expect(ftpDataUnreachableProblem(undefined).fix).toContain('passive port range for FTP,');
  });

  it('from core’s error: its details name the security (preview, sync, Activity, Test Connection)', () => {
    for (const security of ['ftps-explicit', 'plain'] as const) {
      const err = ser(ftpDataUnreachable('ftp.harbor.example', 50_123, security));
      // Engine T120: under FTPS, core adds `hint: 'plain-ftp-possible'` (T121: the fix then suggests Plain FTP).
      const hint = security === 'plain' ? undefined : ('plain-ftp-possible' as const);
      expect(ftpDataUnreachableDetailsOf(err)).toEqual({ host: 'ftp.harbor.example', port: 50_123, security, ...(hint ? { hint } : {}) });
      const expected = ftpDataUnreachableProblem(security, hint);
      expect(syncProblem(err.code, 'ftp', { details: err.details })).toEqual(expected);
      expect(syncProblem(err.code, 'sftp', { details: err.details })).toEqual(expected); // whatever host type the caller knows
      expect(ftpProblem(err.code, undefined, { details: err.details })).toEqual(expected);
    }
    // Test Connection without details: the form's choice.
    expect(ftpProblem('FTP_DATA_UNREACHABLE', 'op', { security: 'plain' })).toEqual(ftpDataUnreachableProblem('plain'));
    // Bad details are ignored.
    expect(ftpDataUnreachableDetailsOf({ code: 'FTP_DATA_UNREACHABLE', details: { host: 'h', port: 0, security: 'plain' } })).toBeUndefined();
    expect(ftpDataUnreachableDetailsOf({ code: 'FTP_DATA_UNREACHABLE', details: { host: 'h', port: 21, security: 'sftp' } })).toBeUndefined();
    expect(ftpDataUnreachableDetailsOf({ code: 'FTP_CONNECT_FAILED', details: { host: 'h', port: 21, security: 'plain' } })).toBeUndefined();
  });
});

describe('SYNC_STEP_TIMEOUT in plain words', () => {
  const ENDPOINT = 'ftpes://harborstg@ftp.harbor.example/staging';
  const steps = Object.keys(SYNC_STEP_TIMEOUTS_MS) as Array<keyof typeof SYNC_STEP_TIMEOUTS_MS>;

  it('has words for every step of core’s union (T108 + T111), and nothing else', () => {
    expect(Object.keys(SYNC_STEP_WORDS).sort()).toEqual([...steps].sort());
    expect(steps).toHaveLength(16);
  });

  it.each(steps)('step %s: "Timed out after <seconds> while <words> (<endpoint>)", core’s message not repeated', (step) => {
    const err = ser(syncStepTimeoutError(step, SYNC_STEP_TIMEOUTS_MS[step], ENDPOINT));
    const p = syncProblem(err.code, 'ftp', { details: err.details, message: err.message })!;
    const seconds = SYNC_STEP_TIMEOUTS_MS[step] / 1000;
    expect(p.title).toBe(`Timed out after ${stepSeconds(seconds)} while ${SYNC_STEP_WORDS[step]} (${ENDPOINT})`);
    expect(p.short).toBe(`Timed out after ${stepSeconds(seconds)} while ${SYNC_STEP_WORDS[step]}`);
    expect(p.replacesMessage).toBe(true);
    expect(p.fix.length).toBeGreaterThan(20);
    // Every host type (SSH and WP Engine time out too since T111).
    expect(syncProblem(err.code, 'wpengine', { details: err.details, message: err.message })).toEqual(p);
    expect(syncProblem(err.code, undefined, { details: err.details, message: err.message })).toEqual(p);
  });

  it('the wording of the steps the ticket names', () => {
    const p = (step: keyof typeof SYNC_STEP_TIMEOUTS_MS, ms: number, endpoint: string) => {
      const err = ser(syncStepTimeoutError(step, ms, endpoint));
      return syncProblem(err.code, undefined, { details: err.details, message: err.message })!;
    };
    expect(p('call-bridge', 60_000, ENDPOINT).title).toBe(`Timed out after 60 s while waiting for the database bridge to answer (${ENDPOINT})`);
    expect(p('connect', 30_000, 'sftp://harbor@files.harbor.example/var/www/harbor').title).toBe(
      'Timed out after 30 s while connecting to the server (sftp://harbor@files.harbor.example/var/www/harbor)',
    );
    expect(p('list', 120_000, ENDPOINT).fix).toMatch(/^Nothing moved for that long, so Navette stopped\. /);
    // T111: the WP Engine backup point's 30 min ceiling, before anything is written.
    const wpe = p('wpe-backup-point', 30 * 60_000, 'harborprod');
    expect(wpe.title).toBe('Timed out after 30 min while waiting for the WP Engine backup point (harborprod)');
    expect(wpe.fix).toContain('stopped before pushing anything');
    expect(p('remove-bridge', 30_000, ENDPOINT).fix).toContain('next connection');
    expect(p('transfer', 1_500, ENDPOINT).title).toBe(`Timed out after 1.5 s while transferring files (${ENDPOINT})`);
    // Engine v2: the remote delete streams too.
    expect(p('remote-delete', 120_000, ENDPOINT).fix).toMatch(/^Nothing moved for that long, so Navette stopped\. Some files may still be on the server/);
  });

  it('engine v2: a step entered as a fixed ceiling (no "without progress" in core’s message) is not called a stall', () => {
    const ceiling = ser(syncStepTimeoutError('transfer', 300_000, ENDPOINT, false));
    expect(ceiling.message).not.toContain('without progress');
    const p = syncProblem(ceiling.code, 'ssh', { details: ceiling.details, message: ceiling.message })!;
    expect(p.title).toBe(`Timed out after 300 s while transferring files (${ENDPOINT})`);
    expect(p.fix).not.toContain('Nothing moved');
    const idle = ser(syncStepTimeoutError('call-bridge', 60_000, ENDPOINT, true));
    expect(syncProblem(idle.code, 'ssh', { details: idle.details, message: idle.message })!.fix).toMatch(/^Nothing moved for that long/);
  });

  it('engine v2: a file left aside or a partly imported database keeps core’s report on screen, with what to check', () => {
    const base = syncStepTimeoutError('transfer', 120_000, ENDPOINT);
    const aside = {
      code: 'SYNC_STEP_TIMEOUT',
      message: `${base.message}. The previous version of wp-content/a.php is in wp-content/.a.php.navette-1`,
      details: { ...base.details, previous: 'wp-content/.a.php.navette-1', target: 'wp-content/a.php' },
    };
    const leftAside = syncProblem(aside.code, 'ftp', { details: aside.details, message: aside.message })!;
    expect(leftAside.replacesMessage).toBeUndefined();
    expect(leftAside.fix).toContain('its previous version was kept under another name');
    expect(rendererJobError(aside as never, 'F', 'x').details).toMatchObject({ previous: 'wp-content/.a.php.navette-1', target: 'wp-content/a.php' });

    const imported = syncStepTimeoutError('db-import', 600_000, 'ssh://deploy@dev.harbor.example/srv/www', false);
    const backedUp = {
      code: 'SYNC_STEP_TIMEOUT',
      message: `${imported.message}. Its database from before the push is backed up in /srv/www/.navette/backup.sql.gz`,
      details: { ...imported.details, importStarted: true, backup: '/srv/www/.navette/backup.sql.gz' },
    };
    const db = syncProblem(backedUp.code, 'ssh', { details: backedUp.details, message: backedUp.message })!;
    expect(db.replacesMessage).toBeUndefined();
    expect(db.fix).toBe('The database may be only partly imported. Its copy from before the push is backed up in the file the error names: check the site, and restore that backup if it is broken.');
    expect(db.title).toBe('Timed out after 10 min while importing the database (ssh://deploy@dev.harbor.example/srv/www)');
    expect(transportErrorDetails(backedUp)).toEqual({ ...imported.details, importStarted: true, backup: '/srv/www/.navette/backup.sql.gz' });
    // Without a backup (none was taken): still not hidden.
    const noBackup = { ...backedUp, details: { ...imported.details, importStarted: true } };
    expect(syncProblem(noBackup.code, 'ssh', { details: noBackup.details, message: noBackup.message })).toMatchObject({ fix: expect.stringContaining('only partly imported') });
    // Bad report fields are dropped, never passed on.
    expect(transportErrorDetails({ code: 'SYNC_STEP_TIMEOUT', details: { ...imported.details, importStarted: 'yes', backup: 42, target: 'x' } })).toEqual(imported.details);
  });

  it('an unknown step (a newer core) or missing details: core’s message is the title', () => {
    const unknown = { code: 'SYNC_STEP_TIMEOUT', message: 'Timed out after 45 s while doing something new on x', details: { step: 'warp-drive', seconds: 45, endpoint: 'x' } };
    expect(syncProblem(unknown.code, 'ssh', { details: unknown.details, message: unknown.message })).toMatchObject({ title: unknown.message });
    expect(syncProblem(unknown.code, 'ssh', { details: unknown.details, message: unknown.message })?.replacesMessage).toBeUndefined();
    expect(syncProblem('SYNC_STEP_TIMEOUT', undefined, { message: 'Timed out after 60 s while calling the DB bridge on y' })?.title).toBe('Timed out after 60 s while calling the DB bridge on y');
    expect(stepTimeoutDetailsOf({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'list', seconds: -1, endpoint: 'x' } })).toBeUndefined();
    expect(stepTimeoutDetailsOf({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'List; rm', seconds: 1, endpoint: 'x' } })).toBeUndefined();
  });

  it('WPE_BACKUP_TIMEOUT of older history entries and logs keeps a plain mapping', () => {
    expect(syncProblem('WPE_BACKUP_TIMEOUT', 'wpengine')).toMatchObject({ title: 'Timed out while waiting for the WP Engine backup point', fix: expect.stringContaining('stopped before pushing anything') });
  });

  it('notifications quote the step without the endpoint', () => {
    const err = ser(syncStepTimeoutError('call-bridge', 60_000, ENDPOINT));
    expect(shortReason(err as JobSnapshot['error'], { hostType: 'ftp' })).toBe('Timed out after 60 s while waiting for the database bridge to answer');
    const ftp = ser(ftpDataUnreachable('ftp.harbor.example', 50_123, 'ftps-explicit'));
    expect(shortReason(ftp as JobSnapshot['error'], { hostType: 'ftp' })).toBe('The server accepted the login but its transfer ports can’t be reached');
  });

  it('main passes the validated details on to the renderer (failed previews and table lists)', () => {
    const timeout = rendererJobError(ser(syncStepTimeoutError('list', 120_000, ENDPOINT)), 'SYNC_PLAN_FAILED', 'x');
    expect(timeout).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'list', seconds: 120, endpoint: ENDPOINT } });
    const data = rendererJobError(ser(ftpDataUnreachable('ftp.harbor.example', 50_123, 'plain')), 'SYNC_PLAN_FAILED', 'x');
    expect(data).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { host: 'ftp.harbor.example', port: 50_123, security: 'plain' } });
    expect(transportErrorDetails({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'list', seconds: 'soon', endpoint: 'x' } })).toBeUndefined();
    expect(rendererJobError({ code: 'SYNC_STEP_TIMEOUT', message: 'm', details: { step: 1 } } as never, 'F', 'x').details).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. Leftover DB bridges
// ---------------------------------------------------------------------------

describe('leftover DB bridges on the environment card', () => {
  it('the line and the view (paths redacted like core’s log lines, capped)', () => {
    expect(bridgeLeftoversLine(1)).toBe('1 leftover DB bridge on the server: removed at the next connection');
    expect(bridgeLeftoversLine(2)).toBe('2 leftover DB bridges on the server: removed at the next connection');
    expect(redactedBridgePath('/public_html/3f9a0c1d2e3f405162738495a6b7c8d9.php')).toBe('/public_html/3f9a….php');
    expect(bridgeLeftoversView([])).toBeUndefined();
    const many = Array.from({ length: 25 }, (_, i) => ({ path: `/www/${String(i).padStart(32, 'a')}.php`, recordedAt: `2026-12-0${(i % 9) + 1}T10:00:00.000Z` }));
    const view = bridgeLeftoversView(many)!;
    expect(view.count).toBe(25);
    expect(view.paths).toHaveLength(BRIDGE_LEFTOVER_PATHS_MAX);
    expect(view.paths[0]).toBe('/www/aaaa….php');
    expect(view.since).toBe('2026-12-01T10:00:00.000Z');
    expect(JSON.stringify(view)).not.toContain('aaaaaaaa');
  });

  it('real backend: core’s record in the data dir (no connection), SFTP and FTP only', async () => {
    const dataDir = await tempDir();
    const sftp = SFTP_ENV.host as Extract<Environment['host'], { type: 'sftp' }>;
    const key = bridgeEndpointKey({ host: sftp.host, port: 22, user: sftp.user, root: sftp.root });
    const entry = (name: string, recordedAt: string) => ({ path: `${sftp.root}/${name}.php`, stateFile: `${sftp.root}/.nvb-1`, expires: 1, pid: 1, recordedAt });
    await writeFile(
      path.join(dataDir, 'sftp_bridges.json'),
      JSON.stringify({ version: 1, endpoints: { [key]: [entry('0123456789abcdef0123456789abcdef', '2026-12-08T10:00:00.000Z')], 'other@x:22/r': [entry('f'.repeat(32), '2026-12-01T00:00:00.000Z')] } }),
    );
    const backend = new CoreSyncBackend({ dataDir, localTarget: () => ({}) as never });
    expect(await backend.bridgeLeftovers(SFTP_ENV)).toEqual([{ path: '/var/www/harbor/0123456789abcdef0123456789abcdef.php', recordedAt: '2026-12-08T10:00:00.000Z' }]);
    expect(await backend.bridgeLeftovers(FTP_ENV)).toEqual([]); // no ftp_bridges.json
    expect(await backend.bridgeLeftovers(SSH_ENV)).toEqual([]);
  });

  it('service + demo (NAVETTE_DEMO_SYNC=bridge-leftovers): listed until a preview connects to that server', async () => {
    const syncEnv = { NAVETTE_DEMO_SYNC: 'bridge-leftovers' };
    const t = await createTestService({ running: ['site_acme'], syncEnv, sites: (fx) => [siteInput(fx, 'acme', [SFTP_ENV, FTP_ENV, SSH_ENV, wpeEnv('env_wpe', 'live', 'acmeprod')])] });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const before = await t.service.environments.bridgeLeftovers('site_acme');
    expect(Object.keys(before).sort()).toEqual(['env_ftp', 'env_sftp']);
    expect(before.env_sftp).toMatchObject({ count: 2, paths: [expect.stringMatching(/^\/var\/www\/harbor\/[0-9a-f]{4}….php$/), expect.any(String)] });
    // A preview connects: core deletes them (its log line names them redacted).
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_sftp', direction: 'pull', files: { paths: ['wp-content'] } });
    expect(plan.env.id).toBe('env_sftp');
    const after = await t.service.environments.bridgeLeftovers('site_acme');
    expect(Object.keys(after)).toEqual(['env_ftp']);
    const planJob = Object.values(t.service.hub.manager.list()).find((j) => j.kind === 'sync.plan');
    const lines = t.service.hub.manager.get(planJob!.id)!.getEvents().flatMap((e) => (e.type === 'log' ? [e.message] : []));
    expect(lines.filter((l) => l.startsWith('Deleted a DB bridge left behind by an earlier run on sftp://'))).toHaveLength(2);
    // Without the scenario: none.
    const plain = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [SFTP_ENV])] });
    cleanup.push(() => rm(plain.fx.base, { recursive: true, force: true }));
    expect(await plain.service.environments.bridgeLeftovers('site_acme')).toEqual({});
    expect(demoBridgeKey(SSH_ENV)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Skipped changes from core's structured list (T110)
// ---------------------------------------------------------------------------

describe('skipped changes: core’s structured list, the warnings only for older entries', () => {
  const s = (path: string, action: SkippedFileChange['action'], reason: SkippedFileChange['reason']): SkippedFileChange => ({ path, action, kind: 'file', reason });

  it('one group per reason in plain words, every reason of core’s type', () => {
    const list = [
      s('wp-content/uploads/a.png', 'update', 'unchanged'),
      s('wp-content/uploads/old.pdf', 'delete', 'blocked'),
      s('wp-content/uploads/new.png', 'add', 'exists'),
      s('wp-content/uploads/dir', 'delete', 'exists'),
      s('wp-content/uploads/gone.png', 'update', 'gone'),
      s('wp-content/uploads/b.png', 'update', 'changed'),
      s('wp-content/uploads/c.png', 'add', 'unplanned'),
      s('wp-content/uploads/d.png', 'add', 'unplanned'),
    ];
    const groups = skippedGroupsOf(list);
    expect(groups.map((g) => [g.reason, g.count, g.title])).toEqual([
      ['unplanned', 2, '2 changes skipped (not in the preview)'],
      ['changed', 1, '1 change skipped (changed since the preview)'],
      ['gone', 1, '1 change skipped (file gone since the preview)'],
      ['exists', 1, '1 change skipped (the destination changed since the preview)'],
      ['new-file', 1, '1 new file skipped (already on the destination)'],
      ['blocked', 1, '1 deletion held back (the source changed during the sync)'],
      ['unchanged', 1, '1 update skipped (already up to date)'],
    ]);
    expect(groups.find((g) => g.reason === 'blocked')?.hint).toContain('Run the sync again once the source has settled');
    expect(groups.find((g) => g.reason === 'new-file')?.items).toEqual([{ path: 'wp-content/uploads/new.png' }]);
    expect(groups.find((g) => g.reason === 'unplanned')?.items).toEqual([
      { action: 'add', path: 'wp-content/uploads/c.png' },
      { action: 'add', path: 'wp-content/uploads/d.png' },
    ]);
  });

  it('structured wins when present (every change, no 20-item limit); the warnings parser only without it', () => {
    const many = Array.from({ length: 30 }, (_, i) => s(`wp-content/uploads/f${i}.png`, 'add', 'unplanned'));
    const warning = 'Skipped 30 change(s) not in the preview (the files changed since; preview again to include them): adding wp-content/uploads/f0.png, … (29 more in the job log)';
    const structured = syncSkippedGroups({ skipped: many, warnings: [warning] });
    expect(structured).toHaveLength(1);
    expect(structured[0]!.items).toHaveLength(30);
    // An older entry: the warnings, as before.
    expect(syncSkippedGroups({ warnings: [warning] })).toEqual(skippedChanges([warning]));
    expect(syncSkippedGroups({ warnings: [warning] })[0]!.items).toHaveLength(1);
    expect(syncSkippedGroups({})).toEqual([]);
    // A long list keeps SKIPPED_ITEMS_MAX items (the count stays right).
    const huge = skippedGroupsOf(Array.from({ length: SKIPPED_ITEMS_MAX + 7 }, (_, i) => s(`f${i}`, 'delete', 'gone')));
    expect(huge[0]).toMatchObject({ count: SKIPPED_ITEMS_MAX + 7 });
    expect(huge[0]!.items).toHaveLength(SKIPPED_ITEMS_MAX);
  });

  it('malformed entries are dropped; a missing list is "older entry"', () => {
    expect(structuredSkipped(undefined)).toBeUndefined();
    expect(structuredSkipped('x')).toBeUndefined();
    expect(structuredSkipped([{ path: 'a', action: 'add', kind: 'file', reason: 'unplanned' }, { path: '', action: 'add', reason: 'unplanned' }, { path: 'b', action: 'move', reason: 'gone' }, null])).toEqual([
      { path: 'a', action: 'add', kind: 'file', reason: 'unplanned' },
    ]);
  });

  it('the Activity summary counts the structured list (updates already up to date are no news)', () => {
    const result = {
      direction: 'pull',
      files: { counts: { add: 1, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, bytes: 1 },
      verification: { ok: true, checks: [] },
      warnings: [],
      skipped: [s('a', 'add', 'unplanned'), s('b', 'update', 'changed'), s('c', 'update', 'unchanged')],
    } as unknown as SyncResult;
    expect(describeSyncResult(result, 'staging')).toBe('Pulled 1 file from staging · 2 changes skipped');
  });

  it('demo NAVETTE_DEMO_SYNC=skipped: the run’s result and history entry carry the structured list; Recent Syncs uses it', async () => {
    const t = await createTestService({ running: ['site_acme'], syncEnv: { NAVETTE_DEMO_SYNC: 'skipped' }, sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])] });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', files: { paths: ['wp-content/uploads', 'wp-content/themes'] } });
    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    const result = snap.result as SyncResult;
    expect(result.skipped?.map((x) => x.reason).sort()).toEqual(['changed', 'unplanned', 'unplanned', 'unplanned']);
    const [item] = await t.service.sync.history('site_acme');
    expect(item?.skipped?.map((g) => [g.reason, g.count])).toEqual([
      ['unplanned', 3],
      ['changed', 1],
    ]);
    // The same groups as the warnings give (the demo's warnings are core's, built from the list).
    const fromWarnings = skippedChanges(result.warnings).map((g) => [g.reason, g.count, g.items]);
    expect(item?.skipped?.map((g) => [g.reason, g.count, g.items])).toEqual(fromWarnings);
    const demo = demoSkipped(plan, plan.files!.entries);
    expect(demo.skipped.every((x) => x.kind === 'file')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. Demo parity: the two errors and the plan logs
// ---------------------------------------------------------------------------

describe('demo parity (NAVETTE_DEMO_SYNC / NAVETTE_DEMO_FTP)', () => {
  const sites = (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', [SFTP_ENV, FTP_ENV, SSH_ENV, wpeEnv('env_wpe', 'live', 'acmeprod')])];

  it('step-timeout: the DB bridge’s answer (SFTP/FTP with a database step), the listing otherwise, the probe over SSH', async () => {
    const t = await createTestService({ running: ['site_acme'], syncEnv: { NAVETTE_DEMO_SYNC: 'step-timeout' }, sites });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const plan = (envId: string, req: object) => t.service.sync.plan({ siteId: 'site_acme', envId, direction: 'pull', ...req });
    await expect(plan('env_sftp', { files: { paths: ['wp-content'] }, db: { mode: 'full' } })).rejects.toMatchObject({
      code: 'SYNC_STEP_TIMEOUT',
      message: 'Timed out after 60 s while calling the DB bridge on sftp://harbor@files.harbor.example/var/www/harbor',
      details: { step: 'call-bridge', seconds: 60, endpoint: 'sftp://harbor@files.harbor.example/var/www/harbor' },
    });
    await expect(plan('env_ftp', { files: { paths: ['wp-content'] } })).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'list', seconds: 120 } });
    await expect(plan('env_dev', { files: { paths: ['wp-content'] } })).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'list', endpoint: 'deploy@dev.harbor.example' } });
    await expect(plan('env_dev', { db: { mode: 'full' } })).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'probe', seconds: 60 } });
    // The failed preview's log: core's bridge lines, then the removal over a new connection.
    const failed = t.service.hub.manager.list().find((j) => j.kind === 'sync.plan' && j.meta?.envId === 'env_sftp')!;
    const lines = t.service.hub.manager.get(failed.id)!.getEvents().flatMap((e) => (e.type === 'log' ? [e.message] : []));
    expect(lines).toEqual(
      expect.arrayContaining([
        'Connecting to sftp://harbor@files.harbor.example/var/www/harbor',
        'Uploading the DB bridge to sftp://harbor@files.harbor.example/var/www/harbor',
        'Calling the DB bridge: tables',
        'Removing the DB bridge over a new connection',
        'DB bridge removed',
      ]),
    );
  });

  it('wpe-backup-timeout: a push to WP Engine stops at its backup point (SYNC_STEP_TIMEOUT wpe-backup-point)', async () => {
    const t = await createTestService({ running: ['site_acme'], syncEnv: { NAVETTE_DEMO_SYNC: 'wpe-backup-timeout' }, sites });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const { DemoSync } = await import('../src/main/service/demo/sync.js');
    const demo = new DemoSync({ speed: 0, env: { NAVETTE_DEMO_SYNC: 'wpe-backup-timeout' } });
    const site = (await t.registry.getSite('site_acme'))!;
    const env = site.environments.find((e) => e.id === 'env_wpe')!;
    const plan = await demo.plan({ request: { direction: 'push', files: { paths: ['wp-content/uploads'] } }, site, env, wpeApi: { key: 'k', client: { notificationEmail: 'ops@example.com' } as never } } as never, fakeCtx());
    expect(plan.wpeApi?.backupPoint).toBe(true);
    await expect(demo.execute(plan, fakeCtx())).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'wpe-backup-point', seconds: 1800, endpoint: 'acmeprod' } });
    const [entry] = await demo.history(site, 1);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_STEP_TIMEOUT' } });
  });

  it('FTP_DATA_UNREACHABLE: Test Connection and previews, plain FTP included', async () => {
    const demo = new DemoFtp({ speed: 0, env: { NAVETTE_DEMO_FTP: 'data-unreachable' } });
    const host = { ...(FTP_ENV.host as Extract<Environment['host'], { type: 'ftp' }>) };
    await expect(demo.test(host, { tlsPinsFile: '/x', protected: false, password: 'pw' })).rejects.toMatchObject({
      code: 'FTP_DATA_UNREACHABLE',
      details: { host: 'ftp.harbor.example', port: 50_123, security: 'ftps-explicit' },
    });
    await expect(demo.test({ ...host, security: 'plain', allowInsecureFtp: true }, { tlsPinsFile: '/x', protected: false, password: 'pw' })).rejects.toMatchObject({
      code: 'FTP_DATA_UNREACHABLE',
      message: expect.stringContaining("can't be reached over FTP.") as unknown,
      details: { security: 'plain' },
    });
    // A host named for it, without the env var.
    await expect(new DemoFtp({ speed: 0, env: {} }).preflight({ ...FTP_ENV, host: { ...host, host: 'firewalled.harbor.example' } })).rejects.toMatchObject({ code: 'FTP_DATA_UNREACHABLE' });
    // Through the service: the preview's error keeps its details for the plain words.
    const t = await createTestService({ running: ['site_acme'], ftpEnv: { NAVETTE_DEMO_FTP: 'data-unreachable' }, sites });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const err = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_ftp', direction: 'pull', files: { paths: ['wp-content'] } }).catch((e: unknown) => e as NavetteError);
    expect(err).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { security: 'ftps-explicit' } });
    expect(syncProblem((err as NavetteError).code, 'ftp', { details: (err as NavetteError).details })?.fix).toContain('for encrypted FTP, or to give you SFTP');
  });
});

function fakeCtx(): JobContext {
  const ac = new AbortController();
  const ctx = {
    jobId: 'job_test',
    signal: ac.signal,
    log: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    progress: () => undefined,
    addSecret: () => undefined,
    step: <T>(_title: string, fn: () => Promise<T> | T) => Promise.resolve(fn()),
  };
  return ctx as unknown as JobContext;
}

// ---------------------------------------------------------------------------
// Rebase onto engine v2: details merged on connection tests; SYNC_PLAN_STALE previews again
// ---------------------------------------------------------------------------

const testSites = (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', [SFTP_ENV, FTP_ENV, SSH_ENV])];

describe('connection test errors keep every detail', () => {
  it('FTP_DATA_UNREACHABLE of a Test Connection keeps its security next to the password’s source', async () => {
    const t = await createTestService({ sites: testSites, ftpEnv: { NAVETTE_DEMO_FTP: 'data-unreachable' } });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const draft = {
      host: 'ftp.lighthouse.example',
      user: 'keeper',
      root: '/public_html',
      publicUrl: 'https://lighthouse.example',
      security: 'plain' as const,
      allowInsecureFtp: true,
      protected: false,
      secret: { kind: 'op' as const, ref: 'op://Private/Lighthouse FTP/password' },
    };
    const err = await t.service.environments.testFtp('site_acme', draft).catch((e: unknown) => e as NavetteError);
    expect(err).toMatchObject({ code: 'FTP_DATA_UNREACHABLE' });
    expect((err as NavetteError).details).toEqual({
      secret: { provider: '1password', value: 'ok' },
      host: 'ftp.lighthouse.example',
      port: 50_123,
      security: 'plain',
      // The test's job, for Show Log (T112).
      testJobId: expect.any(String) as unknown,
    });
    // The plain words then drop "encrypted".
    expect(ftpProblem('FTP_DATA_UNREACHABLE', 'op', { details: (err as NavetteError).details })?.fix).toContain('passive port range for FTP, or');
  });

  it('a job error carrying both keeps both too (rendererJobError)', () => {
    const err = ser(ftpDataUnreachable('ftp.harbor.example', 50_123, 'ftps-implicit'));
    const both = { ...err, details: { ...err.details, secret: { provider: 'keychain', value: 'ok' } } };
    expect(rendererJobError(both as never, 'F', 'x').details).toEqual({
      secret: { provider: 'keychain', value: 'ok' },
      host: 'ftp.harbor.example',
      port: 50_123,
      security: 'ftps-implicit',
      hint: 'plain-ftp-possible', // engine T120 (T121)
    });
    // Neither: no details.
    expect(rendererJobError({ code: 'FTP_AUTH_FAILED', message: 'm' } as never, 'F', 'x').details).toBeUndefined();
  });
});

describe('SYNC_PLAN_STALE is an out-of-date preview, like PLAN_EXPIRED', () => {
  const STALE = 'The public URL of staging changed since the plan: it is no longer the site of https://staging.harbor.example: plan again';

  it('the three codes, and nothing else', () => {
    expect(PLAN_OUT_OF_DATE_CODES).toEqual(['PLAN_EXPIRED', 'PLAN_NOT_FOUND', 'SYNC_PLAN_STALE']);
    for (const code of PLAN_OUT_OF_DATE_CODES) expect(isPlanOutOfDate(code)).toBe(true);
    for (const code of ['SYNC_BLOCKED', 'CONFIRMATION_REQUIRED', 'SYNC_STEP_TIMEOUT', undefined]) expect(isPlanOutOfDate(code)).toBe(false);
  });

  it('the sheet’s note says why (core’s reason without “plan again”), and that nothing ran', () => {
    expect(planOutOfDateNote('SYNC_PLAN_STALE', STALE)).toBe(
      'That preview was out of date (The public URL of staging changed since the plan: it is no longer the site of https://staging.harbor.example), so nothing ran. Navette built a new one: check it before you run it.',
    );
    expect(planOutOfDateNote('SYNC_PLAN_STALE', 'This preview lists more than 500 file changes and its full list is no longer available: preview again')).toContain(
      '(This preview lists more than 500 file changes and its full list is no longer available)',
    );
    // Main's own expiry says nothing more than "out of date".
    expect(planOutOfDateNote('PLAN_EXPIRED', 'This preview is out of date. Build a new one.')).toBe(
      'That preview was out of date, so nothing ran. Navette built a new one: check it before you run it.',
    );
  });

  it('a sync job that ended on it (Activity) offers a new preview, core’s message kept', () => {
    for (const host of ['sftp', 'ftp', 'ssh', 'wpengine', undefined]) {
      const p = syncProblem('SYNC_PLAN_STALE', host, { message: STALE })!;
      expect(p).toMatchObject({ title: 'This preview is out of date', previewAgain: true });
      expect(p.replacesMessage).toBeUndefined();
    }
    expect(syncProblem('PLAN_EXPIRED', 'sftp')).toEqual(syncProblem('SYNC_PLAN_STALE', 'sftp'));
  });

  it('the service: running a preview that expired is refused with PLAN_EXPIRED and nothing runs', async () => {
    const t = await createTestService({ running: ['site_acme'], sites: testSites });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_ftp', direction: 'pull', files: { paths: ['wp-content'] } });
    t.clock.now += 16 * 60_000;
    const err = await t.service.sync.execute(plan.id).catch((e: unknown) => e as NavetteError);
    expect(err).toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(isPlanOutOfDate((err as NavetteError).code)).toBe(true);
    expect(await t.service.sync.history('site_acme')).toHaveLength(0);
  });

  it('demo plan-stale: the run’s preflight finds the server’s home changed (core’s wording), a failed history entry, nothing written', async () => {
    const t = await createTestService({ running: ['site_acme'], sites: testSites, syncEnv: { NAVETTE_DEMO_SYNC: 'plan-stale' } });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_sftp', direction: 'pull', files: { paths: ['wp-content'] } });
    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap).toMatchObject({
      status: 'failed',
      error: { code: 'SYNC_PLAN_STALE', message: 'Remote home URL changed since the plan (https://harbor.example → https://www.harbor.example): plan again' },
    });
    expect(syncProblem(snap.error?.code, 'sftp', { message: snap.error?.message })).toMatchObject({ previewAgain: true });
    const [entry] = await t.service.sync.history('site_acme');
    expect(entry).toMatchObject({ status: 'failed', envId: 'env_sftp', direction: 'pull', jobId: job.id });
    // Stopped in the preflight: no step after it ran.
    const steps = t.service.hub.manager.get(job.id)!.getEvents().flatMap((e) => (e.type === 'step-start' ? [e.title] : []));
    expect(steps).toEqual(['Preflight']);
  });
});
