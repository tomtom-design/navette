/*
 * Read-only SFTP connection test (desktop's Edit Environment sheet, contract #sftp-transport T40).
 *
 * Same pre-connect rules as push/pull (unsafe root, plain-HTTP public URL), then one SFTP session: host key
 * check (TOFU pins a new key in the known-hosts file: the only write, and it is local), password auth,
 * and a few `stat` calls on the root. Nothing is ever written, created, renamed or removed on the remote.
 */
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import { SecretError } from '../../secrets/refs.js';
import { resolveSecret } from '../../secrets/resolver.js';
import type { SftpHost } from '../../types/index.js';
import { remoteJoin, SftpSession } from './sftp-client.js';
import type { HostKeyPolicy, RemoteStats } from './sftp-client.js';
import { checkSftpPublicUrl, normalizeSftpRoot } from './sftp-transport.js';
import { isMissingError } from './tree.js';

/** An SFTP host as edited in a form: `secretRef` may be missing (test with `password` only). */
export type SftpTestHost = Omit<SftpHost, 'secretRef'> & { secretRef?: string };

export interface SftpConnectionTestOptions {
  /** Pinned host keys (the file the transport uses: desktop's data dir). A new key is pinned here under TOFU. */
  knownHostsFile: string;
  /** Whether the environment is protected (production): plain HTTP is then never allowed. */
  protected: boolean;
  /** Password typed in the form; when empty, `host.secretRef` is resolved instead. Never logged or returned. */
  password?: string;
  /** `tofu` (default) pins an unknown key; `strict` refuses it (SFTP_HOSTKEY_UNKNOWN). */
  hostKeyPolicy?: HostKeyPolicy;
  signal?: AbortSignal;
  /** Budget for the connection and the root check, in ms (default 15000). */
  timeoutMs?: number;
}

/** What `found` may list: root-relative names checked by testSftpConnection. */
type SftpRootMarker = 'wp-config.php' | '../wp-config.php' | 'wp-includes' | 'wp-content';

export interface SftpConnectionTest {
  hostKey: { fingerprint: string; pinned: 'new' | 'known' };
  root: {
    /** The normalized root (no trailing slash). */
    path: string;
    exists: boolean;
    looksLikeWordPress: boolean;
    /** Subset of `wp-config.php`, `../wp-config.php`, `wp-includes`, `wp-content`, in that order. */
    found: string[];
  };
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** SFTP status PERMISSION_DENIED: an optional marker we may not see is reported as absent. */
const SFTP_PERMISSION_DENIED = 3;

/**
 * Test an SFTP environment without changing anything on the remote: connect, check the host key, log in,
 * then look at the root (`stat` only).
 *
 * Before connecting: SFTP_UNSAFE_ROOT (same rule as the transport) and SFTP_INSECURE_HTTP (same rule as
 * push/pull, from `opts.protected` and `host.allowInsecureHttp`). Password: `opts.password` when not empty,
 * else `host.secretRef` through resolveSecret (its `SECRET_*` errors propagate), else SECRET_REF_INVALID.
 *
 * Errors: SFTP_HOSTKEY_MISMATCH / SFTP_HOSTKEY_UNKNOWN (details `{ host, port, expectedFingerprint?,
 * actualFingerprint }`), SFTP_AUTH_FAILED, SFTP_CONNECT_FAILED (also on timeout and abort),
 * SFTP_SUBSYSTEM_FAILED, SFTP_KNOWN_HOSTS_INVALID. A missing root is a result (`exists: false`), not an
 * error. The password never appears in an error message or in the result.
 */
export async function testSftpConnection(host: SftpTestHost, opts: SftpConnectionTestOptions): Promise<SftpConnectionTest> {
  const root = normalizeSftpRoot(host.root);
  checkSftpPublicUrl(host, { protected: opts.protected });
  const port = host.port ?? 22;
  const endpoint = `${host.user}@${host.host}:${port}`;
  const password = await testPassword(host, opts, endpoint);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // One budget for the whole test (ssh2's readyTimeout stops at `ready`; the subsystem and the stats would not be bounded).
  const cancelled = (): NavetteError =>
    new NavetteError('SFTP_CONNECT_FAILED', `Connection test of ${endpoint} cancelled`, { cause: opts.signal?.reason });
  if (opts.signal?.aborted) throw cancelled();
  const ac = new AbortController();
  const onAbort = (): void => ac.abort(cancelled());
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => ac.abort(new NavetteError('SFTP_CONNECT_FAILED', `Cannot connect to ${endpoint}: no answer within ${Math.round(timeoutMs / 100) / 10} s`)),
    timeoutMs,
  );
  let session: SftpSession | undefined;
  try {
    session = await SftpSession.open({
      host: host.host,
      port,
      username: host.user,
      password,
      knownHostsFile: opts.knownHostsFile,
      hostKeyPolicy: opts.hostKeyPolicy ?? 'tofu',
      readyTimeoutMs: timeoutMs,
      signal: ac.signal,
    });
    if (!session.hostKey) throw new NavetteError('SFTP_CONNECT_FAILED', `${endpoint}: the server's host key was not verified`);
    const rootInfo = await untilAborted(inspectRoot(session, root), ac.signal);
    return { hostKey: { ...session.hostKey }, root: rootInfo };
  } catch (err) {
    throw redact(err, password);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
    await session?.end();
  }
}

