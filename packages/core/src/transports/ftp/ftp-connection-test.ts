/*
 * Read-only FTP connection test (desktop's Edit Environment sheet, contract #ftp-transport).
 *
 * Same pre-connect rules as push/pull (unsafe root, plain FTP, plain-HTTP public URL), then one FTP
 * session: TLS handshake and certificate check (pins are read, never written), login, one real listing of
 * the root through the listing path a sync uses (data connection, its TLS check, the parser, the final
 * reply check), the WordPress markers read from it, and, when the root is not WordPress, a listing of the
 * usual docroots below it. Nothing is ever written, created, renamed or removed, on the remote or locally.
 */
import { NavetteError } from '../../errors.js';
import type { Job, JobContext, JobManager } from '../../jobs/index.js';
import type { FtpHost, SecurityWarning } from '../../types/index.js';
import { connectionTestPassword, inspectWordPressRoot, redactSecret, untilAborted, withConnectionTestBudget, withSecretDetails } from '../shared/connection-test.js';
import type { ConnectionTestSecret, RootInspection, RootListEntry, RootStat } from '../shared/connection-test.js';
import { errMessage } from '../shared/tree.js';
import { FtpCommandError, FtpSession } from './ftp-client.js';
import type { FtpSecurity, FtpTlsInfo } from './ftp-tls.js';
import { checkFtpPublicUrl, checkFtpSecurity, ftpPort, normalizeFtpRoot, plainFtpSecurityWarnings, warnPlainFtpOnce } from './ftp-transport.js';

/** Job kind of enqueueFtpConnectionTest. */
export const FTP_TEST_JOB_KIND = 'ftp.test';

/** An FTP host as edited in a form: `secretRef` may be missing (test with `password` only). */
export type FtpTestHost = Omit<FtpHost, 'secretRef'> & { secretRef?: string };

export interface FtpConnectionTestOptions {
  /** Pinned certificates (the file the transport uses: desktop's data dir). Read only. */
  tlsPinsFile: string;
  /**
   * Whether the environment is protected (production): plain HTTP is then never allowed. Plain FTP only
   * needs the host's opt-in (`allowInsecureFtp`), protected or not (T120).
   */
  protected: boolean;
  /** Password typed in the form; when empty, `host.secretRef` is resolved instead. Never logged or returned. */
  password?: string;
  signal?: AbortSignal;
  /** Budget for the whole test, in ms (default 15000). Each step (one server answer) gets a third of it. */
  timeoutMs?: number;
}

export interface FtpConnectionTest {
  tls: FtpTlsInfo;
  root: RootInspection;
  /** What was used as the password (provider, 1Password account, value class: never the value). */
  secret?: ConnectionTestSecret;
  /** Contract T120: `[{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }]` for plain FTP, absent otherwise. */
  securityWarnings?: SecurityWarning[];
}

const SECURITY_LABEL: Record<FtpSecurity, string> = { 'ftps-explicit': 'FTPS explicit', 'ftps-implicit': 'FTPS implicit', plain: 'plain FTP' };

/**
 * Inactivity timeout of the test's session: a third of the budget (at least 1 s), so that a data port
 * that never answers EPSV still leaves time for basic-ftp's PASV fallback within the budget.
 */
function stepTimeoutMs(budgetMs: number): number {
  return Math.max(1_000, Math.floor(budgetMs / 3));
}

/**
 * Connect timeout of each passive data connection: a fifth of the budget (at least 1 s), so that a data
 * port range nobody answers on (EPSV, then PASV) is FTP_DATA_UNREACHABLE well within the budget.
 */
function dataConnectTimeoutMs(budgetMs: number): number {
  return Math.max(1_000, Math.floor(budgetMs / 5));
}

