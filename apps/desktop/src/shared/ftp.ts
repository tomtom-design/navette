/*
 * FTP environments (FTPS by default, plain FTP only as an explicit opt-in), as the UI and main see them
 * (pure, no runtime imports beyond ./sftp: safe in every bundle). Contract: CONTRACTS.md "ftp-transport"
 * (keychain convention, TLS pins, error codes, connection test). Main validates authoritatively
 * (src/main/service/ftp.ts); these give the form its inline problems and turn FTP_* codes into a title
 * and a fix (BRIDGE_* / SECRET_* are worded as for SFTP).
 */
import type { FtpHost, FtpSecurity, FtpTlsUntrustedReason, Host } from '@navette/core';
import type { ConnectionSecret } from './op-ref.js';
import { isKeychainPart, remoteCommonProblem, sftpHostProblem } from './sftp.js';
import type { SftpHostFields, SftpProblem, SftpSecretMode } from './sftp.js';
import { FTP_DATA_UNREACHABLE, ftpDataUnreachableDetailsOf, ftpDataUnreachableProblem } from './transport-errors.js';

export type { FtpHost, FtpSecurity };

/** Keychain service of FTP passwords (core's ftpKeychainRef; account `<user>@<host>:<port>`). */
export const FTP_KEYCHAIN_SERVICE = 'navette.ftp';

/** Job kind of a connection test (hidden from the Activity list, like the SFTP one). */
export const FTP_TEST_JOB_KIND = 'ftp.test';

/** How the connection is protected (core's FtpSecurity). FTPS (explicit, `AUTH TLS` on port 21) is the default. */
export const FTP_SECURITIES: readonly FtpSecurity[] = ['ftps-explicit', 'ftps-implicit', 'plain'];

/** Port when the environment names none: 990 for implicit FTPS, 21 otherwise (core's ftpDefaultPort, pure copy for the renderer). */
export function ftpDefaultPort(security: FtpSecurity | undefined): number {
  return security === 'ftps-implicit' ? 990 : 21;
}

/** The port a host connects to. */
export function ftpPort(h: { port?: number | undefined; security?: FtpSecurity | undefined }): number {
  return h.port ?? ftpDefaultPort(h.security);
}

/** The FTP host of an environment (undefined for other host types). */
export function ftpHostOf(host: Host | undefined): FtpHost | undefined {
  return host?.type === 'ftp' ? host : undefined;
}

/** Why a certificate is not trusted through the system CAs (FTP_TLS_UNTRUSTED; core's FtpTlsUntrustedReason). */
export type FtpTlsReason = FtpTlsUntrustedReason;

/**
 * The FTP host fields of the environment form, as sent to main (Test Connection). Never a password nor
 * a `keychain:` reference: main derives that one from user, host and port.
 */
export interface FtpDraft {
  host: string;
  port?: number;
  user: string;
  root: string;
  publicUrl: string;
  security: FtpSecurity;
  /** Required (true) with `security: 'plain'`; never for a protected environment. */
  allowInsecureFtp?: boolean;
  allowInsecureHttp?: boolean;
  /** The form's Protection value (drives the plain-FTP and insecure-http rules). */
  protected: boolean;
  /** `op`: the user's 1Password reference; `keychain`: Navette's item for `<user>@<host>:<port>`. */
  secret: { kind: 'op'; ref: string } | { kind: 'keychain' };
}

export interface FtpTestOptions {
  /** Typed in the form (Keychain mode, not saved yet): used for this test only, never stored. */
  password?: string;
  /** The environment being edited: its saved Keychain item is used when host, user and port are unchanged. */
  envId?: string;
}

/** Core's FtpConnectionTest (read-only on the remote; nothing is pinned by a test). */
export interface FtpTestView {
  tls: {
    security: FtpSecurity;
    /** `ca`: valid through the system CAs; `pinned`: matches the certificate the user trusted; `none`: plain FTP. */
    trust: 'ca' | 'pinned' | 'none';
    protocol?: string;
    fingerprint256?: string;
    subject?: string;
    validTo?: string;
  };
  /**
   * `suggestedRoots` (core, T99): when the root exists but isn't WordPress, the usual docroots below it
   * that look like WordPress, as absolute paths ("Use This Folder").
   */
  root: { path: string; exists: boolean; looksLikeWordPress: boolean; found: string[]; suggestedRoots?: string[] };
  /** Where the password came from and what it looked like (T97): never the value. */
  secret?: ConnectionSecret;
  /** The test's `ftp.test` job (T112): its saved log, once main announces it, is the result's Show Log. */
  jobId?: string;
  demo?: boolean;
}

