/*
 * The sheets' plan scheduling (Set Up in Navette, New Site, runtime edits), T46: typing a folder
 * name plans once the typing pauses, never per letter, and an answer to an older request never
 * replaces the latest one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlanner, PLAN_DEBOUNCE_MS } from '../src/renderer/src/lib/debounced-plan.js';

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

/** A planner over a fake IPC: every run is recorded with the answer the test settles. */
function harness() {
  const runs: Array<{ input: string; answer: Deferred<string> }> = [];
  const results: string[] = [];
  const errors: unknown[] = [];
  const planner = createPlanner<string, string>({
    run: (input) => {
      const answer = deferred<string>();
      runs.push({ input, answer });
      return answer.promise;
    },
    onResult: (v) => results.push(v),
    onError: (e) => errors.push(e),
  });
  return { planner, runs, results, errors };
}

/** Types `text` after `start`, one key every `gap` ms, requesting a plan per key like the sheets do. */
function type(planner: { request(input: string, delay?: number): void }, start: string, text: string, gap: number): string {
  let value = start;
  for (const ch of text) {
    value += ch;
    planner.request(value);
    vi.advanceTimersByTime(gap);
  }
  return value;
}

describe('createPlanner (T46)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces 400 ms', () => {
    expect(PLAN_DEBOUNCE_MS).toBe(400);
  });

  it('plans once after a quick burst of letters, with the last value', async () => {
    const { planner, runs, results } = harness();
    const value = type(planner, 'harbor-bakery', '-shop', 60);
    expect(value).toBe('harbor-bakery-shop');
    expect(runs).toHaveLength(0); // still typing (60 ms since the last key)

    vi.advanceTimersByTime(PLAN_DEBOUNCE_MS - 61);
    expect(runs).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(runs.map((r) => r.input)).toEqual(['harbor-bakery-shop']);

    runs[0]!.answer.resolve('plan:harbor-bakery-shop');
    await vi.runAllTimersAsync();
    expect(results).toEqual(['plan:harbor-bakery-shop']);
    vi.advanceTimersByTime(5_000);
    expect(runs).toHaveLength(1); // exactly one request for the whole edit
  });

  it('a key slower than the pause plans again, but never twice for one pause', () => {
    const { planner, runs } = harness();
    type(planner, 'site', 'ab', PLAN_DEBOUNCE_MS + 50);
    expect(runs.map((r) => r.input)).toEqual(['sitea', 'siteab']);
  });

  it('delay 0 plans on the next tick (the plan on open)', () => {
    const { planner, runs } = harness();
    planner.request('harbor-bakery', 0);
    expect(runs).toHaveLength(0);
    vi.advanceTimersByTime(0);
    expect(runs.map((r) => r.input)).toEqual(['harbor-bakery']);
  });

  it('ignores the answer to an older request, whichever lands first', async () => {
    const { planner, runs, results } = harness();
    planner.request('harbor', 0);
    vi.advanceTimersByTime(0);
    planner.request('harbor-b');
    vi.advanceTimersByTime(PLAN_DEBOUNCE_MS);
    planner.request('harbor-bakery');
    vi.advanceTimersByTime(PLAN_DEBOUNCE_MS);
    expect(runs.map((r) => r.input)).toEqual(['harbor', 'harbor-b', 'harbor-bakery']);

    runs[2]!.answer.resolve('plan:harbor-bakery');
    await vi.runAllTimersAsync();
    runs[0]!.answer.resolve('plan:harbor'); // slow, lands last
    runs[1]!.answer.reject(new Error('plan:harbor-b failed'));
    await vi.runAllTimersAsync();
    expect(results).toEqual(['plan:harbor-bakery']);
  });

  it('an answer still on its way is dropped as soon as the input changes again', async () => {
    const { planner, runs, results } = harness();
    planner.request('harbor', 0);
    vi.advanceTimersByTime(0);
    planner.request('harbor-'); // typing again before the first answer
    runs[0]!.answer.resolve('plan:harbor');
    await vi.runAllTimersAsync();
    expect(results).toEqual([]);
    expect(runs.map((r) => r.input)).toEqual(['harbor', 'harbor-']);
    runs[1]!.answer.resolve('plan:harbor-');
    await vi.runAllTimersAsync();
    expect(results).toEqual(['plan:harbor-']);
  });

  it('reports the latest request failure (a blocker is a result, an error goes to onError)', async () => {
    const { planner, runs, results, errors } = harness();
    planner.request('taken', 0);
    vi.advanceTimersByTime(0);
    runs[0]!.answer.resolve('plan:taken (blocked)');
    await vi.runAllTimersAsync();
    planner.request('boom');
    vi.advanceTimersByTime(PLAN_DEBOUNCE_MS);
    const err = new Error('plan failed');
    runs[1]!.answer.reject(err);
    await vi.runAllTimersAsync();
    expect(results).toEqual(['plan:taken (blocked)']);
    expect(errors).toEqual([err]);
  });

  it('a run that throws at once is reported as an error', async () => {
    const errors: unknown[] = [];
    const planner = createPlanner<string, string>({
      run: () => {
        throw new Error('bridge unavailable');
      },
      onResult: () => undefined,
      onError: (e) => errors.push(e),
    });
    planner.request('x', 0);
    await vi.runAllTimersAsync();
    expect(errors).toEqual([new Error('bridge unavailable')]);
  });

  it('cancel() drops the request not sent yet and the answer on its way', async () => {
    const { planner, runs, results, errors } = harness();
    planner.request('harbor', 0);
    vi.advanceTimersByTime(0);
    planner.request('harbor-bakery');
    planner.cancel(); // e.g. the folder name became invalid, or the sheet closed
    vi.advanceTimersByTime(PLAN_DEBOUNCE_MS * 2);
    runs[0]!.answer.resolve('plan:harbor');
    await vi.runAllTimersAsync();
    expect(runs.map((r) => r.input)).toEqual(['harbor']);
    expect(results).toEqual([]);
    expect(errors).toEqual([]);

    planner.request('harbor-shop'); // usable again afterwards
    vi.advanceTimersByTime(PLAN_DEBOUNCE_MS);
    runs[1]!.answer.resolve('plan:harbor-shop');
    await vi.runAllTimersAsync();
    expect(results).toEqual(['plan:harbor-shop']);
  });
});
