import { appendSyncHistory, NavetteError, SiteRegistry } from '@navette/core';
import type { DbTableInfo, JobContext, LocalTarget, SyncPlan as CoreSyncPlan, SyncDeps, SyncDirection, SyncRequest, SyncResult } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { DemoSetup } from '../src/main/service/demo/setup.js';
import { CoreSyncBackend } from '../src/main/service/real/sync.js';
import type { SyncSessionLike } from '../src/main/service/real/sync.js';
import { createNavetteService } from '../src/main/service/service.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { createFixture, FakeShell, siteInput, wpeEnv } from './helpers.js';

const PROD = wpeEnv('env_prod', 'production', 'acmeprod', { url: 'https://acme.example' });
const STG = wpeEnv('env_stg', 'staging', 'acmestg');
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

/** A core plan as SyncSession.plan would return it (shape from packages/core/src/sync/types.ts). */
function corePlan(req: SyncRequest, opts: { blockers?: string[]; truncated?: boolean } = {}): CoreSyncPlan {
  const prod = req.envId === 'env_prod';
  const install = prod ? 'acmeprod' : 'acmestg';
  const remote = { url: 'https://acme.example', siteUrl: 'https://acme.example', absPath: `/sites/${install}/`, tablePrefix: 'wp_', multisite: false };
  const local = { url: 'https://acme.ddev.site:8443', siteUrl: 'https://acme.ddev.site:8443', absPath: '/var/www/html/', tablePrefix: 'wp_', multisite: false };
  const pull = req.direction === 'pull';
  const plan: CoreSyncPlan = {
    version: 1,
    id: 'plan_core1',
    createdAt: new Date(T0).toISOString(),
    request: req,
    direction: req.direction,
    site: { id: 'site_acme', slug: 'acme', name: 'Acme' },
    env: { id: req.envId, name: prod ? 'production' : 'staging', hostType: 'wpengine', protected: prod, label: `${install}@${install}.ssh.wpengine.net` },
    local: { ...local, docroot: '/sites/acme/app/public' },
    remote: { ...remote, root: `/sites/${install}` },
    source: pull ? { side: 'remote', url: remote.url } : { side: 'local', url: local.url },
    destination: pull ? { side: 'local', url: local.url } : { side: 'remote', url: remote.url },
    transport: { kind: 'ssh', label: `${install}@${install}.ssh.wpengine.net` },
    warnings: ['1 file(s) will be DELETED on the local site', 'Configured URL differs from the remote home URL'],
    blockers: opts.blockers ?? [],
    requiresConfirmation: !pull && prod,
  };
  if (!pull && prod) plan.confirmationPhrase = 'acmeprod';
  if (req.files) {
    plan.files = {
      paths: req.files.paths,
      delete: req.files.delete === true,
      filters: [
        { type: 'exclude', pattern: 'wp-config.php', source: 'default' },
        { type: 'include', pattern: 'wp-content/***', source: '--files' },
        { type: 'exclude', pattern: '*', source: '--files' },
      ],
      ignoreFiles: [],
      counts: { add: opts.truncated ? 40 : 2, update: 1, delete: 1, dirsAdded: 1, dirsDeleted: 0 },
      bytes: opts.truncated ? 50_500 : 2_500,
      entries: [
        { path: 'wp-content/old.txt', action: 'delete', kind: 'file', bytes: 0 },
        { path: 'wp-content/themes/acme/style.css', action: 'update', kind: 'file', bytes: 500 },
        { path: 'wp-content/uploads/2026/12/', action: 'add', kind: 'dir', bytes: 0 },
        { path: 'wp-content/uploads/2026/12/a.jpg', action: 'add', kind: 'file', bytes: 1_200 },
        { path: 'wp-content/uploads/2026/12/b.jpg', action: 'add', kind: 'file', bytes: 800 },
      ],
      truncated: opts.truncated === true,
    };
  }
  if (req.db) {
    plan.db = {
      mode: req.db.mode,
      tables: [
        { name: 'wp_options', bytes: 4_000, included: true },
        { name: 'wp_posts', bytes: 6_000, included: true },
        { name: 'wp_actionscheduler_logs', bytes: 90_000, included: false },
      ],
      totalBytes: 100_000,
      includedBytes: 10_000,
      searchReplace: [{ from: pull ? remote.url : local.url, to: pull ? local.url : remote.url }],
    };
  }
  return plan;
}

type Behaviour = {
  blockers?: string[];
  truncated?: boolean;
  planError?: NavetteError;
  /** Like core (T56): after the run, store this remote home on an environment without `url` through `deps.registry`. */
  storeHome?: string;
  /** The preview hangs until its job is cancelled, then ends with the signal's reason (core's transports, T125). */
  planUntilCancelled?: boolean;
};

