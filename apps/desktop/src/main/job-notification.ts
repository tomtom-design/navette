/*
 * Job notifications (T71): which macOS notification, if any, a finished job gets. Pure: main's notifier
 * (notifier.ts) gives it the job's final snapshot, the registry's site, the focus state and the setting
 * (Settings › General › Notifications), and shows what it returns.
 *
 * Notified: a pull, push, deploy, setup (or database re-import) or new site that succeeded, failed, or
 * succeeded with something to look at ("attention": warnings, skipped changes, a failed verification),
 * a start that failed, and a site template (T76: applied after New Site) that failed. A pull or push that had nothing to do (T93, core's SYNC_NOTHING_TO_DO: the
 * destination already matched, nothing ran) is told as a success without changes, never as a failure:
 * such a job may have waited behind another one on the site and end long after the click, so the user
 * who looked away still learns the push or pull is not coming, and there is no failure log to open.
 * Never: a cancelled job (the user cancelled it, or quit), any other kind, a job that ended while a
 * Navette window had focus (the window's own toast says it), nor a short job the user watched: one that
 * started while a window had focus and ended less than MIN_WATCHED_JOB_MS after it was started. A job
 * started while no window had focus (menu-bar item, opened at login) always notifies.
 *
 * Text: the title is the site's name; the body one plain sentence built from the environment's name, the
 * run time, counts and a short reason. Never the result's own strings, nor the error's details: only the
 * first line of its message (core already masked every secret of the job in it), without URLs (they may
 * carry tokens) and with the home folder shown as `~` like the app does.
 */
import type { JobSnapshot } from '@navette/core';
import { runtimeProblem } from '../shared/runtime-problem.js';
import { isNothingToDo, isSyncResult, nothingToSyncText, syncProblem } from '../shared/sync-view.js';
import { isTemplateStepId, TEMPLATE_JOB_KIND, TEMPLATE_STEP_TITLES } from '../shared/templates.js';

/** Kinds notified whatever their outcome (runtime.start: only when it failed). */
export const NOTIFIED_JOB_KINDS: ReadonlySet<string> = new Set(['sync.pull', 'sync.push', 'site.deploy', 'site.adopt', 'site.create']);

/**
 * A job started while a Navette window had focus notifies only when it ended at least this long after it
 * was started (queue time included): one that ends a few seconds after the user looked away was seen.
 */
export const MIN_WATCHED_JOB_MS = 10_000;

/** Longest reason quoted from an error message (cut at a word, then "…"). */
export const REASON_MAX_CHARS = 100;
const TITLE_MAX_CHARS = 80;

export type JobOutcome = 'succeeded' | 'attention' | 'failed';

export interface JobNotification {
  jobId: string;
  /** The site a click selects (absent when the registry has none, e.g. a new site whose creation failed). */
  siteId?: string;
  outcome: JobOutcome;
  /** The site's name. */
  title: string;
  /** One sentence. */
  body: string;
  /** A click also opens the job's saved log (T70): failures and results that need attention. */
  openLog: boolean;
}

/** What the text needs of the registry's site (core's Site has it). */
export interface NotifiedSite {
  id: string;
  name: string;
  environments: ReadonlyArray<{ id: string; name: string; host?: { type: string } }>;
}

export interface JobEndInput {
  /** The job's final snapshot (`job-updated` with a terminal status). */
  job: JobSnapshot;
  /** The registry's site of `job.meta.siteId`, when it has one. */
  site: NotifiedSite | undefined;
  /** Settings › General › Notifications › Notify when long jobs finish in the background. */
  enabled: boolean;
  /** Since when no Navette window has had focus (epoch ms), read when the job ended; undefined while one has it. */
  unfocusedSince: number | undefined;
  /** The user's home folder, shown as `~` in a quoted reason. */
  home?: string;
}

/** Kinds notified only when they failed (their success is told by another job, or seen). */
export const FAILURE_NOTIFIED_JOB_KINDS: ReadonlySet<string> = new Set(['runtime.start', TEMPLATE_JOB_KIND]);

/** Cheap first check (kind and status only), before main reads the settings or the registry. */
export function mayNotify(job: Pick<JobSnapshot, 'kind' | 'status'>): boolean {
  if (job.status === 'failed') return NOTIFIED_JOB_KINDS.has(job.kind) || FAILURE_NOTIFIED_JOB_KINDS.has(job.kind);
  return job.status === 'succeeded' && NOTIFIED_JOB_KINDS.has(job.kind);
}

/** The notification a finished job gets, or undefined (see the file comment). */
export function jobNotification(input: JobEndInput): JobNotification | undefined {
  const { job, site } = input;
  if (!input.enabled || input.unfocusedSince === undefined || !mayNotify(job)) return undefined;
  const ended = job.endedAt ?? job.startedAt ?? job.createdAt;
  if (input.unfocusedSince > job.createdAt && ended - job.createdAt < MIN_WATCHED_JOB_MS) return undefined;
  const text = describe(job, site, input.home);
  if (!text) return undefined;
  const title = oneLine(site?.name ?? str(job.meta?.siteName) ?? 'Navette', TITLE_MAX_CHARS);
  return {
    jobId: job.id,
    ...(site ? { siteId: site.id } : {}),
    outcome: text.outcome,
    title,
    body: text.body,
    openLog: text.outcome !== 'succeeded',
  };
}

