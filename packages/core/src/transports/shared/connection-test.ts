/*
 * What the read-only SFTP and FTP connection tests share: the password, the time budget, the WordPress
 * root check and the redaction of the password from errors. Nothing here writes to the remote.
 */
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import { parseSecretRef, SecretError } from '../../secrets/refs.js';
import { resolveSecret } from '../../secrets/resolver.js';
import { remoteJoin } from './remote-checks.js';

export const CONNECTION_TEST_TIMEOUT_MS = 15_000;

/** What `found` may list: root-relative names checked by the connection tests. */
export type RootMarker = 'wp-config.php' | '../wp-config.php' | 'wp-includes' | 'wp-content';

export interface RootInspection {
  /** The normalized root (no trailing slash). */
  path: string;
  exists: boolean;
  looksLikeWordPress: boolean;
  /** Subset of `wp-config.php`, `../wp-config.php`, `wp-includes`, `wp-content`, in that order. */
  found: string[];
  /**
   * When the root exists but is not WordPress: the usual docroots right below it (DOCROOT_NAMES) that look
   * like WordPress, as absolute paths, probed read-only. Absent when none (or when the test cannot list).
   */
  suggestedRoots?: string[];
}

export interface RootStat {
  isDirectory(): boolean;
  isFile(): boolean;
}

/** Usual docroot names on shared hosting, probed in this order below a root that is not WordPress. */
export const DOCROOT_NAMES: readonly string[] = ['public_html', 'www', 'htdocs', 'httpdocs', 'html', 'web'];

/** An entry of a real directory listing (FtpListEntry fits). */
export interface RootListEntry {
  name: string;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  /** Symlink target, when the listing shows it. */
  target?: string;
}

export interface InspectRootOptions {
  /**
   * List a directory the way a sync does. With it the root is listed once, the markers are read from that
   * listing, and a root that is not WordPress gets `suggestedRoots`. `optional` (a docroot probe):
   * undefined when the server will not list it; otherwise any failure throws.
   */
  list?: (dir: string, optional: boolean) => Promise<RootListEntry[] | undefined>;
  /** One line per step (a job log). */
  log?: (message: string) => void;
}

/**
 * What a connection test used as the password, so that a wrong field or account shows. Never the value,
 * its length or any part of it.
 */
export interface ConnectionTestSecret {
  provider: 'typed' | 'keychain' | '1password';
  /** The 1Password account named by the reference (`?account=`); absent when op used its default account. */
  account?: string;
  value: 'ok' | 'empty' | 'surrounding-whitespace';
}

/** `empty`, `surrounding-whitespace` (spaces, tabs or line breaks around it) or `ok`. */
export function secretValueClass(value: string): ConnectionTestSecret['value'] {
  if (value === '') return 'empty';
  return value.trim() === value ? 'ok' : 'surrounding-whitespace';
}

/**
 * The password of a connection test and what it was: `opts.password` when not empty, else `host.secretRef`
 * read fresh through the process-wide resolver (never a cached value: the test shows what 1Password or the
 * Keychain hold now; its `SECRET_*` errors propagate), else SECRET_REF_INVALID. An empty stored value is
 * SECRET_NOT_FOUND with `details.secret`, before anything is sent to the server.
 */