/** Save the password in the login keychain (typed once; main returns the reference only). `port`: the one connected to. */
export interface FtpPasswordInput {
  user: string;
  host: string;
  port: number;
  password: string;
}

export interface FtpPasswordSaved {
  /** `keychain:navette.ftp/<user>@<host>:<port>`: what the environment stores. */
  secretRef: string;
}

/**
 * Which certificate "Trust This Certificate…" pins: the one a recent connection test or preview of this
 * site reported (main keeps its host, port and fingerprint; the renderer never names any of them).
 */
export interface FtpTrustTarget {
  testId: string;
}

export interface FtpTrustResult {
  /** The fingerprint now pinned (SHA-256, `AB:CD:…`). */
  fingerprint256: string;
  /** A different pin existed and was replaced (FTP_TLS_PIN_MISMATCH). */
  replaced: boolean;
}

/** Details of FTP_TLS_UNTRUSTED / FTP_TLS_PIN_MISMATCH as the renderer gets them, plus the trust target. */
export interface FtpCertificateDetails {
  host: string;
  port: number;
  /** The certificate the server presents now. */
  fingerprint256: string;
  /** FTP_TLS_PIN_MISMATCH: the certificate trusted before. */
  expectedFingerprint256?: string;
  subject?: string;
  issuer?: string;
  validFrom?: string;
  validTo?: string;
  reason?: FtpTlsReason;
  /** Set by main on errors it can pin from (test or preview): the trust target. */
  testId?: string;
}

// ---------------------------------------------------------------------------
// Keychain account and references
// ---------------------------------------------------------------------------

export function ftpKeychainAccount(user: string, host: string, port: number): string {
  return `${user}@${host}:${port}`;
}

/** `keychain:navette.ftp/<user>@<host>:<port>` (core's ftpKeychainRef). */
export function ftpKeychainRef(user: string, host: string, port: number): string {
  return `keychain:${FTP_KEYCHAIN_SERVICE}/${ftpKeychainAccount(user, host, port)}`;
}

// ---------------------------------------------------------------------------
// Host rules (same as core's FtpTransport)
// ---------------------------------------------------------------------------

export interface FtpHostFields extends SftpHostFields {
  security?: FtpSecurity | undefined;
  allowInsecureFtp?: boolean | undefined;
}

/** The plain-FTP rule alone (undefined = fine): opted in explicitly, and never for a protected environment. */
export function ftpSecurityProblem(h: Pick<FtpHostFields, 'security' | 'allowInsecureFtp'>, protectedEnv: boolean): string | undefined {
  if (h.security !== 'plain') return undefined;
  if (protectedEnv) return 'Plain FTP is never allowed for a protected environment: choose FTPS.';
  if (!h.allowInsecureFtp) return 'Plain FTP sends the password and files unencrypted: confirm it below, or choose FTPS.';
  return undefined;
}

/**
 * The first problem of an FTP host as an environment would store it (undefined = fine): the SFTP rules
 * (host, port, user, safe root, https public URL) plus the plain-FTP opt-in.
 */
export function ftpHostProblem(h: FtpHostFields, protectedEnv: boolean): string | undefined {
  return sftpHostProblem(h, protectedEnv) ?? ftpSecurityProblem(h, protectedEnv);
}

/** The first problem of the password choice: as for SFTP (Keychain-safe user and host, or a 1Password reference). */
export { sftpSecretProblem as ftpSecretProblem } from './sftp.js';

/** A user and host Navette can name a Keychain item after. */
export const isFtpKeychainSafe = (user: string, host: string): boolean => isKeychainPart(user) && isKeychainPart(host);

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

