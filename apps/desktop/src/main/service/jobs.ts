import { JobManager, NavetteError, TERMINAL_JOB_STATUSES } from '@navette/core';
import type { Job, JobEvent, JobSnapshot, JobTask } from '@navette/core';
import { DELETE_SITE_JOB_KIND } from '../../shared/delete-site.js';
import { RETAINED_FINISHED_JOBS } from '../../shared/site-jobs.js';
import type { JobsReplay, ServiceEvent } from '../../shared/types.js';
import type { Emitter } from './emitter.js';

export interface JobMeta {
  siteId?: string;
  envId?: string;
  action:
    | 'start'
    | 'stop'
    | 'restart'
    | 'plan'
    | 'tables'
    | 'pull'
    | 'push'
    | 'adopt'
    | 'create'
    | 'wpe-test'
    | 'wpe-installs'
    | 'sftp-test'
    | 'ftp-test'
    | 'runtime-change'
    | 'runtime-revert'
    | 'deploy-plan'
    | 'deploy'
    | 'delete'
    | 'remove'
    | 'template'
    | 'updates'
    | 'db-export'
    | 'db-import'
    | 'db-snapshot';
  [key: string]: unknown;
}

export interface RunOptions {
  kind: string;
  title: string;
  meta: JobMeta;
  /** Jobs sharing a key never run concurrently (one runtime/sync operation per site). */
  exclusiveKey?: string;
  secrets?: string[];
}

/** Events kept per job for the renderer's replay on (re)subscribe. */
const REPLAY_EVENTS_PER_JOB = 400;

/**
 * Wraps core's JobManager: every job is announced (`job-added`), its events forwarded
 * (`job-events`) and its final snapshot published (`job-updated`). A site whose delete (or removal from
 * Navette) is queued or running takes no new job (SITE_BUSY, T101): the site lock would only queue it to run
 * on a site that is gone by then.
 */
export class JobHub {
  readonly manager: JobManager;

  constructor(
    private readonly emitter: Emitter<ServiceEvent>,
    opts: { maxConcurrent?: number; retainFinished?: number } = {},
  ) {
    this.manager = new JobManager({ maxConcurrent: opts.maxConcurrent ?? 6, retainFinished: opts.retainFinished ?? RETAINED_FINISHED_JOBS });
    this.manager.subscribe((event) => {
      this.emitter.emit({ type: 'job-events', events: [event] });
      if (event.type === 'status') {
        const job = this.manager.get(event.jobId);
        if (job) this.emitter.emit({ type: 'job-updated', job: job.snapshot() });
      }
    });
  }

  run<R>(opts: RunOptions, task: JobTask<R>): Job<R> {
    const siteId = opts.meta.siteId;
    const deleting = siteId ? this.manager.list().find((j) => j.kind === DELETE_SITE_JOB_KIND && j.meta?.siteId === siteId && !TERMINAL_JOB_STATUSES.has(j.status)) : undefined;
    if (deleting) throw new NavetteError('SITE_BUSY', `“${deleting.title}” is under way: nothing else can run on this site meanwhile.`, { details: { jobId: deleting.id } });
    const job = this.manager.enqueue(opts.kind, task, {
      title: opts.title,
      meta: opts.meta,
      ...(opts.exclusiveKey ? { exclusiveKey: opts.exclusiveKey } : {}),
      ...(opts.secrets ? { secrets: opts.secrets } : {}),
    });
    this.emitter.emit({ type: 'job-added', job: job.snapshot() });
    return job;
  }

  list(): JobSnapshot[] {
    return this.manager.list().sort((a, b) => a.createdAt - b.createdAt);
  }

  replay(): JobsReplay {
    const jobs = this.list();
    const events: JobEvent[] = [];
    for (const snap of jobs) {
      const job = this.manager.get(snap.id);
      if (!job) continue;
      events.push(...trimForReplay(job.getEvents()));
    }
    events.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return { jobs, events };
  }

  events(jobId: string, sinceSeq = 0): JobEvent[] {
    const job = this.manager.get(jobId);
    if (!job) return [];
    return job.getEvents(sinceSeq);
  }

  cancel(jobId: string): boolean {
    return this.manager.cancel(jobId, 'Cancelled by user');
  }

  isActive(snapshot: JobSnapshot): boolean {
    return !TERMINAL_JOB_STATUSES.has(snapshot.status);
  }
}

/** Keep every status/step event and only the most recent log/progress lines. */
function trimForReplay(events: JobEvent[]): JobEvent[] {
  if (events.length <= REPLAY_EVENTS_PER_JOB) return events;
  const structural = events.filter((e) => e.type !== 'log' && e.type !== 'progress');
  const budget = Math.max(0, REPLAY_EVENTS_PER_JOB - structural.length);
  const lines = events.filter((e) => e.type === 'log' || e.type === 'progress').slice(-budget);
  return [...structural, ...lines].sort((a, b) => a.seq - b.seq);
}
