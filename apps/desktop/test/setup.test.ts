import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as core from '@navette/core';
import type { AdoptOptions, AdoptPlan, AdoptPlanOptions, DdevRuntime, JobEvent, Site, SiteInput } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { CoreSetupBackend } from '../src/main/service/real/adopt.js';
import { createNavetteService } from '../src/main/service/service.js';
import { DEFAULT_SITES_ROOT, FOLDER_NAME_RE } from '../src/shared/adopt.js';
import type { SiteSetupState } from '../src/shared/adopt.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { createFixture, createTestService, FakeShell, siteInput } from './helpers.js';
import type { Fixture, ServiceFixture } from './helpers.js';

/** A Local import (importedFrom.localDomain set): must be copied before it may run. */
function localSite(fx: Fixture, slug: 'acme' | 'beta'): SiteInput & { id: string } {
  return { ...siteInput(fx, slug), importedFrom: { tool: 'local', localSiteId: fx.local[slug], localDomain: `${slug}.local` } };
}

async function setup(
  states: Record<string, SiteSetupState> = { site_acme: 'not-set-up', site_beta: 'not-set-up' },
  opts: { speed?: number; chooseFolder?: (o: { title: string; defaultPath?: string }) => Promise<string | undefined> } = {},
): Promise<ServiceFixture & { events: ServiceEvent[]; home: string }> {
  const t = await createTestService({ sites: (fx) => [localSite(fx, 'acme'), localSite(fx, 'beta')], setup: states, ...opts });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  return { ...t, events, home: path.join(t.fx.base, 'home') };
}

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const eventsOf = (t: ServiceFixture, jobId: string): JobEvent[] => t.service.hub.events(jobId);

describe('shared adopt constants', () => {
  it('match core (the renderer cannot import core at runtime)', () => {
    expect(DEFAULT_SITES_ROOT).toBe(core.DEFAULT_SITES_ROOT);
    expect(FOLDER_NAME_RE.source).toBe(core.FOLDER_NAME_RE.source);
  });
});

