/*
 * Named per-step timeouts of the plan and sync steps of every transport (contract ftp-real-host-followups,
 * T111 additions): SYNC_STEP_TIMEOUT { step, seconds, endpoint }, whose message names the step that hung.
 *
 * A StepTimer runs one step after another (`enter`), each with its own countdown. On timeout it aborts its
 * signal (given to the operation: fetch, session open, the ssh/rsync child) with the SYNC_STEP_TIMEOUT error
 * and calls `onTimeout` (the caller closes the FTP/SFTP connection, so that a command stuck on it fails too).
 * `race` then gives the operation STEP_SETTLE_MS (or the step's own `settleMs`) to wind down (temp files
 * removed, a file put back...) and fails with the SYNC_STEP_TIMEOUT, keeping what the operation reported
 * (see `race`). A cancel (the parent signal) is not raced: the operation sees it on the timer's signal and
 * ends as it always did.
 *
 * Defaults (SYNC_STEP_TIMEOUTS_MS):
 *   - short exchanges get a fixed budget: connect and login 30 s, the bridge upload 60 s (it holds up to two
 *     passive data connection attempts of 15 s, FTP_DATA_CONNECT_TIMEOUT_MS), one bridge request 60 s
 *     (PHP's own limit is usually 30 s), the bridge removal 30 s (a fresh connection included);
 *   - long operations count inactivity only, so a transfer that keeps moving is never cut: the listing (120 s
 *     without a directory listed or a command answered), file transfers (120 s without a byte or a file
 *     done), the database export (300 s without a byte of the dump). An import request (2 MiB of SQL) gets
 *     300 s: it gives no progress while the server runs it, and web servers end far shorter requests.
 *   - SSH and WP Engine (T111): the WordPress probe 60 s (one WP-CLI boot, like a bridge request); the push
 *     backup of remote files 120 s without progress (an rsync download, like a transfer); the remote delete
 *     helper 120 s without an answer (it answers each path as soon as it is done); one cache flush command
 *     60 s; each verify check 60 s (the remote probe, or the home page of a site whose caches were just
 *     emptied); one cache purge through the WP Engine API 180 s (a 30 s request, the API's Retry-After of
 *     up to 120 s, the retry); the WP Engine backup point 30 min, a fixed ceiling for the request and the
 *     whole wait: the API reports no progress, only `requested` then `in_progress` (most of the wait), and
 *     each status poll has its own 30 s request timeout, so a dead API fails fast and a slow backup gets
 *     the whole ceiling. SshTransport keeps 90 s for `connect` (SSH_STEP_TIMEOUTS_MS): its first connection
 *     may wait for a 1Password approval.
 *   - A step entered with `idle: false` gets a fixed ceiling instead of an inactivity countdown, for
 *     commands that legitimately say nothing for long (SshTransport: the rsync dry run of a plan, silent
 *     while it compares unchanged files, SSH_DRY_RUN_CEILING_MS; the remote `wp db import`, past the point
 *     of no return, sshImportBudgetMs). Its message then has no "without progress".
 */
import { NavetteError } from '../../errors.js';

export type SyncStepName =
  | 'connect'
  | 'login'
  | 'list'
  | 'upload-bridge'
  | 'call-bridge'
  | 'remove-bridge'
  | 'transfer'
  | 'db-export'
  | 'db-import'
  // T111 additions (SSH / WP Engine)
  | 'probe'
  | 'backup'
  | 'wpe-backup-point'
  | 'remote-delete'
  | 'cache-flush'
  | 'cache-purge'
  | 'verify';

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
  probe: 60_000,
  backup: 120_000,
  'wpe-backup-point': 30 * 60_000,
  'remote-delete': 120_000,
  'cache-flush': 60_000,
  'cache-purge': 180_000,
  verify: 60_000,
};

/** After a step timed out, how long `race` waits for the operation to wind down before giving up on it. */
export const STEP_SETTLE_MS = 5_000;

/**
 * Steps whose countdown restarts on progress (StepTimer.touch): the steps that stream (contract, T111;
 * `remote-delete`: each answer of the helper is progress).
 */
const IDLE_STEPS: ReadonlySet<SyncStepName> = new Set(['list', 'transfer', 'db-export', 'db-import', 'backup', 'remote-delete']);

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
  probe: 'reading the WordPress settings of',
  backup: 'backing up files from',
  'wpe-backup-point': 'waiting for the WP Engine backup point of',
  'remote-delete': 'deleting files on',
  'cache-flush': 'flushing the caches of',
  'cache-purge': 'purging the WP Engine cache of',
  verify: 'verifying',
};

/**
 * SYNC_STEP_TIMEOUT for `step` after `ms` (`Timed out after 60 s while calling the DB bridge on <endpoint>`);
 * `idle` (default: the step's own kind): the countdown counted inactivity only (`... s without progress`).
 */
export function syncStepTimeoutError(step: SyncStepName, ms: number, endpoint: string, idle: boolean = IDLE_STEPS.has(step)): NavetteError {
  const seconds = ms >= 10_000 ? Math.round(ms / 1000) : Math.round(ms / 100) / 10;
  const details: SyncStepTimeoutDetails = { step, seconds, endpoint };
  return new NavetteError('SYNC_STEP_TIMEOUT', `Timed out after ${seconds} s${idle ? ' without progress' : ''} while ${DOING[step]} ${endpoint}`, {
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

/** The error is a SYNC_STEP_TIMEOUT (a step that hung, as opposed to a cancel or a failure of its own). */
export function isStepTimeout(err: unknown): err is NavetteError {
  return err instanceof NavetteError && err.code === 'SYNC_STEP_TIMEOUT';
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
  /** The current step counts inactivity only (see `enter`). */
  private idle = false;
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

  /**
   * Start (or move on to) a named step with its own countdown; `ms` <= 0 (or not finite): no timeout.
   * `opts.idle`: whether the countdown counts inactivity only (default: the step's own kind, IDLE_STEPS);
   * `false` makes `ms` a fixed ceiling that progress does not restart.
   */
  enter(step: SyncStepName, ms: number, opts: { idle?: boolean } = {}): void {
    this.step = step;
    this.ms = ms;
    this.idle = opts.idle ?? IDLE_STEPS.has(step);
    this.arm();
  }

  /** Progress: restarts the countdown of a step that counts inactivity (IDLE_STEPS, unless entered otherwise). */
  touch(): void {
    if (this.step !== undefined && this.idle) this.arm();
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
    const idle = this.idle;
    this.timer = setTimeout(() => {
      const err = syncStepTimeoutError(step, ms, this.endpoint, idle);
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
