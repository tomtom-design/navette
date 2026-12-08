import type { JobContext, LogLevel } from '../../src/index.js';

export interface TestCtx extends JobContext {
  lines: string[];
}

/** A JobContext that records log lines (and runs steps inline). */
export function testCtx(opts: { echo?: boolean } = {}): TestCtx {
  const lines: string[] = [];
  const controller = new AbortController();
  const add = (level: LogLevel, message: string): void => {
    lines.push(`${level}: ${message}`);
    if (opts.echo) console.log(`[${level}] ${message}`);
  };
  const ctx: TestCtx = {
    lines,
    jobId: 'test-job',
    signal: controller.signal,
    log: (level, message) => add(level, message),
    debug: (m) => add('debug', m),
    info: (m) => add('info', m),
    warn: (m) => add('warn', m),
    error: (m) => add('error', m),
    progress: () => undefined,
    step: async (title, fn) => {
      add('info', `== ${title}`);
      return await fn();
    },
    addSecret: () => undefined,
    throwIfCancelled: () => undefined,
  };
  return ctx;
}
