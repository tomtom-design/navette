import { describe, expect, it } from 'vitest';
import { exec, Job, JobEventSchema, JobManager, JobSnapshotSchema } from '../src/index.js';
import type { JobEvent } from '../src/index.js';

const collect = (job: Job<unknown>): JobEvent[] => {
  const events: JobEvent[] = [];
  job.subscribe((e) => events.push(e), { replay: true });
  return events;
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe('Job', () => {
  it('emits a serializable, ordered lifecycle with steps, logs and progress', async () => {
    const job = new Job<{ ok: boolean }>({ kind: 'test', title: 'Test job', meta: { siteId: 's1' } });
    const events = collect(job);
    const snap = await job.run(async (ctx) => {
      ctx.info('starting');
      await ctx.step('outer', async () => {
        ctx.progress(1, 2, { unit: 'files' });
        await ctx.step('inner', () => ctx.warn('inside inner'));
        ctx.debug('back in outer');
      });
      return { ok: true };
    });

    expect(snap).toMatchObject({ status: 'succeeded', result: { ok: true }, kind: 'test', title: 'Test job', meta: { siteId: 's1' } });
    expect(snap.progress).toEqual({ current: 1, total: 2, unit: 'files' });
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.map((e) => e.type)).toEqual([
      'status', 'status', 'log', 'step-start', 'progress', 'step-start', 'log', 'step-end', 'log', 'step-end', 'status',
    ]);
    const [outerStart, innerStart] = events.filter((e) => e.type === 'step-start');
    expect(innerStart).toMatchObject({ title: 'inner', parentStepId: outerStart!.stepId });
    expect(events.find((e) => e.type === 'log' && e.message === 'inside inner')).toMatchObject({ stepId: innerStart!.stepId, level: 'warn' });
    expect(events.find((e) => e.type === 'log' && e.message === 'back in outer')).toMatchObject({ stepId: outerStart!.stepId });
    expect(events.find((e) => e.type === 'log' && e.message === 'starting')).not.toHaveProperty('stepId');

    // Every event and the snapshot survive JSON and validate against the IPC schemas.
    for (const e of JSON.parse(JSON.stringify(events)) as unknown[]) JobEventSchema.parse(e);
    JobSnapshotSchema.parse(JSON.parse(JSON.stringify(job)));
    expect(await job.done).toEqual(snap);
  });

  it('uses a given step id (unique per job), step<n> otherwise', async () => {
    const job = new Job({ kind: 'test' });
    const events = collect(job);
    await job.run(async (ctx) => {
      await ctx.step('Clone', () => ctx.info('in clone'), { id: 'clone' });
      await ctx.step('Plain', () => undefined);
      await ctx.step('Clone again', () => undefined, { id: 'clone' });
    });
    const starts = events.flatMap((e) => (e.type === 'step-start' ? [e.stepId] : []));
    expect(starts).toEqual(['clone', 'step2', 'clone-3']);
    expect(events.find((e) => e.type === 'log' && e.message === 'in clone')).toMatchObject({ stepId: 'clone' });
    expect(events.filter((e) => e.type === 'step-end').map((e) => (e.type === 'step-end' ? e.stepId : ''))).toEqual(['clone', 'step2', 'clone-3']);
  });

  it('marks failures with a serialized error and failed steps', async () => {
    const job = new Job({ kind: 'test' });
    const events = collect(job);
    const snap = await job.run(async (ctx) => {
      await ctx.step('boom', () => {
        throw Object.assign(new Error('kaput'), { code: 'E_TEST' });
      });
    });
    expect(snap.status).toBe('failed');
    expect(snap.error).toMatchObject({ name: 'Error', message: 'kaput', code: 'E_TEST' });
    expect(events.find((e) => e.type === 'step-end')).toMatchObject({ status: 'failed', error: { message: 'kaput' } });
  });

  it('cancels a running job through its AbortSignal (including child processes)', async () => {
    const job = new Job({ kind: 'test' });
    const events = collect(job);
    const ready = deferred();
    const run = job.run(async (ctx) => {
      await ctx.step('long process', () =>
        exec(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], {
          signal: ctx.signal,
          log: ctx,
          onLine: () => ready.resolve(),
        }),
      );
    });
    await ready.promise;
    job.cancel('user pressed stop');
    const snap = await run;
    expect(snap.status).toBe('cancelled');
    expect(events.find((e) => e.type === 'step-end')).toMatchObject({ status: 'cancelled' });
    expect(events.some((e) => e.type === 'log' && e.stream === 'stdout' && e.message === 'up')).toBe(true);
  });

  it('cancels a queued job immediately and refuses to run it', async () => {
    const job = new Job({ kind: 'test' });
    job.cancel();
    expect(job.status).toBe('cancelled');
    let ran = false;
    const snap = await job.run(() => {
      ran = true;
      return Promise.resolve();
    });
    expect(ran).toBe(false);
    expect(snap.status).toBe('cancelled');
  });

  it('redacts job secrets from logs, progress and errors', async () => {
    const job = new Job({ kind: 'test', secrets: ['tok-123'] });
    const events = collect(job);
    const snap = await job.run((ctx) => {
      ctx.addSecret('pw-456');
      ctx.info('token tok-123 and pw-456');
      ctx.progress(1, undefined, { message: 'using pw-456' });
      throw new Error('failed with tok-123');
    });
    const text = JSON.stringify(events);
    expect(text).not.toMatch(/tok-123|pw-456/);
    expect(snap.error?.message).toBe('failed with ***');
  });

  it('isolates faulty subscribers and supports replay from a seq', async () => {
    const job = new Job({ kind: 'test' });
    job.subscribe(() => {
      throw new Error('bad listener');
    });
    const snap = await job.run(async (ctx) => {
      ctx.info('a');
      ctx.info('b');
      return Promise.resolve();
    });
    expect(snap.status).toBe('succeeded');
    const late: JobEvent[] = [];
    job.subscribe((e) => late.push(e), { replay: true, sinceSeq: 3 });
    expect(late.map((e) => e.seq)).toEqual([4, 5]);
  });

  it('bounds the replay buffer but keeps status events', async () => {
    const job = new Job({ kind: 'test', maxHistory: 5 });
    await job.run(async (ctx) => {
      for (let i = 0; i < 20; i++) ctx.info(`line ${i}`);
      return Promise.resolve();
    });
    const events = job.getEvents();
    expect(events).toHaveLength(5);
    expect(events.filter((e) => e.type === 'status').map((e) => e.type === 'status' && e.status)).toEqual([
      'queued',
      'running',
      'succeeded',
    ]);
  });
});

