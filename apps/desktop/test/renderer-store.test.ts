import { beforeEach, describe, expect, it } from 'vitest';
import type { JobEvent, JobSnapshot, RuntimeSiteStatus, Site } from '../src/shared/types.js';
import { RETAINED_FINISHED_JOBS } from '../src/shared/site-jobs.js';
import {
  activeJobForSite,
  addJobEvents,
  foregroundJobCount,
  getState,
  keepIfEqual,
  patchStatuses,
  replaceStatuses,
  sameToggle,
  setState,
  siteRowState,
  siteRowToggle,
  upsertJob,
} from '../src/renderer/src/lib/store.js';
import type { Snapshot, State } from '../src/renderer/src/lib/store.js';

let ids = 0;
/** Job ids unique across tests (the store forgets evicted ids for good). */
const uid = (name: string) => `${name}-${++ids}`;

function job(id: string, siteId: string | undefined, kind: string, patch: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    id,
    kind,
    title: `${kind} ${siteId ?? ''}`.trim(),
    status: 'running',
    createdAt: 1_000,
    startedAt: 1_000,
    lastSeq: 2,
    meta: siteId ? { siteId, action: 'pull' } : { action: 'plan' },
    ...patch,
  };
}

const site = (id: string) => ({ id, name: id, environments: [] }) as unknown as Site;
const running: RuntimeSiteStatus = { state: 'running', url: 'https://a.ddev.site:8443' };

let seq = 100;
const log = (jobId: string, message = 'Container ddev-a-web  Started'): JobEvent => ({ type: 'log', jobId, seq: ++seq, ts: seq, level: 'info', stream: 'stdout', message });
const progress = (jobId: string, current: number): JobEvent => ({ type: 'progress', jobId, seq: ++seq, ts: seq, current, total: 100, unit: 'files' });
const status = (jobId: string, s: JobSnapshot['status']): JobEvent => ({ type: 'status', jobId, seq: ++seq, ts: seq, status: s });

/**
 * What a component re-renders on: useStore hands React the snapshot keepIfEqual keeps, so a new
 * snapshot is a render. Counts them for each selector as the store changes.
 */
function watch(selectors: Record<string, [(s: State) => unknown, ((a: never, b: never) => boolean)?]>) {
  const last: Record<string, Snapshot<unknown>> = {};
  const renders: Record<string, number> = {};
  for (const [name, [select]] of Object.entries(selectors)) {
    last[name] = { value: select(getState()) };
    renders[name] = 0;
  }
  return {
    renders,
    /** After each store change. */
    observe() {
      for (const [name, [select, isEqual]] of Object.entries(selectors)) {
        const next = keepIfEqual(last[name], select(getState()), isEqual as ((a: unknown, b: unknown) => boolean) | undefined);
        if (next !== last[name]) renders[name]!++;
        last[name] = next;
      }
    },
  };
}

beforeEach(() => {
  setState({ sites: ['a', 'b', 'c'].map(site), statuses: { a: running, b: { state: 'stopped' }, c: { state: 'stopped' } }, setup: {}, jobs: {}, jobEvents: {} });
});

describe('renderer store: a log burst re-renders the log, nothing else (T68)', () => {
  it('100 log batches keep the job map, every job, other logs and every row/site selection as they were', () => {
    const sync = uid('sync');
    const start = uid('start');
    upsertJob(job(sync, 'a', 'sync.pull'));
    upsertJob(job(start, 'b', 'runtime.start'));
    addJobEvents([log(start, 'Starting b...')]);
    const jobsBefore = getState().jobs;
    const startLog = getState().jobEvents[start];

    const rows = Object.fromEntries(
      ['a', 'b', 'c'].flatMap((id) => [
        [`row ${id} dot`, [(s: State) => siteRowState(s, id)]],
        [`row ${id} syncing`, [(s: State) => !!activeJobForSite(s, id, 'sync.')]],
        [`row ${id} button`, [(s: State) => siteRowToggle(s, id), sameToggle]],
      ]),
    ) as Record<string, [(s: State) => unknown, ((a: never, b: never) => boolean)?]>;
    const w = watch({
      ...rows,
      'sidebar badge': [foregroundJobCount],
      'sidebar statuses': [(s) => s.statuses],
      'site view runtime job': [(s) => activeJobForSite(s, 'a', 'runtime.')],
      'site view sync job': [(s) => activeJobForSite(s, 'a', 'sync.')],
      'site view any job': [(s) => activeJobForSite(s, 'a')],
      'activity list': [(s) => s.jobs],
      'other job log': [(s) => s.jobEvents[start]],
      'sync log': [(s) => s.jobEvents[sync]],
    });

    for (let batch = 0; batch < 100; batch++) {
      addJobEvents(Array.from({ length: 25 }, (_, i) => log(sync, `file ${batch}-${i}`)));
      w.observe();
    }

    expect(getState().jobs).toBe(jobsBefore);
    expect(getState().jobEvents[start]).toBe(startLog);
    expect(getState().jobEvents[sync]).toHaveLength(2_500);
    const { 'sync log': syncLog, ...others } = w.renders;
    expect(syncLog).toBe(100);
    expect(others).toEqual(Object.fromEntries(Object.keys(others).map((k) => [k, 0])));
  });

  it('progress re-renders what shows it (the job), never the sidebar rows', () => {
    const sync = uid('sync');
    upsertJob(job(sync, 'a', 'sync.pull'));
    const w = watch({
      'row a dot': [(s) => siteRowState(s, 'a')],
      'row a syncing': [(s) => !!activeJobForSite(s, 'a', 'sync.')],
      'row a button': [(s) => siteRowToggle(s, 'a'), sameToggle],
      'sidebar badge': [foregroundJobCount],
      'site view sync job': [(s) => activeJobForSite(s, 'a', 'sync.')],
    });
    for (let batch = 1; batch <= 100; batch++) {
      addJobEvents([log(sync), progress(sync, batch), log(sync)]);
      w.observe();
    }
    expect(getState().jobs[sync]!.progress).toMatchObject({ current: 100, total: 100 });
    expect(w.renders).toEqual({ 'row a dot': 0, 'row a syncing': 0, 'row a button': 0, 'sidebar badge': 0, 'site view sync job': 100 });
  });

  it('a status change re-renders the rows it changes, once', () => {
    const start = uid('start');
    upsertJob(job(start, 'c', 'runtime.start'));
    const w = watch({
      'row c dot': [(s) => siteRowState(s, 'c')],
      'row c button': [(s) => siteRowToggle(s, 'c'), sameToggle],
      'row a dot': [(s) => siteRowState(s, 'a')],
      'row a button': [(s) => siteRowToggle(s, 'a'), sameToggle],
      'sidebar badge': [foregroundJobCount],
    });
    expect(siteRowState(getState(), 'c')).toBe('busy');
    addJobEvents([log(start), status(start, 'succeeded')]);
    w.observe();
    setState((s) => ({ statuses: patchStatuses(s.statuses, { c: running }) }));
    w.observe();
    expect(siteRowState(getState(), 'c')).toBe('running');
    expect(w.renders).toEqual({ 'row c dot': 2, 'row c button': 2, 'row a dot': 0, 'row a button': 0, 'sidebar badge': 1 });
  });

  it('keeps replayed events in order without duplicates', () => {
    const id = uid('job');
    const [e1, e2, e3] = [log(id, 'one'), log(id, 'two'), log(id, 'three')];
    addJobEvents([e1, e3]);
    addJobEvents([e2, e1, e3]);
    expect(getState().jobEvents[id]!.map((e) => (e.type === 'log' ? e.message : e.type))).toEqual(['one', 'two', 'three']);
  });
});