/** "FTPS" or "FTP (not encrypted)": the environment card and sheets. */
export function ftpSecurityLabel(security: FtpSecurity | undefined): string {
  return security === 'plain' ? 'FTP (not encrypted)' : 'FTPS';
}

/** The plain-FTP warning shown on previews and in the form. */
export const PLAIN_FTP_WARNING = 'Plain FTP: the password and files travel unencrypted between this Mac and the server.';

/** The certificate's reason sentence (FTP_TLS_UNTRUSTED). */
export function tlsReasonText(d: Pick<FtpCertificateDetails, 'reason' | 'host' | 'validTo' | 'validFrom'>): string {
  switch (d.reason) {
    case 'self-signed':
      return 'The certificate is self-signed: no certificate authority vouches for it.';
    case 'untrusted-ca':
      return 'The certificate is signed by an authority this Mac doesn’t trust.';
    case 'hostname-mismatch':
      return `The certificate was issued for another name than ${d.host}.`;
    case 'expired':
      return `The certificate expired${d.validTo ? ` on ${shortDate(d.validTo)}` : ''}.`;
    case 'not-yet-valid':
      return `The certificate isn’t valid yet${d.validFrom ? ` (from ${shortDate(d.validFrom)})` : ''}.`;
    default:
      return 'The certificate isn’t trusted by this Mac.';
  }
}

/** `2027-03-01T12:00:00Z` → `Mar 1, 2027` (the date only; the original when it does not parse). */
export function shortDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** A certificate subject or issuer as people read it: the CN (and O) of `CN=…, O=…` / `CN=…\nO=…`. */
export function certName(dn: string | undefined): string | undefined {
  if (!dn) return undefined;
  const parts = new Map<string, string>();
  for (const p of dn.split(/[,\n/]\s*/)) {
    const eq = p.indexOf('=');
    if (eq > 0) parts.set(p.slice(0, eq).trim().toUpperCase(), p.slice(eq + 1).trim());
  }
  const cn = parts.get('CN');
  const o = parts.get('O');
  if (!cn && !o) return dn.trim() || undefined;
  return cn && o && o !== cn ? `${cn} (${o})` : (cn ?? o);
}

// ---------------------------------------------------------------------------
// Errors as plain sentences
// ---------------------------------------------------------------------------

/** What else an FTP error's words may depend on. */
export interface FtpProblemExtra {
  /** The error's details (FTP_DATA_UNREACHABLE: `security`). */
  details?: Record<string, unknown> | undefined;
  /** The security of the environment or the form, when the error's details do not say (FTP_DATA_UNREACHABLE). */
  security?: FtpSecurity | undefined;
}

/**
 * Title and fix for an FTP_* / BRIDGE_* / SECRET_* code (undefined for any other code). `source`: where
 * the password lives, when known (tailors the "not found" fix).
 */
