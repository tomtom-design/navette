import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { JobEvent } from '@navette/core';
import { describe, expect, it } from 'vitest';
import type { ServiceEvent, SyncPlan } from '../src/shared/types.js';
import { createTestService, siteInput, T_LOCAL_PULL, wpeEnv } from './helpers.js';
import type { ServiceFixture } from './helpers.js';

const PROD = wpeEnv('env_prod', 'production', 'acmeprod', { url: 'https://acme.example' });
const STG = wpeEnv('env_stg', 'staging', 'acmestg');
const DEV = wpeEnv('env_dev', 'development');

async function setup(speed = 0, running: string[] = []): Promise<ServiceFixture & { events: ServiceEvent[] }> {
  const t = await createTestService({ speed, running, sites: (fx) => [siteInput(fx, 'acme', [PROD, STG, DEV]), siteInput(fx, 'beta')] });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  return { ...t, events };
}

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;

const logLines = (t: ServiceFixture, jobId: string) =>
  t.service.hub.events(jobId).filter((e): e is Extract<JobEvent, { type: 'log' }> => e.type === 'log');

describe('sites and settings', () => {
  it('lists, updates environments and announces changes', async () => {
    const t = await setup();
    expect((await t.service.sites.list()).map((s) => s.slug)).toEqual(['acme', 'beta']);
    const updated = await t.service.sites.update('site_acme', {
      updateEnvironments: [{ id: 'env_dev', patch: { host: { type: 'wpengine', install: 'acmedev' } } }],
      addEnvironments: [{ name: 'qa', host: { type: 'ssh', host: 'qa.example.com', user: 'deploy', root: '/srv/www' } }],
      removeEnvironments: ['env_stg'],
    });
    expect(updated.environments.map((e) => e.name).sort()).toEqual(['development', 'production', 'qa']);
    expect(updated.environments.find((e) => e.id === 'env_dev')!.host).toEqual({ type: 'wpengine', install: 'acmedev' });
    expect(t.events.some((e) => e.type === 'sites-changed')).toBe(true);
    // Persisted in the registry file, not just in memory.
    expect((await t.registry.getSite('acme'))!.environments).toHaveLength(3);
  });

  it('persists settings in the data dir', async () => {
    const t = await setup();
    expect(await t.service.settings.get()).toEqual({
      theme: 'system',
      editor: 'auto',
      defaultPerformanceMode: 'none',
      terminal: 'warp',
      claudeCommand: 'claude --dangerously-skip-permissions',
      openAtLogin: false,
      sitesRoot: '~/LocalSites/_wordpress',
      sshIdentity: {},
      checkForUpdates: true,
      favoriteSites: [],
      dismissedWpeSuggestions: [],
      showSiteIcons: true,
      siteBrowser: 'system',
      notifyBackgroundJobs: true,
      wpAdminAutoLogin: true,
      lastSeenVersion: null,
    });
    await t.service.settings.update({ theme: 'dark' });
    const file = JSON.parse(await readFile(path.join(t.fx.dataDir, 'desktop-settings.json'), 'utf8')) as { theme: string };
    expect(file.theme).toBe('dark');
    expect(t.events).toContainEqual({ type: 'settings-changed', settings: expect.objectContaining({ theme: 'dark' }) as unknown });
  });

  it('never stores the WP Engine password (Keychain path keeps only its reference)', async () => {
    const t = await setup();
    const status = await t.service.wpengine.saveKeychain({ user: 'api-user', password: 'p4ss-never-written' });
    expect(status).toEqual({ configured: true, source: 'keychain', user: 'api-user' });
    const files = [path.join(t.fx.dataDir, 'desktop-settings.json'), path.join(t.fx.dataDir, 'sites.json'), path.join(t.fx.dataDir, 'wpengine-api.json')];
    for (const f of files) {
      const text = await readFile(f, 'utf8').catch(() => '');
      expect(text).not.toContain('p4ss-never-written');
    }
  });
});

