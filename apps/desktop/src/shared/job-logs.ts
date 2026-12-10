/*
 * Saved job logs (T70): main writes every finished sync, preview, deploy, setup, new-site, template, runtime and updates (T78) job to
 * `<dataDir>/logs/jobs/*.log` from its already-redacted events (src/main/service/job-logs.ts). The
 * renderer names a log by its job id only: it never gets nor sends a path.
 */

/** Job kinds whose finished runs are saved, with the one-word name used in the file name and the header. */
export const LOGGED_JOB_KINDS: Readonly<Record<string, { word: string; label: string }>> = {
  'sync.pull': { word: 'pull', label: 'Pull' },
  'sync.push': { word: 'push', label: 'Push' },
  // T109: a pull or push preview (core's plan job: connect, listing, DB bridge upload, call and removal), so the log of
  // a preview that failed or timed out is still there later. Kept apart in the rotation (JOB_LOG_KEEP_PREVIEWS).
  'sync.plan': { word: 'preview', label: 'Preview' },
  'site.deploy': { word: 'deploy', label: 'Deploy' },
  'site.adopt': { word: 'setup', label: 'Set Up' },
  'site.create': { word: 'create', label: 'New Site' },
  'site.runtime': { word: 'runtime', label: 'Runtime Change' },
  'runtime.start': { word: 'start', label: 'Start' },
  'runtime.stop': { word: 'stop', label: 'Stop' },
  'runtime.restart': { word: 'restart', label: 'Restart' },
  // T72: Delete Site and Remove from Navette (meta.siteName / siteSlug name the site once it is gone).
  'site.delete': { word: 'delete', label: 'Delete Site' },
  // T76: a site template applied after New Site (clone, theme copy, replacements, git, its commands, activation).
  'site.template': { word: 'template', label: 'Site Template' },
  // T78: a check for updates (read-only), so a location that failed or timed out can be looked at afterwards.
  'site.updates': { word: 'updates', label: 'Check for Updates' },
};

export function isLoggedJobKind(kind: string): boolean {
  return Object.hasOwn(LOGGED_JOB_KINDS, kind);
}

/**
 * Previews run whenever a sync sheet's options change: in the Activity drawer, like their live jobs (shown only when
 * they fail), the saved preview logs of earlier launches are listed only when the preview failed (T109).
 */
export function isListedSavedLog(header: Pick<JobLogHeader, 'kind' | 'status'>): boolean {
  return header.kind !== 'sync.plan' || header.status === 'failed';
}

/** `logs.read` answers at most this many lines (the end of the log)… */
export const LOG_READ_MAX_LINES = 5000;
/** …from at most this many bytes of its end. */
export const LOG_READ_MAX_BYTES = 2 * 1024 * 1024;
/** `logs.copy`: the longest selection the renderer may send. */
export const LOG_COPY_MAX_CHARS = 4 * 1024 * 1024;

export type JobLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type JobLogStatus = 'succeeded' | 'failed' | 'cancelled';

/** What the header of a saved log says (also one entry of `logs.list`). */
export interface JobLogHeader {
  jobId: string;
  /** Core job kind (`sync.pull`, `site.deploy`…). */
  kind: string;
  /** "Pull", "Deploy", "Set Up"… */
  operation: string;
  title: string;
  status: JobLogStatus;
  site?: string;
  environment?: string;
  /** Epoch ms. */
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  /**
   * `details`: only the validated ones the app words in plain language (T109: SYNC_STEP_TIMEOUT's step, seconds and
   * endpoint, FTP_DATA_UNREACHABLE's host, port and security), kept so a saved log's error reads like the live one.
   */
  error?: { code?: string; message: string; details?: Record<string, unknown> };
}

export interface JobLogLine {
  /** Epoch ms; absent on a line the writer did not stamp (e.g. "earlier lines omitted"). */
  ts?: number;
  level: JobLogLevel;
  text: string;
}

export interface JobLogView {
  header: JobLogHeader;
  lines: JobLogLine[];
  /** The log is longer than what `logs.read` answers: only its last `lines` are here. */
  truncated?: boolean;
}

export interface JobLogCopyResult {
  /** Lines put on the clipboard. */
  lines: number;
}
