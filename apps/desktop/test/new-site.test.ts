/*
 * New site (T19): shared copies of core's rules, the demo backend (plan + create, both modes,
 * folder-exists blocker, failure path), the service (plans kept in main, single use, password once),
 * IPC validation, the admin password never leaking, the real adapter over a fake core, the menu.
 */
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as core from '@navette/core';
import { SiteRegistry } from '@navette/core';
import type { CreateSiteOptions, DdevRuntime, Host, JobContext, JobEvent, NewSiteInput, NewSitePlan, NewSitePlanOptions, NewSiteResult } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DEMO_EXISTING_FOLDERS, DemoNewSite } from '../src/main/service/demo/new-site.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { CoreNewSiteBackend } from '../src/main/service/real/new-site.js';
import type { CoreNewSiteApi } from '../src/main/service/real/new-site.js';
import {
  ADMIN_USER_RE,
  generatePassword,
  LOCALE_RE,
  NEW_SITE_STEP_ORDER,
  NEW_SITE_STEP_TITLES,
  SLUG_RE,
  slugify,
} from '../src/shared/new-site.js';
import type { NewSiteDraft } from '../src/shared/new-site.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';
import type { ServiceFixture } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const PASSWORD = 'Hx7-unique-Admin-Pa55word!';
const REFS = { user: 'op://Private/WP Engine API/username', password: 'op://Private/WP Engine API/credential' };

const blankDraft = (extra: Partial<NewSiteDraft> = {}): NewSiteDraft => ({
  name: 'Harbor Bakery',
  source: { kind: 'blank', locale: 'fr_CA', admin: { user: 'admin', email: 'you@example.com' } },
  ...extra,
});
const envDraft = (host: Host, extra: Partial<NewSiteDraft> = {}): NewSiteDraft => ({
  name: 'Studio Lumen',
  source: { kind: 'environment', environment: { name: 'production', host, protected: true } },
  ...extra,
});

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const topSteps = (events: JobEvent[]) => events.flatMap((e) => (e.type === 'step-start' && !e.parentStepId ? [e.title] : []));

describe('shared new-site helpers', () => {
  it('copy core: slugify, slug rule, step order and titles', () => {
    for (const s of ['Harbor Bakery', 'Café du Port — Été 2026', '  --Atelier__Nord--  ', '!!!', 'x'.repeat(90)]) expect(slugify(s)).toBe(core.slugify(s));
    expect(SLUG_RE.source).toBe(core.SLUG_RE.source);
    expect(NEW_SITE_STEP_TITLES).toEqual(core.NEW_SITE_STEPS);
  });

  it('plan with the same steps and input rules as core (planNewSite on a fake DDEV)', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'navette-newsite-'));
    const sitesRoot = path.join(base, 'sites');
    await mkdir(path.join(sitesRoot, 'sandbox'), { recursive: true });
    const registry = new SiteRegistry({ dataDir: path.join(base, 'data') });
    const fakeDdev = {
      expectedUrl: ({ slug }: { slug: string }) => Promise.resolve(`https://${slug}.ddev.site:8443`),
      cli: { ddev: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }) },
    } as unknown as DdevRuntime;
    const demo = new DemoNewSite({ runtime: new DemoRuntime({ listSites: () => registry.listSites(), speed: 0 }), speed: 0 });
    const input = (src: NewSiteInput['source'], extra: Partial<NewSiteInput> = {}): NewSiteInput => ({ name: 'Harbor Bakery', source: src, ...extra });
    const blank = (admin: Partial<{ user: string; email: string; password: string }> = {}, locale = 'fr_CA') =>
      ({ kind: 'blank', locale, admin: { user: 'admin', email: 'you@example.com', password: PASSWORD, ...admin } }) as const;
    const cases: NewSiteInput[] = [
      input(blank()),
      input(blank(), { folderName: 'sandbox' }),
      input(blank({ user: 'bad/user', email: 'nope' }, 'french')),
      input(blank({ password: '' })),
      input({ kind: 'environment', environment: { name: 'production', host: { type: 'wpengine' } } }),
      input({ kind: 'environment', environment: { name: 'production', host: { type: 'wpengine', install: 'harborbakery' } } }),
      input({
        kind: 'environment',
        environment: { name: 'staging', host: { type: 'sftp', host: 'sftp.example.com', user: 'u', root: '/srv', secretRef: 'navette.sftp.x', publicUrl: 'https://x.example.com' } },
      }),
    ];
    for (const c of cases) {
      const want = await core.planNewSite(c, { runtime: fakeDdev, registry, sitesRoot });
      const got = await demo.plan(c, { sitesRoot, registry });
      expect(got.steps).toEqual(want.steps);
      expect(got.blockers).toEqual(want.blockers);
      expect(got.slug).toBe(want.slug);
      expect(got.root).toBe(want.root);
      expect(got.source).toEqual(want.source);
      if (want.suggestedFolderName) expect(got.suggestedFolderName).toBe(want.suggestedFolderName);
    }
    expect(DEMO_EXISTING_FOLDERS).toContain('sandbox');
    expect(NEW_SITE_STEP_ORDER.blank.length).toBe((await demo.plan(cases[0]!, { sitesRoot, registry })).steps.length);
  });

  it('validate locales and admin users like core', () => {
    for (const l of ['en_US', 'fr_CA', 'de_DE_formal', 'fi']) expect(LOCALE_RE.test(l)).toBe(true);
    for (const l of ['french', 'EN_us', 'en-US', '']) expect(LOCALE_RE.test(l)).toBe(false);
    for (const u of ['admin', 'site admin', 'a.b@c-d']) expect(ADMIN_USER_RE.test(u)).toBe(true);
    for (const u of [' admin', 'bad/user', '']) expect(ADMIN_USER_RE.test(u)).toBe(false);
  });

  it('generate strong passwords', () => {
    const a = generatePassword();
    expect(a).toHaveLength(20);
    expect(generatePassword()).not.toBe(a);
    expect(generatePassword(32)).toHaveLength(32);
  });
});

