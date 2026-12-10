import path from 'node:path';
import * as core from '@navette/core';
import { NavetteError, SiteRegistry } from '@navette/core';
import type { DdevRuntime, JobContext, JobEvent, RuntimeChange, RuntimeChangeOptions, RuntimeChangePlan, Site, SiteInput } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { DemoSetup } from '../src/main/service/demo/setup.js';
import { CoreRuntimeEditBackend } from '../src/main/service/real/runtime-edit.js';
import type { CoreRuntimeEditApi } from '../src/main/service/real/runtime-edit.js';
import { createNavetteService } from '../src/main/service/service.js';
import {
  compareVersions,
  defaultLocalHostname,
  isNoopChange,
  localHostnameProblem,
  readablePairs,
  restorableSnapshot,
  runtimeEditBlocker,
  splitDatabaseSwitchNote,
} from '../src/shared/runtime-edit.js';
import { createFixture, createTestService, FakeShell, siteInput } from './helpers.js';
import type { Fixture, ServiceFixture } from './helpers.js';

/** A Local import (must be set up before any runtime edit). */
function localSite(fx: Fixture, slug: 'acme' | 'beta'): SiteInput & { id: string } {
  return { ...siteInput(fx, slug), importedFrom: { tool: 'local', localSiteId: fx.local[slug], localDomain: `${slug}.local` } };
}

/** acme: set up (not a Local import, `db` database); beta: Local import, not set up. */
async function demo(): Promise<ServiceFixture> {
  return createTestService({ sites: (fx) => [siteInput(fx, 'acme'), localSite(fx, 'beta')], setup: { site_beta: 'not-set-up' } });
}

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const stepTitles = (events: JobEvent[]) => events.flatMap((e) => (e.type === 'step-start' && !e.parentStepId ? [e.title] : []));

