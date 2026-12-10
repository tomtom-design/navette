/*
 * SFTP-only environments, as the UI and main see them (pure, no runtime imports beyond ./op-ref: safe in
 * every bundle). Contract: CONTRACTS.md "sftp-transport" (keychain convention, error codes, connection test).
 * Main validates authoritatively (src/main/service/sftp.ts); these give the form its inline problems
 * and turn SFTP_* / BRIDGE_* / SECRET_* codes into a title and a fix.
 */
import { OP_ACCOUNT_REQUIRED, opAccountProblem, opRefProblem } from './op-ref.js';
import type { ConnectionSecret } from './op-ref.js';

export { isOpRef } from './op-ref.js';

/** Keychain service of SFTP passwords (core's SFTP_KEYCHAIN_SERVICE; account `<user>@<host>:<port>`). */
export const SFTP_KEYCHAIN_SERVICE = 'navette.sftp';

export const SFTP_DEFAULT_PORT = 22;

/** Job kind of a connection test (hidden from the Activity list, like the WP Engine API calls). */
export const SFTP_TEST_JOB_KIND = 'sftp.test';

/** Where the password lives: the user's 1Password reference, or the Keychain item Navette writes. */
export type SftpSecretMode = 'op' | 'keychain';

/**
 * The SFTP host fields of the environment form, as sent to main (Test Connection). Never a password
 * nor a `keychain:` reference: main derives that one from user, host and port.
 */
export interface SftpDraft {
  host: string;
  port?: number;
  user: string;
  root: string;
  publicUrl: string;
  allowInsecureHttp?: boolean;
  /** The form's Protection value (drives the insecure-http rule). */
  protected: boolean;
  /** `op`: the user's 1Password reference; `keychain`: Navette's item for `<user>@<host>:<port>`. */
  secret: { kind: 'op'; ref: string } | { kind: 'keychain' };
}

export interface SftpTestOptions {
  /** Typed in the form (Keychain mode, not saved yet): used for this test only, never stored. */
  password?: string;
  /** The environment being edited: its saved Keychain item is used when host, user and port are unchanged. */
  envId?: string;
}

/** Core's SftpConnectionTest (read-only on the remote; only the local host key pin is written). */
export interface SftpTestView {
  hostKey: { fingerprint: string; pinned: 'new' | 'known' };
  root: { path: string; exists: boolean; looksLikeWordPress: boolean; found: string[] };
  /** Where the password came from and what it looked like (T97): never the value. */
  secret?: ConnectionSecret;
  /** The test's `sftp.test` job (T112): its saved log, once main announces it, is the result's Show Log. */
  jobId?: string;
  demo?: boolean;
}

/** Save the password in the login keychain (typed once; main returns the reference only). */
export interface SftpPasswordInput {
  user: string;
  host: string;
  port?: number;
  password: string;
}

export interface SftpPasswordSaved {
  /** `keychain:navette.sftp/<user>@<host>:<port>`: what the environment stores. */
  secretRef: string;
}

/**
 * Which pinned key "Trust the New Key" forgets: a saved environment's host, or the host of a recent
 * connection test that reported the mismatch (main keeps it; the renderer never names a host).
 */
export type SftpTrustTarget = { envId: string } | { testId: string };

export interface SftpTrustResult {
  /** A pin existed and was removed (the next connection trusts and pins the server's current key). */
  forgotten: boolean;
}

/** Details of SFTP_HOSTKEY_MISMATCH / SFTP_HOSTKEY_UNKNOWN (fingerprints `SHA256:…`), plus the test that saw it. */
export interface SftpHostKeyDetails {
  host: string;
  port: number;
  expectedFingerprint?: string;
  actualFingerprint: string;
  /** Set on errors of a connection test: the trust target. */
  testId?: string;
}

// ---------------------------------------------------------------------------
// Keychain account and references
// ---------------------------------------------------------------------------

/** Keychain names: core's KEYCHAIN_NAME_RE (`:` allowed for `<user>@<host>:<port>`). */
export function isKeychainName(value: string): boolean {
  return /^[A-Za-z0-9._@+:-]{1,255}$/.test(value);
}

/** User and host usable in a Keychain account name (letters, digits and . _ @ + -). */
export function isKeychainPart(value: string): boolean {
  return /^[A-Za-z0-9._@+-]{1,200}$/.test(value);
}

export function sftpKeychainAccount(user: string, host: string, port: number = SFTP_DEFAULT_PORT): string {
  return `${user}@${host}:${port}`;
}

/** `keychain:navette.sftp/<user>@<host>:<port>` (core's sftpKeychainRef). */
export function sftpKeychainRef(user: string, host: string, port: number = SFTP_DEFAULT_PORT): string {
  return `keychain:${SFTP_KEYCHAIN_SERVICE}/${sftpKeychainAccount(user, host, port)}`;
}