describe('renderer store: finished jobs evicted like main (T68)', () => {
  it(`keeps ${RETAINED_FINISHED_JOBS} finished jobs, drops the ones that ended first with their logs, never an active one`, () => {
    const active = uid('active');
    upsertJob(job(active, 'a', 'sync.pull', { createdAt: 0 }));
    const finished = Array.from({ length: RETAINED_FINISHED_JOBS + 5 }, (_, i) => uid(`done${i}`));
    for (const [i, id] of finished.entries()) {
      addJobEvents([log(id, `line of ${i}`)]);
      upsertJob(job(id, 'b', 'sync.pull', { status: 'succeeded', createdAt: 2_000 + i, endedAt: 3_000 + i, lastSeq: 10 }));
    }
    const s = getState();
    expect(Object.keys(s.jobs)).toHaveLength(RETAINED_FINISHED_JOBS + 1);
    expect(s.jobs[active]).toBeDefined();
    for (const id of finished.slice(0, 5)) {
      expect(s.jobs[id]).toBeUndefined();
      expect(s.jobEvents[id]).toBeUndefined();
    }
    for (const id of finished.slice(5)) expect(s.jobEvents[id]).toHaveLength(1);

    // A late event or snapshot of an evicted job does not bring it (or its log) back.
    addJobEvents([log(finished[0]!, 'late')]);
    upsertJob(job(finished[0]!, 'b', 'sync.pull', { status: 'succeeded', lastSeq: 99 }));
    expect(getState().jobs[finished[0]!]).toBeUndefined();
    expect(getState().jobEvents[finished[0]!]).toBeUndefined();
  });

  it('a long job that just ended stays even when it was created first (its sheet and waitForJob still see it)', () => {
    const long = uid('long');
    upsertJob(job(long, 'a', 'site.create', { createdAt: 1 }));
    for (let i = 0; i < RETAINED_FINISHED_JOBS; i++) upsertJob(job(uid('quick'), 'b', 'sync.plan', { status: 'succeeded', createdAt: 10 + i, endedAt: 20 + i, lastSeq: 5 }));
    addJobEvents([status(long, 'succeeded')]);
    const s = getState();
    expect(s.jobs[long]?.status).toBe('succeeded');
    expect(Object.values(s.jobs).filter((j) => j.status !== 'running' && j.status !== 'queued')).toHaveLength(RETAINED_FINISHED_JOBS);
  });
});

describe('renderer store: runtime states keep their objects when an answer repeats them (T68)', () => {
  it('patchStatuses and replaceStatuses return the same map when nothing changed', () => {
    const prev = getState().statuses;
    expect(patchStatuses(prev, { a: { ...running } })).toBe(prev);
    expect(replaceStatuses(prev, { a: { url: running.url, state: 'running' }, b: { state: 'stopped' }, c: { state: 'stopped' } })).toBe(prev);

    const patched = patchStatuses(prev, { b: running });
    expect(patched).not.toBe(prev);
    expect(patched.a).toBe(prev.a);
    expect(patched.b).toEqual(running);

    const replaced = replaceStatuses(prev, { a: { ...running }, b: { state: 'stopped' } });
    expect(replaced).toEqual({ a: running, b: { state: 'stopped' } });
    expect(replaced.a).toBe(prev.a);
  });
});
