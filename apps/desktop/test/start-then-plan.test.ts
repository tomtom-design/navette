import { NavetteError } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { localReadiness, StartThenPlan, stoppablePlan } from '../src/renderer/src/lib/start-then-plan.js';
import type { FlowJob, StartThenPlanDeps, StartThenPlanState } from '../src/renderer/src/lib/start-then-plan.js';
import type { JobSnapshot, RuntimeState } from '../src/shared/types.js';
import { upsertJob, waitForJob } from '../src/renderer/src/lib/store.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const PLAN = { id: 'plan_1' };
type Plan = typeof PLAN;
const unavailable = () => new NavetteError('SYNC_LOCAL_UNAVAILABLE', "Cannot reach the local site's WordPress (is it running?): exit 1");

/** Fake runtime + job events: the test decides when the start job ends and what planning does. */
function harness(initial: RuntimeState | undefined, opts: { activeStartJob?: string } = {}) {
  const site = { state: initial };
  const calls: string[] = [];
  let job = deferred<FlowJob>();
  let waitSignal: AbortSignal | undefined;
  const deps: StartThenPlanDeps = {
    runtimeState: () => site.state,
    start: () => {
      calls.push('start');
      return Promise.resolve({ id: 'job_start', status: 'queued' });
    },
    waitForJob: (id, signal) => {
      calls.push(`wait:${id}`);
      waitSignal = signal;
      const current = (job = deferred<FlowJob>());
      signal.addEventListener('abort', () => current.reject(signal.reason));
      return current.promise;
    },
    ...(opts.activeStartJob ? { activeStartJob: () => opts.activeStartJob } : {}),
  };
  const seen: Array<StartThenPlanState<Plan>> = [];
  const flow = new StartThenPlan<Plan>(deps, (s) => seen.push(s));
  /** Planning that fails while the site is not running (like core), succeeds once it runs. */
  const plan = () => {
    calls.push('plan');
    return site.state === 'running' ? Promise.resolve(PLAN) : Promise.reject(unavailable());
  };
  /** The start job ends: the runtime-status event lands first, then the job's final status. */
  const finishStart = (status: 'succeeded' | 'failed' | 'cancelled', error?: { message: string; code?: string }) => {
    if (status === 'succeeded') site.state = 'running';
    job.resolve({ id: 'job_start', status, ...(error ? { error } : {}) });
  };
  return { flow, deps, site, calls, seen, plan, finishStart, phases: () => seen.map((s) => s.phase), signal: () => waitSignal };
}

describe('localReadiness', () => {
  it('maps runtime states to what a preview can expect', () => {
    expect(localReadiness('running')).toBe('ready');
    expect(localReadiness('unhealthy')).toBe('ready');
    expect(localReadiness(undefined)).toBe('ready'); // not loaded yet: the engine decides
    expect(localReadiness('stopped')).toBe('needs-start');
    expect(localReadiness('paused')).toBe('needs-start');
    expect(localReadiness('unknown')).toBe('needs-start');
    expect(localReadiness('missing')).toBe('cannot-start');
  });

  it('uses the setup state, not DDEV’s missing, to decide "not set up"', () => {
    // A Local site not copied yet cannot start, whatever DDEV says.
    expect(localReadiness('stopped', 'not-set-up')).toBe('cannot-start');
    expect(localReadiness(undefined, 'not-set-up')).toBe('cannot-start');
    expect(localReadiness('missing', 'foreign-ddev')).toBe('cannot-start');
    // Set up, unknown to DDEV yet: the first start registers it.
    expect(localReadiness('missing', 'set-up')).toBe('needs-start');
    expect(localReadiness('running', 'set-up')).toBe('ready');
    expect(localReadiness('stopped', 'set-up')).toBe('needs-start');
  });

  it('a not-set-up site gets no start offer even when the preview says the site is unreachable', async () => {
    const flow = new StartThenPlan<{ id: string }>({
      runtimeState: () => 'stopped',
      setupState: () => 'not-set-up',
      start: () => Promise.reject(new Error('must not start')),
      waitForJob: () => Promise.reject(new Error('must not wait')),
    });
    const state = await flow.preview(() => Promise.reject(new NavetteError('SYNC_LOCAL_UNAVAILABLE', 'unreachable')));
    expect(state).toMatchObject({ phase: 'error', stage: 'plan' });
  });
});