function secretLabel(secret: ConnectionTestSecret): string {
  const source =
    secret.provider === 'typed' ? 'typed in the form' : secret.provider === 'keychain' ? 'from the Keychain' : `from 1Password${secret.account ? ` (account ${secret.account})` : ''}`;
  const value = secret.value === 'ok' ? '' : secret.value === 'empty' ? ' (empty)' : ' (with spaces or line breaks around it)';
  return `${source}${value}`;
}

/**
 * A refusal while looking at `p` (any code but a per-path 550, which is "absent"), or a listing that
 * failed outside a server reply: FTP_LIST_FAILED with details `{ path, reply }` (the server's reply, one
 * line, without the password; `''` when there is none).
 */
function refused(endpoint: string, p: string, err: unknown, what: 'list' | 'show', redact: (s: string) => string): NavetteError {
  if (err instanceof FtpCommandError) {
    const at = err.message.indexOf(`: ${err.ftpCode} `);
    const reply = redact(at >= 0 ? err.message.slice(at + 2) : String(err.ftpCode))
      .replace(/\p{Cc}/gu, ' ')
      .slice(0, 500);
    return new NavetteError('FTP_LIST_FAILED', `${endpoint}: the server refused to ${what} ${p} (${reply})`, { cause: err, details: { path: p, reply } });
  }
  return new NavetteError('FTP_LIST_FAILED', `${endpoint}: cannot ${what} ${p} (${redact(errMessage(err))})`, { cause: err, details: { path: p, reply: '' } });
}

/**
 * Test an FTP environment without changing anything: connect, check the certificate (FTPS), log in, list
 * the root, and look for WordPress in it (or in the usual docroots below it: `root.suggestedRoots`).
 *
 * Before connecting: FTP_UNSAFE_ROOT, FTP_INSECURE (plain FTP without `allowInsecureFtp`, on any
 * environment; with it, protected ones included, the result carries `securityWarnings` and the job log one
 * WARN line) and FTP_INSECURE_HTTP. Password: `opts.password` when not empty, else
 * `host.secretRef` read fresh, bypassing the secret cache (its `SECRET_*` errors propagate; an empty
 * value is SECRET_NOT_FOUND with `details.secret`), else SECRET_REF_INVALID.
 *
 * Errors: FTP_TLS_UNTRUSTED / FTP_TLS_PIN_MISMATCH (details per the contract), FTP_TLS_DATA_MISMATCH (never
 * pinnable), FTP_TLS_UNSUPPORTED, FTP_TLS_PINS_INVALID, FTP_AUTH_FAILED, FTP_CONNECT_FAILED (also on
 * timeout and abort), FTP_DATA_UNREACHABLE (no passive data connection could be opened for the listing:
 * details `{ host, port, security, hint? }`), FTP_LIST_UNSUPPORTED, FTP_LIST_FAILED (also a refusal other than a per-path 550 while
 * listing or looking at the root and its markers: details `{ path, reply }` with the server's reply); once
 * the password is known they carry `details.secret` (the result's `secret`). A missing root is a result
 * (`exists: false`). The password never appears in an error, in the result or in the log.
 *
 * `ctx` (a job: see enqueueFtpConnectionTest): one log line per step (connect, TLS, login, listing,
 * markers, suggestions) and the error; its signal cancels the test too.
 */
