/*
 * Updates report (contract: .teams/shared/CONTRACTS.md#updates-report): available core, plugin and theme
 * updates per location (the local site + each environment with a shell). READ-ONLY: it never updates,
 * installs, activates or starts anything, and never asks for a protected-environment confirmation.
 *
 * Per location, in order (every command with the global flags `--skip-plugins --skip-themes --context=cli`,
 * valid for all four; `core version` does not load WordPress at all):
 *   wp core version
 *   wp core check-update --format=json --force-check
 *   wp plugin list --format=json --fields=name,title,status,version,update_version
 *   wp theme list  --format=json --fields=name,title,status,version,update_version
 * `--context=cli`: WP-CLI 2.5+ defaults to `auto`, which runs plugin/theme commands in admin context and so
 * logs in the first administrator (a `session_tokens` user meta row created, then deleted on exit; left
 * behind if the process is killed or two run at once). An older WP-CLI that does not know `--context`
 * (always cli context) or `--force-check` says "unknown --<flag> parameter": the command is retried once
 * without that flag, which is then dropped for the rest of the location.
 *
 * `wp plugin list` / `wp theme list` refresh WordPress's own update-check caches (the `update_plugins` /
 * `update_themes` site transients, what the dashboard does twice a day) to fill `update_version`; and with
 * `--skip-plugins` an update a premium plugin injects through its own code is not seen. Nothing else is
 * written: no files, no other options, no user meta.
 *
 * Local: through the runtime's LocalTarget with `readOnly: true`; a site that is not running is
 * `unavailable` / SITE_NOT_RUNNING (checked with `runtime.status`, never started). Remote: WP Engine and
 * SSH hosts through SshTransport (plain-word remote commands, one multiplexed connection, closed at the
 * end); SFTP/FTP hosts have no shell: `unavailable` / NO_SHELL. Locations run concurrently, each with its
 * own timeout (default 60 s): a slow one is `timeout`, the others are unaffected.
 *
 * The last report is cached in `<dataDir>/updates/<siteId>.json` (atomic, 0600, zod-validated);
 * `readUpdatesReport` reads it back for display without re-running.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError, serializeError } from '../errors.js';
import { CancelledError } from '../jobs/index.js';
import type { Job, JobContext, JobManager } from '../jobs/index.js';
import { DdevRuntime } from '../runtime/ddev/index.js';
import type { LocalTarget, RuntimeProvider } from '../runtime/types.js';
import { siteJobKey } from '../sync/history.js';
import { SshTransport } from '../transports/ssh/ssh-transport.js';
import type { TransportOptions } from '../transports/index.js';
import { IdSchema, IsoDateSchema } from '../types/common.js';
import type { Environment, Site } from '../types/site.js';
import { ExecError } from '../util/exec.js';
import type { ExecResult } from '../util/exec.js';
import { atomicWriteFile, isNotFound } from '../util/fs.js';

export const UPDATES_JOB_KIND = 'site.updates';
/** Per-location timeout when none is given. */
export const UPDATES_DEFAULT_TIMEOUT_MS = 60_000;
/** Folder of the cached reports, under the data dir. */
export const UPDATES_DIR = 'updates';

// ---------------------------------------------------------------------------
// Schemas (the cache file and IPC payloads)
// ---------------------------------------------------------------------------

export const UpdatesPluginSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  version: z.string(),
  /** The newest version available, when there is an update. */
  update: z.string().optional(),
  status: z.enum(['active', 'inactive', 'must-use', 'dropin']),
});

export const UpdatesThemeSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  version: z.string(),
  update: z.string().optional(),
  status: z.enum(['active', 'parent', 'inactive']),
});

export const UpdatesLocationSchema = z.object({
  location: z.union([z.literal('local'), z.object({ envId: z.string(), envName: z.string() })]),
  /** `unavailable`: a local site that is not running (SITE_NOT_RUNNING), an SFTP/FTP host (NO_SHELL). */
  status: z.enum(['ok', 'unavailable', 'error', 'timeout']),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  core: z.object({ version: z.string(), update: z.string().optional() }).optional(),
  plugins: z.array(UpdatesPluginSchema).optional(),
  themes: z.array(UpdatesThemeSchema).optional(),
});

