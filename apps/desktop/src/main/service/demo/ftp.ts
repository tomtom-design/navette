/*
 * Demo FTP backend: simulated servers, TLS certificates and pins, and an in-memory "keychain" that keeps
 * no password. Never opens a connection, never runs `security`, never reads or writes a pins file.
 *
 * Outcomes are deterministic so tests, screenshots and the e2e can show each of them:
 *  - a host containing "unreachable": FTP_CONNECT_FAILED;
 *  - a host containing "notls" with FTPS chosen: FTP_TLS_UNSUPPORTED (the server only speaks plain FTP);
 *  - a user containing "invalid", or the typed password "wrong-password": FTP_AUTH_FAILED;
 *  - a root containing "missing": the root does not exist; containing "empty": it exists but is not WordPress;
 *    `/` (the FTP account's home): it exists, isn't WordPress, and WordPress is found in `/public_html`
 *    (`root.suggestedRoots`, T99); a root containing "account": in `<root>/public_html` and `<root>/www`;
 *  - after the login, the listing's data connection: `data-unreachable` / a host containing "firewalled" (T109):
 *    FTP_DATA_UNREACHABLE, plain FTP included (no passive data port answers; core's message and details
 *    `{ host, port, security, hint? }`, the hint `plain-ftp-possible` under FTPS: engine T120); FTPS only, when NAVETTE_DEMO_FTP says so or the host
 *    names it: `session-reuse` / a host containing "noreuse": FTP_TLS_SESSION_REUSE (the server requires
 *    TLS session reuse the connection could not give, details `{ reply }`); `data-mismatch` / a host
 *    containing "intercepted": FTP_TLS_DATA_MISMATCH (the data connection presents another certificate
 *    than the control one, details `{ host, port, controlFingerprint256, dataFingerprint256 }`; never pinnable);
 *  - certificates are valid through the system CAs (trust `ca`, pins not consulted) unless
 *    NAVETTE_DEMO_FTP (read on each connection) says otherwise, or the host contains "self-signed":
 *      `self-signed`: the server presents a self-signed certificate: FTP_TLS_UNTRUSTED until the user
 *        trusts it (pinned), then `pinned`;
 *      `cert-changed`: the server presents a new self-signed certificate (for that host, until the demo is
 *        reset) while an older one is pinned: FTP_TLS_PIN_MISMATCH until the new one is trusted;
 *  - plain FTP: no TLS (trust `none`); as core since engine T120, refused without `allowInsecureFtp` (FTP_INSECURE,
 *    core's message) and accepted with it, protected environments included: a test's result then carries core's
 *    `securityWarnings` and its job one WARN line (PLAIN_FTP_WARNING);
 *  - a 1Password reference whose field is not a usual credential name (a typo such as `pasword`), or a
 *    Keychain item not saved in this session: SECRET_NOT_FOUND; no password and no reference: SECRET_REF_INVALID;
 *  - NAVETTE_DEMO_OP (demo/op.ts): several 1Password accounts signed in (SECRET_OP_ACCOUNT_REQUIRED, previews
 *    included), an empty field, or a value with spaces around it (530: the login is refused).
 * Nothing is ever pinned by a connection: only pinCertificate (after the user's confirmation) pins. Like
 * core, a result says where the password came from (`secret`), and errors once it is known carry it
 * (`details.secret`): never the value. Like core's (T99), a test given its job logs one line per step (where the
 * password came from, connect, TLS, login, listing, WordPress markers, suggested folders) and the error: the
 * log main saves (T112). Fictional listings; never the password.
 */
import { createHash } from 'node:crypto';
import { checkFtpSecurity, ftpDataUnreachable, NavetteError, parseSecretRef, PLAIN_FTP_WARNING, SecretError } from '@navette/core';
import type { ConnectionTestSecret, Environment, JobContext, SecurityWarning } from '@navette/core';
import { ftpHostOf, ftpPort } from '../../../shared/ftp.js';
import type { FtpSecurity } from '../../../shared/ftp.js';
import type { FtpBackend } from '../backends.js';
import type { FtpConnectionTest, FtpConnectionTestOptions, FtpTestHost } from '../ftp-core.js';
import { demoOpAccountCheck, demoOpRead, demoValueClass, withDemoSecret } from './op.js';
import { sleep } from './sleep.js';
import { demoMarkersLine, demoSecretLabel } from './test-log.js';