describe('StartThenPlan', () => {
  it('stopped site: asks first, then start → wait for the job → plan', async () => {
    const h = harness('stopped');
    expect(await h.flow.preview(h.plan)).toEqual({ phase: 'needs-start', cause: 'stopped' });
    expect(h.calls).toEqual([]); // never starts nor plans on its own

    const run = h.flow.startAndPlan(h.plan);
    await tick();
    expect(h.flow.current).toEqual({ phase: 'starting', jobId: 'job_start' });
    expect(h.calls).toEqual(['start', 'wait:job_start']);

    h.finishStart('succeeded');
    expect(await run).toEqual({ phase: 'ready', plan: PLAN });
    expect(h.calls).toEqual(['start', 'wait:job_start', 'plan']);
    expect(h.phases()).toEqual(['needs-start', 'starting', 'starting', 'planning', 'ready']);
    expect(h.seen[3]).toEqual({ phase: 'planning', afterStart: true });
  });

  it('running site: plans straight away', async () => {
    const h = harness('running');
    expect(await h.flow.preview(h.plan)).toEqual({ phase: 'ready', plan: PLAN });
    expect(h.calls).toEqual(['plan']);
    expect(h.phases()).toEqual(['planning', 'ready']);
  });

  it('start job fails: error state with the job error (not swallowed), then Retry starts again', async () => {
    const h = harness('stopped');
    const run = h.flow.startAndPlan(h.plan);
    await tick();
    h.finishStart('failed', { code: 'DOCKER_NOT_RUNNING', message: 'Docker Desktop is not running' });
    expect(await run).toEqual({
      phase: 'error',
      stage: 'start',
      error: { code: 'DOCKER_NOT_RUNNING', message: 'Docker Desktop is not running' },
      jobId: 'job_start',
    });
    expect(h.calls).toEqual(['start', 'wait:job_start']); // no plan after a failed start

    // Retry (the error state's button): a new start that succeeds this time.
    const again = h.flow.startAndPlan(h.plan);
    await tick();
    expect(h.flow.current).toEqual({ phase: 'starting', jobId: 'job_start' });
    h.finishStart('succeeded');
    expect(await again).toEqual({ phase: 'ready', plan: PLAN });
    expect(h.calls).toEqual(['start', 'wait:job_start', 'start', 'wait:job_start', 'plan']);
  });

  it('start request rejected (IPC error) or job cancelled: error state at the start stage', async () => {
    const h = harness('stopped');
    h.deps.start = () => Promise.reject(new NavetteError('SITE_NOT_FOUND', 'No site "x"'));
    expect(await h.flow.startAndPlan(h.plan)).toEqual({ phase: 'error', stage: 'start', error: { code: 'SITE_NOT_FOUND', message: 'No site "x"' } });

    const c = harness('stopped');
    const run = c.flow.startAndPlan(c.plan);
    await tick();
    c.finishStart('cancelled');
    expect(await run).toMatchObject({ phase: 'error', stage: 'start', error: { message: 'The start was cancelled.' } });
  });

  it('plan rejects with SYNC_LOCAL_UNAVAILABLE on a stale "running" status: needs-start, then start and retry', async () => {
    const h = harness('running');
    h.site.state = 'running';
    let reachable = false;
    const plan = () => {
      h.calls.push('plan');
      return reachable ? Promise.resolve(PLAN) : Promise.reject(unavailable());
    };
    expect(await h.flow.preview(plan)).toEqual({
      phase: 'needs-start',
      cause: 'unreachable',
      detail: "Cannot reach the local site's WordPress (is it running?): exit 1",
    });
    const run = h.flow.startAndPlan(plan);
    await tick();
    reachable = true;
    h.finishStart('succeeded');
    expect(await run).toEqual({ phase: 'ready', plan: PLAN });
    expect(h.calls).toEqual(['plan', 'start', 'wait:job_start', 'plan']);
  });

  it('SYNC_LOCAL_UNAVAILABLE right after a start is an error, not another start offer (no loop)', async () => {
    const h = harness('stopped');
    const plan = () => Promise.reject(unavailable());
    const run = h.flow.startAndPlan(plan);
    await tick();
    h.finishStart('succeeded');
    expect(await run).toMatchObject({ phase: 'error', stage: 'plan', error: { code: 'SYNC_LOCAL_UNAVAILABLE' } });
  });

  it('a site that cannot be started (not set up) gets the error only, never a start offer', async () => {
    const h = harness('missing');
    expect(await h.flow.preview(h.plan)).toMatchObject({ phase: 'error', stage: 'plan', error: { code: 'SYNC_LOCAL_UNAVAILABLE' } });
    expect(h.calls).toEqual(['plan']);
    expect(h.phases()).not.toContain('needs-start');
  });

  it('other plan errors keep their code and message', async () => {
    const h = harness('running');
    const plan = () => Promise.reject(new NavetteError('SSH_CONNECT_FAILED', 'Permission denied (publickey)'));
    expect(await h.flow.preview(plan)).toEqual({ phase: 'error', stage: 'plan', error: { code: 'SSH_CONNECT_FAILED', message: 'Permission denied (publickey)' } });
  });

  it('joins a start already in progress instead of starting again', async () => {
    const h = harness('stopped', { activeStartJob: 'job_toolbar' });
    const run = h.flow.startAndPlan(h.plan);
    await tick();
    expect(h.flow.current).toEqual({ phase: 'starting', jobId: 'job_toolbar' });
    h.finishStart('succeeded');
    expect(await run).toEqual({ phase: 'ready', plan: PLAN });
    expect(h.calls).toEqual(['wait:job_toolbar', 'plan']);
  });

  it('reset / cancel while starting: stops waiting and drops late results', async () => {
    const h = harness('stopped');
    const run = h.flow.startAndPlan(h.plan);
    await tick();
    h.flow.reset();
    expect(h.signal()?.aborted).toBe(true);
    expect(h.flow.current).toEqual({ phase: 'idle' });
    await run;
    h.finishStart('succeeded');
    await tick();
    expect(h.flow.current).toEqual({ phase: 'idle' });
    expect(h.calls).not.toContain('plan');

    const c = harness('running');
    const slow = deferred<Plan>();
    const pending = c.flow.preview(() => slow.promise);
    c.flow.cancel();
    slow.resolve(PLAN);
    await pending;
    expect(c.phases()).toEqual(['planning']); // the late plan never lands
  });
});

