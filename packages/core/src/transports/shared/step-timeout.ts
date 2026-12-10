/*
 * Named per-step timeouts of the SFTP/FTP plan and sync steps (contract ftp-real-host-followups):
 * SYNC_STEP_TIMEOUT { step, seconds, endpoint }, whose message names the step that hung.
 *
 * A StepTimer runs one step after another (`enter`), each with its own countdown. On timeout it aborts its
 * signal (given to the operation: fetch, session open) with the SYNC_STEP_TIMEOUT error and calls
 * `onTimeout` (the caller closes the FTP/SFTP connection, so that a command stuck on it fails too). `race`
 * then gives the operation STEP_SETTLE_MS (or the step's own `settleMs`) to wind down (temp files removed,
 * a file put back...) and fails with the SYNC_STEP_TIMEOUT, keeping what the operation reported (see
 * `race`). A cancel (the parent signal) is not raced: the operation sees it on the timer's signal and ends
 * as it always did.
 *
 * Defaults (SYNC_STEP_TIMEOUTS_MS):
 *   - short exchanges get a fixed budget: connect and login 30 s, the bridge upload 60 s (it holds up to two
 *     passive data connection attempts of 15 s, FTP_DATA_CONNECT_TIMEOUT_MS), one bridge request 60 s
 *     (PHP's own limit is usually 30 s), the bridge removal 30 s (a fresh connection included);
 *   - long operations count inactivity only, so a transfer that keeps moving is never cut: the listing (120 s
 *     without a directory listed or a command answered), file transfers (120 s without a byte or a file
 *     done), the database export (300 s without a byte of the dump). An import request (2 MiB of SQL) gets
 *     300 s: it gives no progress while the server runs it, and web servers end far shorter requests.
 */
import { NavetteError } from '../../errors.js';

export type SyncStepName = 'connect' | 'login' | 'list' | 'upload-bridge' | 'call-bridge' | 'remove-bridge' | 'transfer' | 'db-export' | 'db-import';

/** Details of SYNC_STEP_TIMEOUT. */
export interface SyncStepTimeoutDetails {
  step: SyncStepName;
  seconds: number;
  /** The transport's endpoint label (`ftpes://user@host/root`...). */
  endpoint: string;
}

/** Default timeout of each step, in ms (see the header: some count inactivity only). */
export const SYNC_STEP_TIMEOUTS_MS: Readonly<Record<SyncStepName, number>> = {
  connect: 30_000,
  login: 30_000,
  list: 120_000,
  'upload-bridge': 60_000,
  'call-bridge': 60_000,
  'remove-bridge': 30_000,
  transfer: 120_000,
  'db-export': 300_000,
  'db-import': 300_000,
};

/** After a step timed out, how long `race` waits for the operation to wind down before giving up on it. */
export const STEP_SETTLE_MS = 5_000;

/** Steps whose countdown restarts on progress (StepTimer.touch). */
const IDLE_STEPS: ReadonlySet<SyncStepName> = new Set(['list', 'transfer', 'db-export']);

const DOING: Record<SyncStepName, string> = {
  connect: 'connecting to',
  login: 'logging in to',
  list: 'listing the files on',
  'upload-bridge': 'uploading the DB bridge to',
  'call-bridge': 'calling the DB bridge on',
  'remove-bridge': 'removing the DB bridge from',
  transfer: 'transferring files with',
  'db-export': 'exporting the database from',
  'db-import': 'importing the database into',
};

/** SYNC_STEP_TIMEOUT for `step` after `ms` (`Timed out after 60 s while calling the DB bridge on <endpoint>`). */
export function syncStepTimeoutError(step: SyncStepName, ms: number, endpoint: string): NavetteError {
  const seconds = ms >= 10_000 ? Math.round(ms / 1000) : Math.round(ms / 100) / 10;
  const details: SyncStepTimeoutDetails = { step, seconds, endpoint };
  return new NavetteError('SYNC_STEP_TIMEOUT', `Timed out after ${seconds} s${IDLE_STEPS.has(step) ? ' without progress' : ''} while ${DOING[step]} ${endpoint}`, {
    details: { ...details },
  });
}

/** Errors an operation raised on its own before its step timed out (markOwnError). */
const ownErrors = new WeakSet<object>();

/**
 * Marks `err` as the operation's own failure, raised before its step timed out (e.g. a file the server
 * refused, while the other transfers were still winding down when the timer fired): `race` then throws it
 * instead of the SYNC_STEP_TIMEOUT. Returns `err`.
 */
export function markOwnError<T>(err: T): T {
  if (typeof err === 'object' && err !== null) ownErrors.add(err);
  return err;
}

/**
 * True when `err` reports a destination file left aside or possibly missing (`details.previous`: the name
 * that holds its previous version, FtpTreeFs.writeAtomic): what the user must be told, whatever else failed.
 */
export function reportsFileAside(err: unknown): boolean {
  const details = (err as { details?: Record<string, unknown> } | undefined)?.details;
  return typeof details?.previous === 'string';
}

