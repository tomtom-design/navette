import { Job } from './job.js';
import type { JobListener, JobOptions, JobTask } from './job.js';
import type { JobSnapshot } from './events.js';

export interface EnqueueOptions extends Omit<JobOptions, 'kind'> {
  /** Jobs sharing a key never run concurrently (e.g. one sync per site). */
  exclusiveKey?: string;
}

interface Pending {
  job: Job<unknown>;
  task: JobTask<unknown>;
  exclusiveKey: string | undefined;
}

/**
 * Registry + scheduler for jobs. The desktop main process holds one instance and forwards
 * `subscribe()` events to the renderer; the CLI uses it to print logs.
 */
export class JobManager {
  private readonly jobs = new Map<string, Job<unknown>>();
  private readonly queue: Pending[] = [];
  private readonly busyKeys = new Set<string>();
  private readonly listeners = new Set<JobListener>();
  private running = 0;
  private readonly maxConcurrent: number;
  private readonly retainFinished: number;

  constructor(opts: { maxConcurrent?: number; retainFinished?: number } = {}) {
    this.maxConcurrent = opts.maxConcurrent ?? 4;
    this.retainFinished = opts.retainFinished ?? 200;
  }

  /** Create a job and schedule it. Returns immediately; await `job.done` for the outcome. */
  enqueue<R>(kind: string, task: JobTask<R>, opts: EnqueueOptions = {}): Job<R> {
    const { exclusiveKey, ...jobOpts } = opts;
    const job = new Job<R>({ ...jobOpts, kind });
    this.jobs.set(job.id, job);
    job.subscribe((e) => {
      for (const l of this.listeners) {
        try {
          l(e);
        } catch {
          // ignore faulty subscribers
        }
      }
    }, { replay: true });
    this.queue.push({ job, task, exclusiveKey });
    void job.done.then(() => this.prune());
    this.pump();
    return job;
  }

  get(id: string): Job<unknown> | undefined {
    return this.jobs.get(id);
  }

  list(): JobSnapshot[] {
    return [...this.jobs.values()].map((j) => j.snapshot());
  }

  cancel(id: string, reason?: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.isTerminal) return false;
    job.cancel(reason);
    return true;
  }

  /** Events of every job (current and future). */
  subscribe(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private pump(): void {
    for (let i = 0; i < this.queue.length && this.running < this.maxConcurrent; ) {
      const p = this.queue[i]!;
      if (p.job.isTerminal) {
        this.queue.splice(i, 1); // cancelled while queued
        continue;
      }
      if (p.exclusiveKey !== undefined && this.busyKeys.has(p.exclusiveKey)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.start(p);
    }
  }

  private start(p: Pending): void {
    this.running++;
    if (p.exclusiveKey !== undefined) this.busyKeys.add(p.exclusiveKey);
    void p.job.run(p.task).finally(() => {
      this.running--;
      if (p.exclusiveKey !== undefined) this.busyKeys.delete(p.exclusiveKey);
      this.pump();
    });
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => j.isTerminal);
    const excess = finished.length - this.retainFinished;
    for (let i = 0; i < excess; i++) this.jobs.delete(finished[i]!.id);
  }
}