export const UpdatesReportSchema = z.object({
  generatedAt: IsoDateSchema,
  locations: z.array(UpdatesLocationSchema),
});

export type UpdatesPlugin = z.infer<typeof UpdatesPluginSchema>;
export type UpdatesTheme = z.infer<typeof UpdatesThemeSchema>;
export type UpdatesLocation = z.infer<typeof UpdatesLocationSchema>;
export type UpdatesLocationStatus = UpdatesLocation['status'];
export type UpdatesReport = z.infer<typeof UpdatesReportSchema>;

// ---------------------------------------------------------------------------
// WP-CLI commands and their output
// ---------------------------------------------------------------------------

/**
 * Global flags on every command: no plugin or theme code runs, and WP-CLI stays in cli context (never
 * admin context, which logs in an administrator: see the header).
 */
export const UPDATES_WP_GLOBAL_FLAGS: readonly string[] = ['--skip-plugins', '--skip-themes', '--context=cli'];
/** Flags an older WP-CLI may not know: on its "unknown --<name> parameter" error, retried without. */
export const UPDATES_OPTIONAL_FLAGS: readonly string[] = ['--context=cli', '--force-check'];
const LIST_FIELDS = '--fields=name,title,status,version,update_version';

/** The WP-CLI argv (without the leading `wp`) of each command, in run order. */
export const UPDATES_WP_COMMANDS = {
  coreVersion: ['core', 'version', ...UPDATES_WP_GLOBAL_FLAGS],
  coreCheck: ['core', 'check-update', '--format=json', '--force-check', ...UPDATES_WP_GLOBAL_FLAGS],
  plugins: ['plugin', 'list', '--format=json', LIST_FIELDS, ...UPDATES_WP_GLOBAL_FLAGS],
  themes: ['theme', 'list', '--format=json', LIST_FIELDS, ...UPDATES_WP_GLOBAL_FLAGS],
} as const satisfies Record<string, readonly string[]>;

