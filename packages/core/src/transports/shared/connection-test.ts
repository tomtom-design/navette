/*
 * What the read-only SFTP and FTP connection tests share: the password, the time budget, the WordPress
 * root check and the redaction of the password from errors. Nothing here writes to the remote.
 */
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import { SecretError } from '../../secrets/refs.js';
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
}

export interface RootStat {
  isDirectory(): boolean;
  isFile(): boolean;
}

/**
 * The password of a connection test: `opts.password` when not empty, else `host.secretRef` through
 * resolveSecret (its `SECRET_*` errors propagate), else SECRET_REF_INVALID.
 */
export async function connectionTestPassword(
  host: { secretRef?: string | undefined },
  opts: { password?: string | undefined; signal?: AbortSignal | undefined },
  endpoint: string,
): Promise<string> {
  if (opts.password) return opts.password;
  if (host.secretRef) return resolveSecret(host.secretRef, opts.signal ? { signal: opts.signal } : {});
  throw new SecretError('SECRET_REF_INVALID', `No password for ${endpoint}: type the password, or save it first`);
}

/**
 * Look at a remote root through `statMaybe` (undefined = absent; `optional` markers that cannot be seen
 * may be reported absent too). `looksLikeWordPress` = wp-includes + wp-content + a wp-config.php in the
 * root or its parent (WordPress allows one level up). A missing root is a result, not an error.
 */
export async function inspectWordPressRoot(
  root: string,
  statMaybe: (p: string, optional: boolean) => Promise<RootStat | undefined>,
): Promise<RootInspection> {
  const st = await statMaybe(root, false);
  if (!st) return { path: root, exists: false, looksLikeWordPress: false, found: [] };
  if (!st.isDirectory()) return { path: root, exists: true, looksLikeWordPress: false, found: [] };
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
      const s = await statMaybe(m.path, true);
      return s !== undefined && (m.dir ? s.isDirectory() : s.isFile());
    }),
  );
  const found = markers.filter((_, i) => seen[i]).map((m) => m.name);
  const has = (name: RootMarker): boolean => found.includes(name);
  const looksLikeWordPress = has('wp-includes') && has('wp-content') && (has('wp-config.php') || has('../wp-config.php'));
  return { path: root, exists: true, looksLikeWordPress, found };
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