/** `12 s`, `1 min 4 s`, `12 min`, `1 h 5 min` (`under a second` below 0.5 s). */
export function spokenDuration(ms: number): string {
  const s = Math.round(Math.max(0, ms) / 1000);
  if (s < 1) return 'under a second';
  if (s < 60) return `${s} s`;
  if (s < 600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

/**
 * A short reason for a failed job: the plain title the app shows for a known error code (Docker not
 * running, an SFTP/FTP problem), else the first line of the message without URLs, the home folder as `~`,
 * at most REASON_MAX_CHARS. Undefined when nothing is left.
 */
export function shortReason(error: JobSnapshot['error'], opts: { hostType?: string; home?: string } = {}): string | undefined {
  // SYNC_BACKUP_FAILED names its file (details.path, T81).
  const sync = syncProblem(error?.code, opts.hostType, { details: error?.details, message: error?.message });
  // A step timeout's short title names no address (T109).
  const known = runtimeProblem(error?.code)?.title ?? sync?.short ?? sync?.title;
  if (known) return known;
  const first = (error?.message ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return undefined;
  let text = first.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ');
  const home = opts.home?.replace(/\/+$/, '');
  if (home && home.length > 1) text = text.split(home).join('~');
  text = text
    .replace(/\/Users\/[^/\s'"]+/g, '~')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s:;,(–—-]+$/u, '')
    .replace(/^[\s:;,)–—-]+/u, '')
    .trim();
  return text ? oneLine(text, REASON_MAX_CHARS) : undefined;
}

// ---------------------------------------------------------------------------

interface Described {
  outcome: JobOutcome;
  body: string;
}

function describe(job: JobSnapshot, site: NotifiedSite | undefined, home: string | undefined): Described | undefined {
  const meta = job.meta ?? {};
  const env = site?.environments.find((e) => e.id === meta.envId);
  const envName = oneLine(env?.name ?? str(meta.envName) ?? 'the environment', 40);
  const took = spokenDuration((job.endedAt ?? job.createdAt) - (job.startedAt ?? job.createdAt));
  const failed = job.status === 'failed';
  const why = failed ? shortReason(job.error, { ...(env?.host ? { hostType: env.host.type } : {}), ...(home ? { home } : {}) }) : undefined;
  const failure = (what: string): Described => ({ outcome: 'failed', body: sentence(`${what} failed${why ? `: ${why}` : ''}`) });

  switch (job.kind) {
    case 'sync.pull':
    case 'sync.push': {
      const pull = job.kind === 'sync.pull';
      if (isNothingToDo(job)) return { outcome: 'succeeded', body: sentence(nothingToSyncText(pull ? 'pull' : 'push', envName)) };
      if (failed) return failure(pull ? `Pull from ${envName}` : `Push to ${envName}`);
      const done = pull ? `Pulled ${envName} into Local in ${took}` : `Pushed Local to ${envName} in ${took}`;
      const r = isSyncResult(job.result) ? job.result : undefined;
      if (r && !r.verification.ok) return { outcome: 'attention', body: `${done}, but verification failed.` };
      const warnings = r?.warnings.length ?? 0;
      if (warnings) return { outcome: 'attention', body: `${done}, with ${plural(warnings, 'warning')}.` };
      return { outcome: 'succeeded', body: `${done}.` };
    }
    case 'site.deploy': {
      const redeploy = meta.mode === 'redeploy';
      if (failed) return failure(`${redeploy ? 'Redeploy' : 'Deploy'} to ${envName}`);
      const branch = str(meta.branch);
      return { outcome: 'succeeded', body: `${redeploy ? 'Redeployed' : 'Deployed'} ${branch ? `${oneLine(branch, 60)} ` : ''}to ${envName} in ${took}.` };
    }
    case 'site.adopt': {
      const reimport = meta.reimport === true;
      if (failed) return failure(reimport ? 'Database re-import' : 'Setup');
      return { outcome: 'succeeded', body: reimport ? `Database re-imported from Local in ${took}.` : `Set up in Navette in ${took}.` };
    }
    case 'site.create': {
      if (failed) return failure('Site creation');
      const result = (job.result ?? {}) as { warnings?: unknown; site?: { environments?: Array<{ name?: unknown }> } };
      const from = meta.source === 'environment' ? str(result.site?.environments?.[0]?.name) : undefined;
      const done = `Site created${from ? ` from ${oneLine(from, 40)}` : ''} in ${took}`;
      const warnings = Array.isArray(result.warnings) ? result.warnings.length : 0;
      if (warnings) return { outcome: 'attention', body: `${done}, with ${plural(warnings, 'warning')}.` };
      return { outcome: 'succeeded', body: `${done}.` };
    }
    case 'runtime.start':
      return failed ? failure('Start') : undefined;
    case TEMPLATE_JOB_KIND: {
      // T76: the site was created (its own notification said so); its template stopped at a step. The step's reason
      // (core's TEMPLATE_STEP_FAILED details) rather than the message, which repeats the step's title.
      if (!failed) return undefined;
      const template = oneLine(str(meta.templateName) ?? 'site', 40);
      const details = job.error?.details;
      const step = isTemplateStepId(details?.step) ? details.step : undefined;
      if (!step) return failure(`The ${template} template`);
      const reason = shortReason({ name: 'Error', message: str(details?.reason) ?? '' }, home ? { home } : {});
      return { outcome: 'failed', body: sentence(`The ${template} template stopped at “${TEMPLATE_STEP_TITLES[step]}”${reason ? `: ${reason}` : ''}`) };
    }
    default:
      return undefined;
  }
}

/** Ends with a period unless it already ends a sentence (or was cut with "…"). */
function sentence(text: string): string {
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/** One line of at most `max` characters, cut at a word when it can be ("…"). */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s:;,.-]+$/, '')}…`;
}