export const DEMO_FTP_ENV = 'NAVETTE_DEMO_FTP';

/** 1Password field names the demo treats as existing. */
const KNOWN_FIELDS = new Set(['password', 'credential', 'secret', 'ftp-password', 'mot-de-passe']);

const VALID_FROM = '2026-09-01T00:00:00.000Z';
const VALID_TO = '2027-09-01T00:00:00.000Z';

export interface DemoFtpOptions {
  /** Delay multiplier (0 = instant). */
  speed?: number;
  env?: NodeJS.ProcessEnv;
}

export class DemoFtp implements FtpBackend {
  /** `host:port` → pinned fingerprint. */
  private readonly pins = new Map<string, string>();
  /** Hosts whose certificate changed (sticky until reset). */
  private readonly rotated = new Set<string>();
  /** `service/account` of the items "written" (the password itself is dropped at once). */
  private readonly keychain = new Set<string>();
  private readonly speed: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: DemoFtpOptions = {}) {
    this.speed = opts.speed ?? 1;
    this.env = opts.env ?? process.env;
  }

  async test(host: FtpTestHost, opts: FtpConnectionTestOptions, ctx?: JobContext): Promise<FtpConnectionTest> {
    const log = (line: string): void => ctx?.info(line);
    ctx?.addSecret(opts.password);
    try {
      // Core's rule (engine T120): plain FTP only with the host's opt-in, protected or not; then one WARN line.
      if (checkFtpSecurity(host)) ctx?.warn(PLAIN_FTP_WARNING);
      return await this.run(host, opts, log);
    } catch (err) {
      // Core's last line (T99).
      const code = (err as { code?: unknown } | undefined)?.code;
      ctx?.error(`Connection test failed: ${typeof code === 'string' ? `${code}: ` : ''}${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  private async run(host: FtpTestHost, opts: FtpConnectionTestOptions, log: (line: string) => void): Promise<FtpConnectionTest> {
    const warnings = plainFtpWarnings(host);
    await sleep(250 * this.speed, opts.signal);
    const secret: ConnectionTestSecret = opts.password ? { provider: 'typed', value: demoValueClass(opts.password) } : this.resolveSecret(host.secretRef);
    log(`Password: ${demoSecretLabel(secret)}`);
    try {
      const port = ftpPort(host);
      const security = host.security ?? 'ftps-explicit';
      log(`Connecting to ${host.user}@${host.host}:${port} (${SECURITY_LABEL[security]})`);
      const tls = await this.connect(host.host, port, security, opts.signal);
      if (tls.trust === 'none') log('Plain FTP: nothing is encrypted');
      else log(`${tls.protocol ?? 'TLS'}: certificate of ${host.host}:${port} ${tls.trust === 'ca' ? 'valid (system CAs)' : `matches the pinned fingerprint ${tls.fingerprint256}`}`);
      // A 1Password value with spaces around it (NAVETTE_DEMO_OP=padded) is not the server's password.
      if (/invalid/i.test(host.user) || opts.password === 'wrong-password' || (secret.provider === '1password' && secret.value !== 'ok')) {
        throw new NavetteError('FTP_AUTH_FAILED', `${endpoint(host)}: 530 Login incorrect`);
      }
      log(`Logged in as ${host.user}`);
      await sleep(300 * this.speed, opts.signal);
      this.dataChannel(host.host, port, tls);
      const root = host.root.replace(/\/+$/, '') || '/';
      const inspected = (r: FtpConnectionTest['root'], entries: number): FtpConnectionTest => {
        log(`Listed ${root}: ${entries} entr${entries === 1 ? 'y' : 'ies'}`);
        log(demoMarkersLine(root, r.found, r.looksLikeWordPress));
        if (r.suggestedRoots) log(`WordPress found in ${r.suggestedRoots.join(', ')}`);
        else if (!r.looksLikeWordPress) log(`No usual WordPress folder (${DOCROOT_NAMES.join(', ')}) in ${root}`);
        return { tls, root: r, secret, ...warnings };
      };
      if (/missing/i.test(root)) {
        log(`${root} does not exist`);
        return { tls, root: { path: root, exists: false, looksLikeWordPress: false, found: [] }, secret, ...warnings };
      }
      if (/empty/i.test(root)) return inspected({ path: root, exists: true, looksLikeWordPress: false, found: ['wp-content'] }, 1);
      if (root === '/') return inspected({ path: root, exists: true, looksLikeWordPress: false, found: [], suggestedRoots: ['/public_html'] }, 6);
      if (/account/i.test(root)) return inspected({ path: root, exists: true, looksLikeWordPress: false, found: [], suggestedRoots: [`${root}/public_html`, `${root}/www`] }, 7);
      return inspected({ path: root, exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] }, 21);
    } catch (err) {
      throw withDemoSecret(err, secret);
    }
  }

  pinCertificate(_tlsPinsFile: string, host: string, port: number, fingerprint256: string): Promise<void> {
    this.pins.set(`${host}:${port}`, fingerprint256);
    return Promise.resolve();
  }

  forgetPin(_tlsPinsFile: string, host: string, port: number): Promise<boolean> {
    return Promise.resolve(this.pins.delete(`${host}:${port}`));
  }

  keychainSetPassword(service: string, account: string, _password: string): Promise<void> {
    this.keychain.add(`${service}/${account}`);
    return Promise.resolve();
  }

  keychainDeletePassword(service: string, account: string): Promise<boolean> {
    return Promise.resolve(this.keychain.delete(`${service}/${account}`));
  }

  /**
   * The checks of a sync of a saved FTP environment (DemoSync's preflight): plain FTP refused without its opt-in
   * (core's rule since engine T120, protected or not), and the same certificates and pins as Test Connection, so an
   * untrusted or changed certificate blocks previews until it is trusted.
   */
  async preflight(env: Environment): Promise<void> {
    const h = ftpHostOf(env.host);
    if (!h) return;
    checkFtpSecurity(h);
    // Several 1Password accounts signed in (NAVETTE_DEMO_OP): a reference without ?account= fails like core's resolver.
    if (h.secretRef.startsWith('op://')) {
      const parsed = parseSecretRef(h.secretRef);
      if (parsed.kind === 'op') demoOpAccountCheck(parsed.account, this.env);
    }
    const tls = await this.connect(h.host, ftpPort(h), h.security ?? 'ftps-explicit');
    this.dataChannel(h.host, ftpPort(h), tls);
  }

  reset(): void {
    this.pins.clear();
    this.rotated.clear();
    this.keychain.clear();
  }

  /** Demo items written in this session (tests). */
  get keychainItems(): string[] {
    return [...this.keychain];
  }

  /** Pinned `host:port` → fingerprint (tests). */
  get pinned(): Record<string, string> {
    return Object.fromEntries(this.pins);
  }

  private async connect(host: string, port: number, security: FtpSecurity, signal?: AbortSignal): Promise<FtpConnectionTest['tls']> {
    const id = `${host}:${port}`;
    if (/unreachable/i.test(host)) {
      await sleep(400 * this.speed, signal);
      throw new NavetteError('FTP_CONNECT_FAILED', `Cannot connect to ftp://${id}: connect ETIMEDOUT`);
    }
    if (security === 'plain') return { security, trust: 'none' };
    if (/notls/i.test(host)) {
      throw new NavetteError('FTP_TLS_UNSUPPORTED', security === 'ftps-implicit' ? `${id}: TLS handshake failed` : `${id}: 504 AUTH TLS not supported`);
    }
    const mode = this.env[DEMO_FTP_ENV]?.trim();
    const subject = `CN=${host}`;
    const base = { security, protocol: 'TLSv1.3', subject, validTo: VALID_TO };
    if (mode !== 'self-signed' && mode !== 'cert-changed' && !/self-signed/i.test(host)) {
      return { ...base, trust: 'ca', fingerprint256: fingerprint(id, 'ca') };
    }
    if (mode === 'cert-changed' && !this.rotated.has(id)) {
      // The certificate trusted before (pinned earlier), then the server's renewed one.
      if (!this.pins.has(id)) this.pins.set(id, fingerprint(id, 0));
      this.rotated.add(id);
    }
    const actual = fingerprint(id, this.rotated.has(id) ? 1 : 0);
    const pinned = this.pins.get(id);
    if (!pinned) {
      throw new NavetteError('FTP_TLS_UNTRUSTED', `TLS certificate of ${id} is not trusted (self-signed)`, {
        details: { host, port, fingerprint256: actual, subject, issuer: subject, validFrom: VALID_FROM, validTo: VALID_TO, reason: 'self-signed' },
      });
    }
    if (pinned !== actual) {
      throw new NavetteError('FTP_TLS_PIN_MISMATCH', `TLS certificate of ${id} changed: pinned ${pinned}, server presented ${actual}`, {
        details: { host, port, expectedFingerprint256: pinned, fingerprint256: actual, subject, validTo: VALID_TO },
      });
    }
    return { ...base, trust: 'pinned', fingerprint256: actual };
  }

  /**
   * The listing's data connection: core's FTP_DATA_UNREACHABLE (any security, T109), and over FTPS its
   * FTP_TLS_SESSION_REUSE and FTP_TLS_DATA_MISMATCH, when asked for.
   */
  private dataChannel(host: string, port: number, tls: FtpConnectionTest['tls']): void {
    const mode = this.env[DEMO_FTP_ENV]?.trim();
    // No passive data port answers (EPSV, then PASV): a fictional port of the server's passive range.
    if (mode === 'data-unreachable' || /firewalled/i.test(host)) throw ftpDataUnreachable(host, 50_123, tls.security);
    if (tls.trust === 'none' || !tls.fingerprint256) return;
    const id = `${host}:${port}`;
    if (mode === 'session-reuse' || /noreuse/i.test(host)) {
      throw new NavetteError('FTP_TLS_SESSION_REUSE', `${id}: the server requires TLS session reuse on data connections, which this connection could not provide`, {
        details: { reply: '425 Unable to build data connection: TLS session of data connection not resumed.' },
      });
    }
    if (mode === 'data-mismatch' || /intercepted/i.test(host)) {
      const data = fingerprint(id, 'data');
      throw new NavetteError(
        'FTP_TLS_DATA_MISMATCH',
        `A data connection to ${id} presented another TLS certificate than the control connection (${data}): possible interception, transfer refused`,
        { details: { host, port, controlFingerprint256: tls.fingerprint256, dataFingerprint256: data } },
      );
    }
  }

  /** Like core's resolver: a missing 1Password field or Keychain item fails before connecting. What the value looked like, never a value. */
  private resolveSecret(ref: string | undefined): ConnectionTestSecret {
    if (!ref) throw new SecretError('SECRET_REF_INVALID', 'No password and no secret reference to test the connection with');
    const parsed = parseSecretRef(ref);
    if (parsed.kind === 'op') return demoOpRead(parsed, KNOWN_FIELDS, this.env);
    if (!this.keychain.has(`${parsed.service}/${parsed.account}`)) {
      throw new SecretError('SECRET_NOT_FOUND', `No Keychain password for service "${parsed.service}", account "${parsed.account}": save it again in Navette settings`);
    }
    return { provider: 'keychain', value: 'ok' };
  }
}

