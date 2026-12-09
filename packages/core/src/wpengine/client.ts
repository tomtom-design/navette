/*
 * WP Engine Hosting Platform API client (https://api.wpengineapi.com/v1, HTTP basic auth).
 * Field names follow the public OpenAPI spec (api.wpengineapi.com/v1/swagger): `Installation`
 * {id, name, environment, site.id, primary_domain, cname, php_version, status}, pages {next, count, results}
 * with limit (max 100) / offset, `Backup` {id, status: requested|in_progress|completed|aborted} as documented at
 * developers.wpengine.com/docs/managed-hosting-platform/api/reference/operations/{createbackup,showbackup}/.
 * In production the create-backup response has been seen with `status` missing or empty despite being
 * documented as required: treated as `requested`. A poll's `status` may likewise be missing/empty (treated
 * as still running, logged as "unknown"); undocumented `failed` /
 * `cancelled` are treated as a failed backup point (defensively), like the documented `aborted`.
 *
 * Methods take install NAMES; API paths use install ids, resolved through GET /installs (cached).
 * Credentials are secret references resolved lazily on the first call; they never appear in errors.
 * A 401 (the credentials themselves rejected, as opposed to a 403 access problem) drops the cached
 * credentials, evicts the secret refs they came from (stale value, or the wrong 1Password account), and
 * retries the request exactly once with freshly resolved credentials. Safe for every method here
 * (including the POSTs createBackup/purgeCache): a 401 means the API refused the request before acting
 * on it, so nothing was done the first time.
 */
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import { CancelledError } from '../jobs/job.js';
import type { JobContext } from '../jobs/job.js';
import { isSecretRef } from '../secrets/refs.js';
import { evictSecret as defaultEvictSecret, resolveSecret as defaultResolveSecret } from '../secrets/resolver.js';
import type { ResolveSecretOptions } from '../secrets/resolver.js';
import { WPE_INSTALL_RE } from '../types/common.js';
import type { Environment } from '../types/site.js';
import { createRedactor } from '../util/redact.js';
import type { Redactor } from '../util/redact.js';
import { WpeApiSettingsSchema } from './settings.js';
import type { WpeApiSettings } from './settings.js';

export const WPE_API_BASE_URL = 'https://api.wpengineapi.com/v1';
/** Largest page the API serves. */
const PAGE_LIMIT = 100;
const MAX_PAGES = 1000;

export type WpeApiErrorCode =
  | 'WPE_API_AUTH'
  | 'WPE_API_NOT_FOUND'
  | 'WPE_API_RATE_LIMITED'
  | 'WPE_API_HTTP'
  | 'WPE_API_NETWORK'
  /** Additive to the contract: a backup point WP Engine reports as `aborted`/`failed`/`cancelled` (or cannot be requested). */
  | 'WPE_BACKUP_FAILED'
  /** Additive to the contract: backup point not completed within `timeoutMs`. */
  | 'WPE_BACKUP_TIMEOUT'
  /** Additive to the contract: settings rejected by WpeApiSettingsSchema. */
  | 'WPE_API_SETTINGS_INVALID';

export class WpeApiError extends NavetteError {
  /** HTTP status, when the API answered. */
  readonly status: number | undefined;

  constructor(code: WpeApiErrorCode, message: string, opts: { status?: number; details?: Record<string, unknown> } = {}) {
    super(code, message, opts.details ? { details: opts.details } : undefined);
    this.name = 'WpeApiError';
    this.status = opts.status;
  }
}

export type WpeEnvironmentName = 'production' | 'staging' | 'development';
export type WpeCacheType = 'object' | 'page' | 'cdn';
export type WpeBackupStatus = 'requested' | 'in_progress' | 'completed' | 'aborted' | 'failed' | 'cancelled' | 'unknown';

export interface WpeInstall {
  id: string;
  name: string;
  environment: WpeEnvironmentName | null;
  /** WP Engine site id (Local's remoteSiteId). */
  siteId: string | null;
  siteName?: string;
  primaryDomain?: string;
  cname?: string;
  phpVersion?: string;
  status?: string;
}

