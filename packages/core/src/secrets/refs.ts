/*
 * Secret references: non-secret strings stored in settings that point at a secret value.
 *   op://<vault>/<item>/[<section>/]<field>[?query]   1Password (`op read`); `account=<shorthand or sign-in
 *                                                    address>` in the query picks the account (`op read --account`)
 *   keychain:<service>/<account>                     macOS Keychain generic password (`security`)
 */
import { z } from 'zod';
import { NavetteError } from '../errors.js';

/** `op://<vault>/<item>/<field>` or `keychain:<service>/<account>`. Not secret itself. */
export type SecretRef = string;

export type SecretErrorCode =
  | 'SECRET_REF_INVALID'
  | 'SECRET_NOT_FOUND'
  /** 1Password CLI not installed (or unusable). */
  | 'SECRET_OP_UNAVAILABLE'
  /** 1Password CLI not signed in, app locked or app integration off. */
  | 'SECRET_OP_NOT_SIGNED_IN'
  /** Touch ID / unlock prompt dismissed (or not answered in time). */
  | 'SECRET_OP_CANCELLED'
  /**
   * Several 1Password accounts are signed in and the reference names none (or its `?account=` matches
   * several). `details.accounts`: their shorthands and sign-in addresses, when `op account list` answers.
   */
  | 'SECRET_OP_ACCOUNT_REQUIRED'
  | 'SECRET_KEYCHAIN_DENIED';

/** Non-fatal secret errors: the UI shows the message (which includes the fix). Never contains a value. */
export class SecretError extends NavetteError {
  constructor(code: SecretErrorCode, message: string, details?: Record<string, unknown>) {
    super(code, message, details ? { details } : undefined);
    this.name = 'SecretError';
  }
}

/** Default Keychain service for the WP Engine API password (account = API user id). */
export const WPE_API_KEYCHAIN_SERVICE = 'navette.wpengine.api';

/**
 * Keychain service/account names: a safe charset (they are passed to `security -i` unquoted). `:` is
 * allowed for `<user>@<host>:<port>` accounts (SFTP passwords, see sftpKeychainRef).
 */
export const KEYCHAIN_NAME_RE = /^[A-Za-z0-9._@+:-]{1,255}$/;

/**
 * The 1Password account of `?account=`: a shorthand (`my`), a sign-in address (`example.1password.com`) or
 * an ID. Letters, digits, `.` and `-`, starting with a letter or digit (it follows `--account` on argv).
 */
export const OP_ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

export type ParsedSecretRef =
  /** `ref`: what `op read` gets (the reference without `account`, other query parameters kept). */
  | { kind: 'op'; ref: string; account?: string }
  | { kind: 'keychain'; ref: string; service: string; account: string };

const REF_HELP = 'expected op://<vault>/<item>/<field>[?account=<1Password account>] or keychain:<service>/<account>';
const ACCOUNT_HELP =
  'the 1Password account in ?account= must be given once, as a shorthand or sign-in address (letters, digits, . and -, e.g. ?account=my or ?account=example.1password.com)';

/** Parse a reference. Throws SECRET_REF_INVALID (the message never echoes the input: it may be a pasted secret). */
export function parseSecretRef(ref: string): ParsedSecretRef {
  const parsed = parseRef(ref);
  if (parsed === 'invalid') throw new SecretError('SECRET_REF_INVALID', `Invalid secret reference: ${REF_HELP}`);
  if (parsed === 'invalid-account') throw new SecretError('SECRET_REF_INVALID', `Invalid secret reference: ${ACCOUNT_HELP}`);
  return parsed;
}

export function isSecretRef(value: string): boolean {
  return typeof parseRef(value) !== 'string';
}

function parseRef(ref: string): ParsedSecretRef | 'invalid' | 'invalid-account' {
  if (typeof ref !== 'string' || ref.length > 1024 || hasControlChars(ref)) return 'invalid';
  if (ref.startsWith('op://')) {
    const q = ref.indexOf('?');
    const base = q < 0 ? ref : ref.slice(0, q);
    const segments = base.slice('op://'.length).split('/');
    if (segments.length < 3 || segments.length > 4) return 'invalid';
    if (segments.some((s) => s.trim() === '')) return 'invalid';
    if (q < 0) return { kind: 'op', ref };
    // `account` is Navette's (passed as `op read --account`); every other parameter is op's and kept as is.
    const kept: string[] = [];
    let account: string | undefined;
    for (const param of ref.slice(q + 1).split('&')) {
      const eq = param.indexOf('=');
      if ((eq < 0 ? param : param.slice(0, eq)) !== 'account') {
        kept.push(param);
        continue;
      }
      if (account !== undefined) return 'invalid-account';
      account = eq < 0 ? '' : param.slice(eq + 1);
      if (!OP_ACCOUNT_RE.test(account)) return 'invalid-account';
    }
    if (account === undefined) return { kind: 'op', ref };
    const rest = kept.filter((p) => p !== '');
    return { kind: 'op', ref: rest.length > 0 ? `${base}?${rest.join('&')}` : base, account };
  }
  if (ref.startsWith('keychain:')) {
    const rest = ref.slice('keychain:'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return 'invalid';
    const service = rest.slice(0, slash);
    const account = rest.slice(slash + 1);
    if (!KEYCHAIN_NAME_RE.test(service) || !KEYCHAIN_NAME_RE.test(account)) return 'invalid';
    return { kind: 'keychain', ref, service, account };
  }
  return 'invalid';
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

/** `keychain:<service>/<account>` (throws SECRET_REF_INVALID on unsafe names). */
export function keychainRef(service: string, account: string): SecretRef {
  assertKeychainNames(service, account);
  return `keychain:${service}/${account}`;
}

/** Keychain service of SFTP passwords (account = `<user>@<host>:<port>`). */
export const SFTP_KEYCHAIN_SERVICE = 'navette.sftp';

/** `keychain:navette.sftp/<user>@<host>:<port>` (port 22 by default; throws SECRET_REF_INVALID on unsafe names). */
export function sftpKeychainRef(user: string, host: string, port = 22): SecretRef {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SecretError('SECRET_REF_INVALID', 'SFTP port must be 1-65535');
  return keychainRef(SFTP_KEYCHAIN_SERVICE, `${user}@${host}:${port}`);
}

/** Keychain service of FTP passwords (account = `<user>@<host>:<port>`). */
export const FTP_KEYCHAIN_SERVICE = 'navette.ftp';

/** `keychain:navette.ftp/<user>@<host>:<port>` (port 21 by default: pass 990 for implicit FTPS; throws SECRET_REF_INVALID on unsafe names). */
export function ftpKeychainRef(user: string, host: string, port = 21): SecretRef {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SecretError('SECRET_REF_INVALID', 'FTP port must be 1-65535');
  return keychainRef(FTP_KEYCHAIN_SERVICE, `${user}@${host}:${port}`);
}

export function assertKeychainNames(service: string, account: string): void {
  if (!KEYCHAIN_NAME_RE.test(service) || !KEYCHAIN_NAME_RE.test(account)) {
    throw new SecretError('SECRET_REF_INVALID', 'Keychain service and account must be 1-255 characters among A-Z a-z 0-9 . _ @ + : -');
  }
}

export const SecretRefSchema = z.string().refine(isSecretRef, `must be a secret reference: ${REF_HELP}`);
