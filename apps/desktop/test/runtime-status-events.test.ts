/*
 * T79: statuses the runtime pushes after a call returned (core's RuntimeProvider.onStatus). The demo
 * runtime pushes them like DdevRuntime; the service makes them the site's state, publishes them, and
 * keeps the shared statusAll answer from bringing an older state back.
 */
import { JobManager, SiteRegistry } from '@navette/core';
import type { JobEvent, JobTask, RuntimeSiteStatus, RuntimeStatusEvent, Site } from '@navette/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { newSiteErrorHint } from '../src/shared/new-site.js';
import { setupErrorHint } from '../src/shared/adopt.js';
import { runtimeProblem, runtimeProblemHint } from '../src/shared/runtime-problem.js';
import { createFixture, createTestService, siteInput } from './helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// Demo runtime
// ---------------------------------------------------------------------------

async function demoRuntime(running: string[] = []) {
  const fx = await createFixture();
  const registry = new SiteRegistry({ dataDir: fx.dataDir });
  await registry.addSites([siteInput(fx, 'acme'), siteInput(fx, 'beta')]);
  const acme = (await registry.getSite('site_acme')) as Site;
  const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0, initiallyRunning: running });
  const pushed: RuntimeStatusEvent[] = [];
  const off = runtime.onStatus((e) => pushed.push(e));
  const jobs = new JobManager();
  const steps: string[] = [];
  const logs: string[] = [];
  jobs.subscribe((e: JobEvent) => {
    if (e.type === 'step-start') steps.push(e.title);
    if (e.type === 'log') logs.push(e.message);
  });
  const run = async <R>(task: JobTask<R>): Promise<R> => {
    const job = jobs.enqueue('test', task, { title: 'test' });
    expect((await job.done).status).toBe('succeeded');
    return job.result as R;
  };
  return { runtime, acme, pushed, off, run, steps, logs };
}

