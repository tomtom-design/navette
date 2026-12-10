/*
 * T109 (CONTRACTS.md#ftp-real-host-followups): two transport errors of engine T108/T111 in plain words.
 *  - FTP_DATA_UNREACHABLE { host, port, security, hint? }: the login worked but no passive data connection opened
 *    (usually the host's firewall). Engine T120: under FTPS, `hint: 'plain-ftp-possible'` (T121: the fix then
 *    suggests Plain FTP; nothing ever falls back to it by itself).
 *  - SYNC_STEP_TIMEOUT { step, seconds, endpoint }: a named plan/sync step hung past its own timeout, on any
 *    transport (SSH, WP Engine, SFTP, FTP). Since T111 a WP Engine backup point that never finishes is this
 *    code with step `wpe-backup-point` (older history entries and logs may still say WPE_BACKUP_TIMEOUT).
 *    Engine v2: a step entered as a fixed ceiling says so in its message (no "without progress"); a timeout that
 *    left a destination file aside (`previous`, `target`) or stopped a remote import past the point of no return
 *    (`importStarted`, `backup`: the database backup taken before the push) appends that report to core's
 *    message, which then stays on screen under the plain words.
 *  - DB_IMPORT_FAILED { importStarted: true, backup? } (T118, engine T116): a remote import over SSH that ended once it
 *    had started (the link dropped, the ssh client killed, WP-CLI's own error): the same report as the import timeout,
 *    core's message (what ended it, the backup's path) kept on screen.
 * Pure, type-only imports: shared by main (which passes the validated details to the renderer), the renderer
 * and the tests.
 */
import type { FtpSecurity, SyncStepName } from '@navette/core';
import type { SftpProblem } from './sftp.js';

export const FTP_DATA_UNREACHABLE = 'FTP_DATA_UNREACHABLE';
export const SYNC_STEP_TIMEOUT = 'SYNC_STEP_TIMEOUT';
export const DB_IMPORT_FAILED = 'DB_IMPORT_FAILED';
/** WP Engine backup point that did not finish in time, before T111 (old history entries and saved logs). */
export const WPE_BACKUP_TIMEOUT = 'WPE_BACKUP_TIMEOUT';

type ErrorLike = { code?: string | undefined; message?: string | undefined; details?: Record<string, unknown> | undefined } | undefined;

// ---------------------------------------------------------------------------
// FTP_DATA_UNREACHABLE
// ---------------------------------------------------------------------------

/** Core's FTP_DATA_UNREACHABLE hint under FTPS (engine T120): another client may connect with plain FTP. */
export const PLAIN_FTP_POSSIBLE = 'plain-ftp-possible' as const;

/** T121: the sentence the hint adds to the fix. */
export const FTP_PLAIN_POSSIBLE_HINT = 'If another FTP client only connects without encryption, choose Plain FTP.';

export interface FtpDataUnreachableDetails {
  host: string;
  port: number;
  security: FtpSecurity;
  /** Under FTPS only (engine T120). */
  hint?: typeof PLAIN_FTP_POSSIBLE;
}

const SECURITIES: ReadonlySet<string> = new Set<FtpSecurity>(['ftps-explicit', 'ftps-implicit', 'plain']);

/**
 * Core's `{ host, port, security, hint? }` of an FTP_DATA_UNREACHABLE; undefined for any other error or bad details.
 * The hint is kept only as core sends it (under FTPS, its one value).
 */
export function ftpDataUnreachableDetailsOf(err: ErrorLike): FtpDataUnreachableDetails | undefined {
  if (err?.code !== FTP_DATA_UNREACHABLE) return undefined;
  const d = err.details;
  const host = d?.host;
  const port = d?.port;
  const security = d?.security;
  if (typeof host !== 'string' || !host || host.length > 255) return undefined;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  if (typeof security !== 'string' || !SECURITIES.has(security)) return undefined;
  const hint = d?.hint === PLAIN_FTP_POSSIBLE && security !== 'plain' ? { hint: PLAIN_FTP_POSSIBLE } : {};
  return { host, port, security: security as FtpSecurity, ...hint };
}

/**
 * FTP_DATA_UNREACHABLE in plain words. `security`: core's details, else the environment's (or the form's) choice;
 * plain FTP drops "encrypted", and an unknown one says only "FTP". `hint` (core's, under FTPS): Plain FTP suggested.
 */
export function ftpDataUnreachableProblem(security: FtpSecurity | undefined, hint?: string): SftpProblem {
  const encrypted = security === 'ftps-explicit' || security === 'ftps-implicit';
  const over = encrypted ? 'encrypted FTP' : 'FTP';
  const plainPossible = encrypted && hint === PLAIN_FTP_POSSIBLE ? ` ${FTP_PLAIN_POSSIBLE_HINT}` : '';
  return {
    title: 'The server accepted the login but its transfer ports can’t be reached',
    fix: `This is usually the host’s firewall: ask them to open the passive port range for ${over}, or to give you SFTP.${plainPossible}`,
    // Core's message says the same.
    replacesMessage: true,
  };
}