describe('setup (demo backend)', () => {
  it('reports setup states per site', async () => {
    const t = await setup({ site_acme: 'not-set-up', site_beta: 'foreign-ddev' });
    expect(await t.service.setup.states()).toEqual({ site_acme: 'not-set-up', site_beta: 'foreign-ddev' });
  });

  it('plans a copy into the sites folder without touching anything', async () => {
    const t = await setup();
    const plan = await t.service.setup.plan('site_acme');
    const dest = path.join(t.home, 'LocalSites', '_wordpress', 'acme');
    expect(plan).toMatchObject({ siteId: 'site_acme', setup: 'not-set-up', approot: dest, docroot: path.join(dest, 'app', 'public'), localUntouched: true, blockers: [] });
    expect(plan.copy).toMatchObject({ source: path.join(t.fx.sitesDir, 'acme', 'app'), destination: dest, destinationExists: false, method: 'clone', enoughSpace: true });
    expect(plan.copy!.bytes).toBeGreaterThan(0);
    expect(plan.copy!.files).toBeGreaterThan(0);
    expect(plan.copy!.excluded).toEqual(['.teams/.state/']);
    expect(plan.steps.map((s) => s.id)).toEqual(['extract', 'copy', 'configure', 'start', 'import', 'rewrite', 'verify']);
    expect(plan.steps.map((s) => s.title)).toEqual(plan.steps.map((s) => core.ADOPT_STEPS[s.id]));
    expect(plan.writes.every((w) => w.startsWith(path.join(dest, '.ddev') + path.sep))).toBe(true);
    expect(plan.dbSources.map((s) => s.method)).toEqual(['socket', 'datadir', 'dump']);
    // Custom folder name.
    expect((await t.service.setup.plan('site_acme', { folderName: 'acme-site' })).copy!.destination).toBe(path.join(t.home, 'LocalSites', '_wordpress', 'acme-site'));
    expect(existsSync(dest)).toBe(false);
  });

  it('an unavailable database source blocks the plan with its detail', async () => {
    const t = await setup();
    const plan = await t.service.setup.plan('site_acme');
    const down = plan.dbSources.find((s) => !s.available);
    expect(down).toBeDefined();
    const blocked = await t.service.setup.plan('site_acme', { dbSource: down!.method });
    expect(blocked.dbMethod).toBeNull();
    expect(blocked.blockers.join(' ')).toContain(down!.detail);
  });

  it('runs the adopt job: steps in order, file progress, then set up from the copy and running', async () => {
    const t = await setup();
    const original = (await t.service.sites.get('site_acme')).root;
    const plan = await t.service.setup.plan('site_acme');
    const snap = await t.service.setup.run('site_acme', { dbSource: 'datadir' });
    expect(snap).toMatchObject({ kind: 'site.adopt', meta: { siteId: 'site_acme', action: 'adopt' } });
    const finished = await done(t, snap.id);
    expect(finished.status).toBe('succeeded');
    // Demo backend: the result says so, unmistakably (shown in the setup sheet's success state).
    expect(finished.result).toMatchObject({ demo: true });

    const evs = eventsOf(t, snap.id);
    const top = evs.filter((e): e is Extract<JobEvent, { type: 'step-start' }> => e.type === 'step-start' && !e.parentStepId).map((e) => e.title);
    expect(top).toEqual(plan.steps.map((s) => s.title));
    const copyStep = evs.find((e) => e.type === 'step-start' && e.title === core.ADOPT_STEPS.copy)!;
    const files = evs.filter((e): e is Extract<JobEvent, { type: 'progress' }> => e.type === 'progress' && e.unit === 'file');
    expect(files.length).toBeGreaterThan(3);
    expect(files.every((e) => e.stepId === (copyStep as { stepId: string }).stepId)).toBe(true);
    expect(files.at(-1)).toMatchObject({ current: plan.copy!.files, total: plan.copy!.files });

    expect(await t.service.setup.states()).toMatchObject({ site_acme: 'set-up' });
    const site = await t.service.sites.get('site_acme');
    expect(site.root).toBe(plan.copy!.destination);
    expect(site.importedFrom).toMatchObject({ localRoot: original, adoptedAt: new Date(t.clock.now).toISOString() });
    expect((await t.service.runtime.statusAll()).site_acme!.state).toBe('running');
    expect(t.events).toContainEqual({ type: 'sites-changed' });
    expect(t.events.some((e) => e.type === 'runtime-status' && e.siteId === 'site_acme' && e.status.state === 'running')).toBe(true);
    // Simulated only: nothing copied, registry untouched.
    expect(existsSync(site.root)).toBe(false);
    expect((await t.registry.getSite('site_acme'))!.root).toBe(original);
    expect(await readFile(path.join(t.fx.dataDir, 'sites.json'), 'utf8')).not.toContain('_wordpress');
  });

  it('a taken folder name is a blocker with a suggestion, and adopt refuses it', async () => {
    const t = await setup();
    await done(t, (await t.service.setup.run('site_acme')).id);
    const plan = await t.service.setup.plan('site_beta', { folderName: 'acme' });
    expect(plan.copy).toMatchObject({ destinationExists: true, suggestedFolderName: 'acme-2' });
    expect(plan.blockers).toHaveLength(1);
    const job = await done(t, (await t.service.setup.run('site_beta', { folderName: 'acme' })).id);
    expect(job).toMatchObject({ status: 'failed', error: { code: 'ADOPT_DEST_EXISTS' } });
    expect((await t.service.setup.states()).site_beta).toBe('not-set-up');
  });

  it('a set-up site needs the explicit reimport, which has no copy step', async () => {
    const t = await setup();
    await done(t, (await t.service.setup.run('site_acme')).id);
    expect(await done(t, (await t.service.setup.run('site_acme')).id)).toMatchObject({ status: 'failed', error: { code: 'ADOPT_ALREADY_SET_UP' } });
    const plan = await t.service.setup.plan('site_acme');
    expect(plan.copy).toBeNull();
    expect(plan.steps.map((s) => s.id)).not.toContain('copy');
    const re = await t.service.setup.run('site_acme', { reimport: true });
    expect(re.title).toMatch(/^Re-import/);
    expect((await done(t, re.id)).status).toBe('succeeded');
    expect(eventsOf(t, re.id).some((e) => e.type === 'step-start' && e.title === core.ADOPT_STEPS.copy)).toBe(false);
  });

  it('a cancelled setup leaves the site not set up and stopped', async () => {
    const t = await setup(undefined, { speed: 1 });
    const snap = await t.service.setup.run('site_acme');
    await new Promise((r) => setTimeout(r, 30));
    expect(await t.service.jobs.cancel(snap.id)).toBe(true);
    expect((await done(t, snap.id)).status).toBe('cancelled');
    expect((await t.service.setup.states()).site_acme).toBe('not-set-up');
    expect((await t.service.runtime.statusAll()).site_acme!.state).not.toBe('running');
  });

  it('refuses to start a Local site before its setup (DDEV would write into Local’s folder)', async () => {
    const t = await setup();
    await expect(t.service.runtime.start('site_acme')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await expect(t.service.runtime.restart('site_acme')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await done(t, (await t.service.setup.run('site_acme')).id);
    const stop = await t.service.runtime.stop('site_acme');
    await done(t, stop.id);
    expect((await done(t, (await t.service.runtime.start('site_acme')).id)).status).toBe('succeeded');
  });

  it('reveals the original Local folder, computed from the site in main', async () => {
    const t = await setup();
    await expect(t.service.shell.open({ kind: 'localOriginal', siteId: 'site_acme' })).rejects.toMatchObject({ code: 'SHELL_NO_ORIGINAL' });
    await done(t, (await t.service.setup.run('site_acme')).id);
    await t.service.shell.open({ kind: 'localOriginal', siteId: 'site_acme' });
    expect(t.shell.calls.at(-1)).toEqual(['reveal', path.join(t.fx.sitesDir, 'acme')]);
  });
});

describe('sites folder setting', () => {
  it('is chosen in main, stored with ~ and passed to the plan', async () => {
    let answer: string | undefined;
    const asked: Array<{ title: string; defaultPath?: string }> = [];
    const t = await setup(undefined, {
      chooseFolder: (o) => {
        asked.push(o);
        return Promise.resolve(answer);
      },
    });
    expect((await t.service.settings.get()).sitesRoot).toBe('~/LocalSites/_wordpress');
    // Cancelled: unchanged.
    expect((await t.service.settings.chooseSitesRoot()).sitesRoot).toBe('~/LocalSites/_wordpress');
    expect(asked[0]!.defaultPath).toBe(path.join(t.home, 'LocalSites', '_wordpress'));
    answer = path.join(t.home, 'Sites', 'wp');
    expect((await t.service.settings.chooseSitesRoot()).sitesRoot).toBe('~/Sites/wp');
    expect(t.events).toContainEqual({ type: 'settings-changed', settings: expect.objectContaining({ sitesRoot: '~/Sites/wp' }) as unknown });
    expect((await t.service.setup.plan('site_acme')).copy!.destination).toBe(path.join(t.home, 'Sites', 'wp', 'acme'));
    // Never inside a site folder.
    answer = path.join(t.fx.sitesDir, 'acme', 'app');
    await expect(t.service.settings.chooseSitesRoot()).rejects.toMatchObject({ code: 'SITES_ROOT_INVALID' });
    expect((await t.service.settings.resetSitesRoot()).sitesRoot).toBe('~/LocalSites/_wordpress');
  });

  it('cannot be set by a renderer patch', async () => {
    const t = await setup();
    await expect(t.service.settings.update({ sitesRoot: '/tmp/x' } as never)).rejects.toThrow();
    expect((await t.service.settings.get()).sitesRoot).toBe('~/LocalSites/_wordpress');
  });
});

describe('setup IPC validation', () => {
  const t = createTestService();
  const invalid = async (method: Parameters<typeof dispatch>[1], args: unknown[]) => {
    const r = await dispatch((await t).service, method, args);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
  };

  it('accepts a folder name, a DB source and the reimport flag only', async () => {
    for (const folderName of ['../x', 'Bad', '-x', 'a/b', 'a b', '', 'x'.repeat(65)]) await invalid('setup.plan', ['site_acme', { folderName }]);
    await invalid('setup.plan', ['site_acme', { dbSource: 'mysql' }]);
    await invalid('setup.run', ['site_acme', { reimport: 'yes' }]);
    await invalid('setup.run', ['site_acme', { sitesRoot: '/tmp' }]);
    await invalid('setup.run', ['../etc', {}]);
    await invalid('setup.states', ['x']);
    await invalid('settings.update', [{ sitesRoot: '/tmp' }]);
    await invalid('settings.chooseSitesRoot', ['/tmp']);
    await invalid('shell.open', [{ kind: 'localOriginal', siteId: 'site_acme', path: '/tmp' }]);
    // Valid shapes reach the service (which then says the site does not exist).
    const r = await dispatch((await t).service, 'setup.plan', ['site_nope', { folderName: 'acme-2', dbSource: 'dump' }]);
    expect(r).toMatchObject({ ok: false, error: { code: 'SITE_NOT_FOUND' } });
  });
});

describe('real setup backend (core adopt v2)', () => {
  it('passes runtime, sitesRoot, folderName, dbSource, localDir and the registry to core', async () => {
    const fx = await createFixture();
    const registry = new core.SiteRegistry({ dataDir: fx.dataDir });
    await registry.addSites([localSite(fx, 'acme')]);
    const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0, initiallyRunning: [] });
    const ddev = { id: 'ddev' } as unknown as DdevRuntime;
    const calls: Array<{ fn: string; site: Site; opts: AdoptPlanOptions | AdoptOptions }> = [];
    const plan = { siteId: 'site_acme', setup: 'not-set-up', copy: null, blockers: [], steps: [] } as unknown as AdoptPlan;
    const backend = new CoreSetupBackend(ddev, {
      siteSetupState: () => Promise.resolve('not-set-up'),
      planAdoptLocalSite: (site, opts) => {
        calls.push({ fn: 'plan', site, opts });
        return Promise.resolve(plan);
      },
      adoptLocalSite: (site, _ctx, opts) => {
        calls.push({ fn: 'adopt', site, opts });
        return Promise.resolve({ url: 'https://acme.ddev.site:8443', root: '/x', extraction: { method: 'dump', dbName: 'local', bytes: 1, detail: '', warnings: [] }, replacements: [] });
      },
    });
    const home = path.join(fx.base, 'home');
    const service = createNavetteService({
      dataDir: fx.dataDir,
      backends: { kind: 'real', runtime, sync: { plan: () => Promise.reject(new Error('no')), execute: () => Promise.reject(new Error('no')), tables: () => Promise.resolve([]), history: () => Promise.resolve([]) }, setup: backend },
      shell: new FakeShell(),
      local: { dataDir: fx.localDir, logsDir: false },
      app: { name: 'Navette', version: '0', electron: '', isDev: true, screenshotMode: false },
      home,
    });
    expect(await service.setup.states()).toEqual({ site_acme: 'not-set-up' });
    expect(await service.setup.plan('site_acme', { folderName: 'acme-2', dbSource: 'datadir' })).toBe(plan);
    const job = await service.setup.run('site_acme', { folderName: 'acme-2', dbSource: 'datadir', reimport: true });
    expect((await service.hub.manager.get(job.id)!.done).status).toBe('succeeded');

    const sitesRoot = path.join(home, 'LocalSites', '_wordpress');
    expect(calls.map((c) => c.fn)).toEqual(['plan', 'adopt']);
    expect(calls[0]!.site.root).toBe(path.join(fx.sitesDir, 'acme')); // the registry's site, not a view
    expect(calls[0]!.opts).toEqual({ runtime: ddev, sitesRoot, localDir: fx.localDir, folderName: 'acme-2', dbSource: 'datadir' });
    expect(calls[1]!.opts).toEqual({ runtime: ddev, sitesRoot, localDir: fx.localDir, folderName: 'acme-2', dbSource: 'datadir', registry: service.registry, reimport: true });
  });
});