describe('demo runtime: statuses pushed like core’s DdevRuntime (onStatus)', () => {
  it('a start resolves with what it knows; the DB port and Mailpit URL follow as an event', async () => {
    const t = await demoRuntime();
    const started = await t.run((ctx) => t.runtime.start(t.acme, ctx));
    expect(started).toMatchObject({ state: 'running', url: t.acme.localUrl, phpVersion: '8.2' });
    expect(started.dbHostPort).toBeUndefined();
    expect(started.mailpitUrl).toBeUndefined();
    expect(t.pushed).toEqual([]); // not yet: about a second later (now at speed 0)
    // DDEV itself already has the details (`status()` is a `ddev describe`).
    const full = await t.runtime.status(t.acme);
    expect(full).toMatchObject({ state: 'running', dbHostPort: expect.any(Number) as unknown, mailpitUrl: expect.any(String) as unknown });
    await vi.waitFor(() => expect(t.pushed).toEqual([{ siteId: 'site_acme', status: full }]));
  });

  it('a start on a site that already runs returns at once (no containers started) and still pushes the full status', async () => {
    const t = await demoRuntime(['site_acme']);
    const started = await t.run((ctx) => t.runtime.start(t.acme, ctx));
    expect(started.state).toBe('running');
    expect(t.steps).toEqual([]);
    expect(t.logs).toEqual(['acme is already running']);
    await vi.waitFor(() => expect(t.pushed).toHaveLength(1));
    expect(t.pushed[0]!.status.dbHostPort).toEqual(expect.any(Number));
  });

  it('a stop pushes the stopped state before it resolves', async () => {
    const t = await demoRuntime(['site_acme']);
    await t.run(async (ctx) => {
      await t.runtime.stop(t.acme, ctx);
      expect(t.pushed).toEqual([{ siteId: 'site_acme', status: expect.objectContaining({ state: 'stopped' }) as unknown }]);
    });
  });

  it('a restart really restarts (applies config), pushes no stopped state in between, then the full status', async () => {
    const t = await demoRuntime(['site_acme']);
    const restarted = await t.run((ctx) => t.runtime.restart({ ...t.acme, runtime: { ...t.acme.runtime, php: '8.3' } }, ctx));
    expect(restarted).toMatchObject({ state: 'running', phpVersion: '8.3' });
    expect(t.steps).toContain('Stop containers');
    expect(t.steps).toContain('Start containers');
    await vi.waitFor(() => expect(t.pushed).toHaveLength(1));
    expect(t.pushed[0]!.status).toMatchObject({ state: 'running', phpVersion: '8.3', dbHostPort: expect.any(Number) as unknown });
  });

  it('a status older than a later stop is dropped; after unsubscribing nothing is pushed', async () => {
    const t = await demoRuntime();
    await t.run(async (ctx) => {
      await t.runtime.start(t.acme, ctx);
      await t.runtime.stop(t.acme, ctx); // before the start's status went out
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(t.pushed.map((e) => e.status.state)).toEqual(['stopped']);

    t.off();
    await t.run((ctx) => t.runtime.start(t.acme, ctx));
    await new Promise((r) => setTimeout(r, 5));
    expect(t.pushed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** The service over the demo runtime, with the listener it subscribed (to push statuses at a chosen time). */
async function statusService(opts: { running?: string[] } = {}) {
  const subscribed: { calls: number; listener?: (e: RuntimeStatusEvent) => void; off?: ReturnType<typeof vi.fn> } = { calls: 0 };
  const original = Object.getOwnPropertyDescriptor(DemoRuntime.prototype, 'onStatus')!.value as (this: DemoRuntime, l: (e: RuntimeStatusEvent) => void) => () => void;
  vi.spyOn(DemoRuntime.prototype, 'onStatus').mockImplementation(function (this: DemoRuntime, listener) {
    subscribed.calls++;
    subscribed.listener = listener;
    const off = vi.fn(original.call(this, listener));
    subscribed.off = off;
    return off;
  });
  const clock = { now: 10_000 };
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')],
    runtimeClock: () => clock.now,
    ...(opts.running ? { running: opts.running } : {}),
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const statusAll = vi.spyOn(t.runtime, 'statusAll');
  const status = vi.spyOn(t.runtime, 'status');
  const push = (siteId: string, s: RuntimeSiteStatus) => subscribed.listener!({ siteId, status: s });
  const siteEvents = (siteId: string) =>
    events.flatMap((e) => (e.type === 'runtime-status' && e.siteId === siteId ? [e.status] : e.type === 'runtime-statuses' && e.statuses[siteId] ? [e.statuses[siteId]] : []));
  const jobDone = (id: string) => t.service.hub.manager.get(id)!.done;
  return { ...t, clock, events, statusAll, status, push, siteEvents, subscribed, jobDone };
}

const RUNNING: RuntimeSiteStatus = {
  state: 'running',
  url: 'https://acme.ddev.site:8443',
  mailpitUrl: 'https://acme.ddev.site:8026',
  dbHostPort: 32555,
  phpVersion: '8.2',
  database: { type: 'mysql', version: '8.4' },
};

describe('service: statuses the runtime pushes (T79)', () => {
  it('subscribes once at creation', async () => {
    const t = await statusService();
    expect(t.subscribed.calls).toBe(1);
    expect(t.subscribed.listener).toBeTypeOf('function');
  });

  it('a pushed status becomes the site’s state: published to the window and the menu-bar item, and statusAll answers it without asking DDEV again', async () => {
    const t = await statusService();
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('stopped');
    expect(t.statusAll).toHaveBeenCalledTimes(1);

    t.push('site_acme', RUNNING);
    expect(t.events.at(-1)).toEqual({ type: 'runtime-status', siteId: 'site_acme', status: RUNNING });
    expect((await t.service.runtime.statusAll()).site_acme).toEqual(RUNNING);
    expect(t.statusAll).toHaveBeenCalledTimes(1);

    // The same status again: nothing new to publish.
    const before = t.events.length;
    t.push('site_acme', { ...RUNNING });
    expect(t.events).toHaveLength(before);
  });

  it('a statusAll answer read before the push never brings the older state back', async () => {
    const t = await statusService();
    const listed = deferred<Map<string, RuntimeSiteStatus>>();
    t.statusAll.mockReturnValueOnce(listed.promise);
    const asked = t.service.runtime.statusAll(); // `ddev list` under way…
    t.push('site_acme', RUNNING); // …when the start's details arrive
    listed.resolve(new Map<string, RuntimeSiteStatus>([['site_acme', { state: 'stopped' }], ['site_beta', { state: 'stopped' }]]));
    expect((await asked).site_acme).toEqual(RUNNING);
    expect(t.siteEvents('site_acme')).toEqual([RUNNING]);
    // Kept as the shared answer too, and no second `ddev list` was needed.
    expect((await t.service.runtime.statusAll()).site_acme).toEqual(RUNNING);
    expect(t.statusAll).toHaveBeenCalledTimes(1);
  });

  it('a Start: the job publishes what the start knows, then the DB port and Mailpit URL arrive (demo runtime, ~1 s later)', async () => {
    const t = await statusService();
    const start = await t.service.runtime.start('site_acme');
    expect((await t.jobDone(start.id)).status).toBe('succeeded');
    await vi.waitFor(() => expect(t.siteEvents('site_acme').some((s) => s.dbHostPort !== undefined && s.mailpitUrl !== undefined)).toBe(true));
    const first = t.events.find((e): e is Extract<ServiceEvent, { type: 'runtime-status' }> => e.type === 'runtime-status' && e.siteId === 'site_acme');
    expect(first!.status).toMatchObject({ state: 'running' });
    expect(first!.status.dbHostPort).toBeUndefined();
    expect((await t.service.runtime.statusAll()).site_acme).toMatchObject({ state: 'running', dbHostPort: expect.any(Number) as unknown });
  });

  it('a Stop uses the stopped state the runtime pushed: no status() call after it', async () => {
    const t = await statusService({ running: ['site_acme'] });
    await t.service.runtime.statusAll();
    t.status.mockClear();
    const stop = await t.service.runtime.stop('site_acme');
    const snap = await t.jobDone(stop.id);
    expect(snap).toMatchObject({ status: 'succeeded', result: { state: 'stopped' } });
    expect(t.status).not.toHaveBeenCalled();
    expect(t.siteEvents('site_acme').at(-1)).toMatchObject({ state: 'stopped' });
  });

  it('opening the database right after a start asks the runtime for the DB port the start did not have yet', async () => {
    const t = await statusService({ running: ['site_acme'] });
    t.shell.existing.add('/Applications/TablePlus.app');
    const { dbHostPort: _port, mailpitUrl: _mailpit, ...startedOnly } = RUNNING;
    t.push('site_acme', startedOnly);
    t.status.mockClear();
    await t.service.shell.open({ kind: 'dbClient', siteId: 'site_acme' });
    expect(t.status).toHaveBeenCalledTimes(1);
    const port = (await t.runtime.status((await t.registry.getSite('site_acme'))!)).dbHostPort;
    expect(t.shell.calls.at(-1)).toEqual(['openWithApp', '/Applications/TablePlus.app', `mysql://root:root@127.0.0.1:${port}/local`]);
    // The answer is kept: the window shows the port too.
    expect(t.siteEvents('site_acme').at(-1)).toMatchObject({ dbHostPort: port });
  });

  it('dispose() unsubscribes: a later start’s details are no longer pushed', async () => {
    const t = await statusService();
    await t.service.dispose();
    expect(t.subscribed.off).toHaveBeenCalledTimes(1);
    const start = await t.service.runtime.start('site_acme');
    await t.jobDone(start.id);
    await new Promise((r) => setTimeout(r, 5));
    const pushedDetails = t.events.filter((e) => e.type === 'runtime-status' && e.siteId === 'site_acme' && e.status.dbHostPort !== undefined);
    expect(pushedDetails).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Error text
// ---------------------------------------------------------------------------

describe('DOCKER_NOT_RUNNING in plain words (T79)', () => {
  it('has a title and a fix; other codes have none', () => {
    expect(runtimeProblem('DOCKER_NOT_RUNNING')).toEqual({
      title: 'Docker isn’t running',
      fix: 'Navette tried to start Docker Desktop. Open it, wait until it says it’s running, then try again.',
    });
    expect(runtimeProblem('ADOPT_START_FAILED')).toBeUndefined();
    expect(runtimeProblem(undefined)).toBeUndefined();
    expect(runtimeProblemHint('DOCKER_NOT_RUNNING')).toBe('Docker isn’t running. Navette tried to start Docker Desktop. Open it, wait until it says it’s running, then try again.');
  });

  it('setup and new-site sheets show it above the message', () => {
    const hint = runtimeProblemHint('DOCKER_NOT_RUNNING');
    expect(setupErrorHint('DOCKER_NOT_RUNNING')).toEqual({ hint });
    expect(newSiteErrorHint('DOCKER_NOT_RUNNING')).toEqual({ hint });
  });
});
