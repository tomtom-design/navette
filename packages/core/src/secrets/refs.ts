/*
 * Secret references: non-secret strings stored in settings that point at a secret value.
 *   op://<vault>/<item>/[<section>/]<field>[?query]   1Password (`op read`)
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

export type ParsedSecretRef =
  | { kind: 'op'; ref: string }
  | { kind: 'keychain'; ref: string; service: string; account: string };

const REF_HELP = 'expected op://<vault>/<item>/<field> or keychain:<service>/<account>';

/** Parse a reference. Throws SECRET_REF_INVALID (the message never echoes the input: it may be a pasted secret). */
export function parseSecretRef(ref: string): ParsedSecretRef {
  const parsed = tryParseSecretRef(ref);
  if (!parsed) throw new SecretError('SECRET_REF_INVALID', `Invalid secret reference: ${REF_HELP}`);
  return parsed;
}

export function isSecretRef(value: string): boolean {
  return tryParseSecretRef(value) !== undefined;
}

function tryParseSecretRef(ref: string): ParsedSecretRef | undefined {
  if (typeof ref !== 'string' || ref.length > 1024 || hasControlChars(ref)) return undefined;
  if (ref.startsWith('op://')) {
    const pathPart = ref.slice('op://'.length).split('?')[0] ?? '';
    const segments = pathPart.split('/');
    if (segments.length < 3 || segments.length > 4) return undefined;
    if (segments.some((s) => s.trim() === '')) return undefined;
    return { kind: 'op', ref };
  }
  if (ref.startsWith('keychain:')) {
    const rest = ref.slice('keychain:'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return undefined;
    const service = rest.slice(0, slash);
    const account = rest.slice(slash + 1);
    if (!KEYCHAIN_NAME_RE.test(service) || !KEYCHAIN_NAME_RE.test(account)) return undefined;
    return { kind: 'keychain', ref, service, account };
  }
  return undefined;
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
