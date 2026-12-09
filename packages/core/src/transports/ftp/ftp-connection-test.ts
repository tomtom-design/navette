/*
 * Read-only FTP connection test (desktop's Edit Environment sheet, contract #ftp-transport).
 *
 * Same pre-connect rules as push/pull (unsafe root, plain FTP, plain-HTTP public URL), then one FTP
 * session: TLS handshake and certificate check (pins are read, never written), login, and a few stats on
 * the root. Nothing is ever written, created, renamed or removed, on the remote or locally.
 */
import type { FtpHost } from '../../types/index.js';
import { connectionTestPassword, inspectWordPressRoot, redactSecret, untilAborted, withConnectionTestBudget, withSecretDetails } from '../shared/connection-test.js';
import type { ConnectionTestSecret, RootInspection, RootStat } from '../shared/connection-test.js';
import { FtpCommandError, FtpSession } from './ftp-client.js';
import type { FtpTlsInfo } from './ftp-tls.js';
import { checkFtpPublicUrl, checkFtpSecurity, ftpPort, normalizeFtpRoot } from './ftp-transport.js';

/** An FTP host as edited in a form: `secretRef` may be missing (test with `password` only). */
export type FtpTestHost = Omit<FtpHost, 'secretRef'> & { secretRef?: string };

export interface FtpConnectionTestOptions {
  /** Pinned certificates (the file the transport uses: desktop's data dir). Read only. */
  tlsPinsFile: string;
  /** Whether the environment is protected (production): plain FTP and plain HTTP are then never allowed. */
  protected: boolean;
  /** Password typed in the form; when empty, `host.secretRef` is resolved instead. Never logged or returned. */
  password?: string;
  signal?: AbortSignal;
  /** Budget for the whole test, in ms (default 15000). */
  timeoutMs?: number;
}

export interface FtpConnectionTest {
  tls: FtpTlsInfo;
  root: RootInspection;
  /** What was used as the password (provider, 1Password account, value class: never the value). */
  secret?: ConnectionTestSecret;
}

/**
 * Test an FTP environment without changing anything: connect, check the certificate (FTPS), log in, then
 * look at the root.
 *
 * Before connecting: FTP_UNSAFE_ROOT, FTP_INSECURE (plain FTP on a protected environment, or without
 * `allowInsecureFtp`) and FTP_INSECURE_HTTP. Password: `opts.password` when not empty, else
 * `host.secretRef` read fresh, bypassing the secret cache (its `SECRET_*` errors propagate; an empty
 * value is SECRET_NOT_FOUND with `details.secret`), else SECRET_REF_INVALID.
 *
 * Errors: FTP_TLS_UNTRUSTED / FTP_TLS_PIN_MISMATCH (details per the contract), FTP_TLS_UNSUPPORTED,
 * FTP_TLS_PINS_INVALID, FTP_AUTH_FAILED, FTP_CONNECT_FAILED (also on timeout and abort),
 * FTP_LIST_UNSUPPORTED; once the password is known they carry `details.secret` (the result's `secret`).
 * A missing root is a result (`exists: false`). The password never appears in an error or in the result.
 */
export async function testFtpConnection(host: FtpTestHost, opts: FtpConnectionTestOptions): Promise<FtpConnectionTest> {
  const root = normalizeFtpRoot(host.root);
  checkFtpSecurity(host, { protected: opts.protected });
  checkFtpPublicUrl(host, { protected: opts.protected });
  const port = ftpPort(host);
  const endpoint = `${host.user}@${host.host}:${port}`;
  const { password, secret } = await connectionTestPassword(host, opts, endpoint);

  return withConnectionTestBudget(opts, endpoint, 'FTP_CONNECT_FAILED', async (signal, timeoutMs) => {
    let session: FtpSession | undefined;
    try {
      session = await FtpSession.open({
        host: host.host,
        port,
        username: host.user,
        password,
        security: host.security ?? 'ftps-explicit',
        tlsPinsFile: opts.tlsPinsFile,
        timeoutMs,
        signal,
      });
      const s = session;
      const statMaybe = async (p: string, optional: boolean): Promise<RootStat | undefined> => {
        try {
          return await s.lstatMaybe(p);
        } catch (err) {
          // An optional marker the server will not show is reported absent.
          if (optional && err instanceof FtpCommandError) return undefined;
          throw err;
        }
      };
      const rootInfo = await untilAborted(inspectWordPressRoot(root, statMaybe), signal, 'FTP_CONNECT_FAILED');
      return { tls: { ...session.tls }, root: rootInfo, secret };
    } catch (err) {
      throw withSecretDetails(redactSecret(err, password), secret);
    } finally {
      await session?.end();
    }
  });
}
