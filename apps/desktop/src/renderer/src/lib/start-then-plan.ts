/*
 * "Start site and pull/push": a sync preview reads the local WordPress, so it needs the local site
 * running (core fails with SYNC_LOCAL_UNAVAILABLE otherwise). This flow checks the runtime state
 * before planning, starts the site on request (never on its own), waits for the start job and
 * then builds the preview.
 *
 *   idle ──preview()──▶ planning ──▶ ready
 *    │                      └─ SYNC_LOCAL_UNAVAILABLE (stale status) ──▶ needs-start
 *    └─ site not running ──▶ needs-start ──startAndPlan()──▶ starting ──▶ planning ──▶ ready
 *                                                               └─ start failed ──▶ error (retry: startAndPlan)
 *
 * cancel() (the sheet closes), reset() (Back, another direction) and a new preview stop waiting and abort the signal
 * handed to the plan function: a preview still being built is stopped in main (stoppablePlan, T125). A start is not.
 * close() (the sheet unmounts) does the same and then refuses any later preview or start until open() (T127: the
 * automatic re-preview of an out-of-date run, answered after the sheet closed, must not build a plan nobody can stop).
 *
 * Pure: every effect is injected (no React, no IPC), so it runs in vitest's node environment.
 */
import type { SiteSetupState } from '../../../shared/adopt';
import type { JobStatus, RuntimeState } from '../../../shared/types';

/** Core's error code when the engine cannot reach the local WordPress. */
export const LOCAL_UNAVAILABLE = 'SYNC_LOCAL_UNAVAILABLE';

/**
 * What a sync preview can expect from the local site.
 *  - ready: running, or not known yet (the engine decides; a stale answer is caught by the fallback)
 *  - needs-start: stopped / paused / unknown: a start makes it usable
 *  - cannot-start: not set up in Navette (a Local site not copied yet): setup comes first
 *
 * The setup state decides "set up or not" when known; DDEV's `missing` only means it does not know
 * the project yet (a set-up site registers on its first start). Without a setup state, `missing`
 * keeps meaning "cannot start".
 */
export type LocalReadiness = 'ready' | 'needs-start' | 'cannot-start';

export function localReadiness(state: RuntimeState | undefined, setup?: SiteSetupState): LocalReadiness {
  if (setup !== undefined && setup !== 'set-up') return 'cannot-start';
  if (setup === 'set-up' && state === 'missing') return 'needs-start';
  switch (state) {
    case 'stopped':
    case 'paused':
    case 'unknown':
      return 'needs-start';
    case 'missing':
      return 'cannot-start';
    default:
      return 'ready';
  }
}

export interface FlowError {
  message: string;
  code?: string;
  /** What main sent with the error (e.g. a changed SFTP host key's fingerprints). */
  details?: Record<string, unknown>;
}

export type StartThenPlanState<P> =
  | { phase: 'idle' }
  /** `stopped`: the runtime says so; `unreachable`: the engine could not reach WordPress (detail = its message). */
  | { phase: 'needs-start'; cause: 'stopped' | 'unreachable'; detail?: string }
  | { phase: 'starting'; jobId?: string }
  | { phase: 'planning'; afterStart: boolean }
  | { phase: 'ready'; plan: P }
  /** `start`: the site did not start (retry with startAndPlan); `plan`: the preview failed. */
  | { phase: 'error'; stage: 'start' | 'plan'; error: FlowError; jobId?: string };

/** The part of a JobSnapshot the flow reads. */
export interface FlowJob {
  id: string;
  status: JobStatus;
  error?: { message: string; code?: string };
}

export interface StartThenPlanDeps {
  /** Current runtime state of the local site (undefined while unknown). */
  runtimeState(): RuntimeState | undefined;
  /** Setup state of the local site (undefined while unknown). */
  setupState?(): SiteSetupState | undefined;
  /** Queue a start of the local site (runtime.start): resolves once the job exists. */
  start(): Promise<FlowJob>;
  /** Resolve with the job once it reached a final status (from pushed job events, no polling). */
  waitForJob(jobId: string, signal: AbortSignal): Promise<FlowJob>;
  /** A start/restart of this site already running (e.g. from the toolbar): waited on instead of starting again. */
  activeStartJob?(): string | undefined;
}

const FINAL: ReadonlySet<JobStatus> = new Set(['succeeded', 'failed', 'cancelled']);

/** Builds the preview; `signal` aborts once it is no longer wanted. */
export type PlanFn<P> = (signal: AbortSignal) => Promise<P>;

/**
 * T125: a preview main builds as a job, stopped in main when the flow drops it. `run` sends the request under a fresh
 * preview id; when `signal` aborts before main answered (the sheet closed, Back, another preview), `stop` asks main to
 * stop that preview: its plan job is cancelled, or the plan built meanwhile dropped. Once main answered, nothing is
 * sent: the sheet discards a plan it shows itself. A failed stop is ignored (nothing is left to show it).
 */