class FakeSession implements SyncSessionLike {
  closed = false;
  calls: string[] = [];
  executeOpts: Array<{ confirmation?: string } | undefined> = [];
  constructor(
    readonly deps: SyncDeps,
    private readonly behaviour: Behaviour,
  ) {}
  plan(request: SyncRequest, ctx: JobContext): Promise<CoreSyncPlan> {
    this.calls.push('plan');
    ctx.info('dry run');
    if (this.behaviour.planError) return Promise.reject(this.behaviour.planError);
    if (this.behaviour.planUntilCancelled) {
      return new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error), { once: true }));
    }
    return Promise.resolve(corePlan(request, this.behaviour));
  }
  async execute(plan: CoreSyncPlan, _ctx: JobContext, opts?: { confirmation?: string }): Promise<SyncResult> {
    this.calls.push('execute');
    this.executeOpts.push(opts);
    const entry = {
      id: 'sync_1',
      planId: plan.id,
      siteId: plan.site.id,
      siteSlug: plan.site.slug,
      envId: plan.env.id,
      envName: plan.env.name,
      direction: plan.direction,
      status: 'succeeded' as const,
      startedAt: new Date(T0).toISOString(),
      endedAt: new Date(T0 + 4_000).toISOString(),
      durationMs: 4_000,
      ...(plan.files ? { files: { paths: plan.files.paths, delete: plan.files.delete, counts: plan.files.counts, bytes: plan.files.bytes } } : {}),
      ...(plan.db ? { db: { mode: plan.db.mode, tables: 2 } } : {}),
      backups: [],
      warnings: [],
    };
    await appendSyncHistory(this.deps.dataDir, entry);
    const home = this.behaviour.storeHome;
    const stored = home && this.deps.registry ? await this.deps.registry.setEnvironmentUrlIfUnset(plan.site.id, plan.env.id, home) : false;
    return {
      ...(stored && home ? { storedEnvUrl: home } : {}),
      planId: plan.id,
      siteId: plan.site.id,
      envId: plan.env.id,
      direction: plan.direction,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      durationMs: 4_000,
      ...(plan.files ? { files: { counts: plan.files.counts, bytes: plan.files.bytes } } : {}),
      ...(plan.db ? { db: { tables: 2, searchReplacePairs: 1 } } : {}),
      backups: [{ kind: 'local-db-snapshot', name: 'navette-20261207-pre-pull', description: 'Local database before the pull' }],
      verification: { ok: true, checks: [{ name: 'home', ok: true, detail: '200' }] },
      warnings: [],
      historyId: 'sync_1',
    };
  }
  sourceTables(direction: SyncDirection): Promise<DbTableInfo[]> {
    this.calls.push(`tables:${direction}`);
    return Promise.resolve([
      { name: 'wp_options', bytes: 4_000 },
      { name: 'wp_posts', bytes: 6_000 },
    ]);
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

async function setup(behaviour: Behaviour = {}) {
  const fx = await createFixture();
  const registry = new SiteRegistry({ dataDir: fx.dataDir });
  await registry.addSites([siteInput(fx, 'acme', [PROD, STG])]);
  const clock = { now: T0 };
  const sessions: FakeSession[] = [];
  const backend = new CoreSyncBackend({
    dataDir: fx.dataDir,
    localTarget: () => ({}) as LocalTarget,
    createSession: (deps) => {
      const s = new FakeSession(deps, behaviour);
      sessions.push(s);
      return s;
    },
    idleMs: 60_000,
    now: () => clock.now,
  });
  const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0, initiallyRunning: [] });
  const service = createNavetteService({
    dataDir: fx.dataDir,
    backends: { kind: 'real', runtime, sync: backend, setup: new DemoSetup({ listSites: () => registry.listSites(), runtime, speed: 0, initial: {} }) },
    shell: new FakeShell(),
    local: { dataDir: fx.localDir, logsDir: false },
    app: { name: 'Navette', version: '0.0.0-test', electron: '', isDev: true, screenshotMode: false },
    now: () => clock.now,
    jobLogs: false, // previews are saved logs since T109: none written into the fixture removed after the test
  });
  const done = (jobId: string) => service.hub.manager.get(jobId)!.done;
  const events: ServiceEvent[] = [];
  service.onEvent((e) => events.push(e));
  return { fx, service, backend, sessions, clock, done, events };
}

const pullReq = { siteId: 'site_acme', envId: 'env_stg', direction: 'pull' as const, files: { paths: ['wp-content'], delete: true }, db: { mode: 'full' as const } };