describe('new site: demo service', () => {
  it('plans a blank site (no password, kept in main) and creates it: steps, registry, demo result', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(blankDraft());
    expect(plan).toMatchObject({ slug: 'harbor-bakery', url: 'https://harbor-bakery.ddev.site:8443', blockers: [], demo: true });
    expect(plan.root).toBe(path.join(t.fx.base, 'home', 'LocalSites', '_wordpress', 'harbor-bakery'));
    expect(plan.id).toMatch(/^nsplan_/);

    const snap = await t.service.sites.create(plan.id, { adminPassword: PASSWORD });
    expect(snap).toMatchObject({ kind: 'site.create', meta: { siteId: plan.siteId, action: 'create', source: 'blank' } });
    const end = await done(t, snap.id);
    expect(end.status).toBe('succeeded');
    expect(topSteps(t.service.hub.events(snap.id))).toEqual(plan.steps.map((s) => s.title));
    expect(end.result).toMatchObject({ url: plan.url, demo: true, site: { id: plan.siteId, slug: 'harbor-bakery', root: plan.root } });
    expect((await t.registry.getSite(plan.siteId))?.name).toBe('Harbor Bakery');
    expect((await t.service.runtime.statusAll())[plan.siteId]).toMatchObject({ state: 'running' });

    // Single use; the same slug is taken now, and its folder too.
    await expect(t.service.sites.create(plan.id, { adminPassword: PASSWORD })).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
    const again = await t.service.sites.planNew(blankDraft());
    expect(again.blockers.join('\n')).toContain('a site with slug "harbor-bakery" already exists');
    expect(again.suggestedFolderName).toBe('harbor-bakery-2');
    await expect(t.service.sites.create(again.id, { adminPassword: PASSWORD })).rejects.toMatchObject({ code: 'SITE_CREATE_BLOCKED' });
  });

  it('clones an environment: pull with nested steps and byte / table progress, environment kept', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(envDraft({ type: 'wpengine', install: 'studiolumen' }));
    expect(plan).toMatchObject({ slug: 'studio-lumen', blockers: [], source: { kind: 'environment', envName: 'production' } });
    expect(plan.steps.map((s) => s.id)).toEqual(['folders', 'configure', 'start', 'pull', 'verify']);
    await expect(t.service.sites.create(plan.id, { adminPassword: PASSWORD })).rejects.toMatchObject({ code: 'SITE_CREATE_BAD_INPUT' });

    const plan2 = await t.service.sites.planNew(envDraft({ type: 'wpengine', install: 'studiolumen' }));
    const snap = await t.service.sites.create(plan2.id);
    expect(snap.title).toBe('Create Studio Lumen from production');
    const end = await done(t, snap.id);
    expect(end.status).toBe('succeeded');
    const events = t.service.hub.events(snap.id);
    expect(topSteps(events)).toEqual(plan2.steps.map((s) => s.title));
    const nested = events.flatMap((e) => (e.type === 'step-start' && e.parentStepId ? [e.title] : []));
    expect(nested).toEqual(expect.arrayContaining(['Connect to production', 'Transfer files', 'Database']));
    expect(events.some((e) => e.type === 'progress' && e.unit === 'bytes')).toBe(true);
    expect(events.some((e) => e.type === 'progress' && e.unit === 'tables')).toBe(true);
    const site = await t.registry.getSite(plan2.siteId);
    expect(site?.environments).toEqual([expect.objectContaining({ name: 'production', host: { type: 'wpengine', install: 'studiolumen' }, protected: true })]);
  });

  it('blocks: folder exists (with a suggestion), missing install name, SFTP', async () => {
    const t = await createTestService();
    const taken = await t.service.sites.planNew(blankDraft({ name: 'Sandbox' }));
    expect(taken.suggestedFolderName).toBe('sandbox-2');
    expect(taken.blockers).toEqual([`${taken.root} already exists: use another folder name, e.g. sandbox-2`]);
    expect((await t.service.sites.planNew(blankDraft({ name: 'Sandbox', folderName: 'sandbox-2' }))).blockers).toEqual([]);

    const noInstall = await t.service.sites.planNew(envDraft({ type: 'wpengine' }));
    expect(noInstall.blockers).toEqual(['environment "production" has no WP Engine install name yet: set it before cloning']);
    const sftp = await t.service.sites.planNew(
      envDraft({ type: 'sftp', host: 'sftp.example.com', user: 'u', root: '/srv', secretRef: 'navette.sftp.x', publicUrl: 'https://x.example.com' }),
    );
    expect(sftp.blockers[0]).toContain('is an SFTP host');
  });

  it('fails while connecting to an unreachable host and rolls back (nothing registered); retry plans again', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(envDraft({ type: 'ssh', host: 'nowhere.invalid', user: 'deploy', root: '/var/www/html' }));
    expect(plan.blockers).toEqual([]);
    const snap = await t.service.sites.create(plan.id);
    const end = await done(t, snap.id);
    expect(end.status).toBe('failed');
    expect(end.error).toMatchObject({ code: 'SSH_CONNECT_FAILED' });
    expect(end.error?.message).toContain('Cannot connect to deploy@nowhere.invalid:/var/www/html');
    expect(await t.registry.getSite(plan.siteId)).toBeUndefined();
    expect((await t.service.sites.planNew(envDraft({ type: 'ssh', host: 'nowhere.invalid', user: 'deploy', root: '/var/www/html' }))).blockers).toEqual([]);
  });

  it('expired plans and missing passwords are refused before any job', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(blankDraft());
    await expect(t.service.sites.create(plan.id)).rejects.toMatchObject({ code: 'SITE_CREATE_BAD_INPUT' });
    t.clock.now += 16 * 60_000;
    await expect(t.service.sites.create(plan.id, { adminPassword: PASSWORD })).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(await t.service.jobs.list()).toEqual([]);
  });

  it('offers the installed DDEV choices and the defaults', async () => {
    const t = await createTestService();
    const c = await t.service.sites.newChoices();
    expect(c.defaults).toEqual({ php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' } });
    expect(c.php).toContain('8.2');
    expect(c.databases.map((d) => d.type)).toEqual(['mysql', 'mariadb']);
  });

  it('lists every WP Engine install for "Find on WP Engine…", marking the linked ones', async () => {
    const withSite = (e: ReturnType<typeof wpeEnv>) => (e.host.type === 'wpengine' ? { ...e, host: { ...e.host, wpeSiteId: 'wpe-site-1' } } : e);
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [withSite(wpeEnv('env_p', 'production', 'acme'))])] });
    await expect(t.service.wpengine.listInstalls()).rejects.toMatchObject({ code: 'WPE_API_NOT_CONFIGURED' });
    await t.service.wpengine.saveRefs(REFS);
    const installs = await t.service.wpengine.listInstalls();
    // The demo API also lists fictional WP Engine sites (environment suggestions, T49): Acme's come first.
    expect(installs.filter((i) => i.siteName === 'Acme').map((i) => i.environment)).toEqual(['production', 'staging', 'development']);
    expect(installs[0]).toMatchObject({ name: 'acme', usedBy: expect.stringContaining('production') as string, siteId: 'wpe-site-1' });
    expect(installs[1]!.usedBy).toBeUndefined();
  });
});