/** Service and account of a `keychain:` reference (undefined for anything else). */
export function keychainRefParts(ref: string): { service: string; account: string } | undefined {
  if (!ref.startsWith('keychain:')) return undefined;
  const rest = ref.slice('keychain:'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const service = rest.slice(0, slash);
  const account = rest.slice(slash + 1);
  return isKeychainName(service) && isKeychainName(account) ? { service, account } : undefined;
}

/** How a saved `secretRef` reads in the form. Anything that is not a reference (older drafts) needs the password again. */
export function sftpSecretMode(ref: string | undefined): SftpSecretMode {
  return ref?.startsWith('op://') ? 'op' : 'keychain';
}

// ---------------------------------------------------------------------------
// Host rules (same as core's SftpTransport)
// ---------------------------------------------------------------------------

/** Loopback hosts: the bridge traffic never leaves the machine (core's isLoopbackHost). */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

function parseUrl(v: string): URL | undefined {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : undefined;
  } catch {
    return undefined;
  }
}

/** The public URL is plain http on a host that is not loopback (the database would travel unencrypted). */
export function isInsecurePublicUrl(publicUrl: string): boolean {
  const u = parseUrl(publicUrl);
  return !!u && u.protocol === 'http:' && !isLoopbackHost(u.hostname);
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export function isSftpHostName(v: string): boolean {
  return v.length > 0 && v.length <= 255 && !/[\s/@\\]/.test(v) && !CONTROL_RE.test(v);
}

export function isSftpUser(v: string): boolean {
  return v.length > 0 && v.length <= 255 && !/[\s/:\\]/.test(v) && !CONTROL_RE.test(v);
}

/** Absolute, without `..` segments (core refuses those: SFTP_UNSAFE_ROOT). */
export function isSftpRoot(v: string): boolean {
  return v.startsWith('/') && v.length <= 1024 && !v.split('/').includes('..') && !CONTROL_RE.test(v);
}

export interface SftpHostFields {
  host: string;
  port?: number | undefined;
  user: string;
  root: string;
  publicUrl: string;
  allowInsecureHttp?: boolean | undefined;
}

/**
 * The first problem of an SFTP host as an environment would store it (undefined = fine). `protectedEnv`:
 * the environment's Protection. Main runs it on every save and test; the form shows it inline.
 */
export function sftpHostProblem(h: SftpHostFields, protectedEnv: boolean): string | undefined {
  if (!h.host) return 'Enter the host.';
  if (!isSftpHostName(h.host)) return 'The host must be a host name or IP address (no spaces, / or @).';
  if (h.port !== undefined && !(Number.isInteger(h.port) && h.port >= 1 && h.port <= 65535)) return 'The port must be between 1 and 65535.';
  if (!h.user) return 'Enter the user.';
  if (!isSftpUser(h.user)) return 'The user can’t contain spaces, / or :.';
  if (!h.root.startsWith('/')) return 'The WordPress root must be an absolute path.';
  if (!isSftpRoot(h.root)) return 'The WordPress root can’t contain “..”.';
  if (!h.publicUrl) return 'Enter the public URL of the WordPress root.';
  if (!parseUrl(h.publicUrl)) return 'The public URL must start with https://.';
  if (h.allowInsecureHttp && protectedEnv) return 'Insecure HTTP is never allowed for a protected environment.';
  if (isInsecurePublicUrl(h.publicUrl)) {
    if (protectedEnv) return 'A protected environment needs an https:// public URL.';
    if (!h.allowInsecureHttp) return 'Use an https:// public URL, or allow insecure HTTP for this environment.';
  }
  return undefined;
}

/** The first problem of the password choice (undefined = fine). `saved`: a Keychain item already holds it. */
export function sftpSecretProblem(
  mode: SftpSecretMode,
  v: { opRef: string; password: string; saved: boolean; user: string; host: string },
): string | undefined {
  if (mode === 'op') {
    if (!v.opRef.trim()) return 'Paste the 1Password reference of the password.';
    return opRefProblem(v.opRef);
  }
  if (!isKeychainPart(v.user) || !isKeychainPart(v.host)) return 'To keep the password in the Keychain, the user and host may only use letters, digits and . _ @ + -.';
  if (!v.password && !v.saved) return 'Type the password: Navette saves it in your login keychain.';
  return undefined;
}

// ---------------------------------------------------------------------------
// Errors as plain sentences
// ---------------------------------------------------------------------------

export interface SftpProblem {
  title: string;
  fix: string;
  /** The title and fix already say everything core's message does (T109): the message is not shown under them. */
  replacesMessage?: true;
}

/** The fields of a connection test that WordPress needs, in display order. */
const WP_MARKERS = ['wp-includes', 'wp-content', 'wp-config.php'] as const;

/** What the test found missing for "looks like WordPress" (wp-config.php may sit one level up). */
export function missingWordPressParts(found: string[]): string[] {
  const has = new Set(found);
  return WP_MARKERS.filter((m) => (m === 'wp-config.php' ? !has.has('wp-config.php') && !has.has('../wp-config.php') : !has.has(m)));
}

/**
 * Title and fix for an SFTP_* / BRIDGE_* / SECRET_* code (undefined for any other code). `source`:
 * where the password lives, when known (tailors the "not found" fix).
 */
export function sftpProblem(code: string | undefined, source?: SftpSecretMode): SftpProblem | undefined {
  switch (code) {
    case 'SFTP_AUTH_FAILED':
      return { title: 'The server refused the login', fix: 'Check the user and the password, then test again.' };
    case 'SFTP_CONNECT_FAILED':
      return { title: 'Can’t reach the SFTP server', fix: 'Check the host and the port, and that the server accepts SFTP connections from this Mac.' };
    case 'SFTP_DISCONNECTED':
      return { title: 'The SFTP connection dropped', fix: 'Try again. If it keeps happening, check your network or ask your host.' };
    case 'SFTP_SUBSYSTEM_FAILED':
      return { title: 'The server doesn’t offer SFTP', fix: 'It accepted the login but refused file transfers. Ask your host to turn on SFTP for this user.' };
    case 'SFTP_UNSAFE_ROOT':
      return { title: 'This WordPress root can’t be used', fix: 'Enter the absolute path of the WordPress folder, without “..” (for example /var/www/html).' };
    case 'SFTP_INSECURE_HTTP':
      return {
        title: 'The public URL is plain HTTP',
        fix: 'The database would travel unencrypted. Use an https:// public URL, or allow insecure HTTP explicitly (never for a protected environment).',
      };
    case 'SFTP_KNOWN_HOSTS_INVALID':
      return {
        title: 'Navette’s list of trusted servers can’t be read',
        fix: 'The sftp_known_hosts.json file in Navette’s data folder is damaged. Move it aside, then test again: each server is trusted anew on its first connection.',
      };
    case 'SFTP_HOSTKEY_MISMATCH':
      return {
        title: 'The server’s identity changed',
        fix: 'Its host key is not the one Navette trusted before. That happens when a server is reinstalled or moved, but it can also mean someone is intercepting the connection: check with your host before trusting the new key.',
      };
    case 'SFTP_HOSTKEY_UNKNOWN':
      return { title: 'This server isn’t trusted yet', fix: 'Test the connection in the environment’s settings: Navette trusts the server’s key on that first connection.' };
    default:
      return remoteCommonProblem(code, source, 'SFTP');
  }
}

/**
 * Secret (1Password / Keychain) and DB bridge codes, shared by the SFTP and FTP transports. `via`: the
 * protocol the files go over (named in the fixes).
 */
export function remoteCommonProblem(code: string | undefined, source: SftpSecretMode | undefined, via: 'SFTP' | 'FTP'): SftpProblem | undefined {
  switch (code) {
    case 'SECRET_NOT_FOUND':
      return source === 'op'
        ? { title: '1Password reference not found', fix: 'Check the reference: in 1Password, right-click the password field › Copy Secret Reference.' }
        : { title: 'Password not in the Keychain', fix: 'Type the password again and save the environment.' };
    case 'SECRET_REF_INVALID':
      // Core: no password typed and no reference saved (a malformed reference never gets past the form).
      return { title: 'No password to connect with', fix: 'Enter the password or a 1Password reference.' };
    case 'SECRET_OP_UNAVAILABLE':
      return { title: '1Password CLI not installed', fix: 'Install it (brew install 1password-cli), then turn on Settings › Developer › Integrate with 1Password CLI in 1Password.' };
    case 'SECRET_OP_NOT_SIGNED_IN':
      return { title: '1Password is locked', fix: 'Unlock 1Password and turn on Settings › Developer › Integrate with 1Password CLI, then try again.' };
    case 'SECRET_OP_CANCELLED':
      return { title: 'Touch ID was cancelled', fix: 'Try again and approve the 1Password prompt.' };
    case OP_ACCOUNT_REQUIRED:
      // Without its `details.accounts` (the forms and sync errors offer "Use <account>" when they have them).
      return opAccountProblem();
    case 'SECRET_KEYCHAIN_DENIED':
      return { title: 'Keychain access denied', fix: 'Click Allow when macOS asks, or unlock the login keychain, then try again.' };
    case 'BRIDGE_CONFIG_UNSUPPORTED':
      return {
        title: 'wp-config.php can’t be read safely',
        fix: 'Its database settings are defined more than once or inside conditions, so Navette can’t tell which database it would touch. Keep a single plain DB_NAME / DB_USER / DB_PASSWORD / DB_HOST block.',
      };
    case 'BRIDGE_CLOCK_MISMATCH':
      return { title: 'The server’s clock is off', fix: 'The temporary database bridge refuses requests when this Mac and the server disagree on the time. Check the Mac’s clock, or ask your host to fix the server’s.' };
    case 'BRIDGE_CLOSED':
      return { title: 'The database bridge closed early', fix: 'It expired or was removed during the operation. Run it again.' };
    case 'BRIDGE_NOT_DELETED':
      return {
        title: 'The temporary database bridge couldn’t be deleted',
        fix: `Navette deletes it on the next connection to this server. To remove it now, delete the .php file named in the log from the WordPress root over ${via}.`,
      };
    case 'BRIDGE_UNREACHABLE':
      return { title: 'The database bridge can’t be reached', fix: 'Navette uploaded it but couldn’t call it through the public URL. Check that the public URL serves this WordPress root.' };
    case 'BRIDGE_PHP_NOT_EXECUTED':
      return { title: 'PHP didn’t run the database bridge', fix: 'The server sent the file back instead of running it. Check that the public URL serves the WordPress root and that PHP runs there.' };
    case 'BRIDGE_REDIRECTED':
      return { title: 'The public URL redirects', fix: 'Requests to the database bridge were redirected (another domain, or http to https). Use the final address as the public URL.' };
    case 'BRIDGE_BODY_TOO_LARGE':
      return { title: 'The server refused a large request', fix: 'Part of the database was larger than the server accepts. Try again; if it persists, ask your host to raise PHP’s post_max_size.' };
    case 'BRIDGE_UNEXPECTED_RESPONSE':
      return {
        title: 'Unexpected answer from the database bridge',
        fix: 'Something between Navette and PHP (a firewall, a cache or a security plugin) changed the response. The log has the details.',
      };
    default:
      return undefined;
  }
}

/** SFTP_HOSTKEY_MISMATCH / SFTP_HOSTKEY_UNKNOWN details of an error, when it has them. */
export function hostKeyDetailsOf(err: { code?: string | undefined; details?: Record<string, unknown> | undefined } | undefined): SftpHostKeyDetails | undefined {
  if (err?.code !== 'SFTP_HOSTKEY_MISMATCH' && err?.code !== 'SFTP_HOSTKEY_UNKNOWN') return undefined;
  const d = err.details;
  if (!d || typeof d.host !== 'string' || typeof d.port !== 'number' || typeof d.actualFingerprint !== 'string') return undefined;
  return {
    host: d.host,
    port: d.port,
    actualFingerprint: d.actualFingerprint,
    ...(typeof d.expectedFingerprint === 'string' ? { expectedFingerprint: d.expectedFingerprint } : {}),
    ...(typeof d.testId === 'string' ? { testId: d.testId } : {}),
  };
}

/**
 * Core's refusal of a files-only push that deletes into another site's WordPress root (engine T116: its files-push
 * text, then "A push that deletes files is refused there, on any environment: …, or push without deleting").
 */
export function isDeletesRefused(blocker: string): boolean {
  return /\bA push that deletes files is refused there\b/.test(blocker);
}

/**
 * Core's "home host differs" plan blocker (sftpHomeHostBlocker) as a plain sentence; undefined for
 * any other blocker.
 */
export function homeHostBlockerText(blocker: string): string | undefined {
  // The database's text ("… is on <host>. The DB bridge …"), and since engine v2 a files-only plan's own
  // ("…: files will be written …" for a push, "…: the files come from …" for a pull).
  const m = /has its home URL on (\S+), but this environment's public URL is on (\S+?)(?:\.\s|:\s+(files will be written|the files come from)\b)/.exec(blocker);
  if (!m) return undefined;
  const site = `The WordPress in this root belongs to ${m[1]}, not to ${m[2]} (the public URL).`;
  const settings = 'fix the WordPress root or the public URL in the environment’s settings so both point at the same site';
  const fix = `${settings}.`;
  // Engine T116: a files-only push that deletes is refused there on any environment; core's way out stays said.
  if (m[3] === 'files will be written' && isDeletesRefused(blocker)) {
    return `${site} Navette won’t delete files in a folder that may be another site’s, on any environment: ${settings}, or push without deleting.`;
  }
  if (m[3] === 'files will be written') return `${site} The files would be written (and deleted, if the plan deletes) in another site’s folder: ${fix}`;
  if (m[3] === 'the files come from') return `${site} These files may be another site’s: ${fix}`;
  return `${site} Navette won’t touch a database that may be another site’s: ${fix}`;
}
