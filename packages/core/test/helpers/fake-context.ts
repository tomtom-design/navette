import type { JobContext } from '../../src/index.js';

/**
 * Minimal in-memory JobContext for tests. Every log line is collected in `lines` as `[level] message`.
 * `abort()` triggers `signal` (and makes `throwIfCancelled()` throw).
 */
export function createTestContext(): JobContext & { lines: string[]; abort(): void } {
  const lines: string[] = [];
  const controller = new AbortController();
  const log = (level: string, message: string): void => {
    lines.push(`[${level}] ${message}`);
  };
  const ctx: JobContext & { lines: string[]; abort(): void } = {
    jobId: 'test-job',
    signal: controller.signal,
    lines,
    abort: () => controller.abort(),
    log: (level, message) => log(level, message),
    debug: (m) => log('debug', m),
    info: (m) => log('info', m),
    warn: (m) => log('warn', m),
    error: (m) => log('error', m),
    progress: () => undefined,
    step: async <T>(_title: string, fn: () => Promise<T> | T): Promise<T> => fn(),
    addSecret: () => undefined,
    throwIfCancelled: () => {
      if (controller.signal.aborted) throw new Error('Cancelled');
    },
  };
  return ctx;
}