describe('new site: the admin password never leaks', () => {
  it('is not in the plan, the job snapshot, its events or result, nor in errors', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(blankDraft());
    expect(JSON.stringify(plan)).not.toContain(PASSWORD);
    expect(JSON.stringify(plan)).not.toContain('placeholder');
    const snap = await t.service.sites.create(plan.id, { adminPassword: PASSWORD });
    const end = await done(t, snap.id);
    const all = JSON.stringify([snap, end, t.service.hub.events(snap.id), await t.service.jobs.list(), await t.registry.listSites()]);
    expect(all).not.toContain(PASSWORD);

    // A failing create (another plan for the same folder, created meanwhile) does not echo it either.
    const p1 = await t.service.sites.planNew(blankDraft({ name: 'Atelier Nord' }));
    const p2 = await t.service.sites.planNew(blankDraft({ name: 'Atelier Nord' }));
    await done(t, (await t.service.sites.create(p1.id, { adminPassword: PASSWORD })).id);
    const failed = await done(t, (await t.service.sites.create(p2.id, { adminPassword: PASSWORD })).id);
    expect(failed.status).toBe('failed');
    expect(JSON.stringify([failed, t.service.hub.events(failed.id)])).not.toContain(PASSWORD);

    // IPC: a rejected password is not quoted back.
    const bad = await dispatch(t.service, 'sites.create', ['nsplan_x', { adminPassword: `${PASSWORD}\n` }]);
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain(PASSWORD);
  });

  it('a job secret masks it in log lines the backend writes', async () => {
    const t = await createTestService({
      newSite: (runtime) => {
        const demo = new DemoNewSite({ runtime, speed: 0 });
        return {
          choices: () => demo.choices(),
          plan: (i, o) => demo.plan(i, o),
          create: async (plan, input, ctx, o) => {
            ctx.info(`echo ${input.source.kind === 'blank' ? input.source.admin.password : ''}`);
            return demo.create(plan, input, ctx, o);
          },
        };
      },
    });
    const plan = await t.service.sites.planNew(blankDraft());
    const snap = await t.service.sites.create(plan.id, { adminPassword: PASSWORD });
    await done(t, snap.id);
    expect(JSON.stringify(t.service.hub.events(snap.id))).not.toContain(PASSWORD);
  });
});