const SECURITY_LABEL: Record<FtpSecurity, string> = { 'ftps-explicit': 'FTPS explicit', 'ftps-implicit': 'FTPS implicit', plain: 'plain FTP' };

/**
 * Core's `securityWarnings` of a plain-FTP host (engine T120, plainFtpSecurityWarnings), as an object to spread
 * onto a result: `{}` for FTPS. Shared with DemoSync (plans, results, history entries).
 */
export function plainFtpWarnings(host: { type: string; security?: FtpSecurity | undefined }): { securityWarnings?: SecurityWarning[] } {
  return host.type === 'ftp' && host.security === 'plain' ? { securityWarnings: [{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }] } : {};
}
/** Core's usual docroots (its log line names them). */
const DOCROOT_NAMES = ['public_html', 'www', 'htdocs', 'httpdocs', 'html', 'web'];

function endpoint(h: FtpTestHost): string {
  return `ftp://${h.user}@${h.host}:${ftpPort(h)}${h.root}`;
}

/** A stable SHA-256 fingerprint per host and certificate (`AB:CD:…`, Node's fingerprint256 format). */
function fingerprint(id: string, generation: number | 'ca' | 'data'): string {
  const hex = createHash('sha256').update(`navette-demo-ftps:${id}:${generation}`).digest('hex').toUpperCase();
  return hex.match(/../g)!.join(':');
}