// ---------------------------------------------------------------------------
// SYNC_STEP_TIMEOUT
// ---------------------------------------------------------------------------

export interface StepTimeoutDetails {
  step: string;
  seconds: number;
  endpoint: string;
  /** Engine v2: the name that holds the previous version of a destination file left aside, and that file. */
  previous?: string;
  target?: string;
  /** Engine v2: the remote import had started (SSH, past the point of no return); `backup`: the database backup taken before the push. */
  importStarted?: true;
  backup?: string;
}

/** What Navette was doing when a step timed out, in plain words ("…while <words> (<endpoint>)"). Every step of core's union. */
export const SYNC_STEP_WORDS: Readonly<Record<SyncStepName, string>> = {
  connect: 'connecting to the server',
  login: 'logging in',
  list: 'listing the files on the server',
  'upload-bridge': 'uploading the temporary database bridge',
  'call-bridge': 'waiting for the database bridge to answer',
  'remove-bridge': 'removing the temporary database bridge',
  transfer: 'transferring files',
  'db-export': 'exporting the database',
  'db-import': 'importing the database',
  probe: 'reading the WordPress settings on the server',
  backup: 'backing up the server’s files',
  'wpe-backup-point': 'waiting for the WP Engine backup point',
  'remote-delete': 'deleting files on the server',
  'cache-flush': 'flushing the site’s caches',
  'cache-purge': 'purging the WP Engine cache',
  verify: 'checking the site after the sync',
};

/**
 * Steps whose timeout counts only time without progress by default (core's step-timeout.ts IDLE_STEPS: they stream;
 * `remote-delete` since engine v2). Core's message says which it was ("… s without progress"), and wins when known.
 */
const STREAMING: ReadonlySet<string> = new Set(['list', 'transfer', 'db-export', 'db-import', 'backup', 'remote-delete']);

const TRY_AGAIN = 'Try again; if it keeps happening, check your network or ask your host.';

/** What to do after a step timed out, per step (the default: try again). */
const STEP_FIX: Readonly<Partial<Record<SyncStepName, string>>> = {
  connect: 'The server didn’t answer. Check the host and your network, then try again.',
  login: 'The server didn’t finish the login. Try again; if it keeps happening, ask your host whether the server is overloaded.',
  'upload-bridge': `The server stopped answering while Navette uploaded a small PHP file. ${TRY_AGAIN}`,
  'call-bridge': 'PHP on the server took too long to answer. Try again; if it keeps happening, ask your host whether a firewall or a PHP time limit slows these requests.',
  'remove-bridge': 'Navette deletes the bridge at the next connection to this server; the environment card shows it until then.',
  'db-import': 'The import may still be running on the server: check the site before syncing again.',
  'wpe-backup-point': 'WP Engine didn’t finish the backup point in time, so Navette stopped before pushing anything. Check the backup in the WP Engine portal, then push again.',
  'remote-delete': 'Some files may still be on the server. Build a new preview to see what is left, then run it again.',
  'cache-flush': 'The site may show old pages until its caches are flushed. Flush them from WordPress, or run the sync again.',
  'cache-purge': 'The site may show old pages until the cache is purged. Purge it from the WP Engine portal.',
  verify: 'Open the site to check that it works.',
};

/** A detail string as main passes it on: non-empty, at most 4096 characters; undefined otherwise. */
const text = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 4096 ? v : undefined);

/** Core's `{ step, seconds, endpoint }` of a SYNC_STEP_TIMEOUT; undefined for any other error or bad details. */
export function stepTimeoutDetailsOf(err: ErrorLike): StepTimeoutDetails | undefined {
  if (err?.code !== SYNC_STEP_TIMEOUT) return undefined;
  const d = err.details;
  const step = d?.step;
  const seconds = d?.seconds;
  const endpoint = d?.endpoint;
  if (typeof step !== 'string' || !/^[a-z][a-z-]{0,39}$/.test(step)) return undefined;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return undefined;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return undefined;
  const previous = text(d?.previous);
  const target = text(d?.target);
  const backup = text(d?.backup);
  return {
    step,
    seconds,
    endpoint,
    ...(previous ? { previous } : {}),
    ...(previous && target ? { target } : {}),
    ...(d?.importStarted === true ? { importStarted: true as const } : {}),
    ...(backup ? { backup } : {}),
  };
}

export function isKnownStep(step: string): step is SyncStepName {
  return Object.hasOwn(SYNC_STEP_WORDS, step);
}

