/*
 * One-click WP Admin login on local DDEV sites (contract: .teams/shared/CONTRACTS.md#admin-login).
 *
 * adminLoginUrl mints a random token and writes `<root>/.ddev/navette-login/<sha256 hex>.json` (0600,
 * `{ hash, user?, expiresAt }`, outside the docroot, never synced), then returns
 * `<local https URL>/?navette_login=<token>`. The login hook of the generated prepend (runtime/ddev/project.ts
 * generateLoginHook) claims that one file by renaming it (`.used`): only the request whose rename succeeds
 * logs in, so a token works once even under concurrent requests. The host writes a token file once and
 * later removes it only when expired. The token and the URL are never logged; error messages never contain them.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import { CancelledError } from '../jobs/index.js';
import type { JobContext } from '../jobs/index.js';
import { ADMIN_LOGIN_DIR, ADMIN_LOGIN_MAX_FUTURE_MS, loginAllowedHosts, refreshLoginHook } from '../runtime/ddev/project.js';
import { DdevRuntime, siteSetupState } from '../runtime/ddev/runtime.js';
import type { RuntimeProvider } from '../runtime/types.js';
import type { Site } from '../types/index.js';
import { atomicWriteFile } from '../util/fs.js';

export type AdminLoginErrorCode = 'ADMIN_LOGIN_UNAVAILABLE' | 'ADMIN_LOGIN_FAILED';

/** How long a login URL works (it also works only once). */
export const ADMIN_LOGIN_TTL_MS = 60_000;

/** The query parameter the prepend's login hook answers to. */
export const ADMIN_LOGIN_PARAM = 'navette_login';

export interface AdminLoginOptions {
  /** Navette data dir (contract argument; the tokens live in the project's `.ddev`, not here). */
  dataDir: string;
  /** Login or email of the user to log in as; default: the first administrator (lowest ID). */
  user?: string;
  /** Default: a new DdevRuntime. */
  runtime?: Pick<RuntimeProvider, 'status'>;
  /** Tests. */
  now?: () => Date;
}

export interface AdminLoginUrl {
  /** `<site local https URL>/?navette_login=<token>`: a secret, never log it. */
  url: string;
  /** ISO time (whole seconds) after which the URL no longer logs in. */
  expiresAt: string;
}

export interface AdminUser {
  login: string;
  displayName: string;
  email: string;
}

export interface AdminUsersOptions {
  signal?: AbortSignal;
  /** Default: a new DdevRuntime. */
  runtime?: Pick<RuntimeProvider, 'status' | 'localTarget'>;
}

const TokenFileSchema = z.object({ hash: z.string(), user: z.string().optional(), expiresAt: z.string() });
type TokenFile = z.infer<typeof TokenFileSchema>;

/** `<root>/.ddev/navette-login`: one `<sha256(token) hex>.json` per token not yet used. */
export function adminLoginDir(site: Pick<Site, 'root'>): string {
  return path.join(site.root, '.ddev', ADMIN_LOGIN_DIR);
}

const TOKEN_FILE_RE = /^[0-9a-f]{64}\.json$/;
/** atomicWriteFile's temp name for a token file, or a token PHP claimed (left behind only when interrupted). */
const TOKEN_LEFTOVER_RE = /^(?:\.[0-9a-f]{64}\.json\.\d+\.[0-9a-f]+\.tmp|[0-9a-f]{64}\.json\.used)$/;

/**
 * Remove expired token files, best effort. A file whose expiry can't be read (or a leftover temp or
 * claimed file) counts as expired once it is older than the TTL. Live files are never touched, and a file is never
 * rewritten: a used token (its file unlinked by PHP) cannot come back. Same cap as the PHP hook
 * (ADMIN_LOGIN_MAX_FUTURE_MS): a stored `expiresAt` claiming to reach further than that past `nowMs`
 * is never trusted either, and is pruned right away.
 */
async function pruneExpired(dir: string, nowMs: number): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      if (!TOKEN_FILE_RE.test(name) && !TOKEN_LEFTOVER_RE.test(name)) return;
      const file = path.join(dir, name);
      let expiresMs = Number.NaN;
      if (TOKEN_FILE_RE.test(name)) {
        const text = await readFile(file, 'utf8').catch(() => undefined);
        if (text === undefined) return; // used meanwhile
        try {
          const parsed = TokenFileSchema.safeParse(JSON.parse(text));
          if (parsed.success) expiresMs = Date.parse(parsed.data.expiresAt);
        } catch {
          // unreadable: by age below
        }
      }
      if (Number.isNaN(expiresMs)) {
        const st = await stat(file).catch(() => undefined);
        if (!st) return;
        expiresMs = st.mtimeMs + ADMIN_LOGIN_TTL_MS;
      }
      if (expiresMs - nowMs > ADMIN_LOGIN_MAX_FUTURE_MS) expiresMs = nowMs - 1;
      if (expiresMs <= nowMs) await unlink(file).catch(() => undefined);
    }),
  );
}

function unavailable(site: Site, why: string): NavetteError {
  return new NavetteError('ADMIN_LOGIN_UNAVAILABLE', `WP Admin login is not available for ${site.slug}: ${why}`);
}

