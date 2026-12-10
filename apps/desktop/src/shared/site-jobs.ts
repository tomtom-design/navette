/*
 * Jobs that hold a site, and what its Start/Stop control offers meanwhile (T57). Shared by the
 * renderer (sidebar row button) and main (the row's native context menu), so both read the same
 * site state the same way. Pure: no store, no service.
 */
import type { SiteSetupState } from './adopt.js';
import type { JobSnapshot, RuntimeState } from './types.js';

/**
 * Finished jobs kept (succeeded, failed, cancelled; queued and running ones always stay): main's job
 * manager drops the oldest beyond this many, and the renderer's store does the same with their logs (T68).
 */
export const RETAINED_FINISHED_JOBS = 100;

/** Preview / table-list / WP Engine API lookup / connection-test jobs: shown inline where they were asked for, not as activity (unless they fail). */
export function isBackgroundJob(job: Pick<JobSnapshot, 'kind'>): boolean {
  return (
    job.kind === 'sync.plan' ||
    job.kind === 'sync.tables' ||
    job.kind === 'deploy.plan' ||
    job.kind.startsWith('wpe.') ||
    job.kind.startsWith('sftp.') ||
    job.kind.startsWith('ftp.')
  );
}

/**
 * Jobs the Activity drawer lists: every foreground job; a background one when it failed, and a preview stopped from its
 * sheet (T125: closing the Pull/Push sheet, or Back, while the preview is built cancels its job in main).
 */
export function isListedInActivity(job: Pick<JobSnapshot, 'kind' | 'status'>): boolean {
  return !isBackgroundJob(job) || job.status === 'failed' || (job.kind === 'sync.plan' && job.status === 'cancelled');
}

type SiteJob = Pick<JobSnapshot, 'kind' | 'title' | 'status' | 'createdAt' | 'meta'>;

/** The site's queued or running foreground jobs (start, stop, sync, setup, deploy, runtime edit…), newest first. */
export function activeSiteJobs<J extends SiteJob>(jobs: Iterable<J>, siteId: string): J[] {
  const out: J[] = [];
  for (const job of jobs) {
    if (job.status !== 'queued' && job.status !== 'running') continue;
    if (job.meta?.siteId !== siteId || isBackgroundJob(job)) continue;
    out.push(job);
  }
  // Stable: jobs created in the same millisecond keep their order, the later one first.
  return out.reverse().sort((a, b) => b.createdAt - a.createdAt);
}

/** What a site's Start/Stop control offers (sidebar row button, row context menu). */
export type RuntimeToggle =
  /** Not set up in Navette yet (a Local import): nothing to start before the setup. */
  | { kind: 'none' }
  /** A start, stop or restart of the site is queued or running: a spinner, never a second click. */
  | { kind: 'busy'; verb: 'Starting' | 'Stopping' | 'Restarting' }
  /** `blockedBy`: title of another job holding the site (sync, setup, deploy…); disabled until it ends. */
  | { kind: 'start' | 'stop'; blockedBy?: string };

/**
 * The control of one site, from its setup state, runtime state and active foreground jobs
 * (`activeSiteJobs`, newest first). Stop when it runs, Start otherwise (like the header button).
 */
export function runtimeToggle(input: {
  setup: SiteSetupState | undefined;
  state: RuntimeState | undefined;
  jobs: ReadonlyArray<Pick<JobSnapshot, 'kind' | 'title'>>;
}): RuntimeToggle {
  if (input.setup !== undefined && input.setup !== 'set-up') return { kind: 'none' };
  const runtimeJob = input.jobs.find((j) => j.kind.startsWith('runtime.'));
  if (runtimeJob) {
    const verb = runtimeJob.kind === 'runtime.stop' ? 'Stopping' : runtimeJob.kind === 'runtime.restart' ? 'Restarting' : 'Starting';
    return { kind: 'busy', verb };
  }
  const kind = input.state === 'running' ? 'stop' : 'start';
  const other = input.jobs[0];
  return other ? { kind, blockedBy: other.title } : { kind };
}

/** Accessible name of the sidebar button: "Start Atelier Nord", "Stopping Atelier Nord…". */
export function runtimeToggleName(toggle: Exclude<RuntimeToggle, { kind: 'none' }>, siteName: string): string {
  if (toggle.kind === 'busy') return `${toggle.verb} ${siteName}…`;
  return `${toggle.kind === 'stop' ? 'Stop' : 'Start'} ${siteName}`;
}

/** Tooltip of the sidebar button: its name, or why it is disabled (the job holding the site). */
export function runtimeToggleTitle(toggle: Exclude<RuntimeToggle, { kind: 'none' }>, siteName: string): string {
  if (toggle.kind !== 'busy' && toggle.blockedBy) return `Wait for “${toggle.blockedBy}” to finish.`;
  return runtimeToggleName(toggle, siteName);
}