describe('new site: IPC validation', () => {
  const service = () => {
    const calls: unknown[][] = [];
    const record = (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve('ok');
    };
    return { calls, svc: { sites: { newChoices: record, planNew: record, create: record }, wpengine: { listInstalls: record } } as never };
  };
  const invalid = (r: { ok: boolean; error?: { code?: string } }) => {
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('INVALID_INPUT');
  };

  it('rejects paths, passwords in drafts, unknown versions and malformed fields before the service', async () => {
    const { svc, calls } = service();
    const blank = blankDraft();
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, folderName: '../etc' }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, folderName: '/Users/x/sites/a' }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, folderName: 'a'.repeat(65) }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, root: '/tmp/x' }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, sitesRoot: '/tmp' }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, slug: 'Not A Slug' }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, name: '   ' }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, runtime: { php: '9.9' } }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, runtime: { database: { type: 'postgres', version: '16' } } }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, runtime: { webserver: 'caddy' } }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, source: { kind: 'blank', admin: { user: 'admin', email: 'you@example.com', password: PASSWORD } } }]));
    invalid(await dispatch(svc, 'sites.planNew', [{ ...blank, source: { kind: 'local' } }]));
    invalid(await dispatch(svc, 'sites.planNew', [envDraft({ type: 'ssh', host: 'h', user: 'u', root: 'relative/path' })]));
    invalid(await dispatch(svc, 'sites.planNew', [envDraft({ type: 'wpengine', install: 'Bad Install' })]));
    invalid(await dispatch(svc, 'sites.create', ['../plan', { adminPassword: PASSWORD }]));
    invalid(await dispatch(svc, 'sites.create', ['nsplan_x', { adminPassword: '' }]));
    invalid(await dispatch(svc, 'sites.create', ['nsplan_x', { adminPassword: PASSWORD, sitesRoot: '/tmp' }]));
    invalid(await dispatch(svc, 'sites.create', ['nsplan_x', { adminPassword: 'x'.repeat(1001) }]));
    invalid(await dispatch(svc, 'sites.newChoices', ['x']));
    invalid(await dispatch(svc, 'wpengine.listInstalls', ['site_a']));
    expect(calls).toEqual([]);

    expect((await dispatch(svc, 'sites.planNew', [blank])).ok).toBe(true);
    expect((await dispatch(svc, 'sites.planNew', [{ ...blank, slug: 'harbor', folderName: 'harbor_2', runtime: { php: '8.3', webserver: 'apache-fpm', database: { type: 'mariadb', version: '11.4' } } }])).ok).toBe(true);
    expect((await dispatch(svc, 'sites.planNew', [envDraft({ type: 'ssh', host: 'ssh.example.com', user: 'deploy', root: '/var/www/html', port: 2222 })])).ok).toBe(true);
    expect((await dispatch(svc, 'sites.create', ['nsplan_abc', { adminPassword: PASSWORD }])).ok).toBe(true);
    expect((await dispatch(svc, 'sites.create', ['nsplan_abc'])).ok).toBe(true);
    expect((await dispatch(svc, 'sites.newChoices', [])).ok).toBe(true);
    expect((await dispatch(svc, 'wpengine.listInstalls', [])).ok).toBe(true);
    expect(calls).toHaveLength(7);
  });
});

