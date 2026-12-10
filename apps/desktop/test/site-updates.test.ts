/*
 * Updates report (T78, engine T77, CONTRACTS.md#updates-report): the table model (versions that differ, updates,
 * the plain status texts), the IPC schemas, the service (the cache read on open runs nothing; a check is one
 * `site.updates` job per site), the real backend's options (the sync path's data dir and transport options, a Local
 * import not set up never asks DDEV), the demo report, the job kind's log / notification / quit policies, and the
 * Window menu item. No WP-CLI, no network: the demo backend and fakes only.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UPDATES_JOB_KIND, writeUpdatesReport } from '@navette/core';
import type { JobContext, Site, UpdatesLocation, UpdatesReport, UpdatesReportOptions } from '@navette/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { mayNotify } from '../src/main/job-notification.js';
import { safeToInterrupt } from '../src/main/quit-guard.js';
import { DEMO_CACHED_AGE_MS, DemoUpdates } from '../src/main/service/demo/updates.js';
import { CoreUpdatesBackend } from '../src/main/service/real/updates.js';
import { siteUpdatesSheet, updatesOverviewSheet } from '../src/renderer/src/lib/store.js';
import { LOGGED_JOB_KINDS } from '../src/shared/job-logs.js';
import {
  cellText,
  columnPillText,
  compareWpVersions,
  envDisplayName,
  isUpdatesReport,
  locationReason,
  SITE_UPDATES_JOB_KIND,
  UPDATES_NO_SHELL_TEXT,
  UPDATES_NOT_RUNNING_TEXT,
  UPDATES_NOT_SET_UP_TEXT,
  UPDATES_UNCHECKED_TEXT,
  updatesDetail,
  updatesHeadline,
  updatesOverview,
  updatesSummary,
  updatesTable,
  visibleRows,
} from '../src/shared/site-updates.js';
import type { MenuCommand } from '../src/shared/types.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const PROD = { envId: 'env_prod', envName: 'production' };
const STG = { envId: 'env_stg', envName: 'staging' };
const DEV = { envId: 'env_dev', envName: 'development' };

function site(envs: Array<{ id: string; name: string; type?: 'wpengine' | 'sftp' | 'ftp' | 'ssh' }> = []): Site {
  return {
    id: 'site_acme',
    slug: 'acme',
    name: 'Acme',
    root: '/tmp/acme',
    docroot: '/tmp/acme/app/public',
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.4' }, webserver: 'nginx-fpm' },
    environments: envs.map((e) => ({
      id: e.id,
      name: e.name,
      host:
        e.type === 'sftp'
          ? { type: 'sftp', host: 'files.acme.invalid', user: 'acme', root: '/var/www/acme', publicUrl: 'https://acme.example' }
          : e.type === 'ftp'
            ? { type: 'ftp', host: 'ftp.acme.invalid', user: 'acme', root: '/www', publicUrl: 'https://acme.example' }
            : e.type === 'ssh'
              ? { type: 'ssh', host: 'ssh.acme.invalid', user: 'acme', root: '/var/www/acme', publicUrl: 'https://acme.example' }
              : { type: 'wpengine', install: `acme${e.name.slice(0, 3)}` },
    })),
  } as Site;
}

const ACME = site([
  { id: 'env_dev', name: 'development' },
  { id: 'env_prod', name: 'production' },
  { id: 'env_stg', name: 'staging' },
]);

function ok(where: UpdatesLocation['location'], patch: Partial<UpdatesLocation> = {}): UpdatesLocation {
  return {
    location: where,
    status: 'ok',
    core: { version: '6.9.1' },
    plugins: [
      { name: 'formulaire-express', title: 'Formulaire Express', version: '5.9.4', status: 'active' },
      { name: 'galerie-plus', title: 'Galerie Plus', version: '2.5.0', status: 'active' },
    ],
    themes: [{ name: 'boreal', title: 'Boréal', version: '2.4.0', status: 'active' }],
    ...patch,
  };
}

const REPORT: UpdatesReport = {
  generatedAt: '2026-12-08T15:00:00.000Z',
  locations: [
    ok('local', {
      core: { version: '6.9.0', update: '6.9.1' },
      plugins: [
        { name: 'galerie-plus', title: 'Galerie Plus', version: '2.5.0', status: 'active' },
        { name: 'formulaire-express', title: 'Formulaire Express', version: '5.9.4', status: 'active' },
        { name: 'moniteur', title: 'Moniteur', version: '3.17.0', status: 'active' },
      ],
    }),
    ok(PROD, {
      core: { version: '6.8.3', update: '6.9.1' },
      plugins: [
        { name: 'formulaire-express', title: 'Formulaire Express', version: '5.9.0', update: '5.9.4', status: 'active' },
        { name: 'galerie-plus', title: 'Galerie Plus', version: '2.5.0', status: 'inactive' },
        { name: 'outils', title: 'Outils hébergeur', version: '2.1.0', status: 'must-use' },
      ],
    }),
    { location: STG, status: 'unavailable', error: { code: 'NO_SHELL', message: 'Not available without a shell (SFTP)' } },
    { location: DEV, status: 'timeout', error: { code: 'UPDATES_TIMEOUT', message: 'No answer within 60 s' }, core: { version: '6.9.1' } },
  ],
};

describe('site updates: table model', () => {
  const table = updatesTable(REPORT, ACME);
  const byName = (name: string) => [...(table.core ? [table.core] : []), ...table.plugins, ...table.themes].find((r) => r.name === name)!;

  it('columns are Local then the environments in page order, each with its status, badge and plain reason', () => {
    expect(table.columns.map((c) => [c.key, c.label, c.status, c.badge, c.reason])).toEqual([
      ['local', 'Local', 'ok', undefined, undefined],
      ['env_prod', 'Production', 'ok', undefined, undefined],
      ['env_stg', 'Staging', 'unavailable', 'No shell', UPDATES_NO_SHELL_TEXT],
      ['env_dev', 'Development', 'timeout', 'Timed out', 'No answer within 60 s'],
    ]);
    expect(table.columns.map((c) => c.updates)).toEqual([1, 2, 0, 0]);
    expect(table.columns.map((c) => c.listed)).toEqual([true, true, false, false]);
  });

  it('WordPress: the update at each location, the older version marked behind, the timed-out location’s version kept', () => {
    const core = byName('wordpress');
    expect(core.cells.map(cellText)).toEqual(['6.9.0 → 6.9.1', '6.8.3 → 6.9.1', '', '6.9.1']);
    expect(core.cells.map((c) => !!c.behind)).toEqual([true, true, false, false]);
    expect(core).toMatchObject({ kind: 'core', title: 'WordPress', hasUpdate: true, differs: true });
  });

  it('plugins: union of every location, by title; not installed and status notes; unknown where nothing was listed', () => {
    expect(table.plugins.map((r) => r.title)).toEqual(['Formulaire Express', 'Galerie Plus', 'Moniteur', 'Outils hébergeur']);
    const form = byName('formulaire-express');
    expect(form.cells.map(cellText)).toEqual(['5.9.4', '5.9.0 → 5.9.4', '', '']);
    expect(form.cells.map((c) => c.state)).toEqual(['installed', 'installed', 'unknown', 'unknown']);
    expect(form).toMatchObject({ hasUpdate: true, differs: true });
    expect(form.cells[1]!.behind).toBe(true);
    // Same version everywhere it was listed: no difference, even when its status differs.
    const galerie = byName('galerie-plus');
    expect(galerie).toMatchObject({ hasUpdate: false, differs: false });
    expect(galerie.cells[1]!.note).toBe('inactive');
    // Only on one side: a difference, the other side "Not installed".
    expect(byName('moniteur').cells.map(cellText)).toEqual(['3.17.0', 'Not installed', '', '']);
    expect(byName('moniteur').differs).toBe(true);
    expect(byName('outils').cells[1]).toMatchObject({ note: 'must-use' });
  });

  it('themes: the active theme is noted; the attention filter keeps updates and differences only', () => {
    expect(byName('boreal').cells[0]).toMatchObject({ version: '2.4.0', note: 'active' });
    expect(visibleRows(table.plugins, 'attention').map((r) => r.name)).toEqual(['formulaire-express', 'moniteur', 'outils']);
    expect(visibleRows(table.themes, 'attention')).toEqual([]);
    expect(visibleRows(table.themes, 'all')).toHaveLength(1);
  });

  it('labels are the registry’s current names; added environments are "Not checked yet"; removed ones come last, "(removed)"', () => {
    // production renamed "live" since the check, staging and development removed, qa added.
    const now = updatesTable(REPORT, site([{ id: 'env_prod', name: 'live' }, { id: 'env_new', name: 'qa' }]));
    expect(now.columns.map((c) => [c.key, c.label, c.status, c.reason])).toEqual([
      ['local', 'Local', 'ok', undefined],
      ['env_prod', 'Live', 'ok', undefined],
      ['env_new', 'Qa', 'unchecked', UPDATES_UNCHECKED_TEXT],
      ['env_stg', 'Staging (removed)', 'unavailable', UPDATES_NO_SHELL_TEXT],
      ['env_dev', 'Development (removed)', 'timeout', 'No answer within 60 s'],
    ]);
    expect(now.core!.cells.map(cellText)).toEqual(['6.9.0 → 6.9.1', '6.8.3 → 6.9.1', '', '', '6.9.1']);
    // Without the site: the report's own names and order.
    expect(updatesTable(REPORT).columns.map((c) => c.label)).toEqual(['Local', 'Production', 'Staging', 'Development']);
    expect(envDisplayName('production')).toBe('Production');
  });

  it('versions compare numerically (6.10 is newer than 6.9; 1.2 equals 1.2.0)', () => {
    expect(compareWpVersions('6.10', '6.9.1')).toBeGreaterThan(0);
    expect(compareWpVersions('1.2', '1.2.0')).toBe(0);
    expect(compareWpVersions('24.3', '24.10')).toBeLessThan(0);
  });
});

describe('site updates: status texts', () => {
  it('no shell, stopped site, Local import not set up, timeout, errors', () => {
    expect(locationReason({ location: PROD, status: 'unavailable', error: { code: 'NO_SHELL', message: 'Not available without a shell (FTP)' } })).toBe(
      'No shell on this host: Navette can’t list versions here',
    );
    const stopped = { location: 'local' as const, status: 'unavailable' as const, error: { code: 'SITE_NOT_RUNNING', message: 'site "acme" is not running (stopped)' } };
    expect(locationReason(stopped)).toBe('Start the site to check');
    expect(locationReason(stopped, 'set-up')).toBe(UPDATES_NOT_RUNNING_TEXT);
    expect(locationReason(stopped, 'not-set-up')).toBe(UPDATES_NOT_SET_UP_TEXT);
    expect(locationReason({ location: DEV, status: 'timeout', error: { code: 'UPDATES_TIMEOUT', message: 'No answer within 60 s' } })).toBe('No answer within 60 s');
    expect(locationReason({ location: DEV, status: 'timeout' })).toBe('No answer in time');
    expect(locationReason({ location: PROD, status: 'error', error: { code: 'SYNC_NEEDS_INSTALL', message: 'x' } })).toBe('Set its WP Engine install name first');
    expect(locationReason({ location: PROD, status: 'error', error: { code: 'WP_CLI_MISSING', message: 'x' } })).toBe('WP-CLI isn’t installed on this host');
    expect(locationReason({ location: PROD, status: 'error', error: { code: 'WP_CLI_FAILED', message: 'Error: database\nstack…' } })).toBe('Error: database');
  });

  it('headline, detail and pills', () => {
    const s = updatesSummary(REPORT, ACME);
    expect(s).toMatchObject({ core: true, plugins: 1, themes: 0, total: 2, differing: 4, withUpdates: ['Local', 'Production'], nothingListed: false });
    expect(updatesHeadline(s)).toBe('WordPress and 1 plugin have updates');
    expect(updatesDetail(s)).toBe('On Local and Production · 4 items differ between locations');
    expect(s.columns.map(columnPillText)).toEqual(['1 update', '2 updates', 'No shell', 'Timed out']);
    expect(updatesHeadline({ core: false, plugins: 0, themes: 1, total: 1, nothingListed: false })).toBe('1 theme has an update');
    expect(updatesHeadline({ core: false, plugins: 0, themes: 0, total: 0, nothingListed: false })).toBe('Everything is up to date');
    const none: UpdatesReport = { generatedAt: REPORT.generatedAt, locations: [{ location: 'local', status: 'unavailable', error: { code: 'SITE_NOT_RUNNING', message: 'x' } }] };
    expect(updatesHeadline(updatesSummary(none))).toBe('No location could be checked');
    expect(updatesDetail(updatesSummary(none))).toBe('');
  });

  it('overview: sites with updates by name, with counts; up to date, not listed and never checked counted apart', () => {
    const sites = [
      { ...ACME, id: 'a', name: 'Zeta' },
      { ...ACME, id: 'b', name: 'Élan' },
      { ...ACME, id: 'c', name: 'Calme' },
      { ...ACME, id: 'd', name: 'Jamais' },
      { ...ACME, id: 'e', name: 'Arrêté' },
    ];
    const calm: UpdatesReport = { generatedAt: REPORT.generatedAt, locations: [ok('local')] };
    const stopped: UpdatesReport = { generatedAt: REPORT.generatedAt, locations: [{ location: 'local', status: 'unavailable', error: { code: 'SITE_NOT_RUNNING', message: 'x' } }] };
    const o = updatesOverview(sites, { a: REPORT, b: REPORT, c: calm, e: stopped });
    expect(o.pending.map((p) => [p.site.name, p.summary.total])).toEqual([
      ['Élan', 2],
      ['Zeta', 2],
    ]);
    expect(o).toMatchObject({ upToDate: 1, notListed: 1, unchecked: 1 });
  });

  it('a finished job’s result is taken as a report only when it looks like one', () => {
    expect(isUpdatesReport(REPORT)).toBe(true);
    expect(isUpdatesReport({ generatedAt: 1, locations: [] })).toBe(false);
    expect(isUpdatesReport(undefined)).toBe(false);
  });
});

describe('site updates: sheets over sheets', () => {
  it('a site’s sheet opens over the window, the overview (with a way back) or another site’s, never over another sheet', () => {
    expect(siteUpdatesSheet(undefined, 's1')).toEqual({ kind: 'site-updates', siteId: 's1' });
    expect(siteUpdatesSheet({ kind: 'updates-overview' }, 's1')).toEqual({ kind: 'site-updates', siteId: 's1', back: { kind: 'updates-overview' } });
    expect(siteUpdatesSheet({ kind: 'site-updates', siteId: 's1', back: { kind: 'updates-overview' } }, 's2')).toEqual({
      kind: 'site-updates',
      siteId: 's2',
      back: { kind: 'updates-overview' },
    });
    expect(siteUpdatesSheet({ kind: 'about' }, 's1')).toBeUndefined();
    expect(updatesOverviewSheet(undefined)).toEqual({ kind: 'updates-overview' });
    expect(updatesOverviewSheet({ kind: 'site-updates', siteId: 's1' })).toEqual({ kind: 'updates-overview' });
    expect(updatesOverviewSheet({ kind: 'settings' } as never)).toBeUndefined();
  });
});

describe('site updates: IPC', () => {
  it('ids are validated, the overview takes no argument, extra arguments are refused', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme')] });
    try {
      expect(await dispatch(t.service, 'siteUpdates.cached', [''])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await dispatch(t.service, 'siteUpdates.cached', [42])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await dispatch(t.service, 'siteUpdates.check', ['site_acme', { dataDir: '/' }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await dispatch(t.service, 'siteUpdates.overview', ['site_acme'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await dispatch(t.service, 'siteUpdates.cached', ['site_acme'])).toMatchObject({ ok: true });
      expect(await dispatch(t.service, 'siteUpdates.overview', [])).toMatchObject({ ok: true });
    } finally {
      await t.service.dispose();
    }
  });
});

describe('site updates: service (demo backend)', () => {
  it('opening reads the cache only: no job runs; a check is one site.updates job and becomes the cached report', async () => {
    const t = await createTestService({
      running: ['site_acme'],
      sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_prod', 'production', 'acmeprod'), wpeEnv('env_dev', 'development', 'acmedev')])],
    });
    try {
      const status = vi.spyOn(t.runtime, 'status');
      const cached = await t.service.siteUpdates.cached('site_acme');
      expect(cached?.generatedAt).toBe(new Date(t.clock.now - DEMO_CACHED_AGE_MS).toISOString());
      expect(Object.keys(await t.service.siteUpdates.overview())).toEqual(['site_acme']);
      expect(t.service.hub.list().filter((j) => j.kind === SITE_UPDATES_JOB_KIND)).toEqual([]);
      expect(status).not.toHaveBeenCalled();

      t.clock.now += 60_000;
      const job = await t.service.siteUpdates.check('site_acme');
      expect(job).toMatchObject({ kind: 'site.updates', meta: { siteId: 'site_acme', action: 'updates' }, title: 'Acme: check for updates' });
      const done = await t.service.hub.manager.get(job.id)!.done;
      expect(done.status).toBe('succeeded');
      const report = done.result as UpdatesReport;
      expect(report.generatedAt).toBe(new Date(t.clock.now).toISOString());
      expect(report.locations.map((l) => [l.location === 'local' ? 'local' : l.location.envName, l.status])).toEqual([
        ['local', 'ok'],
        ['production', 'ok'],
        ['development', 'timeout'],
      ]);
      expect(await t.service.siteUpdates.cached('site_acme')).toEqual(report);
    } finally {
      await t.service.dispose();
    }
  });

  it('a stopped site is reported not running (never started); SFTP has no shell; a missing install name is an error', async () => {
    const t = await createTestService({
      sites: (fx) => [
        siteInput(fx, 'acme', [
          {
            id: 'env_sftp',
            name: 'production',
            host: { type: 'sftp', host: 'files.acme.invalid', user: 'acme', root: '/var/www/acme', secretRef: 'op://Private/Acme SFTP/password', publicUrl: 'https://acme.example' },
          },
          wpeEnv('env_stg', 'staging'),
        ]),
      ],
    });
    try {
      const start = vi.spyOn(t.runtime, 'start');
      const job = await t.service.siteUpdates.check('site_acme');
      const report = (await t.service.hub.manager.get(job.id)!.done).result as UpdatesReport;
      expect(report.locations.map((l) => [l.status, l.error?.code])).toEqual([
        ['unavailable', 'SITE_NOT_RUNNING'],
        ['unavailable', 'NO_SHELL'],
        ['error', 'SYNC_NEEDS_INSTALL'],
      ]);
      expect(start).not.toHaveBeenCalled();
      expect(updatesTable(report, report && (await t.service.sites.list()).find((s) => s.id === 'site_acme')).columns.map((c) => c.reason)).toEqual([
        UPDATES_NOT_RUNNING_TEXT,
        UPDATES_NO_SHELL_TEXT,
        'Set its WP Engine install name first',
      ]);
    } finally {
      await t.service.dispose();
    }
  });

  it('a Local import not set up: no cached report, and a check never asks the runtime about its local copy', async () => {
    const t = await createTestService({
      sites: (fx) => [{ ...siteInput(fx, 'beta'), importedFrom: { tool: 'local', localSiteId: fx.local.beta, localDomain: 'beta.local' } }],
    });
    try {
      expect(await t.service.siteUpdates.cached('site_beta')).toBeNull();
      expect(await t.service.siteUpdates.overview()).toEqual({});
      const status = vi.spyOn(t.runtime, 'status');
      const job = await t.service.siteUpdates.check('site_beta');
      const report = (await t.service.hub.manager.get(job.id)!.done).result as UpdatesReport;
      expect(report.locations).toEqual([expect.objectContaining({ location: 'local', status: 'unavailable', error: expect.objectContaining({ code: 'SITE_NOT_RUNNING' }) })]);
      expect(status).not.toHaveBeenCalled();
      expect(updatesTable(report, undefined, 'not-set-up').columns[0]!.reason).toBe(UPDATES_NOT_SET_UP_TEXT);
    } finally {
      await t.service.dispose();
    }
  });

  it('without an updates backend, the cache is empty and a check fails plainly', async () => {
    const t = await createTestService({ updates: null, sites: (fx) => [siteInput(fx, 'acme')] });
    try {
      expect(await t.service.siteUpdates.cached('site_acme')).toBeNull();
      expect(await t.service.siteUpdates.overview()).toEqual({});
      await expect(t.service.siteUpdates.check('site_acme')).rejects.toMatchObject({ code: 'UPDATES_UNAVAILABLE' });
    } finally {
      await t.service.dispose();
    }
  });

  it('a second check while one runs shows that one; it can be cancelled, and the cached report stays the previous one', async () => {
    const t = await createTestService({ speed: 1, running: ['site_acme'], sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_prod', 'production', 'acmeprod')])] });
    try {
      const before = await t.service.siteUpdates.cached('site_acme');
      const job = await t.service.siteUpdates.check('site_acme');
      expect((await t.service.siteUpdates.check('site_acme')).id).toBe(job.id);
      await t.service.jobs.cancel(job.id);
      expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('cancelled');
      expect(await t.service.siteUpdates.cached('site_acme')).toEqual(before);
    } finally {
      await t.service.dispose();
    }
  });
});

describe('site updates: real backend options', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** The injected report never uses it. */
  const ctx = (): JobContext => ({}) as JobContext;

  it('passes the data dir, the runtime and the sync path’s transport options (SSH identity, SFTP keys, FTPS pins) to core', async () => {
    const seen: UpdatesReportOptions[] = [];
    const runtime = { status: vi.fn(() => Promise.resolve({ state: 'running' as const })), localTarget: vi.fn() };
    const backend = new CoreUpdatesBackend({
      dataDir: '/data',
      runtime,
      sftpKnownHostsFile: '/data/sftp_known_hosts.json',
      ftpTlsPinsFile: '/data/ftp_tls_pins.json',
      report: (_site, opts) => {
        seen.push(opts);
        return Promise.resolve(REPORT);
      },
    });
    expect(await backend.report(ACME, ctx(), { sshIdentity: { publicKeyPath: '~/k/navette.pub' } })).toBe(REPORT);
    expect(seen[0]).toMatchObject({
      dataDir: '/data',
      runtime,
      transportOptions: {
        ssh: { identity: { publicKeyPath: '~/k/navette.pub' } },
        sftp: { knownHostsFile: '/data/sftp_known_hosts.json' },
        ftp: { tlsPinsFile: '/data/ftp_tls_pins.json' },
        // T109: the data dir for the transports' files; no ~/.navette copy unless the launch allows it.
        dataDir: '/data',
        migrateFromHome: false,
      },
    });

    // A Local import not set up: core's runtime says "missing" without asking DDEV.
    await backend.report(ACME, ctx(), { localRunnable: false });
    expect(await seen[1]!.runtime!.status(ACME)).toEqual({ state: 'missing' });
    expect(runtime.status).not.toHaveBeenCalled();
  });

  it('reads core’s cache file; none or unreadable is undefined', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'navette-updates-'));
    const backend = new CoreUpdatesBackend({ dataDir: dir, runtime: { status: vi.fn(), localTarget: vi.fn() } });
    expect(await backend.cached(ACME)).toBeUndefined();
    await writeUpdatesReport(dir, ACME.id, REPORT);
    expect(await backend.cached(ACME)).toEqual(REPORT);
  });
});

