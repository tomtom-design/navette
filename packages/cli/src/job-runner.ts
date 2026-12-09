import { Job } from '@navette/core';
import type { JobContext, JobEvent } from '@navette/core';
import type { CliIO } from './io.js';

/**
 * Terminal rendering of job events: child stdout -> stdout, everything else -> stderr.
 *
 * By default, raw plumbing is hidden: command echoes, child process stdout/stderr and any
 * `debug`-level log, regardless of stream. The job itself still emits everything (the job log
 * stays complete); `verbose` (the global `--verbose` flag) shows it. Warnings and errors are
 * always shown, whatever their stream.
 */
export function printJobEvent(e: JobEvent, io: CliIO, verbose = false): void {
  switch (e.type) {
    case 'log':
      if (e.level === 'warn' || e.level === 'error') {
        io.err(`${e.level}: ${e.message}`);
        return;
      }
      if (!verbose && (e.level === 'debug' || e.stream !== 'system')) return;
      if (e.stream === 'stdout') io.out(e.message);
      else io.err(e.message);
      break;
    case 'step-start':
      io.err(`==> ${e.title}`);
      break;
    case 'step-end':
      if (e.status === 'failed') io.err(`==> failed${e.error ? `: ${e.error.message.split('\n')[0] ?? ''}` : ''}`);
      break;
    default:
      break;
  }
}

/** The error `runJob` rejects with: the job's serialized error (`code`, `details` kept when present). */
export class JobFailedError extends Error {
  readonly code: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  constructor(message: string, name: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = name;
    this.code = code;
    this.details = details;
  }
}

/** Run `task` as a Job, streaming its log to the terminal. Rejects with the job's error (a JobFailedError) on failure. */
export async function runJob<R>(io: CliIO, kind: string, title: string, task: (ctx: JobContext) => Promise<R>, verbose = false): Promise<R> {
  const job = new Job<R>({ kind, title });
  job.subscribe((e) => printJobEvent(e, io, verbose));
  const onSigint = (): void => job.cancel('Interrupted');
  process.once('SIGINT', onSigint);
  try {
    const snap = await job.run(task);
    if (snap.status === 'succeeded') return job.result as R;
    throw new JobFailedError(snap.error?.message ?? `job ${snap.status}`, snap.error?.name ?? 'Error', snap.error?.code, snap.error?.details);
  } finally {
    process.off('SIGINT', onSigint);
  }
}