describe('JobManager', () => {
  it('limits concurrency and serializes jobs sharing an exclusive key', async () => {
    const mgr = new JobManager({ maxConcurrent: 2 });
    const all: JobEvent[] = [];
    mgr.subscribe((e) => all.push(e));
    let running = 0;
    let maxRunning = 0;
    const order: string[] = [];
    const task = (name: string) => async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end ${name}`);
      running--;
      return name;
    };
    const a = mgr.enqueue('sync', task('a'), { exclusiveKey: 'site-1' });
    const b = mgr.enqueue('sync', task('b'), { exclusiveKey: 'site-1' });
    const c = mgr.enqueue('sync', task('c'));
    const d = mgr.enqueue('sync', task('d'));
    expect(b.status).toBe('queued');
    const snaps = await Promise.all([a.done, b.done, c.done, d.done]);
    expect(snaps.map((s) => s.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(maxRunning).toBe(2);
    expect(order.indexOf('start b')).toBeGreaterThan(order.indexOf('end a'));
    expect(mgr.list()).toHaveLength(4);
    // the manager forwards every job's events, including the initial 'queued'
    expect(all.filter((e) => e.type === 'status' && e.status === 'queued')).toHaveLength(4);
  });

  it('cancels queued and running jobs by id', async () => {
    const mgr = new JobManager({ maxConcurrent: 1 });
    const gate = deferred();
    const first = mgr.enqueue('x', async (ctx) => {
      await new Promise<void>((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error));
        void gate.promise.then(resolve);
      });
    });
    const second = mgr.enqueue('x', () => Promise.resolve('never'));
    expect(mgr.cancel(second.id)).toBe(true);
    expect(second.status).toBe('cancelled');
    expect(mgr.cancel(first.id)).toBe(true);
    expect((await first.done).status).toBe('cancelled');
    expect(mgr.cancel('missing')).toBe(false);
  });
});
