/*
 * T125: closing the Pull/Push sheet (X, Cancel, Back) while its preview is built stops it in main. `sync.cancelPlan`
 * cancels the plan job the sheet asked for under its own preview id (Activity lists it as cancelled, no notification),
 * the engine lets go of the connection, and a plan built meanwhile is dropped so it can never run. Nothing else can be
 * cancelled through it. The renderer's side (once, only while the preview is built) is in test/start-then-plan.test.ts;
 * the window in e2e/smoke.spec.ts; the real engine's session in test/real-sync.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { mayNotify } from '../src/main/job-notification.js';
import { DEMO_SYNC_SCENARIO_ENV, demoSyncScenario } from '../src/main/service/demo/sync.js';
import type { DemoSync } from '../src/main/service/demo/sync.js';
import { isListedInActivity } from '../src/shared/site-jobs.js';
import type { JobSnapshot } from '../src/shared/types.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';
import type { Fixture, ServiceFixture } from './helpers.js';

const acme = (fx: Fixture) => siteInput(fx, 'acme', [wpeEnv('env_prod', 'production', 'acmeprod'), wpeEnv('env_stg', 'staging', 'acmestg')]);
const pull = { siteId: 'site_acme', envId: 'env_stg', direction: 'pull' as const, files: { paths: ['wp-content'] }, db: { mode: 'full' as const } };
const tick = () => new Promise((r) => setTimeout(r, 0));

/** The demo engine with its discards recorded: a plan main drops is forgotten there too (a real engine's SSH session). */
async function service(opts: { slow?: boolean } = {}): Promise<ServiceFixture & { discarded: string[] }> {
  const discarded: string[] = [];
  const spy = (demo: DemoSync) => {
    const discard = demo.discard.bind(demo);
    demo.discard = (planId) => {
      discarded.push(planId);
      return discard(planId);
    };
    return demo;
  };
  const t = await createTestService({
    sites: (fx) => [acme(fx)],
    running: ['site_acme'],
    sync: spy,
    ...(opts.slow ? { syncEnv: { [DEMO_SYNC_SCENARIO_ENV]: 'slow-plan' } } : {}),
  });
  return { ...t, discarded };
}

/** The running preview job main queued for a request (main reads the site first). */
async function runningPreview(t: ServiceFixture, nth = 0): Promise<JobSnapshot> {
  for (let i = 0; i < 200; i++) {
    const jobs = t.service.hub.list().filter((j) => j.kind === 'sync.plan' && j.status === 'running');
    if (jobs[nth]) return jobs[nth];
    await tick();
  }
  throw new Error('no running preview job');
}