export async function testFtpConnection(host: FtpTestHost, opts: FtpConnectionTestOptions, ctx?: JobContext): Promise<FtpConnectionTest> {
  const log = (message: string): void => ctx?.info(message);
  ctx?.addSecret(opts.password);
  const signal = ctx ? (opts.signal ? AbortSignal.any([opts.signal, ctx.signal]) : ctx.signal) : opts.signal;
  const o: FtpConnectionTestOptions = { ...opts, ...(signal ? { signal } : {}) };
  try {
    const root = normalizeFtpRoot(host.root);
    const plain = checkFtpSecurity(host);
    checkFtpPublicUrl(host, { protected: o.protected });
    if (plain && ctx) warnPlainFtpOnce(ctx);
    const securityWarnings = plainFtpSecurityWarnings(host);
    const port = ftpPort(host);
    const endpoint = `${host.user}@${host.host}:${port}`;
    const security = host.security ?? 'ftps-explicit';
    const { password, secret } = await connectionTestPassword(host, o, endpoint);
    ctx?.addSecret(password);
    log(`Password: ${secretLabel(secret)}`);
    const redact = (s: string): string => (password ? s.split(password).join('***') : s);

    return await withConnectionTestBudget(o, endpoint, 'FTP_CONNECT_FAILED', async (budgetSignal, timeoutMs) => {
      let session: FtpSession | undefined;
      try {
        log(`Connecting to ${endpoint} (${SECURITY_LABEL[security]})`);
        session = await FtpSession.open({
          host: host.host,
          port,
          username: host.user,
          password,
          security,
          tlsPinsFile: o.tlsPinsFile,
          timeoutMs: stepTimeoutMs(timeoutMs),
          dataConnectTimeoutMs: dataConnectTimeoutMs(timeoutMs),
          signal: budgetSignal,
          log, // the certificate check, once the TLS handshake is done
        });
        if (security === 'plain') log('Plain FTP: nothing is encrypted');
        log(`Logged in as ${host.user}`);
        const s = session;
        const statMaybe = async (p: string, optional: boolean): Promise<RootStat | undefined> => {
          try {
            return await s.lstatMaybe(p);
          } catch (err) {
            if (!(err instanceof FtpCommandError)) throw err;
            // Only a per-path 550 means "not there"; any other refusal is the test's answer.
            if (optional && err.ftpCode === 550) return undefined;
            throw refused(endpoint, p, err, 'show', redact);
          }
        };
        const list = async (dir: string, optional: boolean): Promise<RootListEntry[] | undefined> => {
          try {
            return await s.list(dir, { exactTimes: false });
          } catch (err) {
            // A docroot probe: a folder the server will not list (550), or whose listing cannot be
            // trusted, is not suggested; anything else (data connection, TLS, lost session) is an error.
            if (optional && ((err instanceof FtpCommandError && err.ftpCode === 550) || (err instanceof NavetteError && err.code === 'FTP_LIST_FAILED'))) {
              log(`Skipped ${dir}: ${redact(errMessage(err))}`);
              return undefined;
            }
            if (err instanceof NavetteError || budgetSignal.aborted) throw err;
            throw refused(endpoint, dir, err, 'list', redact);
          }
        };
        const rootInfo = await untilAborted(inspectWordPressRoot(root, statMaybe, { list, log }), budgetSignal, 'FTP_CONNECT_FAILED');
        return { tls: { ...session.tls }, root: rootInfo, secret, ...(securityWarnings ? { securityWarnings } : {}) };
      } catch (err) {
        throw withSecretDetails(redactSecret(err, password), secret);
      } finally {
        await session?.end();
      }
    });
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    ctx?.error(`Connection test failed: ${typeof code === 'string' ? `${code}: ` : ''}${errMessage(err)}`);
    throw err;
  }
}

/**
 * Run testFtpConnection as a job (kind `ftp.test`): its log is the test's steps, its result the
 * FtpConnectionTest. The key is per server (`ftp.test:<host>:<port>`): tests of one server run one at a
 * time, and never wait for a site's jobs. The typed password is registered as a job secret.
 */
export function enqueueFtpConnectionTest(jobs: JobManager, host: FtpTestHost, opts: FtpConnectionTestOptions): Job<FtpConnectionTest> {
  const port = ftpPort(host);
  return jobs.enqueue(FTP_TEST_JOB_KIND, (ctx) => testFtpConnection(host, opts, ctx), {
    title: `Test FTP connection to ${host.user}@${host.host}:${port}`,
    exclusiveKey: `${FTP_TEST_JOB_KIND}:${host.host}:${port}`,
    meta: { host: host.host, port, user: host.user, root: host.root },
    secrets: [opts.password],
  });
}
