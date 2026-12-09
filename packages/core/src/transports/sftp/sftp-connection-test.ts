/*
 * Read-only SFTP connection test (desktop's Edit Environment sheet, contract #sftp-transport T40).
 *
 * Same pre-connect rules as push/pull (unsafe root, plain-HTTP public URL), then one SFTP session: host key
 * check (TOFU pins a new key in the known-hosts file: the only write, and it is local), password auth,
 * and a few `stat` calls on the root. Nothing is ever written, created, renamed or removed on the remote.
 */
import { NavetteError } from '../../errors.js';
import type { SftpHost } from '../../types/index.js';
import { connectionTestPassword, inspectWordPressRoot, redactSecret, untilAborted, withConnectionTestBudget, withSecretDetails } from '../shared/connection-test.js';
import type { ConnectionTestSecret, RootInspection } from '../shared/connection-test.js';
import { isMissingError } from '../shared/tree.js';
import { SftpSession } from './sftp-client.js';
import type { HostKeyPolicy, RemoteStats } from './sftp-client.js';
import { checkSftpPublicUrl, normalizeSftpRoot } from './sftp-transport.js';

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

export interface SftpConnectionTest {
  hostKey: { fingerprint: string; pinned: 'new' | 'known' };
  root: RootInspection;
  /** What was used as the password (provider, 1Password account, value class: never the value). */
  secret?: ConnectionTestSecret;
}

/** SFTP status PERMISSION_DENIED: an optional marker we may not see is reported as absent. */
const SFTP_PERMISSION_DENIED = 3;

/**
 * Test an SFTP environment without changing anything on the remote: connect, check the host key, log in,
 * then look at the root (`stat` only).
 *
 * Before connecting: SFTP_UNSAFE_ROOT (same rule as the transport) and SFTP_INSECURE_HTTP (same rule as
 * push/pull, from `opts.protected` and `host.allowInsecureHttp`). Password: `opts.password` when not empty,
 * else `host.secretRef` read fresh, bypassing the secret cache (its `SECRET_*` errors propagate; an empty
 * value is SECRET_NOT_FOUND with `details.secret`), else SECRET_REF_INVALID.
 *
 * Errors: SFTP_HOSTKEY_MISMATCH / SFTP_HOSTKEY_UNKNOWN (details `{ host, port, expectedFingerprint?,
 * actualFingerprint }`), SFTP_AUTH_FAILED, SFTP_CONNECT_FAILED (also on timeout and abort),
 * SFTP_SUBSYSTEM_FAILED, SFTP_KNOWN_HOSTS_INVALID; once the password is known they carry `details.secret`
 * (the result's `secret`). A missing root is a result (`exists: false`), not an error. The password never
 * appears in an error message or in the result.
 */
export async function testSftpConnection(host: SftpTestHost, opts: SftpConnectionTestOptions): Promise<SftpConnectionTest> {
  const root = normalizeSftpRoot(host.root);
  checkSftpPublicUrl(host, { protected: opts.protected });
  const port = host.port ?? 22;
  const endpoint = `${host.user}@${host.host}:${port}`;
  const { password, secret } = await connectionTestPassword(host, opts, endpoint);

  // One budget for the whole test (ssh2's readyTimeout stops at `ready`; the subsystem and the stats would not be bounded).
  return withConnectionTestBudget(opts, endpoint, 'SFTP_CONNECT_FAILED', async (signal, timeoutMs) => {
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
        signal,
      });
      if (!session.hostKey) throw new NavetteError('SFTP_CONNECT_FAILED', `${endpoint}: the server's host key was not verified`);
      const s = session;
      const rootInfo = await untilAborted(inspectWordPressRoot(root, (p, optional) => statMaybe(s, p, optional)), signal, 'SFTP_CONNECT_FAILED');
      return { hostKey: { ...session.hostKey }, root: rootInfo, secret };
    } catch (err) {
      throw withSecretDetails(redactSecret(err, password), secret);
    } finally {
      await session?.end();
    }
  });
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