async function testPassword(host: SftpTestHost, opts: SftpConnectionTestOptions, endpoint: string): Promise<string> {
  if (opts.password) return opts.password;
  if (host.secretRef) return resolveSecret(host.secretRef, opts.signal ? { signal: opts.signal } : {});
  throw new SecretError('SECRET_REF_INVALID', `No password for ${endpoint}: type the password, or save it first`);
}

/** stat, or undefined when the path does not exist (or, for optional markers, cannot be seen). */
async function statMaybe(session: SftpSession, p: string, optional: boolean): Promise<RemoteStats | undefined> {
  try {
    return await session.stat(p);
  } catch (err) {
    if (isMissingError(err)) return undefined;
    if (optional && (err as { code?: unknown }).code === SFTP_PERMISSION_DENIED) return undefined;
    throw err;
  }
}

async function inspectRoot(session: SftpSession, root: string): Promise<SftpConnectionTest['root']> {
  const st = await statMaybe(session, root, false);
  if (!st) return { path: root, exists: false, looksLikeWordPress: false, found: [] };
  if (!st.isDirectory()) return { path: root, exists: true, looksLikeWordPress: false, found: [] };
  const markers: Array<{ name: SftpRootMarker; path: string | undefined; dir: boolean }> = [
    { name: 'wp-config.php', path: remoteJoin(root, 'wp-config.php'), dir: false },
    // WordPress also loads a wp-config.php one level up; there is no parent above `/`.
    { name: '../wp-config.php', path: root === '/' ? undefined : remoteJoin(path.posix.dirname(root), 'wp-config.php'), dir: false },
    { name: 'wp-includes', path: remoteJoin(root, 'wp-includes'), dir: true },
    { name: 'wp-content', path: remoteJoin(root, 'wp-content'), dir: true },
  ];
  const seen = await Promise.all(
    markers.map(async (m) => {
      if (m.path === undefined) return false;
      const s = await statMaybe(session, m.path, true);
      return s !== undefined && (m.dir ? s.isDirectory() : s.isFile());
    }),
  );
  const found = markers.filter((_, i) => seen[i]).map((m) => m.name);
  const has = (name: SftpRootMarker): boolean => found.includes(name);
  const looksLikeWordPress = has('wp-includes') && has('wp-content') && (has('wp-config.php') || has('../wp-config.php'));
  return { path: root, exists: true, looksLikeWordPress, found };
}

/** `work`, or the signal's reason as soon as it aborts (the session is then closed by the caller). */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined); // a late rejection after the abort is not unhandled
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new NavetteError('SFTP_CONNECT_FAILED', 'Connection test aborted'));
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

/** Defensive: no error leaving the test may carry the password (a server could echo it back). */
function redact(err: unknown, password: string): unknown {
  if (!password) return err;
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e.message.includes(password)) e.message = e.message.split(password).join('***');
  }
  return err;
}