describe('Local import (synthetic Local install)', () => {
  it('plans and applies only the selected sites', async () => {
    const t = await createTestService();
    const plan = await t.service.import.planLocal();
    expect(plan.items.map((i) => i.action)).toEqual(['create', 'create']);
    const result = await t.service.import.applyLocal([t.fx.local.acme]);
    expect(result.created.map((s) => s.slug)).toEqual(['acme']);
    const sites = await t.service.sites.list();
    expect(sites.map((s) => s.slug)).toEqual(['acme']);
    expect(sites[0]!.environments).toEqual([expect.objectContaining({ name: 'production', protected: true, host: expect.not.objectContaining({ install: expect.anything() }) as unknown })]);
    // Re-planning sees it as already imported.
    const again = await t.service.import.planLocal();
    expect(again.items.find((i) => i.localSiteId === t.fx.local.acme)!.action).toBe('skip');
  });

  it('rejects ids that are not in the plan', async () => {
    const t = await createTestService();
    await t.service.import.planLocal();
    await expect(t.service.import.applyLocal(['zzzZZZ999'])).rejects.toMatchObject({ code: 'IMPORT_UNKNOWN_SITE' });
  });

  it('includes Local connect history for imported sites', async () => {
    const t = await createTestService();
    await t.service.import.planLocal();
    const [site] = (await t.service.import.applyLocal([t.fx.local.acme])).created;
    const history = await t.service.sync.history(site!.id);
    expect(history).toEqual([expect.objectContaining({ source: 'local', direction: 'pull', envName: 'production', at: new Date(T_LOCAL_PULL).toISOString() })]);
  });
});

describe('demo runtime', () => {
  it('starts and stops sites through jobs and publishes status changes', async () => {
    const t = await setup();
    expect((await t.service.runtime.statusAll()).site_acme).toMatchObject({ state: 'stopped' });
    const start = await t.service.runtime.start('site_acme');
    expect(start.kind).toBe('runtime.start');
    const finished = await done(t, start.id);
    expect(finished.status).toBe('succeeded');
    expect(finished.result).toMatchObject({ state: 'running', url: 'https://acme.ddev.site:8443' });
    expect(t.events).toContainEqual({ type: 'runtime-status', siteId: 'site_acme', status: expect.objectContaining({ state: 'running' }) as unknown });
    expect(logLines(t, start.id).some((l) => l.message.includes('Successfully started acme'))).toBe(true);
    expect(t.events.map((e) => e.type)).toEqual(expect.arrayContaining(['job-added', 'job-events', 'job-updated']));

    const stop = await t.service.runtime.stop('site_acme');
    expect((await done(t, stop.id)).status).toBe('succeeded');
    expect((await t.service.runtime.statusAll()).site_acme).toMatchObject({ state: 'stopped' });
  });

  it('reports a healthy demo toolchain', async () => {
    const t = await setup();
    const health = await t.service.runtime.health();
    expect(health.ok).toBe(true);
  });

  it('cancels a running job', async () => {
    const t = await setup(1); // real-time delays so the job is still running
    const start = await t.service.runtime.start('site_acme');
    await new Promise((r) => setTimeout(r, 30));
    expect(await t.service.jobs.cancel(start.id)).toBe(true);
    const snap = await done(t, start.id);
    expect(snap.status).toBe('cancelled');
    expect((await t.service.jobs.list()).find((j) => j.id === start.id)!.status).toBe('cancelled');
  });

  it('replays jobs and events for a late subscriber', async () => {
    const t = await setup();
    const job = await t.service.runtime.start('site_beta');
    await done(t, job.id);
    const replay = await t.service.jobs.subscribe();
    expect(replay.jobs.map((j) => j.id)).toContain(job.id);
    expect(replay.events.filter((e) => e.jobId === job.id).length).toBeGreaterThan(5);
    const since = await t.service.jobs.events(job.id, 3);
    expect(since.every((e) => e.seq > 3)).toBe(true);
  });
});

