/*
 * T116: the heartbeat of the SSH steps that say nothing for long (the rsync dry run of a plan, the remote
 * `wp db import`): one job-log line per interval while the step runs, with the time it has run so far.
 * Fake timers only (no process, no wall clock).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { elapsedText, startHeartbeat } from '../src/transports/ssh/heartbeat.js';

describe('elapsedText', () => {
  it('seconds under a minute, whole minutes under an hour, then hours and minutes', () => {
    expect(elapsedText(0)).toBe('0 s');
    expect(elapsedText(1_400)).toBe('1 s');
    expect(elapsedText(59_499)).toBe('59 s');
    expect(elapsedText(60_000)).toBe('1 min');
    expect(elapsedText(12 * 60_000 + 59_000)).toBe('12 min');
    expect(elapsedText(60 * 60_000)).toBe('1 h');
    expect(elapsedText(6 * 3600_000 + 5 * 60_000 + 30_000)).toBe('6 h 5 min');
  });
});

describe('startHeartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('logs one line per interval with the time the step has run, until stopped', () => {
    const lines: string[] = [];
    const stop = startHeartbeat((m) => lines.push(m), 60_000, (elapsed) => `Still comparing files (${elapsed})…`);
    vi.advanceTimersByTime(59_999);
    expect(lines).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(lines).toEqual(['Still comparing files (1 min)…']);
    vi.advanceTimersByTime(11 * 60_000);
    expect(lines).toHaveLength(12);
    expect(lines.at(-1)).toBe('Still comparing files (12 min)…');
    stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(lines).toHaveLength(12);
  });

  it('an interval of 0 (or not finite) logs nothing', () => {
    const lines: string[] = [];
    for (const every of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      const stop = startHeartbeat((m) => lines.push(m), every, (elapsed) => elapsed);
      vi.advanceTimersByTime(3600_000);
      stop();
    }
    expect(lines).toEqual([]);
  });

  it('a log that throws does not stop the heartbeat', () => {
    let calls = 0;
    const stop = startHeartbeat(
      () => {
        calls++;
        throw new Error('sink closed');
      },
      1_000,
      (elapsed) => elapsed,
    );
    vi.advanceTimersByTime(3_000);
    stop();
    expect(calls).toBe(3);
  });
});