export function stoppablePlan<P>(
  run: (previewId: string) => Promise<P>,
  stop: (previewId: string) => Promise<unknown>,
  newPreviewId: () => string,
): PlanFn<P> {
  return (signal) => {
    const previewId = newPreviewId();
    let answered = false;
    const onAbort = () => {
      if (!answered) void stop(previewId).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return run(previewId).finally(() => {
      answered = true;
      signal.removeEventListener('abort', onAbort);
    });
  };
}

function toFlowError(err: unknown): FlowError {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  const details = (err as { details?: unknown } | null)?.details;
  return {
    message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(details && typeof details === 'object' ? { details: details as Record<string, unknown> } : {}),
  };
}

export class StartThenPlan<P> {
  private state: StartThenPlanState<P> = { phase: 'idle' };
  /** Bumped by every new action and by cancel(): late results of an older run are dropped. */
  private generation = 0;
  private abort: AbortController | undefined;
  /** The sheet is gone (close): nothing new starts until open(). */
  private closed = false;

  constructor(
    private readonly deps: StartThenPlanDeps,
    private readonly onChange: (state: StartThenPlanState<P>) => void = () => undefined,
  ) {}

  get current(): StartThenPlanState<P> {
    return this.state;
  }

  /**
   * Build the preview, unless the site must be started first (then wait for startAndPlan). `plan` gets a signal that
   * aborts once this preview is no longer wanted (cancel, reset, another preview).
   */
  async preview(plan: PlanFn<P>): Promise<StartThenPlanState<P>> {
    if (this.closed) return this.state;
    const gen = this.begin();
    if (this.readiness() === 'needs-start') {
      return this.set(gen, { phase: 'needs-start', cause: 'stopped' });
    }
    return this.plan(gen, plan, false);
  }

  /** Start the site (or join a start in progress), wait for it, then build the preview. */
  async startAndPlan(plan: PlanFn<P>): Promise<StartThenPlanState<P>> {
    if (this.closed) return this.state;
    const gen = this.begin();
    const signal = this.abort!.signal;
    this.set(gen, { phase: 'starting' });
    let job: FlowJob;
    try {
      const running = this.deps.activeStartJob?.();
      job = running ? { id: running, status: 'running' } : await this.deps.start();
      if (!this.live(gen)) return this.state;
      this.set(gen, { phase: 'starting', jobId: job.id });
      if (!FINAL.has(job.status)) job = await this.deps.waitForJob(job.id, signal);
    } catch (err) {
      if (!this.live(gen)) return this.state;
      return this.set(gen, { phase: 'error', stage: 'start', error: toFlowError(err) });
    }
    if (!this.live(gen)) return this.state;
    if (job.status !== 'succeeded') {
      const error = job.error ?? { message: job.status === 'cancelled' ? 'The start was cancelled.' : 'The site did not start.' };
      return this.set(gen, { phase: 'error', stage: 'start', error, jobId: job.id });
    }
    return this.plan(gen, plan, true);
  }

  /** Back to idle (Back button, direction change); late results of the current run are dropped. */
  reset(): void {
    const gen = this.begin();
    this.set(gen, { phase: 'idle' });
  }

  /** Stop waiting (sheet closed). The start job itself keeps running; it is the user's. A preview being built stops (T125). */
  cancel(): void {
    this.generation++;
    this.abort?.abort();
    this.abort = undefined;
  }

  /**
   * T127: the sheet unmounted: cancel(), then preview() and startAndPlan() build and start nothing until open(). A call
   * that lands after the close (the re-preview of a run main refused as out of date) can't leave a plan job behind.
   */
  close(): void {
    this.closed = true;
    this.cancel();
  }

  /** The sheet is (again) mounted: React StrictMode runs its unmount and mount effects twice in development. */
  open(): void {
    this.closed = false;
  }

  private async plan(gen: number, plan: PlanFn<P>, afterStart: boolean): Promise<StartThenPlanState<P>> {
    const signal = this.abort!.signal;
    this.set(gen, { phase: 'planning', afterStart });
    try {
      const result = await plan(signal);
      return this.set(gen, { phase: 'ready', plan: result });
    } catch (err) {
      if (!this.live(gen)) return this.state;
      const error = toFlowError(err);
      // The status was stale (or not known yet): offer the start instead of a raw error. Not right
      // after a start (that would loop), nor for a site that a start cannot fix.
      if (error.code === LOCAL_UNAVAILABLE && !afterStart && this.readiness() !== 'cannot-start') {
        return this.set(gen, { phase: 'needs-start', cause: 'unreachable', detail: error.message });
      }
      return this.set(gen, { phase: 'error', stage: 'plan', error });
    }
  }

  private readiness(): LocalReadiness {
    return localReadiness(this.deps.runtimeState(), this.deps.setupState?.());
  }

  private begin(): number {
    this.cancel();
    this.abort = new AbortController();
    return this.generation;
  }

  private live(gen: number): boolean {
    return gen === this.generation;
  }

  private set(gen: number, state: StartThenPlanState<P>): StartThenPlanState<P> {
    if (!this.live(gen)) return this.state;
    this.state = state;
    this.onChange(state);
    return state;
  }
}