/** "30 s", "1.5 s", "300 s"; whole minutes from 10 min on ("30 min": the wpe-backup-point ceiling). */
export function stepSeconds(seconds: number): string {
  if (seconds >= 600 && seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds.toLocaleString('en-US')} s`;
}

/**
 * SYNC_STEP_TIMEOUT in plain words: "Timed out after <seconds> while <step> (<endpoint>)" and what to do. An
 * unknown step (a newer core) or missing details: core's own message as the title. `message`: core's.
 */
export function stepTimeoutProblem(err: ErrorLike): SftpProblem & { short?: string } {
  const d = stepTimeoutDetailsOf(err);
  if (!d || !isKnownStep(d.step)) {
    return { title: err?.message?.trim() || 'A step of the sync took too long', fix: TRY_AGAIN };
  }
  const short = `Timed out after ${stepSeconds(d.seconds)} while ${SYNC_STEP_WORDS[d.step]}`;
  // Core's message says whether the countdown counted inactivity (a step may be entered as a fixed ceiling).
  const idle = err?.message ? /\bwithout progress\b/.test(err.message) : STREAMING.has(d.step);
  const stalled = idle ? 'Nothing moved for that long, so Navette stopped. ' : '';
  // Engine v2: what core appended to its message must stay on screen (the file left aside, the database backup).
  const report = d.previous
    ? 'A file may be missing on the destination: its previous version was kept under another name (named below). Check it before syncing again.'
    : d.importStarted || d.backup
      ? partialImportReport(d.backup !== undefined)
      : undefined;
  return {
    title: d.endpoint ? `${short} (${d.endpoint})` : short,
    fix: report ? `${stalled}${report}` : `${stalled}${STEP_FIX[d.step] ?? TRY_AGAIN}`,
    // The title says all core's message does ("Timed out after 60 s while calling the DB bridge on …"), unless
    // core appended a report: its message then shows below.
    ...(report ? {} : { replacesMessage: true as const }),
    // Without the endpoint (a notification quotes no address).
    short,
  };
}

/**
 * A remote import that stopped once it had started (the import timeout, an interrupted import): the database may be
 * partly imported; `backup`: core named the backup taken before the push in its message, which stays on screen.
 */
function partialImportReport(backup: boolean): string {
  return backup
    ? 'The database may be only partly imported. Its copy from before the push is backed up in the file the error names: check the site, and restore that backup if it is broken.'
    : 'The database may be only partly imported. Check the site before syncing again.';
}

// ---------------------------------------------------------------------------
// DB_IMPORT_FAILED once the remote import had started (engine T116)
// ---------------------------------------------------------------------------

export interface DbImportInterruptedDetails {
  importStarted: true;
  /** The database backup taken before the push (core also names it in its message). */
  backup?: string;
}

/** Core's `{ importStarted: true, backup? }` of a DB_IMPORT_FAILED; undefined for any other error, or an import that never started. */
export function dbImportInterruptedDetailsOf(err: ErrorLike): DbImportInterruptedDetails | undefined {
  if (err?.code !== DB_IMPORT_FAILED || err.details?.importStarted !== true) return undefined;
  const backup = text(err.details.backup);
  return { importStarted: true, ...(backup ? { backup } : {}) };
}

/**
 * DB_IMPORT_FAILED past the import's point of no return, in plain words: what ended it (core's "The ssh connection
 * to … ended during the database import": the link; else the import itself failed) and the import timeout's report.
 * Core's message (the exit code or stderr, the backup's path) is not replaced. Undefined when the import never started.
 */
export function dbImportInterruptedProblem(err: ErrorLike): SftpProblem | undefined {
  const d = dbImportInterruptedDetailsOf(err);
  if (!d) return undefined;
  const dropped = /^The ssh connection to .+ ended during the database import\b/.test(err?.message ?? '');
  return {
    title: dropped ? 'The connection to the server dropped during the database import' : 'The database import failed on the server',
    fix: partialImportReport(d.backup !== undefined),
  };
}

/** WPE_BACKUP_TIMEOUT (before T111): the same words as the `wpe-backup-point` step, without its details. */
export function wpeBackupTimeoutProblem(): SftpProblem {
  return { title: `Timed out while ${SYNC_STEP_WORDS['wpe-backup-point']}`, fix: STEP_FIX['wpe-backup-point']! };
}

/**
 * The details of these errors main passes on to the renderer (rendererJobError, the connection tests) and saves in job
 * logs, validated: `{ host, port, security, hint? }`, `{ step, seconds, endpoint, … }` or `{ importStarted, backup? }`;
 * undefined for any other error.
 */
export function transportErrorDetails(err: ErrorLike): FtpDataUnreachableDetails | StepTimeoutDetails | DbImportInterruptedDetails | undefined {
  return ftpDataUnreachableDetailsOf(err) ?? stepTimeoutDetailsOf(err) ?? dbImportInterruptedDetailsOf(err);
}

/**
 * `details` (e.g. the password source of a connection test, op-ref.ts secretErrorDetails) together with the
 * transport details of `err`: both kept, never one instead of the other (an FTP_DATA_UNREACHABLE of a test
 * carries its security and what the test used as the password). Undefined when neither has any.
 */
export function withTransportDetails<T extends object>(details: T | undefined, err: ErrorLike): Record<string, unknown> | undefined {
  const transport = transportErrorDetails(err);
  if (!details && !transport) return undefined;
  return { ...(details ?? {}), ...(transport ?? {}) };
}