/** A Navette DDEV site that runs, and the https URL it is served at (the same source as "Open Site"). */
async function runningSiteUrl(site: Site, runtime: Pick<RuntimeProvider, 'status'>): Promise<URL> {
  if (site.runtime.provider !== 'ddev' || (await siteSetupState(site)) !== 'set-up') {
    throw unavailable(site, 'it is not set up to run in DDEV with Navette');
  }
  const status = await runtime.status(site).catch(() => undefined);
  if (status?.state !== 'running') throw unavailable(site, 'it is not running (start it first)');
  let url: URL;
  try {
    url = new URL(status.url ?? site.localUrl);
  } catch {
    throw unavailable(site, 'its local URL is not valid');
  }
  if (url.protocol !== 'https:') throw unavailable(site, 'its local URL is not https');
  // Same allowlist the generated hook checks HTTP_HOST against (L3 hardening): never mint a token
  // for, or claim to serve from, a host that isn't really this project's.
  if (!loginAllowedHosts(site).includes(url.hostname.toLowerCase())) {
    throw unavailable(site, 'its local URL is not one of this project\'s DDEV hosts');
  }
  return url;
}

/** Trimmed user (login or email), undefined for the default; refuses control characters and huge values. */
function requestedUser(user: string | undefined): string | undefined {
  const u = user?.trim();
  if (!u) return undefined;
  // eslint-disable-next-line no-control-regex
  if (u.length > 255 || /[\u0000-\u001f\u007f]/.test(u)) {
    throw new NavetteError('ADMIN_LOGIN_FAILED', 'The user must be a WordPress login or email (at most 255 characters).');
  }
  return u;
}

/**
 * A single-use URL that logs into WP Admin of a running local DDEV site, valid for 60 s.
 * The token is 32 random bytes (base64url); only its SHA-256 is stored: `<root>/.ddev/navette-login/<hash>.json`
 * (0600, temp file + rename; expired token files pruned). A Navette prepend without the current login hook
 * (a project configured before it existed) is regenerated first (refreshLoginHook).
 * Errors: ADMIN_LOGIN_UNAVAILABLE (not a Navette DDEV site, not running, prepend missing or not Navette's),
 * ADMIN_LOGIN_FAILED (prepend or token file write).
 */
export async function adminLoginUrl(site: Site, opts: AdminLoginOptions): Promise<AdminLoginUrl> {
  const user = requestedUser(opts.user);
  const base = await runningSiteUrl(site, opts.runtime ?? new DdevRuntime());
  let hook: Awaited<ReturnType<typeof refreshLoginHook>>;
  try {
    hook = await refreshLoginHook(site);
  } catch (err) {
    throw new NavetteError('ADMIN_LOGIN_FAILED', `Could not update ${site.slug}'s Navette prepend (.ddev/navette-prepend.php): ${String(err)}`, { cause: err });
  }
  if (hook === 'foreign') {
    throw unavailable(site, 'its .ddev/navette-prepend.php is missing or was not written by Navette (set the site up again)');
  }

  const nowMs = (opts.now ?? (() => new Date()))().getTime();
  // Whole seconds: PHP's strtotime() reads them on every PHP version.
  const expiresAt = new Date(Math.floor((nowMs + ADMIN_LOGIN_TTL_MS) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const content: TokenFile = { hash, ...(user ? { user } : {}), expiresAt };

  const dir = adminLoginDir(site);
  await pruneExpired(dir, nowMs);
  try {
    await atomicWriteFile(path.join(dir, `${hash}.json`), JSON.stringify(content) + '\n', { mode: 0o600, dirMode: 0o700 });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new NavetteError('ADMIN_LOGIN_FAILED', `Could not write the WP Admin login token (.ddev/${ADMIN_LOGIN_DIR}/): ${why}`, { cause: err });
  }

  const url = new URL('/', base);
  url.searchParams.set(ADMIN_LOGIN_PARAM, token);
  return { url: url.toString(), expiresAt };
}

/** A silent JobContext for a read-only WP-CLI call (only the signal matters). */
function quietContext(signal: AbortSignal): JobContext {
  const noop = (): void => undefined;
  return {
    jobId: 'admin-users',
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

const WpUserRowSchema = z.object({
  user_login: z.coerce.string(),
  display_name: z.coerce.string().optional(),
  user_email: z.coerce.string().optional(),
});

/** The JSON array WP-CLI printed (PHP notices may precede it on stdout). */
export function parseAdminUsers(stdout: string): AdminUser[] | undefined {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith('['));
  if (line === undefined) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = z.array(WpUserRowSchema).safeParse(rows);
  if (!parsed.success) return undefined;
  return parsed.data.map((r) => ({ login: r.user_login, displayName: r.display_name ?? r.user_login, email: r.user_email ?? '' }));
}

/**
 * The administrators of a running local DDEV site ("Log In As…"), read-only:
 * `wp user list --role=administrator --format=json`. Errors: ADMIN_LOGIN_UNAVAILABLE.
 */
export async function adminUsers(site: Site, opts: AdminUsersOptions = {}): Promise<AdminUser[]> {
  const runtime = opts.runtime ?? new DdevRuntime();
  await runningSiteUrl(site, runtime);
  const signal = opts.signal ?? new AbortController().signal;
  let stdout: string;
  try {
    const r = await runtime
      .localTarget(site)
      .wp(
        ['user', 'list', '--role=administrator', '--orderby=ID', '--order=ASC', '--fields=user_login,display_name,user_email', '--format=json', '--skip-plugins', '--skip-themes'],
        quietContext(signal),
        { readOnly: true, timeoutMs: 60_000 },
      );
    stdout = r.stdout;
  } catch (err) {
    if (signal.aborted) throw err;
    throw new NavetteError('ADMIN_LOGIN_UNAVAILABLE', `Could not list ${site.slug}'s administrators: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const users = parseAdminUsers(stdout);
  if (!users) throw new NavetteError('ADMIN_LOGIN_UNAVAILABLE', `Could not list ${site.slug}'s administrators: WP-CLI gave no user list`);
  return users;
}