describe('CoreSyncBackend (real engine adapter, fake SSH session)', () => {
  it('uses one session for the table list, the preview and the run, then closes it', async () => {
    const t = await setup();
    const tables = await t.service.sync.tables({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull' });
    expect(tables).toEqual([
      { name: 'wp_options', bytes: 4_000 },
      { name: 'wp_posts', bytes: 6_000 },
    ]);
    const plan = await t.service.sync.plan(pullReq);
    expect(t.sessions).toHaveLength(1);
    expect(t.sessions[0]!.deps).toMatchObject({ dataDir: t.fx.dataDir, site: { id: 'site_acme' }, env: { id: 'env_stg' } });

    const job = await t.service.sync.execute(plan.id);
    expect(job.kind).toBe('sync.pull');
    const snap = await t.done(job.id);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).toMatchObject({ historyId: 'sync_1', backups: [{ kind: 'local-db-snapshot', name: 'navette-20261207-pre-pull' }] });
    expect(t.sessions[0]!.calls).toEqual(['tables:pull', 'plan', 'execute']);
    expect(t.sessions[0]!.executeOpts).toEqual([{}]);
    expect(t.sessions[0]!.closed).toBe(true);
    expect(t.backend.openSessions).toBe(0);
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it("returns the engine's plan unchanged (core SyncPlan end to end)", async () => {
    const t = await setup();
    const plan = await t.service.sync.plan(pullReq);
    expect(plan).toEqual(corePlan(pullReq));
  });

  it('passes the typed confirmation of a protected push to the engine', async () => {
    const t = await setup();
    const plan = await t.service.sync.plan({ ...pullReq, envId: 'env_prod', direction: 'push' });
    expect(plan).toMatchObject({ requiresConfirmation: true, confirmationPhrase: 'acmeprod' });
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const job = await t.service.sync.execute(plan.id, { confirmation: 'acmeprod' });
    expect((await t.done(job.id)).status).toBe('succeeded');
    expect(t.sessions[0]!.executeOpts).toEqual([{ confirmation: 'acmeprod' }]);
  });

  it('refuses to run a plan with blockers', async () => {
    const t = await setup({ blockers: ['Table prefix mismatch: remote "wp_" vs local "wpx_"'] });
    const plan = await t.service.sync.plan(pullReq);
    expect(plan.blockers).toEqual(['Table prefix mismatch: remote "wp_" vs local "wpx_"']);
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(t.sessions[0]!.calls).toEqual(['plan']);
  });

  it('closes the session when a preview is discarded', async () => {
    const t = await setup();
    const plan = await t.service.sync.plan(pullReq);
    expect(await t.service.sync.discard(plan.id)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.sessions[0]!.closed).toBe(true);
    expect(t.backend.openSessions).toBe(0);
    expect(await t.service.sync.discard(plan.id)).toBe(false);
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
  });

  it('a preview stopped from its sheet (T125) closes its session, unless a shown preview still holds it', async () => {
    const behaviour: Behaviour = { planUntilCancelled: true };
    const t = await setup(behaviour);
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 0));
    };
    const pending = t.service.sync.plan(pullReq, { previewId: 'preview_r1' });
    pending.catch(() => undefined);
    await until(() => !!t.sessions[0]?.calls.includes('plan'));
    expect(await t.service.sync.cancelPlan('preview_r1')).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(t.sessions[0]!.closed).toBe(true);
    expect(t.backend.openSessions).toBe(0);

    // A preview shown in another sheet keeps the session: stopping a second one on it leaves it open.
    behaviour.planUntilCancelled = false;
    const kept = await t.service.sync.plan(pullReq);
    behaviour.planUntilCancelled = true;
    const second = t.service.sync.plan(pullReq, { previewId: 'preview_r2' });
    second.catch(() => undefined);
    await until(() => t.sessions[1]!.calls.length === 2);
    expect(await t.service.sync.cancelPlan('preview_r2')).toBe(true);
    await expect(second).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(t.sessions[1]!.closed).toBe(false);
    expect(t.backend.openSessions).toBe(1);
    const job = await t.service.sync.execute(kept.id);
    expect((await t.done(job.id)).status).toBe('succeeded');
    expect(t.sessions[1]!.calls).toEqual(['plan', 'plan', 'execute']);
  });

  it('closes idle sessions and re-authenticates to run a preview whose session was closed', async () => {
    const t = await setup();
    const plan = await t.service.sync.plan(pullReq);
    t.clock.now += 61_000;
    await t.service.sync.tables({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull' }); // sweeps the idle session
    expect(t.sessions[0]!.closed).toBe(true);
    const job = await t.service.sync.execute(plan.id);
    expect((await t.done(job.id)).status).toBe('succeeded');
    expect(t.sessions).toHaveLength(3);
    expect(t.sessions[2]!.calls).toEqual(['execute']);
    expect(t.sessions[2]!.deps.env.id).toBe('env_stg');
  });

  it('never sweeps a session that is still busy (long dry run)', async () => {
    const t = await setup();
    await t.service.sync.plan(pullReq); // pools an idle session
    const slow = t.sessions[0]!;
    // Hold the next dry run: the session stays busy while the clock passes the idle limit.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = 0;
    const original = slow.plan.bind(slow);
    slow.plan = async (req, ctx) => {
      entered++;
      await gate;
      return original(req, ctx);
    };
    const second = t.service.sync.plan(pullReq);
    for (let i = 0; i < 200 && entered === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(entered).toBe(1);
    t.clock.now += 10 * 60_000;
    await t.service.sync.tables({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull' }); // triggers a sweep
    expect(slow.closed).toBe(false);
    release();
    await second;
    expect(t.sessions[0]!.calls.filter((c) => c === 'plan')).toHaveLength(2);
  });

  it('closes every session on dispose (app quit)', async () => {
    const t = await setup();
    await t.service.sync.plan(pullReq);
    await t.service.sync.tables({ siteId: 'site_acme', envId: 'env_prod', direction: 'push' });
    expect(t.backend.openSessions).toBe(2);
    await t.service.dispose();
    expect(t.sessions.every((s) => s.closed)).toBe(true);
    expect(t.backend.openSessions).toBe(0);
  });

  it('reports engine errors with their code', async () => {
    const t = await setup({ planError: new NavetteError('SSH_CONNECT_FAILED', 'Permission denied (publickey)') });
    await expect(t.service.sync.plan(pullReq)).rejects.toMatchObject({ code: 'SSH_CONNECT_FAILED', message: 'Permission denied (publickey)' });
  });

  it('keeps SYNC_LOCAL_UNAVAILABLE (stopped local site) through the service and the IPC envelope', async () => {
    const message = "Cannot reach the local site's WordPress (is it running?): Command failed: ddev exec wp option get home";
    const t = await setup({ planError: new NavetteError('SYNC_LOCAL_UNAVAILABLE', message) });
    await expect(t.service.sync.plan(pullReq)).rejects.toMatchObject({ code: 'SYNC_LOCAL_UNAVAILABLE', message });
    // What the renderer receives (api.ts turns it into an ApiError with this code): the sheet offers "Start site and pull".
    expect(await dispatch(t.service, 'sync.plan', [pullReq])).toEqual({ ok: false, error: { name: 'NavetteError', code: 'SYNC_LOCAL_UNAVAILABLE', message } });
  });

  it("passes the service's registry in the session deps (T82), from the table list as from the preview", async () => {
    const t = await setup();
    await t.service.sync.tables({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull' });
    expect(t.sessions[0]!.deps.registry).toBe(t.service.registry);
    await t.service.sync.plan({ ...pullReq, envId: 'env_prod' });
    expect(t.sessions).toHaveLength(2);
    expect(t.sessions[1]!.deps.registry).toBe(t.service.registry);
  });

  it('refreshes the sites when the engine stored the remote home as the environment URL (storedEnvUrl)', async () => {
    const t = await setup({ storeHome: 'https://acmestg.wpenginepowered.com' });
    const plan = await t.service.sync.plan(pullReq);
    const snap = await t.done((await t.service.sync.execute(plan.id)).id);
    expect(snap.result).toMatchObject({ storedEnvUrl: 'https://acmestg.wpenginepowered.com' });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.events).toContainEqual({ type: 'sites-changed' });
    const env = (await t.service.registry.getSite('site_acme'))!.environments.find((e) => e.id === 'env_stg')!;
    expect(env).toMatchObject({ url: 'https://acmestg.wpenginepowered.com', urlSource: 'sync' });
  });

  it('does not refresh the sites after a sync that stored nothing (the environment had a URL)', async () => {
    const t = await setup({ storeHome: 'https://other.example' });
    const plan = await t.service.sync.plan({ ...pullReq, envId: 'env_prod' });
    const snap = await t.done((await t.service.sync.execute(plan.id)).id);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).not.toHaveProperty('storedEnvUrl');
    await new Promise((r) => setTimeout(r, 0));
    expect(t.events).toContainEqual({ type: 'history-changed', siteId: 'site_acme' });
    expect(t.events).not.toContainEqual({ type: 'sites-changed' });
    const env = (await t.service.registry.getSite('site_acme'))!.environments.find((e) => e.id === 'env_prod')!;
    expect(env.url).toBe('https://acme.example');
    expect(env.urlSource).toBeUndefined();
  });

  it("reads history from the engine's history file", async () => {
    const t = await setup();
    const plan = await t.service.sync.plan(pullReq);
    const job = await t.service.sync.execute(plan.id);
    await t.done(job.id);
    const history = await t.service.sync.history('site_acme');
    expect(history[0]).toEqual({
      id: 'sync_1',
      siteId: 'site_acme',
      envId: 'env_stg',
      envName: 'staging',
      direction: 'pull',
      at: new Date(T0 + 4_000).toISOString(),
      status: 'succeeded',
      source: 'navette',
      scope: { files: true, db: true },
    });
  });
});