describe('shared runtime-edit helpers', () => {
  it('validate hostnames exactly like core (the renderer cannot load core)', () => {
    const inputs = [
      'acme.test',
      'acme.ddev.site',
      ' ACME.Test ',
      'acme.local',
      'local',
      'ddev.site',
      'acme',
      'https://acme.test',
      'acme.test/path',
      '-acme.test',
      'acme-.test',
      'a..test',
      '127.0.0.1',
      'acme.t',
      'acme.test1',
      'sub.acme.ddev.site',
      '',
      '   ',
      'acme_site.test',
      'x'.repeat(64) + '.test',
      `${'a'.repeat(60)}.`.repeat(5) + 'test',
      'acme.test; rm -rf /',
      'acme.test"',
    ];
    for (const input of inputs) {
      const c = core.checkLocalHostname(input);
      expect(localHostnameProblem(input), input).toBe(c.ok ? undefined : c.reason);
    }
    expect(defaultLocalHostname('acme')).toBe(core.defaultLocalHostname('acme'));
  });

  it('compare versions like core', () => {
    for (const [a, b] of [
      ['10.11', '10.6'],
      ['8.0', '8.4'],
      ['8.4', '8.4'],
      ['11.4', '10.11'],
      ['5.7', '8.0'],
    ] as const) {
      expect(compareVersions(a, b)).toBe(core.compareVersions(a, b));
    }
  });

  it('folds two-phase search-replace pairs back into readable ones', () => {
    // Core's two-phase form (search-replace.ts twoPhase): a → token, then token → b.
    const t0 = `${core.PLACEHOLDER_PREFIX}n1_0__`;
    const t1 = `${core.PLACEHOLDER_PREFIX}n1_1__`;
    const pairs = [
      { from: 'https://a.test', to: t0, boundary: 'host' as const },
      { from: '//a.test', to: t1, boundary: 'host' as const },
      { from: t0, to: 'https://a.test.ddev.site' },
      { from: t1, to: '//a.test.ddev.site' },
    ];
    expect(readablePairs(pairs)).toEqual([
      { from: 'https://a.test', to: 'https://a.test.ddev.site' },
      { from: '//a.test', to: '//a.test.ddev.site' },
    ]);
    // Plain pairs pass through.
    const plain = core.localUrlChangeReplacements('https://acme.ddev.site:8443', 'https://acme.test:8443');
    expect(plain.length).toBeGreaterThan(2);
    expect(readablePairs(plain)).toEqual(plain.map((p) => ({ from: p.from, to: p.to })));
  });

  it('pulls the database-switch warning out as a neutral note (T90): core-format, bare, and non-matching', () => {
    const NEUTRAL =
      'Navette exports the database and converts MySQL 8 / MariaDB-only collations while importing; a snapshot is taken first.';
    // Core's format with a collation note (packages/core/src/runtime/ddev/edits.ts, collationSwitchNote).
    const withNote = splitDatabaseSwitchNote([
      'switching from MySQL to MariaDB: MySQL 8 collations that MariaDB 10.11 does not know are translated during the import (utf8mb4_0900_bin → utf8mb4_bin, utf8mb4_0900_* → utf8mb4_unicode_520_ci) (the snapshot keeps the current data)',
    ]);
    expect(withNote).toEqual({ note: `Switching from MySQL to MariaDB: ${NEUTRAL}`, rest: [] });

    // Bare format: no note when the target server already knows the source's collations.
    const bare = splitDatabaseSwitchNote(['switching from MySQL to MariaDB (the snapshot keeps the current data)']);
    expect(bare).toEqual({ note: `Switching from MySQL to MariaDB: ${NEUTRAL}`, rest: [] });

    // The reverse direction, among other warnings: extracted, the rest left in order.
    const mixed = splitDatabaseSwitchNote([
      'the web server changes from nginx-fpm to apache-fpm (.htaccess rules apply)',
      'switching from MariaDB to MySQL: MariaDB-only collations that MySQL 8.4 does not know are translated during the import (utf8mb4_uca1400_* → utf8mb4_0900_ai_ci) (the snapshot keeps the current data)',
      "DDEV's migrate-database exports the database, recreates its volume and imports it",
    ]);
    expect(mixed).toEqual({
      note: `Switching from MariaDB to MySQL: ${NEUTRAL}`,
      rest: ['the web server changes from nginx-fpm to apache-fpm (.htaccess rules apply)', "DDEV's migrate-database exports the database, recreates its volume and imports it"],
    });

    // A non-matching warning (no "switching from …"): stays a warning, nothing extracted.
    const none = splitDatabaseSwitchNote(['PHP 8.4 is not preinstalled in DDEV’s web image: the restart adds it']);
    expect(none).toEqual({ note: undefined, rest: ['PHP 8.4 is not preinstalled in DDEV’s web image: the restart adds it'] });
    expect(splitDatabaseSwitchNote([])).toEqual({ note: undefined, rest: [] });
  });

  it('explains why the Edit… actions are disabled', () => {
    expect(runtimeEditBlocker('not-set-up')).toMatch(/Set the site up in Navette first/);
    expect(runtimeEditBlocker('foreign-ddev')).toMatch(/Set the site up/);
    expect(runtimeEditBlocker('set-up', { title: 'Pull production → Local · Acme' })).toBe('Wait for “Pull production → Local · Acme” to finish.');
    expect(runtimeEditBlocker('not-set-up', { title: 'Set up Acme' })).toMatch(/Set the site up/);
    expect(runtimeEditBlocker('set-up')).toBeUndefined();
    expect(runtimeEditBlocker(undefined)).toBeUndefined(); // unknown counts as set up (the plan blocks if not)
  });

  it('knows a no-op change and a restorable failure', () => {
    const cur = { php: '8.2', webserver: 'nginx-fpm' as const, database: { type: 'mysql' as const, version: '8.4' }, localUrl: 'https://acme.ddev.site:8443' };
    expect(isNoopChange({ kind: 'php', php: '8.2' }, cur)).toBe(true);
    expect(isNoopChange({ kind: 'php', php: '8.2', webserver: 'apache-fpm' }, cur)).toBe(false);
    expect(isNoopChange({ kind: 'database', type: 'mysql', version: '8.4' }, cur)).toBe(true);
    expect(isNoopChange({ kind: 'localUrl', hostname: ' ACME.ddev.site' }, cur)).toBe(true);
    expect(restorableSnapshot({ name: 'NavetteError', message: 'x', code: 'RUNTIME_CHANGE_FAILED', details: { snapshot: 'navette-php-1' } })).toBe('navette-php-1');
    expect(restorableSnapshot({ name: 'NavetteError', message: 'x', code: 'RUNTIME_ADMIN_CANCELLED', details: { snapshot: 'navette-url-1' } })).toBeUndefined();
    expect(restorableSnapshot({ name: 'NavetteError', message: 'x', code: 'RUNTIME_CHANGE_FAILED' })).toBeUndefined();
  });
});