export interface WpeBackup {
  id: string;
  /** A WpeBackupStatus; kept as a string so a new API status does not break parsing. */
  status: string;
  description?: string;
  createdAt?: string;
  completedAt?: string;
}

export interface WpeCallOptions {
  signal?: AbortSignal;
  /** Job context: credentials are registered as job secrets; rate-limit waits and backup progress are logged. */
  ctx?: JobContext;
}

export interface WaitForBackupOptions extends WpeCallOptions {
  timeoutMs: number;
  /** Delay between status checks (default 10 s). */
  pollIntervalMs?: number;
}

export interface WpeApiClient {
  /** Address WP Engine emails when a backup point completes; backup points need one. Not secret. */
  readonly notificationEmail: string | undefined;
  /** GET /accounts: proves the credentials work. Never echoes them. */
  testConnection(opts?: WpeCallOptions): Promise<{ ok: true; accountCount: number }>;
  /** Every install visible to the API user (all pages), optionally only those of one WP Engine site. */
  listInstalls(filter?: { siteId?: string }, opts?: WpeCallOptions): Promise<WpeInstall[]>;
  createBackup(installName: string, description: string, opts?: WpeCallOptions): Promise<{ id: string }>;
  /** Poll until `completed`. Rejects WPE_BACKUP_FAILED (aborted), WPE_BACKUP_TIMEOUT, or the cancellation. */
  waitForBackup(installName: string, backupId: string, opts: WaitForBackupOptions): Promise<WpeBackup>;
  purgeCache(installName: string, type: WpeCacheType, opts?: WpeCallOptions): Promise<void>;
}

export interface WpeApiClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Secret resolution (default: the process-wide resolver, 1Password / Keychain). */
  resolveSecret?: (ref: string, opts?: ResolveSecretOptions) => Promise<string>;
  /** Forgets a reference's cached value (default: the process-wide resolver's). Called once on a 401. */
  evictSecret?: (ref: string) => void;
  /** Per-request timeout (default 30 s). */
  requestTimeoutMs?: number;
  /** Longest Retry-After honoured on a 429 (default 120 s); longer waits fail with WPE_API_RATE_LIMITED. */
  maxRetryAfterMs?: number;
  /** Test hooks. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Response shapes (validated: zod at every boundary)
// ---------------------------------------------------------------------------

const optionalString = z.string().nullable().optional();

const RawInstallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  environment: optionalString,
  site: z.object({ id: z.string().min(1), name: optionalString }).nullable().optional(),
  primary_domain: optionalString,
  cname: optionalString,
  php_version: optionalString,
  status: optionalString,
});
type RawInstall = z.infer<typeof RawInstallSchema>;

const RawAccountSchema = z.object({ id: z.string() });

/**
 * POST /installs/{id}/backups (202 Accepted). Docs require `status`, but a real response has been seen
 * with it missing or empty: default to the initial `requested` state rather than fail the push. `id` is
 * documented as a string (uuid); a bare number is also accepted and converted, in case a differently
 * configured account ever returns one.
 */
const RawCreateBackupSchema = z.object({
  id: z.preprocess((v) => (typeof v === 'number' ? String(v) : v), z.string().min(1)),
  // Only the id matters here: any other status shape (missing, null, empty, not a string) reads as `requested`.
  status: z.unknown().optional().transform((s) => (typeof s === 'string' && s.length > 0 ? s : 'requested')),
});

/** GET /installs/{id}/backups/{backup_id}: same shape, but `status` is read as-is (see `toBackup`). */
const RawBackupStatusSchema = z.object({
  id: z.string().min(1),
  status: optionalString,
  description: optionalString,
  create_time: optionalString,
  complete_time: optionalString,
});

function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({ next: optionalString, count: z.number().optional(), results: z.array(item) });
}

const WPE_ENVIRONMENTS: readonly WpeEnvironmentName[] = ['production', 'staging', 'development'];