export async function connectionTestPassword(
  host: { secretRef?: string | undefined },
  opts: { password?: string | undefined; signal?: AbortSignal | undefined },
  endpoint: string,
): Promise<{ password: string; secret: ConnectionTestSecret }> {
  if (opts.password) return { password: opts.password, secret: { provider: 'typed', value: secretValueClass(opts.password) } };
  if (!host.secretRef) throw new SecretError('SECRET_REF_INVALID', `No password for ${endpoint}: type the password, or save it first`);
  const parsed = parseSecretRef(host.secretRef);
  const source: Omit<ConnectionTestSecret, 'value'> =
    parsed.kind === 'op' ? { provider: '1password', ...(parsed.account ? { account: parsed.account } : {}) } : { provider: 'keychain' };
  const password = await resolveSecret(host.secretRef, { ...(opts.signal ? { signal: opts.signal } : {}), fresh: true, allowEmpty: true });
  const secret: ConnectionTestSecret = { ...source, value: secretValueClass(password) };
  if (password === '') {
    const what = parsed.kind === 'op' ? `The 1Password field ${parsed.ref}${parsed.account ? ` (account ${parsed.account})` : ''}` : 'The Keychain password';
    throw new SecretError('SECRET_NOT_FOUND', `${what} for ${endpoint} is empty: nothing was sent to the server. Check the secret reference or save the password again`, {
      secret,
    });
  }
  return { password, secret };
}

/** Add `details.secret` (what the test used as the password) to an error leaving a connection test. */
export function withSecretDetails(err: unknown, secret: ConnectionTestSecret): unknown {
  if (err instanceof Error && typeof (err as { code?: unknown }).code === 'string') {
    const e = err as Error & { details?: Record<string, unknown> };
    e.details = { ...e.details, secret: { ...secret } };
  }
  return err;
}

/** Whether a listing holds `name` as a file or a directory. */
function listed(entries: readonly RootListEntry[], name: string, dir: boolean): boolean {
  return entries.some((e) => e.name === name && e.kind === (dir ? 'dir' : 'file'));
}

/**
 * Look at a remote root through `statMaybe` (undefined = absent; `optional` markers that cannot be seen
 * may be reported absent too) or, with `opts.list`, through one real listing of the root (the parent's
 * wp-config.php is still a stat). `looksLikeWordPress` = wp-includes + wp-content + a wp-config.php in the
 * root or its parent (WordPress allows one level up). A missing root is a result, not an error.
 */
