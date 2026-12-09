import type { RuntimeHealth, RuntimeSiteStatus } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { RefreshThrottle, RUNTIME_ANSWER_TTL_MS, RUNTIME_REFRESH_INTERVAL_MS, SharedFetch } from '../src/main/service/runtime-refresh.js';
import { JobHub } from '../src/main/service/jobs.js';
import { Emitter } from '../src/main/service/emitter.js';
import { RETAINED_FINISHED_JOBS } from '../src/shared/site-jobs.js';
import { pruneFinishedJobs } from '../src/renderer/src/lib/store.js';
import type { JobSnapshot, ServiceEvent } from '../src/shared/types.js';
import { createTestService, siteInput } from './helpers.js';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('SharedFetch (one statusAll / health request for the menu-bar item and the window)', () => {
  it('concurrent callers share the request in flight', async () => {
    const clock = { now: 0 };
    const pending = deferred<string>();
    const fetch = vi.fn(() => pending.promise);
    const shared = new SharedFetch({ fetch, clock: () => clock.now });
    const a = shared.get();
    const b = shared.get();
    expect(a).toBe(b);
    pending.resolve('answer');
    expect(await Promise.all([a, b, shared.get()])).toEqual(['answer', 'answer', 'answer']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reuses an answer for ~2 s after it arrived, then asks again', async () => {
    const clock = { now: 1_000 };
    let n = 0;
    const fetch = vi.fn(() => Promise.resolve(++n));
    const shared = new SharedFetch({ fetch, clock: () => clock.now });
    expect(await shared.get()).toBe(1);
    clock.now += RUNTIME_ANSWER_TTL_MS - 1;
    expect(await shared.get()).toBe(1);
    clock.now += 1;
    expect(await shared.get()).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(RUNTIME_ANSWER_TTL_MS).toBe(2_000);
  });

  it('invalidate() forgets the answer: the next caller asks again', async () => {
    let n = 0;
    const shared = new SharedFetch({ fetch: () => Promise.resolve(++n), clock: () => 0 });
    expect(await shared.get()).toBe(1);
    expect(await shared.get()).toBe(1);
    shared.invalidate();
    expect(await shared.get()).toBe(2);
  });

  it('invalidated mid-flight: every waiter gets a newer answer, and only that one is published', async () => {
    const answers = [deferred<string>(), deferred<string>()];
    let call = 0;
    const onFresh = vi.fn();
    const shared = new SharedFetch({ fetch: () => answers[call++]!.promise, clock: () => 0, onFresh });
    const early = shared.get();
    shared.invalidate(); // e.g. a start job set the site's state meanwhile
    const late = shared.get();
    answers[0]!.resolve('before the change');
    await settle();
    expect(call).toBe(2);
    answers[1]!.resolve('after the change');
    expect(await Promise.all([early, late])).toEqual(['after the change', 'after the change']);
    expect(onFresh.mock.calls).toEqual([['after the change']]);
  });

  it('a failed request is not kept: the next caller asks again', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('docker gone')).mockResolvedValueOnce('ok');
    const shared = new SharedFetch<string>({ fetch, clock: () => 0 });
    await expect(shared.get()).rejects.toThrow('docker gone');
    expect(await shared.get()).toBe('ok');
  });

  it('amend() patches the kept answer in place: same age, no new request, nothing published (T79)', async () => {
    const clock = { now: 0 };
    const onFresh = vi.fn();
    const fetch = vi.fn(() => Promise.resolve({ acme: 'stopped', beta: 'stopped' }));
    const shared = new SharedFetch<Record<string, string>>({ fetch, clock: () => clock.now, onFresh });
    await shared.get();
    clock.now += 1_500;
    shared.amend((v) => ({ ...v, acme: 'running' }));
    expect(await shared.get()).toEqual({ acme: 'running', beta: 'stopped' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onFresh).toHaveBeenCalledTimes(1); // the first answer only
    // Its age did not change: it expires when the original answer would have.
    clock.now += RUNTIME_ANSWER_TTL_MS - 1_500;
    await shared.get();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('amend() during a request: its older answer takes the patch (callers, kept answer, published value)', async () => {
    const pending = deferred<Record<string, string>>();
    const onFresh = vi.fn();
    const fetch = vi.fn(() => pending.promise);
    const shared = new SharedFetch<Record<string, string>>({ fetch, clock: () => 0, onFresh });
    const waiting = shared.get();
    shared.amend((v) => ({ ...v, acme: 'running' })); // pushed while `ddev list` runs
    pending.resolve({ acme: 'stopped', beta: 'stopped' }); // read before the push
    expect(await waiting).toEqual({ acme: 'running', beta: 'stopped' });
    expect(onFresh.mock.calls).toEqual([[{ acme: 'running', beta: 'stopped' }]]);
    expect(await shared.get()).toEqual({ acme: 'running', beta: 'stopped' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('amend() before an invalidation mid-flight: the newer request started after the patch is not patched', async () => {
    const answers = [deferred<string>(), deferred<string>()];
    let call = 0;
    const shared = new SharedFetch<string>({ fetch: () => answers[call++]!.promise, clock: () => 0 });
    const waiting = shared.get();
    shared.amend((v) => `${v} + patch`);
    shared.invalidate();
    answers[0]!.resolve('old');
    await settle();
    expect(call).toBe(2);
    answers[1]!.resolve('new');
    expect(await waiting).toBe('new');
    // A patch after the request ended changes nothing but the kept answer.
    shared.amend((v) => `${v} + later`);
    expect(await shared.get()).toBe('new + later');
  });
});

describe('RefreshThrottle (focus / menu-bar open)', () => {
  it('lets a refresh through at most every 30 s, launch counting as one', () => {
    const clock = { now: 500 };
    const throttle = new RefreshThrottle(() => clock.now);
    expect(RUNTIME_REFRESH_INTERVAL_MS).toBe(30_000);
    expect(throttle.take()).toBe(false); // just launched
    clock.now += 29_999;
    expect(throttle.take()).toBe(false);
    clock.now += 1;
    expect(throttle.take()).toBe(true);
    expect(throttle.take()).toBe(false);
    clock.now += 10_000;
    throttle.mark(); // a start/stop ended: refreshed anyway
    clock.now += 25_000;
    expect(throttle.take()).toBe(false);
    clock.now += 5_000;
    expect(throttle.take()).toBe(true);
  });
});

const HEALTHY: RuntimeHealth = { ok: true, dockerRunning: true, providerInstalled: true, providerVersion: 'v1.25.6 (demo)', routerPorts: { http: 8080, https: 8443 }, problems: [] };
const DOCKER_DOWN: RuntimeHealth = { ok: false, dockerRunning: false, providerInstalled: true, problems: [{ message: 'Docker is not running', fix: 'Start Docker Desktop' }] };

async function refreshService(opts: { running?: string[] } = {}) {
  const clock = { now: 10_000 };
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')],
    runtimeClock: () => clock.now,
    ...(opts.running ? { running: opts.running } : {}),
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const statusAll = vi.spyOn(t.runtime, 'statusAll');
  const health = vi.spyOn(t.runtime, 'health');
  const stateEvents = () => events.filter((e): e is Extract<ServiceEvent, { type: 'runtime-statuses' }> => e.type === 'runtime-statuses');
  const healthEvents = () => events.filter((e): e is Extract<ServiceEvent, { type: 'runtime-health' }> => e.type === 'runtime-health');
  /** States as the backend reports them from now on (a `ddev stop` in a terminal, Docker quit…). */
  const backendStates = async (patch: Record<string, RuntimeSiteStatus>) => {
    const current = await t.runtime.statusAll();
    statusAll.mockClear();
    statusAll.mockResolvedValue(new Map([...current, ...Object.entries(patch)]));
  };
  const jobDone = (id: string) => t.service.hub.manager.get(id)!.done;
  /** Waits for the answers in flight by joining them (no new backend request while they are fresh). */
  const answers = () => Promise.all([t.service.runtime.statusAll(), t.service.runtime.health()]);
  return { ...t, clock, events, statusAll, health, stateEvents, healthEvents, backendStates, jobDone, answers };
}

describe('runtime states in main: one shared statusAll for the menu-bar item and the window', () => {
  it('the menu-bar item and the window asking at once (launch, sites-changed) make one backend request', async () => {
    const t = await refreshService();
    const [tray, win] = await Promise.all([t.service.runtime.statusAll(), t.service.runtime.statusAll()]);
    expect(t.statusAll).toHaveBeenCalledTimes(1);
    expect(tray).toEqual(win);
    expect(tray).not.toBe(win); // each caller gets its own copy (the menu-bar item updates its own)
    // A moment later (the window loaded after the menu-bar item): still the same answer.
    t.clock.now += 1_500;
    await t.service.runtime.statusAll();
    expect(t.statusAll).toHaveBeenCalledTimes(1);
    t.clock.now += 600;
    await t.service.runtime.statusAll();
    expect(t.statusAll).toHaveBeenCalledTimes(2);
  });

  it('sites-changed drops the shared answer', async () => {
    const t = await refreshService();
    await t.service.runtime.statusAll();
    await t.service.sites.update('site_acme', { addEnvironments: [{ name: 'qa', host: { type: 'ssh', host: 'qa.example.com', user: 'deploy', root: '/srv/www' } }] });
    expect(t.events.some((e) => e.type === 'sites-changed')).toBe(true);
    await t.service.runtime.statusAll();
    expect(t.statusAll).toHaveBeenCalledTimes(2);
  });

  it('a start, then a stop: the answer is dropped and states and health are asked again once each job ends', async () => {
    const t = await refreshService();
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('stopped');
    await t.service.runtime.health();
    t.statusAll.mockClear();
    t.health.mockClear();

    const start = await t.service.runtime.start('site_acme');
    await t.jobDone(start.id);
    await vi.waitFor(() => expect(t.health).toHaveBeenCalledTimes(1));
    expect(t.statusAll).toHaveBeenCalledTimes(1);
    // Within the 2 s window, but the start changed the state: never the old answer.
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('running');
    expect(t.statusAll).toHaveBeenCalledTimes(1);

    const stop = await t.service.runtime.stop('site_acme');
    await t.jobDone(stop.id);
    await vi.waitFor(() => expect(t.health).toHaveBeenCalledTimes(2));
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('stopped');
    expect(t.statusAll).toHaveBeenCalledTimes(2);
    // The job itself published the site's state: the refresh after it found nothing else changed.
    expect(t.stateEvents().filter((e) => 'site_beta' in e.statuses)).toHaveLength(1); // the first answer only
  });

  it('a failed start refreshes too', async () => {
    const t = await refreshService();
    await t.service.runtime.statusAll();
    t.statusAll.mockClear();
    vi.spyOn(t.runtime, 'start').mockRejectedValueOnce(new Error('port 8443 is taken'));
    const start = await t.service.runtime.start('site_acme');
    expect((await t.jobDone(start.id)).status).toBe('failed');
    await vi.waitFor(() => expect(t.statusAll).toHaveBeenCalledTimes(1));
  });
});

describe('runtime states and health refreshed on window focus / menu-bar open (throttled in main)', () => {
  it('asks again at most every 30 s, launch counting as a refresh', async () => {
    const t = await refreshService();
    t.clock.now += 10_000;
    expect(t.service.runtimeStates.refresh('focus')).toBe(false);
    expect(t.service.runtimeStates.refresh('tray')).toBe(false);
    await settle();
    expect(t.statusAll).not.toHaveBeenCalled();
    expect(t.health).not.toHaveBeenCalled();

    t.clock.now += 20_000;
    expect(t.service.runtimeStates.refresh('focus')).toBe(true);
    await vi.waitFor(() => expect(t.health).toHaveBeenCalledTimes(1));
    expect(t.statusAll).toHaveBeenCalledTimes(1);
    await t.answers(); // they arrive before the clock moves on

    t.clock.now += 29_000;
    expect(t.service.runtimeStates.refresh('tray')).toBe(false);
    t.clock.now += 1_000;
    expect(t.service.runtimeStates.refresh('tray')).toBe(true);
    await vi.waitFor(() => expect(t.health).toHaveBeenCalledTimes(2));
    expect(t.statusAll).toHaveBeenCalledTimes(2);
    await t.answers();
    expect(t.statusAll).toHaveBeenCalledTimes(2);
  });

  it('a site stopped in a terminal: the next focus publishes only that change (runtime-statuses)', async () => {
    const t = await refreshService({ running: ['site_acme', 'site_beta'] });
    const first = await t.service.runtime.statusAll();
    expect(first.site_acme?.state).toBe('running');
    const before = t.stateEvents().length;

    await t.backendStates({ site_acme: { state: 'stopped' } });
    t.clock.now += RUNTIME_REFRESH_INTERVAL_MS;
    expect(t.service.runtimeStates.refresh('focus')).toBe(true);
    await vi.waitFor(() => expect(t.stateEvents()).toHaveLength(before + 1));
    expect(t.stateEvents().at(-1)!.statuses).toEqual({ site_acme: { state: 'stopped' } });

    // Nothing changed since: a later refresh publishes nothing.
    t.clock.now += RUNTIME_REFRESH_INTERVAL_MS;
    expect(t.service.runtimeStates.refresh('tray')).toBe(true);
    await vi.waitFor(() => expect(t.statusAll).toHaveBeenCalledTimes(2));
    await t.answers();
    expect(t.statusAll).toHaveBeenCalledTimes(2);
    expect(t.stateEvents()).toHaveLength(before + 1);
  });

  it('a list answer that knows less (no DB port) keeps the state a start published; a different state replaces it', async () => {
    const t = await refreshService();
    const start = await t.service.runtime.start('site_acme');
    await t.jobDone(start.id);
    await t.answers();
    const started = (await t.service.runtime.statusAll()).site_acme!;
    expect(started).toMatchObject({ state: 'running', dbHostPort: expect.any(Number) as unknown });
    const before = t.stateEvents().length;

    // `ddev list` has no DB port: nothing changed, nothing published, the port stays.
    await t.backendStates({ site_acme: { state: 'running', url: started.url!, raw: { status_desc: 'OK' } } });
    t.clock.now += RUNTIME_REFRESH_INTERVAL_MS;
    t.service.runtimeStates.refresh('focus');
    await vi.waitFor(() => expect(t.statusAll).toHaveBeenCalledTimes(1));
    expect((await t.service.runtime.statusAll()).site_acme).toEqual(started);
    expect(t.stateEvents()).toHaveLength(before);

    // Stopped in a terminal: replaced.
    await t.backendStates({ site_acme: { state: 'stopped' } });
    t.clock.now += RUNTIME_REFRESH_INTERVAL_MS;
    t.service.runtimeStates.refresh('focus');
    await vi.waitFor(() => expect(t.stateEvents()).toHaveLength(before + 1));
    expect(t.stateEvents().at(-1)!.statuses).toEqual({ site_acme: { state: 'stopped' } });
  });

  it('Docker started meanwhile: the next focus publishes the new health (runtime-health)', async () => {
    const t = await refreshService();
    t.health.mockResolvedValue(DOCKER_DOWN);
    expect((await t.service.runtime.health()).dockerRunning).toBe(false);
    expect(t.healthEvents().map((e) => e.health.dockerRunning)).toEqual([false]);

    t.health.mockResolvedValue(HEALTHY);
    t.clock.now += RUNTIME_REFRESH_INTERVAL_MS;
    t.service.runtimeStates.refresh('focus');
    await vi.waitFor(() => expect(t.healthEvents()).toHaveLength(2));
    expect(t.healthEvents().at(-1)!.health).toEqual(HEALTHY);

    // Same health again: no event.
    t.clock.now += RUNTIME_REFRESH_INTERVAL_MS;
    t.service.runtimeStates.refresh('focus');
    await vi.waitFor(() => expect(t.health).toHaveBeenCalledTimes(3));
    await t.answers();
    expect(t.healthEvents()).toHaveLength(2);
  });

  it('invalidate() (screenshot mode’s demo reset) drops both answers', async () => {
    const t = await refreshService();
    await Promise.all([t.service.runtime.statusAll(), t.service.runtime.health()]);
    t.service.runtimeStates.invalidate();
    await Promise.all([t.service.runtime.statusAll(), t.service.runtime.health()]);
    expect(t.statusAll).toHaveBeenCalledTimes(2);
    expect(t.health).toHaveBeenCalledTimes(2);
  });
});

describe('finished jobs kept: main and the renderer agree', () => {
  it('main keeps RETAINED_FINISHED_JOBS finished jobs, and the renderer store prunes to the same number', async () => {
    const hub = new JobHub(new Emitter<ServiceEvent>());
    const runs = Array.from({ length: RETAINED_FINISHED_JOBS + 5 }, (_, i) => hub.run({ kind: 'demo.noop', title: `Job ${i}`, meta: { action: 'plan' } }, () => Promise.resolve()));
    await Promise.all(runs.map((j) => j.done));
    await settle();
    expect(hub.list()).toHaveLength(RETAINED_FINISHED_JOBS);

    const jobs: Record<string, JobSnapshot> = {};
    for (const [i, j] of runs.entries()) jobs[j.id] = { ...j.snapshot(), endedAt: i };
    const pruned = pruneFinishedJobs({ jobs, jobEvents: {} });
    expect(Object.keys(pruned.jobs)).toHaveLength(RETAINED_FINISHED_JOBS);
    expect(Object.keys(pruned.jobs).sort()).toEqual(hub.list().map((j) => j.id).sort());
  });
});