/**
 * T125: the sheet's preview is a job in main. Closing the sheet (cancel), Back or a direction change (reset) and a new
 * preview stop it there through `sync.cancelPlan(previewId)`, once, only while it is being built.
 */
describe('stoppablePlan: a preview being built is stopped in main', () => {
  function stopHarness(site: RuntimeState = 'running') {
    const h = harness(site);
    const requests: string[] = [];
    const stops: string[] = [];
    const answers: Array<Deferred<Plan>> = [];
    let n = 0;
    const build = stoppablePlan<Plan>(
      (previewId) => {
        requests.push(previewId);
        const d = deferred<Plan>();
        answers.push(d);
        return d.promise;
      },
      (previewId) => {
        stops.push(previewId);
        return Promise.resolve(true);
      },
      () => `preview_${++n}`,
    );
    return { ...h, build, requests, stops, answers };
  }

  it('closing the sheet while the preview is built stops it in main, once; its late answer never lands', async () => {
    const h = stopHarness();
    const pending = h.flow.preview(h.build);
    expect(h.flow.current).toEqual({ phase: 'planning', afterStart: false });
    expect(h.requests).toEqual(['preview_1']);
    h.flow.cancel(); // the sheet unmounts (X, Cancel)
    expect(h.stops).toEqual(['preview_1']);
    h.flow.cancel();
    h.flow.reset();
    expect(h.stops).toEqual(['preview_1']); // once
    h.answers[0]!.resolve(PLAN);
    await pending;
    expect(h.phases()).toEqual(['planning', 'idle']);
  });

  it('Back (or another direction) while the preview is built stops it too', async () => {
    const h = stopHarness();
    const pending = h.flow.preview(h.build);
    h.flow.reset();
    expect(h.stops).toEqual(['preview_1']);
    expect(h.flow.current).toEqual({ phase: 'idle' });
    h.answers[0]!.reject(new NavetteError('CANCELLED', 'Cancelled by user'));
    await pending;
    expect(h.flow.current).toEqual({ phase: 'idle' }); // the cancelled job's error is not shown either
  });

  it('a preview already shown is not stopped in main (the sheet discards the plan it shows)', async () => {
    const h = stopHarness();
    const pending = h.flow.preview(h.build);
    h.answers[0]!.resolve(PLAN);
    expect(await pending).toEqual({ phase: 'ready', plan: PLAN });
    h.flow.reset();
    h.flow.cancel();
    expect(h.stops).toEqual([]);
  });

  it('a new preview stops the one still being built, and only that one; each gets its own id', async () => {
    const h = stopHarness();
    const first = h.flow.preview(h.build);
    const second = h.flow.preview(h.build);
    expect(h.requests).toEqual(['preview_1', 'preview_2']);
    expect(h.stops).toEqual(['preview_1']);
    h.answers[1]!.resolve(PLAN);
    h.answers[0]!.resolve({ id: 'plan_old' });
    expect(await second).toEqual({ phase: 'ready', plan: PLAN });
    await first;
    expect(h.flow.current).toEqual({ phase: 'ready', plan: PLAN });
    expect(h.stops).toEqual(['preview_1']);
  });

  it('closing while the site starts stops nothing in main (no preview asked yet; the start keeps going)', async () => {
    const h = stopHarness('stopped');
    const run = h.flow.startAndPlan(h.build);
    await tick();
    h.flow.cancel();
    await run;
    expect(h.requests).toEqual([]);
    expect(h.stops).toEqual([]);
  });

  it('closing after the start, while the preview is built, stops it', async () => {
    const h = stopHarness('stopped');
    const run = h.flow.startAndPlan(h.build);
    await tick();
    h.finishStart('succeeded');
    await tick();
    expect(h.flow.current).toEqual({ phase: 'planning', afterStart: true });
    h.flow.cancel();
    expect(h.stops).toEqual(['preview_1']);
    h.answers[0]!.reject(new NavetteError('CANCELLED', 'Cancelled by user'));
    await run;
  });

  it('T127: once the sheet closed, no preview starts (an out-of-date run’s automatic re-preview), no site start either', async () => {
    const h = stopHarness();
    h.flow.close(); // the sheet unmounts while sync.execute is answered PLAN_EXPIRED / SYNC_PLAN_STALE
    expect(await h.flow.preview(h.build)).toEqual({ phase: 'idle' });
    const stopped = stopHarness('stopped');
    stopped.flow.close();
    await stopped.flow.startAndPlan(stopped.build);
    expect([...h.requests, ...stopped.requests]).toEqual([]);
    expect(stopped.calls).toEqual([]);
    expect([...h.phases(), ...stopped.phases()]).toEqual([]);
    // Open again (React StrictMode runs the sheet's mount effect twice): previews build as before.
    h.flow.open();
    const pending = h.flow.preview(h.build);
    expect(h.requests).toEqual(['preview_1']);
    h.answers[0]!.resolve(PLAN);
    expect(await pending).toEqual({ phase: 'ready', plan: PLAN });
  });

  it('T127: a re-preview that started before the sheet closed is stopped in main by the close, once', async () => {
    const h = stopHarness();
    const pending = h.flow.preview(h.build);
    h.flow.close();
    h.flow.close();
    expect(h.stops).toEqual(['preview_1']);
    h.answers[0]!.reject(new NavetteError('CANCELLED', 'Cancelled by user'));
    await pending;
    expect(h.phases()).toEqual(['planning']);
  });

  it('a stop main refuses is swallowed (the sheet is gone; nothing to show)', async () => {
    const h = harness('running');
    const build = stoppablePlan<Plan>(
      () => new Promise<Plan>(() => undefined),
      () => Promise.reject(new Error('bridge gone')),
      () => 'preview_x',
    );
    void h.flow.preview(build);
    expect(() => h.flow.cancel()).not.toThrow();
    await tick(); // no unhandled rejection
  });
});

describe('waitForJob (renderer store)', () => {
  const snap = (id: string, status: JobSnapshot['status'], lastSeq: number): JobSnapshot => ({
    id,
    kind: 'runtime.start',
    title: 'Start Acme',
    status,
    createdAt: 1,
    lastSeq,
    meta: { siteId: 'site_acme' },
  });

  it('resolves from pushed job updates once the job is final', async () => {
    upsertJob(snap('job_w1', 'running', 1));
    let result: JobSnapshot | undefined;
    const waiting = waitForJob('job_w1').then((j) => (result = j));
    await tick();
    expect(result).toBeUndefined();
    upsertJob(snap('job_w1', 'failed', 5));
    await waiting;
    expect(result).toMatchObject({ id: 'job_w1', status: 'failed' });
    // Already final: immediate.
    expect(await waitForJob('job_w1')).toMatchObject({ status: 'failed' });
  });

  it('waits for a job the store does not know yet, and stops on abort', async () => {
    const ctl = new AbortController();
    const waiting = waitForJob('job_w2', ctl.signal);
    upsertJob(snap('job_w2', 'queued', 1));
    ctl.abort(new Error('closed'));
    await expect(waiting).rejects.toThrow('closed');
  });
});