describe('site updates: demo report', () => {
  it('fictional versions, deterministic: the seeded cache is a day old and has updates', async () => {
    const demo = new DemoUpdates({ runtime: { status: () => Promise.resolve({ state: 'running' }) }, setupState: () => Promise.resolve('set-up'), speed: 0, now: () => Date.UTC(2026, 11, 9) });
    const a = await demo.cached(ACME);
    const b = await new DemoUpdates({ runtime: { status: () => Promise.resolve({ state: 'running' }) }, setupState: () => Promise.resolve('set-up'), speed: 0, now: () => Date.UTC(2026, 11, 9) }).cached(ACME);
    expect(a).toEqual(b);
    expect(a!.generatedAt).toBe(new Date(Date.UTC(2026, 11, 9) - DEMO_CACHED_AGE_MS).toISOString());
    expect(updatesSummary(a!, ACME).total).toBeGreaterThan(0);
    demo.reset();
    expect(await new DemoUpdates({ runtime: { status: () => Promise.resolve({ state: 'running' }) }, setupState: () => Promise.resolve('not-set-up'), speed: 0 }).cached(ACME)).toBeUndefined();
  });

  it('a site created or set up after the demo started (or was reset) was never checked: no seeded report', async () => {
    const demo = new DemoUpdates({ runtime: { status: () => Promise.resolve({ state: 'running' }) }, setupState: () => Promise.resolve('set-up'), speed: 0 });
    const later = new Date(Date.now() + 60_000).toISOString();
    const earlier = new Date(Date.now() - 60_000).toISOString();
    expect(await demo.cached({ ...ACME, id: 'old', createdAt: earlier })).toBeDefined();
    expect(await demo.cached({ ...ACME, id: 'created', createdAt: later })).toBeUndefined();
    const adopted = { ...ACME, id: 'adopted', createdAt: earlier, importedFrom: { tool: 'local', localSiteId: 'x', localDomain: 'a.local', adoptedAt: later } } as Site;
    expect(await demo.cached(adopted)).toBeUndefined();
    // A check still runs for it, and becomes its report.
    const ctx = { info: () => undefined, debug: () => undefined, progress: () => undefined, throwIfCancelled: () => undefined, signal: new AbortController().signal } as unknown as JobContext;
    const report = await demo.report({ ...ACME, id: 'created', createdAt: later }, ctx, {});
    expect(await demo.cached({ ...ACME, id: 'created', createdAt: later })).toEqual(report);
  });
});