/**
 * The SYNC_STEP_TIMEOUT to throw for a failure `err` of the operation once its step timed out: the timeout
 * itself, or, when `err` reports a file left aside, a copy that ends with that report (its `previous` and
 * `target` in the details, `err` as the cause).
 */
function timeoutWith(timedOut: NavetteError, err: unknown): NavetteError {
  if (err === timedOut || !reportsFileAside(err)) return timedOut;
  const report = err as Error & { details: Record<string, unknown> };
  const { previous, target } = report.details;
  return new NavetteError('SYNC_STEP_TIMEOUT', `${timedOut.message}. ${report.message}`, {
    cause: report,
    details: { ...timedOut.details, previous, ...(typeof target === 'string' ? { target } : {}) },
  });
}

function reasonOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

/**
 * The timer of a sequence of named steps. Its `signal` aborts on timeout (reason: SYNC_STEP_TIMEOUT) or
 * when `parent` aborts (the parent's reason). Always `dispose()` it.
 */
export class StepTimer {
  private readonly ac = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private step: SyncStepName | undefined;
  private ms = 0;
  /** Set when a step timed out (the signal's abort reason then). */
  private timedOut: NavetteError | undefined;
  private readonly onParentAbort: (() => void) | undefined;

  constructor(
    private readonly endpoint: string,
    private readonly parent?: AbortSignal,
    private readonly onTimeout?: (err: NavetteError) => void,
  ) {
    if (parent?.aborted) {
      this.ac.abort(reasonOf(parent));
    } else if (parent) {
      this.onParentAbort = () => {
        clearTimeout(this.timer);
        this.ac.abort(reasonOf(parent));
      };
      parent.addEventListener('abort', this.onParentAbort, { once: true });
    }
  }

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  /** The step running now. */
  get current(): SyncStepName | undefined {
    return this.step;
  }

  /** Start (or move on to) a named step with its own countdown; `ms` <= 0 (or not finite): no timeout. */
  enter(step: SyncStepName, ms: number): void {
    this.step = step;
    this.ms = ms;
    this.arm();
  }

  /** Progress: restarts the countdown of a step that counts inactivity (list, transfer, db-export). */
  touch(): void {
    if (this.step !== undefined && IDLE_STEPS.has(this.step)) this.arm();
  }

  /**
   * The outcome of `work`. After a timeout, its failure is the SYNC_STEP_TIMEOUT, except:
   * - an error the operation raised on its own before the timeout (markOwnError) is thrown as is;
   * - a report of a file left aside (reportsFileAside, e.g. the put-back after a lost rename) is appended
   *   to the SYNC_STEP_TIMEOUT (message, `previous`/`target` details, cause): never dropped.
   * When `work` has not settled `opts.settleMs` (default STEP_SETTLE_MS) after the timeout, the
   * SYNC_STEP_TIMEOUT is thrown without waiting any longer: a later result goes to `onLate` (e.g. to close a
   * session that opened too late), a later failure to `opts.onLateError` (e.g. to log a recovery report).
   * A step whose operation recovers after a timeout (transfers: the put-back and temp removal over a fresh
   * connection) passes a `settleMs` that covers that recovery's own budget.
   */
  async race<T>(work: Promise<T>, onLate?: (value: T) => void, opts: { settleMs?: number; onLateError?: (err: unknown) => void } = {}): Promise<T> {
    const signal = this.ac.signal;
    let giveUp: (() => void) | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<'gave-up'>((resolve) => (giveUp = () => resolve('gave-up')));
    const onAbort = (): void => {
      if (this.timedOut) grace = setTimeout(giveUp!, opts.settleMs ?? STEP_SETTLE_MS);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      const first = await Promise.race([work.then((value) => ({ value }), (error: unknown) => ({ error })), gaveUp]);
      if (first === 'gave-up') {
        work.then(
          (v) => onLate?.(v),
          (err: unknown) => {
            try {
              opts.onLateError?.(err);
            } catch {
              // a late report must not throw from here
            }
          },
        );
        throw this.timedOut!;
      }
      if ('error' in first) {
        const err = first.error;
        if (!this.timedOut || (typeof err === 'object' && err !== null && ownErrors.has(err))) throw err;
        throw timeoutWith(this.timedOut, err);
      }
      return first.value;
    } finally {
      clearTimeout(grace);
      signal.removeEventListener('abort', onAbort);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.onParentAbort) this.parent?.removeEventListener('abort', this.onParentAbort);
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.ac.signal.aborted || !(this.ms > 0) || !Number.isFinite(this.ms)) return;
    const step = this.step!;
    const ms = this.ms;
    this.timer = setTimeout(() => {
      const err = syncStepTimeoutError(step, ms, this.endpoint);
      this.timedOut = err;
      this.ac.abort(err);
      try {
        this.onTimeout?.(err);
      } catch {
        // closing a connection must not throw from a timer
      }
    }, ms);
  }
}