describe('runtime edits: IPC validation', () => {
  const service = () => {
    const calls: unknown[][] = [];
    const record = (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve('ok');
    };
    return { calls, svc: { runtime: { choices: record, planChange: record, applyChange: record, revertChange: record } } as never };
  };
  const invalid = (r: { ok: boolean; error?: { code?: string } }) => {
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('INVALID_INPUT');
  };

  it('rejects .local and malformed hostnames, unknown PHP and database versions before the service', async () => {
    const { svc, calls } = service();
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'localUrl', hostname: 'acme.local' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'localUrl', hostname: 'https://acme.test' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'localUrl', hostname: 'acme.test; rm -rf /' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'php', php: '9.9' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'php', php: 'latest' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'php', php: '8.3', webserver: 'caddy' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'database', type: 'mysql', version: '7.0' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'database', type: 'postgres', version: '16.0' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'nginx' }]));
    invalid(await dispatch(svc, 'runtime.planChange', ['../etc', { kind: 'php', php: '8.3' }]));
    invalid(await dispatch(svc, 'runtime.applyChange', ['site_a', '/tmp/plan.json']));
    invalid(await dispatch(svc, 'runtime.applyChange', ['site_a']));
    invalid(await dispatch(svc, 'runtime.revertChange', ['site_a', 'rtplan_x', 'snapshot']));
    invalid(await dispatch(svc, 'runtime.choices', []));
    expect(calls).toHaveLength(0);
  });

  it('passes valid changes through (strips unknown keys)', async () => {
    const { svc, calls } = service();
    expect((await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'php', php: '8.3', webserver: 'apache-fpm' }])).ok).toBe(true);
    expect((await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'database', type: 'mariadb', version: '11.4' }])).ok).toBe(true);
    expect((await dispatch(svc, 'runtime.planChange', ['site_a', { kind: 'localUrl', hostname: 'acme.test', root: '/etc' }])).ok).toBe(true);
    expect((await dispatch(svc, 'runtime.applyChange', ['site_a', 'rtplan_abc'])).ok).toBe(true);
    expect((await dispatch(svc, 'runtime.revertChange', ['site_a', 'rtplan_abc'])).ok).toBe(true);
    expect(calls[2]).toEqual(['site_a', { kind: 'localUrl', hostname: 'acme.test' }]);
  });
});