describe('demo sync', () => {
  const pull = { siteId: 'site_acme', envId: 'env_stg', direction: 'pull' as const, files: { paths: ['wp-content'] }, db: { mode: 'full' as const } };

  it('refuses a preview while the local site is stopped, like the real engine, and builds it once started', async () => {
    const t = await setup(); // nothing running
    await expect(t.service.sync.plan(pull)).rejects.toMatchObject({ code: 'SYNC_LOCAL_UNAVAILABLE', message: expect.stringContaining('is it running?') as unknown });
    await expect(t.service.sync.plan({ ...pull, direction: 'push' })).rejects.toMatchObject({ code: 'SYNC_LOCAL_UNAVAILABLE' });
    // The failed preview job carries the code too (the sheet reads it from the rejection).
    const failed = (await t.service.jobs.list()).filter((j) => j.kind === 'sync.plan');
    expect(failed.map((j) => [j.status, j.error?.code])).toEqual([
      ['failed', 'SYNC_LOCAL_UNAVAILABLE'],
      ['failed', 'SYNC_LOCAL_UNAVAILABLE'],
    ]);

    const start = await t.service.runtime.start('site_acme');
    expect((await done(t, start.id)).status).toBe('succeeded');
    const plan = await t.service.sync.plan(pull);
    expect(plan).toMatchObject({ direction: 'pull', site: { id: 'site_acme' }, blockers: [] });
    expect(plan.db!.tables.length).toBeGreaterThan(5);
  });

  it('builds deterministic previews', async () => {
    const t = await setup(0, ['site_acme']);
    const a = await t.service.sync.plan(pull);
    const b = await t.service.sync.plan(pull);
    expect(a.id).not.toBe(b.id);
    expect(a.files!.entries).toEqual(b.files!.entries);
    expect(a.files!.entries.length).toBeGreaterThan(0);
    expect(a.files!.entries.every((c) => c.path.startsWith('wp-content/'))).toBe(true);
    expect(a.db!.tables.length).toBeGreaterThan(5);
    expect(a.requiresConfirmation).toBe(false);
    expect(a.confirmationPhrase).toBeUndefined();
    expect(a.env).toMatchObject({ id: 'env_stg', name: 'staging', protected: false, label: 'acmestg@acmestg.ssh.wpengine.net' });
  });

  it("speaks core's SyncPlan: version, filters from core's rules, exact counts, search-replace pairs", async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan(pull);
    expect(plan.version).toBe(1);
    expect(plan.direction).toBe('pull');
    expect(plan.source).toEqual({ side: 'remote', url: 'https://acmestg.wpenginepowered.com' });
    expect(plan.destination).toEqual({ side: 'local', url: 'https://acme.ddev.site:8443' });
    const f = plan.files!;
    expect(f.paths).toEqual(['wp-content']);
    expect(f.filters.some((r) => r.type === 'exclude' && r.source === 'default' && r.pattern.includes('wp-config.php'))).toBe(true);
    expect(f.filters.at(-1)).toEqual({ type: 'exclude', pattern: '*', source: '--files' });
    const count = (a: string) => f.entries.filter((e) => e.action === a).length;
    expect(f.counts).toMatchObject({ add: count('add'), update: count('update'), delete: count('delete') });
    expect(f.bytes).toBe(f.entries.filter((e) => e.action !== 'delete').reduce((n, e) => n + e.bytes, 0));
    expect(f.truncated).toBe(false);
    expect(plan.db!.includedBytes).toBe(plan.db!.totalBytes);
    // Built by core's buildSearchReplacePairs (scheme-less form covers http and https).
    expect(plan.db!.searchReplace).toContainEqual({ from: '//acmestg.wpenginepowered.com', to: '//acme.ddev.site:8443', boundary: 'host' });
    expect(plan.blockers).toEqual([]);
  });

  it('table mode includes only the picked tables', async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan({ ...pull, db: { mode: 'tables', include: ['wp_options', 'wp_posts'] } });
    expect(plan.db!.tables.filter((x) => x.included).map((x) => x.name)).toEqual(['wp_options', 'wp_posts']);
    expect(plan.db!.exportTables).toEqual(['wp_options', 'wp_posts']);
  });

  it('only lists deletions when the delete option is on', async () => {
    const t = await setup(0, ['site_acme']);
    const { db: _db, ...filesOnly } = pull;
    const keep = await t.service.sync.plan(filesOnly);
    const del = await t.service.sync.plan({ ...filesOnly, files: { paths: ['wp-content'], delete: true } });
    expect(keep.files!.entries.some((c) => c.action === 'delete')).toBe(false);
    expect(del.files!.entries.some((c) => c.action === 'delete')).toBe(true);
    expect(del.warnings.some((w) => /will be DELETED on the local site/.test(w))).toBe(true);
  });

  it('refuses environments without a WP Engine install', async () => {
    const t = await setup(0, ['site_acme']);
    await expect(t.service.sync.plan({ ...pull, envId: 'env_dev' })).rejects.toMatchObject({ code: 'ENV_NEEDS_INSTALL' });
    await expect(t.service.sync.plan({ ...pull, envId: 'env_nope' })).rejects.toMatchObject({ code: 'ENV_NOT_FOUND' });
  });

  it('executes a pull once, streams output and records history', async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan(pull);
    const job = await t.service.sync.execute(plan.id);
    expect(job.kind).toBe('sync.pull');
    expect(job.title).toBe('Pull staging → Local · Acme');
    const snap = await done(t, job.id);
    expect(snap.status).toBe('succeeded');
    // Demo backend: the result says so, unmistakably (shown in the Activity success summary).
    expect(snap.result).toMatchObject({ planId: plan.id, siteId: 'site_acme', envId: 'env_stg', direction: 'pull', verification: { ok: true }, demo: true });
    expect((snap.result as { backups: Array<{ kind: string }> }).backups[0]!.kind).toBe('local-db-snapshot');
    const lines = logLines(t, job.id).map((l) => l.message);
    expect(lines.some((m) => m.includes('acmestg@acmestg.ssh.wpengine.net'))).toBe(true);
    expect(lines.some((m) => m.startsWith('>f'))).toBe(true);
    // Single use.
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
    await new Promise((r) => setTimeout(r, 0));
    const history = await t.service.sync.history('site_acme');
    expect(history[0]).toMatchObject({ source: 'navette', direction: 'pull', envName: 'staging', status: 'succeeded', jobId: job.id });
    expect(t.events).toContainEqual({ type: 'history-changed', siteId: 'site_acme' });
  });

  it('stores the remote home on an environment without a URL, like core (T56), and refreshes the sites', async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan(pull);
    const snap = await done(t, (await t.service.sync.execute(plan.id)).id);
    expect(snap.result).toMatchObject({ storedEnvUrl: 'https://acmestg.wpenginepowered.com' });
    await new Promise((r) => setTimeout(r, 0));
    expect(t.events).toContainEqual({ type: 'sites-changed' });
    const stored = (await t.registry.getSite('acme'))!.environments.find((e) => e.id === 'env_stg')!;
    expect(stored).toMatchObject({ url: 'https://acmestg.wpenginepowered.com', urlSource: 'sync' });

    // A second sync stores nothing (the URL is set now), and a patch without `url` keeps its source.
    const again = await done(t, (await t.service.sync.execute((await t.service.sync.plan(pull)).id)).id);
    expect(again.result).not.toHaveProperty('storedEnvUrl');
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { protected: false } }] });
    expect((await t.registry.getSite('acme'))!.environments.find((e) => e.id === 'env_stg')!.urlSource).toBe('sync');
    // A URL the user sends is theirs: the source goes.
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { url: 'https://staging.acme.example' } }] });
    const typed = (await t.registry.getSite('acme'))!.environments.find((e) => e.id === 'env_stg')!;
    expect(typed.url).toBe('https://staging.acme.example');
    expect(typed.urlSource).toBeUndefined();
  });

  it('never overwrites a URL the environment has (no store, no refresh)', async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan({ ...pull, envId: 'env_prod' });
    const snap = await done(t, (await t.service.sync.execute(plan.id)).id);
    expect(snap.status).toBe('succeeded');
    expect(snap.result).not.toHaveProperty('storedEnvUrl');
    await new Promise((r) => setTimeout(r, 0));
    expect(t.events).not.toContainEqual({ type: 'sites-changed' });
    expect((await t.registry.getSite('acme'))!.environments.find((e) => e.id === 'env_prod')).toMatchObject({ url: 'https://acme.example' });
  });

  it('requires the typed confirmation to push to a protected environment', async () => {
    const t = await setup(0, ['site_acme']);
    const plan: SyncPlan = await t.service.sync.plan({ ...pull, envId: 'env_prod', direction: 'push' });
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.confirmationPhrase).toBe('acmeprod');
    expect(plan.warnings).toContain('The production database will be REPLACED (a backup is downloaded first)');
    expect(plan.db!.searchReplace).toContainEqual({ from: '//acme.ddev.site:8443', to: '//acme.example', boundary: 'host' });
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    await expect(t.service.sync.execute(plan.id, { confirmation: 'ACMEPROD' })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const job = await t.service.sync.execute(plan.id, { confirmation: 'acmeprod' });
    expect(job.title).toBe('Push Local → production · Acme');
    expect((await done(t, job.id)).status).toBe('succeeded');
  });

  it('re-checks protection at execute time', async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan({ ...pull, direction: 'push' }); // staging: not protected
    expect(plan.requiresConfirmation).toBe(false);
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { protected: true } }] });
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
  });

  it('expires previews', async () => {
    const t = await setup(0, ['site_acme']);
    const plan = await t.service.sync.plan(pull);
    t.clock.now += 16 * 60_000;
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
  });

  it('lists tables for the table picker', async () => {
    const t = await setup(0, ['site_acme']);
    const tables = await t.service.sync.tables({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull' });
    expect(tables.map((x) => x.name)).toContain('wp_options');
  });
});