/** `<a>` newer than `<b>` (dot-separated numeric parts; a missing part counts as 0, other text as 0). */
function compareWpVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.split(/[.+-]/).map((p) => Number.parseInt(p, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The JSON value in WP-CLI's stdout: the whole output, else its last line that starts with `[` or `{`
 * (PHP notices printed before it are skipped). Undefined when there is none.
 */
function jsonFromOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // fall through: notices before the JSON line
  }
  const lines = text.split('\n').map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.startsWith('[') && !l.startsWith('{')) continue;
    try {
      return JSON.parse(l) as unknown;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function parseFailed(what: string, stdout: string): NavetteError {
  const sample = stdout.trim().split('\n').slice(-2).join(' ').slice(0, 200);
  return new NavetteError('UPDATES_PARSE_FAILED', `Unexpected output from ${what}${sample ? `: ${sample}` : ' (empty)'}`);
}

/** `wp core version`: the version (last non-empty line). Throws UPDATES_PARSE_FAILED. */
export function parseCoreVersion(stdout: string): string {
  const line = stdout.trim().split('\n').pop()?.trim() ?? '';
  if (!/^\d+\.\d+/.test(line)) throw parseFailed('wp core version', stdout);
  return line;
}

const CoreUpdateRowSchema = z.object({ version: z.coerce.string() }).passthrough();

/**
 * `wp core check-update --format=json`: the newest version offered, or undefined when WordPress is up to
 * date (empty output, `[]`, or the "Success: WordPress is at the latest version." of older WP-CLI).
 * Throws UPDATES_PARSE_FAILED on anything else.
 */
export function parseCoreCheckUpdate(stdout: string): string | undefined {
  const text = stdout.trim();
  if (!text || (/^Success:/m.test(text) && !/[[{]/.test(text))) return undefined;
  const rows = z.array(CoreUpdateRowSchema).safeParse(jsonFromOutput(text));
  if (!rows.success) throw parseFailed('wp core check-update', stdout);
  let newest: string | undefined;
  for (const r of rows.data) {
    if (r.version && (newest === undefined || compareWpVersions(r.version, newest) > 0)) newest = r.version;
  }
  return newest;
}

const ListRowSchema = z
  .object({
    name: z.coerce.string(),
    title: z.coerce.string().optional().nullable(),
    status: z.coerce.string().optional().nullable(),
    version: z.coerce.string().optional().nullable(),
    update_version: z.coerce.string().optional().nullable(),
  })
  .passthrough();
type ListRow = z.infer<typeof ListRowSchema>;

function parseListRows(stdout: string, what: string): ListRow[] {
  const rows = z.array(ListRowSchema).safeParse(jsonFromOutput(stdout));
  if (!rows.success) throw parseFailed(what, stdout);
  return rows.data;
}

function common(r: ListRow): { name: string; title?: string; version: string; update?: string } {
  const title = r.title?.trim();
  const update = r.update_version?.trim();
  return {
    name: r.name,
    ...(title ? { title } : {}),
    version: r.version?.trim() ?? '',
    ...(update ? { update } : {}),
  };
}

/** WP-CLI plugin status -> report status (`active-network` is active; anything unknown is inactive). */
export function mapPluginStatus(status: string | null | undefined): UpdatesPlugin['status'] {
  switch (status) {
    case 'active':
    case 'active-network':
      return 'active';
    case 'must-use':
      return 'must-use';
    case 'dropin':
      return 'dropin';
    default:
      return 'inactive';
  }
}

/** WP-CLI theme status -> report status (anything unknown is inactive). */
export function mapThemeStatus(status: string | null | undefined): UpdatesTheme['status'] {
  return status === 'active' || status === 'parent' ? status : 'inactive';
}

/** `wp plugin list --format=json --fields=name,title,status,version,update_version`. */
export function parsePluginList(stdout: string): UpdatesPlugin[] {
  return parseListRows(stdout, 'wp plugin list').map((r) => ({ ...common(r), status: mapPluginStatus(r.status) }));
}

/** `wp theme list --format=json --fields=name,title,status,version,update_version`. */
export function parseThemeList(stdout: string): UpdatesTheme[] {
  return parseListRows(stdout, 'wp theme list').map((r) => ({ ...common(r), status: mapThemeStatus(r.status) }));
}

/** Updates found in a report (or one location): how many plugins/themes have one, and whether core does. */
export function countUpdates(from: UpdatesReport | UpdatesLocation): { core: number; plugins: number; themes: number } {
  const locations = 'locations' in from ? from.locations : [from];
  const n = { core: 0, plugins: 0, themes: 0 };
  for (const l of locations) {
    if (l.core?.update) n.core++;
    n.plugins += l.plugins?.filter((p) => p.update).length ?? 0;
    n.themes += l.themes?.filter((t) => t.update).length ?? 0;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

/** `<dataDir>/updates/<siteId>.json`. */
export function updatesReportFile(dataDir: string, siteId: string): string {
  if (!IdSchema.safeParse(siteId).success) throw new NavetteError('INVALID_ID', `invalid site id "${siteId}"`);
  return path.join(dataDir, UPDATES_DIR, `${siteId}.json`);
}

/** Write the report as the site's last one (atomic, mode 0600, validated first). */
export async function writeUpdatesReport(dataDir: string, siteId: string, report: UpdatesReport): Promise<void> {
  const valid = UpdatesReportSchema.parse(report);
  await atomicWriteFile(updatesReportFile(dataDir, siteId), `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600 });
}

/** The site's last report, or undefined when there is none or the file is not a valid report. */
export async function readUpdatesReport(dataDir: string, siteId: string): Promise<UpdatesReport | undefined> {
  if (!IdSchema.safeParse(siteId).success) return undefined;
  let text: string;
  try {
    text = await readFile(updatesReportFile(dataDir, siteId), 'utf8');
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = UpdatesReportSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

/** What the report needs from an environment with a shell (SshTransport implements it). */
export interface UpdatesRemote {
  connect(ctx: JobContext): Promise<void>;
  /** WP-CLI in the remote root; `args` exclude the leading `wp` and are plain words. */
  wp(args: string[], ctx: JobContext | undefined, opts?: { timeoutMs?: number; stdoutLevel?: 'debug'; stderrLevel?: 'debug' }): Promise<ExecResult>;
  close(): Promise<void>;
}

export interface UpdatesReportOptions {
  /** The local site's WP-CLI (default `runtime.localTarget(site)`). */
  local?: LocalTarget;
  /** `status` says whether the local site runs (it is never started); default a DdevRuntime. */
  runtime?: Pick<RuntimeProvider, 'status' | 'localTarget'>;
  /** Environment ids to check (default all). The local site is always checked. */
  environments?: string[];
  /** Navette data dir: the report is cached in `<dataDir>/updates/<siteId>.json`. */
  dataDir: string;
  transportOptions?: TransportOptions;
  /** Per location (default 60 000). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** The remote side of an environment with a shell (default an SshTransport; tests inject fakes). */
  remote?: (env: Environment) => UpdatesRemote;
  /** Clock for `generatedAt` (tests). */
  now?: () => Date;
}

/** Location codes that mean `unavailable` rather than `error`. */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set(['SITE_NOT_RUNNING', 'NO_SHELL']);
/** Once a location timed out, how long its cleanup (killing the command, closing ssh) may still take. */
const TIMEOUT_CLEANUP_GRACE_MS = 5_000;

type WpRunner = (args: readonly string[], ctx: JobContext, timeoutMs: number) => Promise<ExecResult>;
type Collected = Pick<UpdatesLocation, 'core' | 'plugins' | 'themes'>;

function locationName(l: UpdatesLocation['location']): string {
  return l === 'local' ? 'local' : l.envName;
}

/** The last few stderr lines (what WP-CLI says went wrong). */
function stderrTail(err: ExecError): string {
  return (err.result?.stderr ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 500);
}

/** A failed WP-CLI command as a location error (codes for the usual causes, the stderr tail as message). */
function commandError(what: string, err: unknown): unknown {
  if (!(err instanceof ExecError) || err.code !== 'EXEC_NONZERO') return err;
  const tail = stderrTail(err);
  let code = 'WP_CLI_FAILED';
  if (/does not seem to be a WordPress installation/i.test(tail)) code = 'NOT_WORDPRESS';
  else if (/command not found|not a registered wp command/i.test(tail)) code = 'WP_CLI_MISSING';
  else if (/not currently running/i.test(tail)) code = 'SITE_NOT_RUNNING';
  return new NavetteError(code, `${what} failed: ${tail || err.message.split('\n')[0]}`, { cause: err });
}

/** The optional flags of `argv` that WP-CLI's error says it does not know ("unknown --<name> parameter"). */
function unknownOptionalFlags(err: unknown, argv: readonly string[]): string[] {
  if (!(err instanceof ExecError) || err.code !== 'EXEC_NONZERO') return [];
  const stderr = err.result?.stderr ?? '';
  return argv.filter((a) => UPDATES_OPTIONAL_FLAGS.includes(a) && new RegExp(`unknown ${a.split('=')[0]} parameter`, 'i').test(stderr));
}

/** The four commands, in order; what they gave so far stays in `out` when a later one fails. */
async function collect(wp: WpRunner, ctx: JobContext, out: Collected, deadline: number): Promise<void> {
  /** Optional flags this WP-CLI does not know (see the header): left out of the location's later commands. */
  const dropped = new Set<string>();
  const run = async (what: string, args: readonly string[]): Promise<string> => {
    for (;;) {
      const argv = args.filter((a) => !dropped.has(a));
      const t0 = Date.now();
      try {
        const r = await wp(argv, ctx, Math.max(1_000, deadline - Date.now()));
        ctx.debug(`${what}: ${Date.now() - t0} ms`);
        return r.stdout;
      } catch (err) {
        const unknown = unknownOptionalFlags(err, argv);
        if (unknown.length === 0) throw commandError(what, err);
        ctx.debug(`${what}: this WP-CLI does not know ${unknown.join(' ')}: retrying without`);
        for (const f of unknown) dropped.add(f);
      }
    }
  };
  const version = parseCoreVersion(await run('wp core version', UPDATES_WP_COMMANDS.coreVersion));
  out.core = { version };
  // Without --force-check (old WP-CLI): the cached check, which WordPress refreshes every 12 h.
  const check = await run('wp core check-update', UPDATES_WP_COMMANDS.coreCheck);
  const update = parseCoreCheckUpdate(check);
  if (update && compareWpVersions(update, version) > 0) out.core = { version, update };
  out.plugins = parsePluginList(await run('wp plugin list', UPDATES_WP_COMMANDS.plugins));
  out.themes = parseThemeList(await run('wp theme list', UPDATES_WP_COMMANDS.themes));
}

/** A context for one location: its own signal (timeout), log lines prefixed with the location. */
function locationContext(parent: JobContext, name: string, signal: AbortSignal): JobContext {
  const tag = (m: string): string => `[${name}] ${m}`;
  return {
    jobId: parent.jobId,
    signal,
    log: (level, message, o) => parent.log(level, tag(message), o),
    debug: (m) => parent.debug(tag(m)),
    info: (m) => parent.info(tag(m)),
    warn: (m) => parent.warn(tag(m)),
    error: (m) => parent.error(tag(m)),
    progress: () => undefined,
    step: async (_title, fn) => await fn(),
    addSecret: (s) => parent.addSecret(s),
    throwIfCancelled: () => {
      if (signal.aborted) throw new CancelledError();
    },
  };
}

/** A context that logs nothing (updatesReport called outside a job). */
function quietContext(signal: AbortSignal): JobContext {
  const noop = (): void => undefined;
  return {
    jobId: 'updates-report',
    signal,
    log: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    progress: noop,
    step: async (_title, fn) => await fn(),
    addSecret: noop,
    throwIfCancelled: () => {
      if (signal.aborted) throw new CancelledError();
    },
  };
}

type Outcome = { kind: 'done' } | { kind: 'failed'; err: unknown } | { kind: 'timeout' };

function isTimeout(err: unknown): boolean {
  return err instanceof ExecError && err.code === 'EXEC_TIMEOUT';
}

/** Resolves when `p` settles or after `ms`, whichever comes first (never rejects). */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p.catch(() => undefined), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

function secondsOf(ms: number): string {
  return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0);
}

/**
 * One location under its own deadline: `body` fills `out` and gets a signal that aborts at the deadline
 * (or when `outer` does). A timeout stops waiting at the deadline: the location is `timeout`, with what
 * it had collected by then; its commands are killed (cleanup gets a short grace).
 */
async function runLocation(
  location: UpdatesLocation['location'],
  log: JobContext,
  outer: AbortSignal,
  timeoutMs: number,
  body: (ctx: JobContext, out: Collected, deadline: number) => Promise<void>,
): Promise<UpdatesLocation> {
  const name = locationName(location);
  const ac = new AbortController();
  const relay = (): void => ac.abort(outer.reason);
  if (outer.aborted) relay();
  else outer.addEventListener('abort', relay, { once: true });
  const out: Collected = {};
  const t0 = Date.now();
  const work: Promise<Outcome> = body(locationContext(log, name, ac.signal), out, t0 + timeoutMs).then(
    () => ({ kind: 'done' }),
    (err: unknown) => ({ kind: 'failed', err }),
  );
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<Outcome>((resolve) => (timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)));
  let outcome: Outcome;
  try {
    outcome = await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', relay);
  }
  if (outcome.kind === 'timeout') {
    ac.abort(new NavetteError('UPDATES_TIMEOUT', `${name}: timed out`));
    await settleWithin(work, TIMEOUT_CLEANUP_GRACE_MS);
  }

  const took = secondsOf(Date.now() - t0);
  const result: UpdatesLocation = {
    location,
    status: 'ok',
    ...(out.core ? { core: { ...out.core } } : {}),
    ...(out.plugins ? { plugins: [...out.plugins] } : {}),
    ...(out.themes ? { themes: [...out.themes] } : {}),
  };
  if (outcome.kind === 'done') {
    const n = countUpdates(result);
    log.info(`${name}: checked in ${took} s (${n.core ? 'core update, ' : ''}${n.plugins} plugin and ${n.themes} theme updates)`);
    return result;
  }
  if (outcome.kind === 'timeout' || isTimeout(outcome.err)) {
    log.info(`${name}: no answer within ${secondsOf(timeoutMs)} s`);
    return { ...result, status: 'timeout', error: { code: 'UPDATES_TIMEOUT', message: `No answer within ${secondsOf(timeoutMs)} s` } };
  }
  const e = serializeError(outcome.err);
  const code = e.code ?? 'UPDATES_CHECK_FAILED';
  const status: UpdatesLocationStatus = UNAVAILABLE_CODES.has(code) ? 'unavailable' : 'error';
  log.info(`${name}: ${status}: ${e.message}`);
  return { ...result, status, error: { code, message: e.message } };
}

function selectEnvironments(site: Site, ids: readonly string[] | undefined): Environment[] {
  if (!ids) return site.environments;
  for (const id of ids) {
    if (!site.environments.some((e) => e.id === id)) {
      throw new NavetteError('ENV_NOT_FOUND', `site "${site.slug}" has no environment with id "${id}"`);
    }
  }
  return site.environments.filter((e) => ids.includes(e.id));
}

/**
 * Available core, plugin and theme updates of the local site and of the site's environments (all, or
 * `opts.environments`), read-only; see the header. Every location gets a result (`ok`, `unavailable`,
 * `error` or `timeout`): only a cancel (`opts.signal` / the job) makes it throw. The report is cached as
 * the site's last one (a failed cache write is a warning). Run it as a job with `enqueueUpdatesReport`.
 */
export async function updatesReport(site: Site, opts: UpdatesReportOptions, ctx?: JobContext): Promise<UpdatesReport> {
  const signal = ctx && opts.signal ? AbortSignal.any([ctx.signal, opts.signal]) : (ctx?.signal ?? opts.signal ?? new AbortController().signal);
  const log = ctx ?? quietContext(signal);
  const timeoutMs = opts.timeoutMs ?? UPDATES_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new NavetteError('INVALID_OPTIONS', 'timeoutMs must be a positive number');
  const envs = selectEnvironments(site, opts.environments);
  const runtime = opts.runtime ?? new DdevRuntime();
  if (signal.aborted) throw new CancelledError();

  const total = 1 + envs.length;
  let done = 0;
  log.info(`Checking for updates (read-only): ${['local', ...envs.map((e) => e.name)].join(', ')}`);
  log.progress(0, total, { unit: 'location' });
  const finished = (r: UpdatesLocation): UpdatesLocation => {
    log.progress(++done, total, { unit: 'location', message: locationName(r.location) });
    return r;
  };

  const local = runLocation('local', log, signal, timeoutMs, async (lctx, out, deadline) => {
    const status = await runtime.status(site);
    if (status.state !== 'running') {
      throw new NavetteError('SITE_NOT_RUNNING', `${site.name} is not running (${status.state}): start it to check its updates`);
    }
    const target = opts.local ?? runtime.localTarget(site);
    await collect((args, c, t) => target.wp([...args], c, { readOnly: true, timeoutMs: t }), lctx, out, deadline);
  }).then(finished);

  const remotes = envs.map(async (env): Promise<UpdatesLocation> => {
    const location = { envId: env.id, envName: env.name };
    if (env.host.type === 'sftp' || env.host.type === 'ftp') {
      const kind = env.host.type.toUpperCase();
      log.info(`${env.name}: unavailable: ${kind} has no shell`);
      return finished({ location, status: 'unavailable', error: { code: 'NO_SHELL', message: `Not available without a shell (${kind})` } });
    }
    return finished(
      await runLocation(location, log, signal, timeoutMs, async (lctx, out, deadline) => {
        const remote = opts.remote?.(env) ?? new SshTransport(env, opts.transportOptions?.ssh);
        try {
          await remote.connect(lctx);
          await collect((args, c, t) => remote.wp([...args], c, { timeoutMs: t, stdoutLevel: 'debug', stderrLevel: 'debug' }), lctx, out, deadline);
        } finally {
          await remote.close().catch(() => undefined);
        }
      }),
    );
  });

  const locations = await Promise.all([local, ...remotes]);
  if (signal.aborted) throw new CancelledError();
  const report: UpdatesReport = { generatedAt: (opts.now?.() ?? new Date()).toISOString(), locations };
  try {
    await writeUpdatesReport(opts.dataDir, site.id, report);
  } catch (err) {
    log.warn(`Could not cache the updates report: ${err instanceof Error ? err.message : String(err)}`);
  }
  return report;
}

/** `updatesReport` as a job (kind `site.updates`), exclusive with the site's other jobs. */
export function enqueueUpdatesReport(jobs: JobManager, site: Site, opts: UpdatesReportOptions): Job<UpdatesReport> {
  return jobs.enqueue(UPDATES_JOB_KIND, (ctx) => updatesReport(site, opts, ctx), {
    title: `${site.name}: check for updates`,
    exclusiveKey: siteJobKey(site.id),
    meta: { siteId: site.id },
  });
}