function toInstall(raw: RawInstall): WpeInstall {
  const env = WPE_ENVIRONMENTS.find((e) => e === raw.environment) ?? null;
  const install: WpeInstall = { id: raw.id, name: raw.name, environment: env, siteId: raw.site?.id ?? null };
  if (raw.site?.name) install.siteName = raw.site.name;
  if (raw.primary_domain) install.primaryDomain = raw.primary_domain;
  if (raw.cname) install.cname = raw.cname;
  if (raw.php_version) install.phpVersion = raw.php_version;
  if (raw.status) install.status = raw.status;
  return install;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

interface Credentials {
  header: string;
  /** Values to redact (password, basic token, resolved user). */
  secrets: string[];
  redact: Redactor;
}

export function createWpeApiClient(settings: WpeApiSettings, opts: WpeApiClientOptions = {}): WpeApiClient {
  const parsed = WpeApiSettingsSchema.safeParse(settings);
  if (!parsed.success) {
    // Issue messages never contain the input values (a reference field may hold a pasted secret).
    const fields = parsed.error.issues.map((i) => `${i.path.join('.') || 'settings'}: ${i.message}`).join('; ');
    throw new WpeApiError('WPE_API_SETTINGS_INVALID', `Invalid WP Engine API settings (${fields})`);
  }
  return new HttpWpeApiClient(parsed.data, opts);
}

class HttpWpeApiClient implements WpeApiClient {
  readonly notificationEmail: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly resolve: (ref: string, opts?: ResolveSecretOptions) => Promise<string>;
  private readonly evictCache: (ref: string) => void;
  private readonly requestTimeoutMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private creds: Promise<Credentials> | undefined;
  /** install name → install id */
  private readonly installIds = new Map<string, string>();

  constructor(
    private readonly settings: WpeApiSettings,
    opts: WpeApiClientOptions,
  ) {
    this.notificationEmail = settings.notificationEmail;
    this.fetchImpl = opts.fetch ?? fetch;
    this.baseUrl = (opts.baseUrl ?? WPE_API_BASE_URL).replace(/\/+$/, '');
    this.resolve = opts.resolveSecret ?? defaultResolveSecret;
    this.evictCache = opts.evictSecret ?? defaultEvictSecret;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? 120_000;
    this.sleep = opts.sleep ?? abortableSleep;
    this.now = opts.now ?? Date.now;
  }

  async testConnection(opts: WpeCallOptions = {}): Promise<{ ok: true; accountCount: number }> {
    const page = await this.getJson(`/accounts?limit=${PAGE_LIMIT}&offset=0`, pageSchema(RawAccountSchema), opts);
    return { ok: true, accountCount: page.count ?? page.results.length };
  }

  async listInstalls(filter: { siteId?: string } = {}, opts: WpeCallOptions = {}): Promise<WpeInstall[]> {
    const raw = await this.getAllPages('/installs', {}, RawInstallSchema, opts);
    const installs = raw.map(toInstall);
    this.remember(installs);
    return filter.siteId ? installs.filter((i) => i.siteId === filter.siteId) : installs;
  }

  async createBackup(installName: string, description: string, opts: WpeCallOptions = {}): Promise<{ id: string }> {
    const email = this.notificationEmail;
    if (!email) {
      throw new WpeApiError('WPE_BACKUP_FAILED', 'WP Engine needs a notification email to create a backup point: set one in the WP Engine API settings');
    }
    const id = await this.installId(installName, opts);
    const body = { description: description.slice(0, 500), notification_emails: [email] };
    const backup = await this.requestJson('POST', `/installs/${encodeURIComponent(id)}/backups`, RawCreateBackupSchema, { ...opts, body, isBackupBody: true });
    return { id: backup.id };
  }

  async waitForBackup(installName: string, backupId: string, opts: WaitForBackupOptions): Promise<WpeBackup> {
    const id = await this.installId(installName, opts);
    const signal = signalOf(opts);
    const interval = opts.pollIntervalMs ?? 10_000;
    const deadline = this.now() + opts.timeoutMs;
    let lastStatus: string | undefined;
    for (;;) {
      const raw = await this.getJson(`/installs/${encodeURIComponent(id)}/backups/${encodeURIComponent(backupId)}`, RawBackupStatusSchema, opts, true);
      const backup = toBackup(raw);
      if (backup.status !== lastStatus) {
        opts.ctx?.info(`WP Engine backup point ${backup.id} on ${installName}: ${backup.status}`);
        lastStatus = backup.status;
      }
      if (backup.status === 'completed') return backup;
      if (BACKUP_FAILURE_STATUSES.has(backup.status)) {
        throw new WpeApiError('WPE_BACKUP_FAILED', `WP Engine ${backup.status} backup point ${backup.id} of ${installName}: check the install in the WP Engine portal`, {
          details: { backupId: backup.id, status: backup.status },
        });
      }
      const left = deadline - this.now();
      if (left <= 0) {
        throw new WpeApiError(
          'WPE_BACKUP_TIMEOUT',
          `WP Engine backup point ${backup.id} of ${installName} is still "${backup.status}" after ${Math.round(opts.timeoutMs / 1000)} s`,
          { details: { backupId: backup.id, status: backup.status } },
        );
      }
      await this.sleep(Math.min(interval, left), signal);
    }
  }

  async purgeCache(installName: string, type: WpeCacheType, opts: WpeCallOptions = {}): Promise<void> {
    if (!['object', 'page', 'cdn'].includes(type)) throw new WpeApiError('WPE_API_HTTP', `Unknown WP Engine cache type "${String(type)}"`);
    const id = await this.installId(installName, opts);
    await this.request('POST', `/installs/${encodeURIComponent(id)}/purge_cache`, { ...opts, body: { type } });
  }

  // -------------------------------------------------------------------------

  private remember(installs: readonly WpeInstall[]): void {
    for (const i of installs) this.installIds.set(i.name, i.id);
  }

  private async installId(name: string, opts: WpeCallOptions): Promise<string> {
    if (!WPE_INSTALL_RE.test(name)) throw new WpeApiError('WPE_API_NOT_FOUND', `"${name}" is not a valid WP Engine install name`);
    const cached = this.installIds.get(name);
    if (cached) return cached;
    // `names` narrows the listing server-side; matching stays exact here.
    const raw = await this.getAllPages('/installs', { names: name }, RawInstallSchema, opts);
    this.remember(raw.map(toInstall));
    const id = this.installIds.get(name);
    if (!id) {
      throw new WpeApiError('WPE_API_NOT_FOUND', `WP Engine install "${name}" is not visible to these API credentials: check the install name and the API user's access`);
    }
    return id;
  }

  private credentials(opts: WpeCallOptions): Promise<Credentials> {
    if (!this.creds) {
      const signal = signalOf(opts);
      const ropts: ResolveSecretOptions = signal ? { signal } : {};
      const pending = (async (): Promise<Credentials> => {
        const userIsRef = isSecretRef(this.settings.user);
        const user = userIsRef ? (await this.resolve(this.settings.user, ropts)).trim() : this.settings.user;
        const password = await this.resolve(this.settings.password, ropts);
        const token = Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
        const secrets = [password, token, ...(userIsRef ? [user] : [])];
        return { header: `Basic ${token}`, secrets, redact: createRedactor(secrets) };
      })();
      this.creds = pending;
      pending.catch(() => {
        if (this.creds === pending) this.creds = undefined; // retry later (e.g. Touch ID dismissed)
      });
    }
    return this.creds;
  }

  /** Drop the cached credentials and evict the secret refs they came from (a 401: the value may be stale or wrong). */
  private evictCredentials(): void {
    if (isSecretRef(this.settings.user)) this.evictCache(this.settings.user);
    this.evictCache(this.settings.password);
    this.creds = undefined;
  }

  private async getAllPages<T extends z.ZodType>(path: string, query: Record<string, string>, item: T, opts: WpeCallOptions): Promise<z.infer<T>[]> {
    const out: z.infer<T>[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const qs = new URLSearchParams({ ...query, limit: String(PAGE_LIMIT), offset: String(offset) });
      const body = await this.getJson(`${path}?${qs.toString()}`, pageSchema(item), opts);
      out.push(...(body.results as z.infer<T>[]));
      if (!body.next || body.results.length === 0) return out;
      offset += body.results.length;
    }
    throw new WpeApiError('WPE_API_HTTP', `WP Engine API pagination did not end after ${MAX_PAGES} pages (GET ${path})`);
  }

  private getJson<T extends z.ZodType>(pathQuery: string, schema: T, opts: WpeCallOptions, isBackupBody = false): Promise<z.infer<T>> {
    return this.requestJson('GET', pathQuery, schema, { ...opts, isBackupBody });
  }

  private async requestJson<T extends z.ZodType>(
    method: 'GET' | 'POST',
    pathQuery: string,
    schema: T,
    opts: WpeCallOptions & { body?: unknown; isBackupBody?: boolean },
  ): Promise<z.infer<T>> {
    const { text, label } = await this.request(method, pathQuery, opts);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new WpeApiError('WPE_API_HTTP', `Unexpected (non-JSON) response from the WP Engine API (${label})`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw unexpectedShapeError(json, parsed.error, label, Boolean(opts.isBackupBody));
    }
    return parsed.data;
  }

  /**
   * One API call: a single retry after a 429 that carries a usable Retry-After, and (independently) a
   * single retry after a 401 with freshly resolved credentials. A 401 on the retry throws as usual.
   */
  private async request(method: 'GET' | 'POST', pathQuery: string, opts: WpeCallOptions & { body?: unknown }): Promise<{ text: string; label: string }> {
    const label = `${method} ${pathQuery.split('?')[0] ?? pathQuery}`;
    const signal = signalOf(opts);
    for (let authAttempt = 0; ; authAttempt++) {
      const creds = await this.credentials(opts);
      for (const s of creds.secrets) opts.ctx?.addSecret(s);
      for (let attempt = 0; ; attempt++) {
        const res = await this.send(method, pathQuery, creds, label, opts.body, signal);
        if (res.status === 429) {
          const waitMs = parseRetryAfter(res.headers.get('retry-after'), this.now());
          const said = await serverMessage(res, creds.redact);
          if (attempt === 0 && waitMs !== undefined && waitMs <= this.maxRetryAfterMs) {
            opts.ctx?.info(`WP Engine API rate limit (${label}): retrying in ${Math.ceil(waitMs / 1000)} s`);
            await this.sleep(waitMs, signal);
            continue;
          }
          throw new WpeApiError('WPE_API_RATE_LIMITED', `WP Engine API rate limit reached (${label})${said ? `: ${said}` : ''}: try again later`, {
            status: 429,
            ...(waitMs !== undefined ? { details: { retryAfterMs: waitMs } } : {}),
          });
        }
        if (res.status === 401 && authAttempt === 0) {
          opts.ctx?.info(`WP Engine API rejected the credentials (${label}): resolving them again`);
          this.evictCredentials();
          break; // re-resolve credentials in the outer loop and retry once
        }
        if (!res.ok) throw await httpError(res, label, creds.redact);
        try {
          return { text: await res.text(), label };
        } catch (err) {
          if (signal?.aborted) throw abortReason(signal);
          throw new WpeApiError('WPE_API_NETWORK', `Lost the connection to the WP Engine API while reading the response (${label}): ${creds.redact(errorText(err))}`);
        }
      }
    }
  }

  private async send(method: string, pathQuery: string, creds: Credentials, label: string, body: unknown, signal: AbortSignal | undefined): Promise<Response> {
    const headers: Record<string, string> = { Authorization: creds.header, Accept: 'application/json', 'User-Agent': 'Navette' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${pathQuery}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // Never follow redirects with the Authorization header.
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) throw abortReason(signal);
      if (timeout.aborted) {
        throw new WpeApiError('WPE_API_NETWORK', `The WP Engine API did not answer within ${Math.round(this.requestTimeoutMs / 1000)} s (${label})`);
      }
      throw new WpeApiError('WPE_API_NETWORK', `Cannot reach the WP Engine API (${label}): ${creds.redact(errorText(err))}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Installs of the environment's WP Engine site (`wpeSiteId`), best match for the environment name first. */
export async function resolveInstallCandidates(client: WpeApiClient, env: Environment, opts?: WpeCallOptions): Promise<WpeInstall[]> {
  if (env.host.type !== 'wpengine' || !env.host.wpeSiteId) return [];
  const installs = await client.listInstalls({ siteId: env.host.wpeSiteId }, opts);
  const wanted = wpeEnvironmentFor(env.name);
  const rank = (i: WpeInstall): number => (wanted && i.environment === wanted ? 0 : 1);
  return [...installs].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** WP Engine environment matching a Navette/Local environment name. */
export function wpeEnvironmentFor(envName: string): WpeEnvironmentName | undefined {
  const n = envName.trim().toLowerCase();
  if (['production', 'prod', 'live'].includes(n)) return 'production';
  if (['staging', 'stage', 'stg'].includes(n)) return 'staging';
  if (['development', 'dev', 'develop'].includes(n)) return 'development';
  return undefined;
}

/** Statuses treated as a failed backup point: the documented `aborted`, plus `failed` / `cancelled` defensively (not documented). */
const BACKUP_FAILURE_STATUSES = new Set(['aborted', 'failed', 'cancelled']);

function toBackup(raw: z.infer<typeof RawBackupStatusSchema>): WpeBackup {
  // A missing/empty status is still-running, not a parse failure: logged and polled as "unknown".
  const status = raw.status && raw.status.length > 0 ? raw.status : 'unknown';
  const b: WpeBackup = { id: raw.id, status };
  if (raw.description) b.description = raw.description;
  if (raw.create_time) b.createdAt = raw.create_time;
  if (raw.complete_time) b.completedAt = raw.complete_time;
  return b;
}

/**
 * WPE_API_HTTP details for an unexpected response shape: field names and zod issue paths/codes only
 * (never the body's values, which may hold personal data), plus the received `status` for a backup
 * endpoint when it is a short string.
 */
function unexpectedShapeError(json: unknown, error: z.ZodError, label: string, isBackupBody: boolean): WpeApiError {
  const where = error.issues[0]?.path.join('.') ?? '';
  const details: Record<string, unknown> = { issues: error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) };
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    details.fields = Object.keys(json);
    if (isBackupBody) {
      const status = (json as Record<string, unknown>).status;
      if (typeof status === 'string' && status.length <= 40) details.status = status;
    }
  }
  return new WpeApiError('WPE_API_HTTP', `Unexpected response shape from the WP Engine API (${label}${where ? `: ${where}` : ''})`, { details });
}

function signalOf(opts: WpeCallOptions): AbortSignal | undefined {
  return opts.signal ?? opts.ctx?.signal;
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name !== 'TimeoutError' ? reason : new CancelledError();
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? err.cause.message : undefined;
    return cause ? `${err.message} (${cause})` : err.message;
  }
  return String(err);
}

/** Retry-After as delay in ms (delta-seconds or HTTP date); undefined when absent/unparseable. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

async function serverMessage(res: Response, redact: Redactor): Promise<string> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return '';
  }
  let msg = '';
  try {
    const json = JSON.parse(text) as { message?: unknown };
    if (typeof json.message === 'string') msg = json.message;
  } catch {
    if (text.length <= 200 && !/<[a-z!]/i.test(text)) msg = text;
  }
  return redact(msg.replace(/\s+/g, ' ').trim()).slice(0, 300);
}

async function httpError(res: Response, label: string, redact: Redactor): Promise<WpeApiError> {
  const said = await serverMessage(res, redact);
  const suffix = said ? `: ${said}` : '';
  const status = res.status;
  if (status === 401) {
    return new WpeApiError(
      'WPE_API_AUTH',
      `The WP Engine API rejected the credentials (HTTP 401${suffix}): check the API user id and password (my.wpengine.com/api_access)`,
      { status },
    );
  }
  if (status === 403) {
    return new WpeApiError('WPE_API_AUTH', `The WP Engine API user is not allowed to do this (HTTP 403, ${label}${suffix}): check its access to the account and install`, {
      status,
    });
  }
  if (status === 404) return new WpeApiError('WPE_API_NOT_FOUND', `Not found on the WP Engine API (HTTP 404, ${label}${suffix})`, { status });
  return new WpeApiError('WPE_API_HTTP', `WP Engine API error HTTP ${status} (${label}${suffix})`, { status });
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