describe('new site: real adapter', () => {
  it('passes the runtime, registry, sites folder and SSH identity to core', async () => {
    const runtime = { tag: 'ddev' } as unknown as DdevRuntime;
    const registry = { tag: 'registry' } as unknown as SiteRegistry;
    const plan = { siteId: 'site_x' } as NewSitePlan;
    const result = { site: { id: 'site_x' }, url: 'https://x.ddev.site:8443', warnings: [] } as unknown as NewSiteResult;
    const fake = {
      runtimeChoices: vi.fn<CoreNewSiteApi['runtimeChoices']>(() => Promise.resolve({ php: ['8.2'], webservers: ['nginx-fpm'], databases: [] })),
      planNewSite: vi.fn<(i: NewSiteInput, o: NewSitePlanOptions) => Promise<NewSitePlan>>(() => Promise.resolve(plan)),
      createSite: vi.fn<(p: NewSitePlan, i: NewSiteInput, c: JobContext, o: CreateSiteOptions) => Promise<NewSiteResult>>(() => Promise.resolve(result)),
    };
    const backend = new CoreNewSiteBackend(runtime, fake);
    const input: NewSiteInput = { name: 'Harbor Bakery', source: { kind: 'blank', admin: { user: 'admin', email: 'you@example.com', password: PASSWORD } } };
    const ctx = {} as JobContext;

    expect(await backend.choices()).toMatchObject({ php: ['8.2'] });
    expect(fake.runtimeChoices).toHaveBeenCalledWith(runtime);
    expect(await backend.plan(input, { sitesRoot: '/Sites', registry })).toBe(plan);
    expect(fake.planNewSite).toHaveBeenCalledWith(input, { runtime, registry, sitesRoot: '/Sites' });

    expect(await backend.create(plan, input, ctx, { sitesRoot: '/Sites', registry })).toBe(result);
    expect(fake.createSite).toHaveBeenLastCalledWith(plan, input, ctx, { runtime, registry, sitesRoot: '/Sites' });
    const identity = { publicKeyPath: '/keys/navette.pub' };
    await backend.create(plan, input, ctx, { sitesRoot: '/Sites', registry, sshIdentity: identity });
    expect(fake.createSite).toHaveBeenLastCalledWith(plan, input, ctx, { runtime, registry, sitesRoot: '/Sites', transportOptions: { ssh: { identity } } });
  });
});

describe('new site: menu', () => {
  it('File › New Site… sends site.new with ⌘N', async () => {
    const { buildAppMenu } = await import('../src/main/menu.js');
    const sent: string[] = [];
    const template = buildAppMenu((c) => sent.push(c), { isDev: false }) as unknown as Array<{ label?: string; submenu?: Array<{ label?: string; accelerator?: string; click?: () => void }> }>;
    const item = template.find((m) => m.label === 'File')?.submenu?.find((i) => i.label === 'New Site…');
    expect(item?.accelerator).toBe('CmdOrCtrl+N');
    item?.click?.();
    expect(sent).toEqual(['site.new']);
  });
});