describe('closing the sheet while its preview is built (T125)', () => {
  it('NAVETTE_DEMO_SYNC=slow-plan: the demo preview waits until it is cancelled', () => {
    expect(demoSyncScenario({ [DEMO_SYNC_SCENARIO_ENV]: 'slow-plan' })).toBe('slow-plan');
  });

  it('cancels its plan job at once: cancelled in Activity, never notified, nothing left to stop', async () => {
    const t = await service({ slow: true });
    const pending = t.service.sync.plan(pull, { previewId: 'preview_a' });
    pending.catch(() => undefined);
    const job = await runningPreview(t);
    expect(job.meta).toMatchObject({ siteId: 'site_acme', envId: 'env_stg', action: 'plan' });

    expect(await t.service.sync.cancelPlan('preview_a')).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('cancelled');
    // The demo engine honours the job's signal: the 60 s wait ends with the cancel.
    expect(snap.endedAt! - snap.startedAt!).toBeLessThan(2_000);
    expect(isListedInActivity(snap)).toBe(true);
    expect(mayNotify(snap)).toBe(false);
    expect(t.discarded).toEqual([]);
    expect(await t.service.sync.cancelPlan('preview_a')).toBe(false);
  });

  it('before main queued the job: no job runs at all', async () => {
    const t = await service({ slow: true });
    const pending = t.service.sync.plan(pull, { previewId: 'preview_b' });
    pending.catch(() => undefined);
    expect(await t.service.sync.cancelPlan('preview_b')).toBe(true); // main is still reading the site
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(t.service.hub.list().filter((j) => j.kind === 'sync.plan')).toEqual([]);
  });

  it('a plan built by then is dropped: it can never run, and the engine forgets it', async () => {
    const t = await service();
    const plan = await t.service.sync.plan(pull, { previewId: 'preview_c' });
    expect(await t.service.sync.cancelPlan('preview_c')).toBe(true);
    expect(t.discarded).toEqual([plan.id]);
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' });
    expect(await t.service.sync.discard(plan.id)).toBe(false);
    expect(await t.service.sync.cancelPlan('preview_c')).toBe(false);
  });

  it('a plan already running is never stopped from the sheet (the pull is the user’s)', async () => {
    const t = await service();
    const plan = await t.service.sync.plan(pull, { previewId: 'preview_d' });
    const job = await t.service.sync.execute(plan.id);
    expect(await t.service.sync.cancelPlan('preview_d')).toBe(false);
    expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
    expect(t.discarded).toEqual([]);
  });

  it('only the sheet’s own preview: another preview, a job id or an unknown id cancels nothing', async () => {
    const t = await service({ slow: true });
    const a = t.service.sync.plan(pull, { previewId: 'preview_e' });
    const b = t.service.sync.plan({ ...pull, envId: 'env_prod' }, { previewId: 'preview_f' });
    a.catch(() => undefined);
    b.catch(() => undefined);
    await runningPreview(t, 1);
    const previews = t.service.hub.list().filter((j) => j.kind === 'sync.plan');
    const jobA = previews.find((j) => j.meta?.envId === 'env_stg');
    const jobB = previews.find((j) => j.meta?.envId === 'env_prod');
    expect(await t.service.sync.cancelPlan(jobB!.id)).toBe(false); // a job id is not a preview id
    expect(await t.service.sync.cancelPlan('preview_unknown')).toBe(false);
    expect(await t.service.sync.cancelPlan('preview_e')).toBe(true);
    await expect(a).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(t.service.hub.manager.get(jobA!.id)!.snapshot().status).toBe('cancelled');
    expect(t.service.hub.manager.get(jobB!.id)!.snapshot().status).toBe('running');
    expect(await t.service.sync.cancelPlan('preview_f')).toBe(true);
    await expect(b).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('a preview without an id (scripts, screenshots) works as before', async () => {
    const t = await service();
    const plan = await t.service.sync.plan(pull);
    const job = await t.service.sync.execute(plan.id);
    expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
  });

  it('IPC: sync.cancelPlan takes one preview id; sync.plan an optional { previewId }', async () => {
    const t = await service();
    expect(await dispatch(t.service, 'sync.cancelPlan', ['preview_zz'])).toEqual({ ok: true, value: false });
    for (const args of [[], ['../x'], ['a'.repeat(65)], [42], ['preview_zz', 'more']]) {
      expect(await dispatch(t.service, 'sync.cancelPlan', args)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    for (const opts of [{ previewId: 'bad id' }, { previewId: 'p1', jobId: 'job_1' }, 'p1']) {
      expect(await dispatch(t.service, 'sync.plan', [pull, opts])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(await dispatch(t.service, 'sync.plan', [pull, { previewId: 'preview_ipc' }])).toMatchObject({ ok: true, value: { direction: 'pull' } });
    expect(await dispatch(t.service, 'sync.cancelPlan', ['preview_ipc'])).toEqual({ ok: true, value: true });
  });
});

describe('Activity lists a preview stopped from its sheet (T125)', () => {
  const job = (kind: string, status: JobSnapshot['status']) => ({ kind, status });
  it('cancelled previews and failed background jobs; every foreground job', () => {
    expect(isListedInActivity(job('sync.plan', 'cancelled'))).toBe(true);
    expect(isListedInActivity(job('sync.plan', 'failed'))).toBe(true);
    expect(isListedInActivity(job('sync.plan', 'succeeded'))).toBe(false);
    expect(isListedInActivity(job('sync.plan', 'running'))).toBe(false);
    expect(isListedInActivity(job('sync.tables', 'cancelled'))).toBe(false);
    expect(isListedInActivity(job('ftp.test', 'failed'))).toBe(true);
    expect(isListedInActivity(job('sync.pull', 'cancelled'))).toBe(true);
    expect(isListedInActivity(job('runtime.start', 'running'))).toBe(true);
  });
});