describe('site updates: job kind policies', () => {
  it('core’s kind name; saved like the other jobs; no notification; safe to interrupt at quit (read-only)', () => {
    expect(SITE_UPDATES_JOB_KIND).toBe(UPDATES_JOB_KIND);
    expect(LOGGED_JOB_KINDS[SITE_UPDATES_JOB_KIND]).toEqual({ word: 'updates', label: 'Check for Updates' });
    expect(mayNotify({ kind: SITE_UPDATES_JOB_KIND, status: 'succeeded' })).toBe(false);
    expect(mayNotify({ kind: SITE_UPDATES_JOB_KIND, status: 'failed' })).toBe(false);
    expect(safeToInterrupt(SITE_UPDATES_JOB_KIND)).toBe(true);
  });

  it('a check is saved as a job log named after the site', async () => {
    const t = await createTestService({ running: ['site_acme'], sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_prod', 'production', 'acmeprod')])], jobLogs: {} });
    const job = await t.service.siteUpdates.check('site_acme');
    await t.service.hub.manager.get(job.id)!.done;
    await t.service.dispose();
    expect(await t.service.logs.list()).toEqual([expect.objectContaining({ jobId: job.id, kind: 'site.updates', site: 'Acme', status: 'succeeded' })]);
  });
});

describe('site updates: Window menu', () => {
  it('Window › Site Updates sends site-updates.overview', async () => {
    const { buildAppMenu } = await import('../src/main/menu.js');
    interface Item {
      id?: string;
      label?: string;
      role?: string;
      click?: () => void;
      submenu?: Item[];
    }
    const sent: MenuCommand[] = [];
    const template = buildAppMenu((c) => sent.push(c), { isDev: false }) as unknown as Item[];
    const windowMenu = template.find((m) => m.role === 'windowMenu' || m.label === 'Window');
    const item = windowMenu?.submenu?.find((i) => i.id === 'site-updates');
    expect(item).toMatchObject({ label: 'Site Updates' });
    item?.click?.();
    expect(sent).toEqual(['site-updates.overview']);
    expect(windowMenu?.submenu?.map((i) => i.role).filter(Boolean)).toEqual(expect.arrayContaining(['minimize', 'zoom', 'front']));
  });
});