describe('runtime edits (demo backend)', () => {
  it('offers the choices of the demo DDEV and the default hostname', async () => {
    const t = await demo();
    const c = await t.service.runtime.choices('site_acme');
    expect(c).toMatchObject({ siteId: 'site_acme', defaultHostname: 'acme.ddev.site', currentHostname: 'acme.ddev.site', webservers: ['nginx-fpm', 'apache-fpm'] });
    expect(c.php).toContain('8.3');
    expect(c.databases.map((d) => d.type)).toEqual(['mysql', 'mariadb']);
  });

  it('plans a PHP change with core step titles and applies it in memory', async () => {
    const t = await demo();
    const plan = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.3', webserver: 'apache-fpm' });
    expect(plan).toMatchObject({ siteId: 'site_acme', blockers: [], requiresAdmin: false, demo: true });
    expect(plan.id).toMatch(/^rtplan_/);
    expect(plan).not.toHaveProperty('site');
    expect(plan.from).toMatchObject({ php: '8.2', webserver: 'nginx-fpm' });
    expect(plan.to).toMatchObject({ php: '8.3', webserver: 'apache-fpm' });
    expect(plan.steps.map((s) => s.id)).toEqual(['snapshot', 'configure', 'restart', 'verify']);
    expect(plan.steps.map((s) => s.title)).toEqual(plan.steps.map((s) => core.RUNTIME_STEPS[s.id]));
    expect(plan.revertSteps).toEqual(core.revertSteps(plan));
    expect(plan.warnings.join(' ')).toMatch(/web server changes from nginx-fpm to apache-fpm/);

    const snap = await t.service.runtime.applyChange('site_acme', plan.id);
    expect(snap).toMatchObject({ kind: 'site.runtime', meta: { siteId: 'site_acme', action: 'runtime-change' } });
    const end = await done(t, snap.id);
    expect(end.status).toBe('succeeded');
    expect(end.result).toMatchObject({ demo: true, url: 'https://acme.ddev.site:8443' });
    expect(stepTitles(t.service.hub.events(snap.id))).toEqual(plan.steps.map((s) => s.title));
    // Shown changed, registry untouched, runtime restarted with the new PHP.
    expect((await t.service.sites.get('site_acme')).runtime).toMatchObject({ php: '8.3', webserver: 'apache-fpm' });
    expect((await t.registry.getSite('site_acme'))!.runtime.php).toBe('8.2');
    expect((await t.service.runtime.statusAll()).site_acme).toMatchObject({ state: 'running', phpVersion: '8.3' });
    // Single use.
    await expect(t.service.runtime.applyChange('site_acme', plan.id)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it('blocks downgrades, no-ops, sites not set up and taken hostnames; warns on MySQL ↔ MariaDB', async () => {
    const t = await demo();
    const down = await t.service.runtime.planChange('site_acme', { kind: 'database', type: 'mysql', version: '8.0' });
    expect(down.blockers.join(' ')).toMatch(/downgrading MySQL 8.4 to 8.0 is refused/);
    await expect(t.service.runtime.applyChange('site_acme', down.id)).rejects.toMatchObject({ code: 'RUNTIME_CHANGE_BLOCKED' });

    const same = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.2' });
    expect(same.blockers.join(' ')).toMatch(/nothing to change/);

    const maria = await t.service.runtime.planChange('site_acme', { kind: 'database', type: 'mariadb', version: '11.4' });
    expect(maria.blockers).toEqual([]);
    // T90/T86: core's exact wording (collationSwitchNote); MySQL 8.4 -> MariaDB 11.4 needs no translation,
    // so there is no note (the sheet still turns this into a neutral note: splitDatabaseSwitchNote).
    expect(maria.warnings.join(' ')).toMatch(/switching from MySQL to MariaDB \(the snapshot keeps the current data\)/);
    expect(maria.method).toBe('migrate-database');
    expect(maria.steps.map((s) => s.id)).toEqual(['snapshot', 'migrate', 'configure', 'verify']);

    const notSetUp = await t.service.runtime.planChange('site_beta', { kind: 'php', php: '8.3' });
    expect(notSetUp.blockers.join(' ')).toMatch(/beta is not set up in DDEV yet/);

    const taken = await t.service.runtime.planChange('site_acme', { kind: 'localUrl', hostname: 'beta.ddev.site' });
    expect(taken.blockers.join(' ')).toMatch(/beta\.ddev\.site is the address of the DDEV project "beta"/);
  });

  it('plans local URL changes: admin prompt outside ddev.site, search-replace pairs, router port kept', async () => {
    const t = await demo();
    const test = await t.service.runtime.planChange('site_acme', { kind: 'localUrl', hostname: 'acme.test' });
    expect(test).toMatchObject({ requiresAdmin: true, blockers: [], to: { localUrl: 'https://acme.test:8443' } });
    expect(test.steps.map((s) => s.id)).toEqual(['snapshot', 'hosts', 'configure', 'restart', 'rewrite', 'verify']);
    expect(test.searchReplace).toEqual(core.localUrlChangeReplacements('https://acme.ddev.site:8443', 'https://acme.test:8443'));
    const alias = await t.service.runtime.planChange('site_acme', { kind: 'localUrl', hostname: 'shop.ddev.site' });
    expect(alias).toMatchObject({ requiresAdmin: false, blockers: [] });
    expect(alias.steps.map((s) => s.id)).not.toContain('hosts');

    const snap = await t.service.runtime.applyChange('site_acme', test.id);
    expect((await done(t, snap.id)).status).toBe('succeeded');
    expect((await t.service.sites.get('site_acme')).localUrl).toBe('https://acme.test:8443');
    expect((await t.service.runtime.statusAll()).site_acme!.url).toBe('https://acme.test:8443');
    // The hosts entry was "added" once: no prompt the next time.
    const back = await t.service.runtime.planChange('site_acme', { kind: 'localUrl', hostname: 'acme.ddev.site' });
    expect(back.warnings.join(' ')).toMatch(/previous hostname acme\.test stays in \/etc\/hosts/);
  });

  it('a failed MySQL → MariaDB change keeps its snapshot and Restore Previous Setup puts the site back', async () => {
    const t = await demo();
    const plan = await t.service.runtime.planChange('site_acme', { kind: 'database', type: 'mariadb', version: '11.4' });
    const snap = await t.service.runtime.applyChange('site_acme', plan.id);
    const end = await done(t, snap.id);
    expect(end.status).toBe('failed');
    expect(end.error).toMatchObject({ code: 'RUNTIME_CHANGE_FAILED' });
    expect(end.error!.message).toMatch(/Lost connection to server/);
    const snapshot = end.error!.details!.snapshot as string;
    expect(snapshot).toMatch(/^navette-database-\d{14}-[0-9a-f]+$/);
    // Not applied (like core: the registry only changes once verified).
    expect((await t.service.sites.get('site_acme')).runtime.database).toEqual({ type: 'mysql', version: '8.4' });

    const revert = await t.service.runtime.revertChange('site_acme', plan.id);
    expect(revert).toMatchObject({ kind: 'site.runtime', meta: { action: 'runtime-revert', snapshot, revert: true } });
    const reverted = await done(t, revert.id);
    expect(reverted.status).toBe('succeeded');
    expect(reverted.result).toMatchObject({ demo: true });
    expect(stepTitles(t.service.hub.events(revert.id))).toEqual(plan.revertSteps.map((s) => s.title));
    expect((await t.service.runtime.statusAll()).site_acme).toMatchObject({ state: 'running', database: { type: 'mysql', version: '8.4' } });
    // The snapshot was used: nothing left to restore.
    await expect(t.service.runtime.revertChange('site_acme', plan.id)).rejects.toMatchObject({ code: 'RUNTIME_NO_SNAPSHOT' });
  });

  it('config changes reach a running site through restart, never start (a start leaves a running site as is since T79)', async () => {
    const t = await demo();
    const start = vi.spyOn(t.runtime, 'start');
    const restart = vi.spyOn(t.runtime, 'restart');
    const php = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.3' });
    expect((await done(t, (await t.service.runtime.applyChange('site_acme', php.id)).id)).status).toBe('succeeded');
    // The stopped site was started as it is for the snapshot, then restarted with the new PHP.
    expect(start.mock.calls.map(([s]) => s.runtime.php)).toEqual(['8.2']);
    expect(restart.mock.calls.map(([s]) => s.runtime.php)).toEqual(['8.3']);

    // MySQL → MariaDB (migrate-database) on the running site: restarted with the new database (the demo
    // then fails the import, after the restart).
    start.mockClear();
    restart.mockClear();
    const maria = await t.service.runtime.planChange('site_acme', { kind: 'database', type: 'mariadb', version: '11.4' });
    await done(t, (await t.service.runtime.applyChange('site_acme', maria.id)).id);
    expect(start).not.toHaveBeenCalled();
    expect(restart.mock.calls.map(([s]) => s.runtime.database)).toEqual([{ type: 'mariadb', version: '11.4' }]);
  });

  it('refuses expired previews and previews of a site that changed since', async () => {
    const t = await demo();
    const a = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.3' });
    const b = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.4' });
    t.clock.now += 16 * 60_000;
    await expect(t.service.runtime.applyChange('site_acme', a.id)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    const c = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.3' });
    const d = await t.service.runtime.planChange('site_acme', { kind: 'php', php: '8.4' });
    expect((await done(t, (await t.service.runtime.applyChange('site_acme', c.id)).id)).status).toBe('succeeded');
    await expect(t.service.runtime.applyChange('site_acme', d.id)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    await expect(t.service.runtime.applyChange('site_beta', b.id)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });
});

describe('runtime edits (real adapter, core mocked)', () => {
  const site = (fx: Fixture): Site => ({ ...siteInput(fx, 'acme'), environments: [] });
  const planOf = (s: Site, change: RuntimeChange, blockers: string[] = []): RuntimeChangePlan => ({
    siteId: s.id,
    site: s,
    change,
    from: { php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.4' }, localUrl: s.localUrl },
    to: { php: '8.3', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.4' }, localUrl: s.localUrl },
    requiresAdmin: false,
    steps: [{ id: 'snapshot', title: core.RUNTIME_STEPS.snapshot }],
    warnings: [],
    blockers,
  });

  it('passes the runtime, the site, the change and the registry to core', async () => {
    const fx = await createFixture();
    const s = site(fx);
    const runtime = { tag: 'ddev' } as unknown as DdevRuntime;
    const registry = { updateSite: vi.fn() };
    const ctx = {} as JobContext;
    const change: RuntimeChange = { kind: 'php', php: '8.3' };
    const plan = planOf(s, change);
    const fake = {
      runtimeChoices: vi.fn(() => Promise.resolve(core.runtimeChoicesFor('v1.25.6', 'arm64'))),
      planRuntimeChange: vi.fn(() => Promise.resolve(plan)),
      applyRuntimeChange: vi.fn(() => Promise.resolve({ site: s, snapshot: 'navette-php-1', url: s.localUrl })),
      revertRuntimeChange: vi.fn(() => Promise.resolve({ site: s })),
    } satisfies CoreRuntimeEditApi;
    const backend = new CoreRuntimeEditBackend(runtime, fake);
    await backend.choices(s);
    expect(fake.runtimeChoices).toHaveBeenCalledWith(runtime);
    await backend.plan(s, change);
    expect(fake.planRuntimeChange).toHaveBeenCalledWith(s, change, { runtime });
    await backend.apply(plan, ctx, { registry });
    expect(fake.applyRuntimeChange).toHaveBeenCalledWith(plan, ctx, { runtime, registry });
    await backend.revert(plan, 'navette-php-1', ctx, { registry });
    expect(fake.revertRuntimeChange).toHaveBeenCalledWith(plan, 'navette-php-1', ctx, { runtime, registry });
  });

  it('through the service: a site.runtime job per change, the failure snapshot kept in main for the revert', async () => {
    const fx = await createFixture();
    const registry = new SiteRegistry({ dataDir: fx.dataDir });
    await registry.addSites([siteInput(fx, 'acme')]);
    const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0, initiallyRunning: [] });
    const applied: Array<[RuntimeChangePlan, Pick<RuntimeChangeOptions, 'registry'>]> = [];
    const reverted: Array<[RuntimeChangePlan, string]> = [];
    let fail = true;
    const fake: Partial<CoreRuntimeEditApi> = {
      runtimeChoices: () => Promise.resolve(core.runtimeChoicesFor('v1.25.6', 'arm64')),
      planRuntimeChange: (s, change) => Promise.resolve(planOf(s, change)),
      applyRuntimeChange: async (plan, _ctx, opts) => {
        applied.push([plan, opts]);
        if (fail) throw new NavetteError('RUNTIME_CHANGE_FAILED', 'restart failed', { details: { snapshot: 'navette-php-20261207-ab12' } });
        const updated = await opts.registry.updateSite(plan.siteId, { runtime: { ...plan.site.runtime, php: plan.to.php } });
        return { site: updated, snapshot: 'navette-php-20261207-cd34', url: updated.localUrl };
      },
      revertRuntimeChange: (plan, snapshot) => {
        reverted.push([plan, snapshot]);
        return Promise.resolve({ site: plan.site });
      },
    };
    const service = createNavetteService({
      dataDir: fx.dataDir,
      backends: {
        kind: 'real',
        runtime,
        sync: { plan: () => Promise.reject(new Error('no')), execute: () => Promise.reject(new Error('no')), tables: () => Promise.resolve([]), history: () => Promise.resolve([]) },
        setup: new DemoSetup({ listSites: () => registry.listSites(), runtime, speed: 0, initial: {} }),
        runtimeEdit: new CoreRuntimeEditBackend({} as DdevRuntime, fake),
      },
      shell: new FakeShell(),
      local: { dataDir: fx.localDir, logsDir: false },
      app: { name: 'Navette', version: '0', electron: '', isDev: true, screenshotMode: false },
      home: path.join(fx.base, 'home'),
    });

    const plan = await service.runtime.planChange('site_acme', { kind: 'php', php: '8.3' });
    expect(plan).not.toHaveProperty('demo');
    const job = await service.runtime.applyChange('site_acme', plan.id);
    expect(job.kind).toBe(core.RUNTIME_JOB_KIND);
    const failed = await service.hub.manager.get(job.id)!.done;
    expect(failed.error).toMatchObject({ code: 'RUNTIME_CHANGE_FAILED', details: { snapshot: 'navette-php-20261207-ab12' } });
    expect(applied[0]![1].registry).toBe(service.registry);
    expect(applied[0]![0].change).toEqual({ kind: 'php', php: '8.3' });

    await new Promise((r) => setTimeout(r, 0)); // the done hook records the snapshot
    const revert = await service.runtime.revertChange('site_acme', plan.id);
    expect((await service.hub.manager.get(revert.id)!.done).status).toBe('succeeded');
    expect(reverted).toEqual([[applied[0]![0], 'navette-php-20261207-ab12']]);

    fail = false;
    const again = await service.runtime.planChange('site_acme', { kind: 'php', php: '8.3' });
    const ok = await service.runtime.applyChange('site_acme', again.id);
    expect((await service.hub.manager.get(ok.id)!.done).status).toBe('succeeded');
    expect((await registry.getSite('site_acme'))!.runtime.php).toBe('8.3');
    // A success leaves nothing to revert.
    await new Promise((r) => setTimeout(r, 0));
    await expect(service.runtime.revertChange('site_acme', again.id)).rejects.toMatchObject({ code: 'RUNTIME_NO_SNAPSHOT' });
  });

  it('without a runtime-edit backend, reports it as unavailable', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme')] });
    const bare = createNavetteService({
      dataDir: t.fx.dataDir,
      backends: { kind: 'real', runtime: new DemoRuntime({ listSites: () => t.registry.listSites(), speed: 0 }), sync: {} as never, setup: { state: () => Promise.resolve('set-up' as const), plan: () => Promise.reject(new Error('no')), adopt: () => Promise.reject(new Error('no')) } },
      shell: new FakeShell(),
      local: { dataDir: t.fx.localDir, logsDir: false },
      app: { name: 'Navette', version: '0', electron: '', isDev: true, screenshotMode: false },
    });
    await expect(bare.runtime.choices('site_acme')).rejects.toMatchObject({ code: 'RUNTIME_EDIT_UNAVAILABLE' });
  });
});