export function ftpProblem(code: string | undefined, source?: SftpSecretMode, extra: FtpProblemExtra = {}): SftpProblem | undefined {
  switch (code) {
    case FTP_DATA_UNREACHABLE:
      // T109: the login worked, the passive data ports did not answer (plain FTP: no "encrypted").
      return ftpDataUnreachableProblem(ftpDataUnreachableDetailsOf({ code, details: extra.details })?.security ?? extra.security);
    case 'FTP_AUTH_FAILED':
      return { title: 'The FTP server refused the login', fix: 'Check the user and the password, then test again.' };
    case 'FTP_CONNECT_FAILED':
      return { title: 'Can’t reach the FTP server', fix: 'Check the host, the port and the security choice, and that the server accepts FTP connections from this Mac.' };
    case 'FTP_DISCONNECTED':
      return { title: 'The FTP connection dropped', fix: 'Try again. If it keeps happening, check your network or ask your host.' };
    case 'FTP_TLS_UNSUPPORTED':
      return {
        title: 'The server doesn’t offer FTPS this way',
        fix: 'It refused the encrypted connection. Try the other FTPS choice (implicit FTPS usually listens on port 990), or ask your host to turn on FTPS.',
      };
    case 'FTP_TLS_UNTRUSTED':
      return {
        title: 'This server’s certificate isn’t trusted',
        fix: 'No certificate authority this Mac trusts vouches for it. Check its fingerprint with your host, then trust it in the environment’s settings with Test Connection.',
      };
    case 'FTP_TLS_PIN_MISMATCH':
      return {
        title: 'The server’s certificate changed',
        fix: 'It isn’t the certificate you trusted before. That happens when a certificate is renewed, but it can also mean someone is intercepting the connection: check with your host before trusting the new certificate.',
      };
    case 'FTP_TLS_SESSION_REUSE':
      return {
        title: 'The server refused the encrypted transfer connection',
        fix: 'It requires each file transfer to reuse the login connection’s encryption session, and Navette couldn’t. Ask your host whether that requirement can be relaxed for your account, or use SFTP.',
      };
    case 'FTP_TLS_DATA_MISMATCH':
      // Never offered for trusting (no "Trust This Certificate…"): the login connection's certificate is the trusted one.
      return {
        title: 'The transfer connection presented a different certificate',
        fix: 'The server’s transfer connection presented another certificate than the login connection. That can mean someone is intercepting the connection, so Navette stopped and never trusts it automatically. Try from another network, then ask your host.',
      };
    case 'FTP_TLS_PINS_INVALID':
      return {
        title: 'Navette’s list of trusted certificates can’t be read',
        fix: 'The ftp_tls_pins.json file in Navette’s data folder is damaged. Move it aside, then test the connection again and trust each certificate anew.',
      };
    case 'FTP_INSECURE':
      return {
        title: 'Plain FTP isn’t allowed here',
        fix: 'Plain FTP sends the password and files unencrypted. Choose FTPS, or allow plain FTP explicitly for an environment that isn’t protected.',
      };
    case 'FTP_INSECURE_HTTP':
      return {
        title: 'The public URL is plain HTTP',
        fix: 'The database would travel unencrypted. Use an https:// public URL, or allow insecure HTTP explicitly (never for a protected environment).',
      };
    case 'FTP_UNSAFE_ROOT':
      return { title: 'This WordPress root can’t be used', fix: 'Enter the absolute path of the WordPress folder, without “..” (for example /public_html).' };
    case 'FTP_LIST_UNSUPPORTED':
      return {
        title: 'Navette can’t read this server’s file lists',
        fix: 'The FTP server answers neither MLSD nor a listing format Navette understands. Ask your host whether MLSD can be turned on.',
      };
    case 'FTP_LIST_FAILED':
      return {
        title: 'The server couldn’t list a folder completely',
        fix: 'Navette stopped before changing anything. Try again; if it keeps happening, ask your host whether the FTP server limits long listings.',
      };
    default:
      return remoteCommonProblem(code, source, 'FTP');
  }
}

/** FTP_TLS_UNTRUSTED / FTP_TLS_PIN_MISMATCH details of an error, when it has them. */
export function certificateDetailsOf(err: { code?: string | undefined; details?: Record<string, unknown> | undefined } | undefined): FtpCertificateDetails | undefined {
  if (err?.code !== 'FTP_TLS_UNTRUSTED' && err?.code !== 'FTP_TLS_PIN_MISMATCH') return undefined;
  const d = err.details;
  if (!d || typeof d.host !== 'string' || typeof d.port !== 'number' || typeof d.fingerprint256 !== 'string') return undefined;
  const str = (k: string) => {
    const v = d[k];
    return typeof v === 'string' && v !== '' ? { [k]: v } : {};
  };
  const reason = typeof d.reason === 'string' && TLS_REASONS.has(d.reason as FtpTlsReason) ? { reason: d.reason as FtpTlsReason } : {};
  return {
    host: d.host,
    port: d.port,
    fingerprint256: d.fingerprint256,
    ...str('expectedFingerprint256'),
    ...str('subject'),
    ...str('issuer'),
    ...str('validFrom'),
    ...str('validTo'),
    ...reason,
    ...str('testId'),
  };
}

const TLS_REASONS = new Set<FtpTlsReason>(['self-signed', 'untrusted-ca', 'hostname-mismatch', 'expired', 'not-yet-valid']);