export async function inspectWordPressRoot(
  root: string,
  statMaybe: (p: string, optional: boolean) => Promise<RootStat | undefined>,
  opts: InspectRootOptions = {},
): Promise<RootInspection> {
  const log = opts.log ?? ((): void => undefined);
  const st = await statMaybe(root, false);
  if (!st) {
    log(`${root} does not exist`);
    return { path: root, exists: false, looksLikeWordPress: false, found: [] };
  }
  if (!st.isDirectory()) {
    log(`${root} is not a folder`);
    return { path: root, exists: true, looksLikeWordPress: false, found: [] };
  }
  let entries: RootListEntry[] | undefined;
  if (opts.list) {
    entries = (await opts.list(root, false)) ?? [];
    log(`Listed ${root}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);
  }
  const markers: Array<{ name: RootMarker; path: string | undefined; dir: boolean }> = [
    { name: 'wp-config.php', path: remoteJoin(root, 'wp-config.php'), dir: false },
    // WordPress also loads a wp-config.php one level up; there is no parent above `/`.
    { name: '../wp-config.php', path: root === '/' ? undefined : remoteJoin(path.posix.dirname(root), 'wp-config.php'), dir: false },
    { name: 'wp-includes', path: remoteJoin(root, 'wp-includes'), dir: true },
    { name: 'wp-content', path: remoteJoin(root, 'wp-content'), dir: true },
  ];
  // In parallel (an FtpSession queues them on its single control connection).
  const seen = await Promise.all(
    markers.map(async (m) => {
      if (m.path === undefined) return false;
      if (entries && m.name !== '../wp-config.php') return listed(entries, m.name, m.dir);
      const s = await statMaybe(m.path, true);
      return s !== undefined && (m.dir ? s.isDirectory() : s.isFile());
    }),
  );
  const found = markers.filter((_, i) => seen[i]).map((m) => m.name);
  const has = (name: RootMarker): boolean => found.includes(name);
  const looksLikeWordPress = has('wp-includes') && has('wp-content') && (has('wp-config.php') || has('../wp-config.php'));
  const missing = [...(has('wp-config.php') || has('../wp-config.php') ? [] : ['wp-config.php']), ...(['wp-includes', 'wp-content'] as const).filter((n) => !has(n))];
  log(
    `WordPress markers in ${root}: ${found.length > 0 ? `found ${found.join(', ')}` : 'none found'}${missing.length > 0 ? `; missing ${missing.join(', ')}` : ''}: ${looksLikeWordPress ? 'looks like WordPress' : 'not WordPress'}`,
  );
  const result: RootInspection = { path: root, exists: true, looksLikeWordPress, found };
  if (!looksLikeWordPress && entries && opts.list) {
    const suggestedRoots = await suggestDocroots(root, entries, opts.list, log);
    if (suggestedRoots.length > 0) result.suggestedRoots = suggestedRoots;
  }
  return result;
}

/**
 * The usual docroots (DOCROOT_NAMES) listed in `root` that look like WordPress, as absolute paths: each is
 * listed (read-only), its parent's wp-config.php being the one in `root`. A link to a docroot already
 * suggested (cPanel's `www -> public_html`) is the same folder: left out.
 */
async function suggestDocroots(
  root: string,
  entries: readonly RootListEntry[],
  list: NonNullable<InspectRootOptions['list']>,
  log: (message: string) => void,
): Promise<string[]> {
  const out: string[] = [];
  const probed: string[] = [];
  const configAbove = listed(entries, 'wp-config.php', false);
  for (const name of DOCROOT_NAMES) {
    const e = entries.find((x) => x.name === name && (x.kind === 'dir' || x.kind === 'symlink'));
    if (!e) continue;
    if (e.kind === 'symlink' && e.target !== undefined) {
      // Relative to `root`, or absolute (maybe the server's real path, which ends with the chrooted one).
      const target = path.posix.normalize(path.posix.join(e.target.startsWith('/') ? '/' : root, e.target)).replace(/(.)\/$/, '$1');
      if (out.some((p) => target.endsWith(p))) continue;
    }
    const dir = remoteJoin(root, name);
    probed.push(dir);
    const sub = await list(dir, true);
    if (!sub) continue;
    if (listed(sub, 'wp-includes', true) && listed(sub, 'wp-content', true) && (listed(sub, 'wp-config.php', false) || configAbove)) out.push(dir);
  }
  if (probed.length === 0) log(`No usual WordPress folder (${DOCROOT_NAMES.join(', ')}) in ${root}`);
  else log(out.length > 0 ? `WordPress found in ${out.join(', ')}` : `No WordPress in ${probed.join(', ')}`);
  return out;
}

/**
 * Run a connection test within one budget (`timeoutMs`, default 15 s) that the caller's signal can also
 * cancel: `fn` gets a signal aborted with a `code` NavetteError on timeout or cancel.
 */
export async function withConnectionTestBudget<T>(
  opts: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
  endpoint: string,
  code: string,
  fn: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS;
  const cancelled = (): NavetteError => new NavetteError(code, `Connection test of ${endpoint} cancelled`, { cause: opts.signal?.reason });
  if (opts.signal?.aborted) throw cancelled();
  const ac = new AbortController();
  const onAbort = (): void => ac.abort(cancelled());
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => ac.abort(new NavetteError(code, `Cannot connect to ${endpoint}: no answer within ${Math.round(timeoutMs / 100) / 10} s`)),
    timeoutMs,
  );
  try {
    return await fn(ac.signal, timeoutMs);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** `work`, or the signal's reason as soon as it aborts (the session is then closed by the caller). */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal, code: string): Promise<T> {
  work.catch(() => undefined); // a late rejection after the abort is not unhandled
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new NavetteError(code, 'Connection test aborted'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

/** Defensive: no error leaving a test may carry the password (a server could echo it back). */
export function redactSecret(err: unknown, secret: string): unknown {
  if (!secret) return err;
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e.message.includes(secret)) e.message = e.message.split(secret).join('***');
  }
  return err;
}
