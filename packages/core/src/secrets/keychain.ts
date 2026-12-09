/*
 * macOS Keychain provider (login keychain, generic passwords) through `/usr/bin/security`.
 * Reads: `security find-generic-password -s <service> -a <account> -w` (value on stdout, never logged).
 * Writes: `security -i` with the command on stdin and the password hex-encoded (`-X`), so the password
 * is never on any argv (visible to `ps`); the write is verified by reading the item back.
 */
import { ExecError } from '../util/exec.js';
import { CancelledError } from '../jobs/job.js';
import { assertKeychainNames, SecretError } from './refs.js';
import { findExecutable, firstErrorLine, runSecretTool } from './process.js';
import type { SecretToolOptions } from './process.js';

export const SECURITY_DEFAULT_DIRS: readonly string[] = ['/usr/bin'];

/** `security` exit status for errSecItemNotFound (-25300 & 0xff). */
const EXIT_NOT_FOUND = 44;
const KEYCHAIN_TIMEOUT_MS = 120_000;

export type KeychainOptions = SecretToolOptions & { signal?: AbortSignal };

async function securityBin(opts: KeychainOptions): Promise<string> {
  const bin = await findExecutable('security', { ...opts, defaultFallbackDirs: SECURITY_DEFAULT_DIRS });
  if (!bin) throw new SecretError('SECRET_KEYCHAIN_DENIED', 'macOS `security` tool not found: Keychain secrets are unavailable');
  return bin;
}

function runOpts(opts: KeychainOptions, extra: { input?: string; redact?: readonly string[] } = {}) {
  return {
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs: KEYCHAIN_TIMEOUT_MS,
    ...extra,
  };
}

function isNotFound(err: ExecError): boolean {
  return err.result?.exitCode === EXIT_NOT_FOUND || /could not be found/i.test(err.result?.stderr ?? '');
}

function mapKeychainError(err: unknown, what: string, opts: KeychainOptions, redact: readonly string[] = []): Error {
  if (!(err instanceof ExecError)) return err instanceof Error ? err : new Error(String(err));
  if (err.code === 'EXEC_ABORTED') {
    const reason: unknown = opts.signal?.reason;
    return reason instanceof Error ? reason : new CancelledError();
  }
  let detail = firstErrorLine(err.result?.stderr ?? '');
  for (const s of redact) if (s) detail = detail.split(s).join('***');
  return new SecretError(
    'SECRET_KEYCHAIN_DENIED',
    `Keychain access denied for ${what}: allow access when macOS asks, or unlock the login keychain${detail ? ` (security: ${detail})` : ''}`,
  );
}

/** An empty value is SECRET_NOT_FOUND unless `allowEmpty` (the connection tests report it themselves). */
export async function keychainRead(service: string, account: string, opts: KeychainOptions & { allowEmpty?: boolean } = {}): Promise<string> {
  assertKeychainNames(service, account);
  const bin = await securityBin(opts);
  const what = `service "${service}", account "${account}"`;
  let stdout: string;
  try {
    ({ stdout } = await runSecretTool(bin, ['find-generic-password', '-s', service, '-a', account, '-w'], runOpts(opts)));
  } catch (err) {
    if (err instanceof ExecError && err.code === 'EXEC_NONZERO' && isNotFound(err)) {
      throw new SecretError('SECRET_NOT_FOUND', `No Keychain password for ${what}: save it again in Navette settings`);
    }
    throw mapKeychainError(err, what, opts);
  }
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (value === '' && !opts.allowEmpty) throw new SecretError('SECRET_NOT_FOUND', `The Keychain password for ${what} is empty: save it again in Navette settings`);
  return value;
}

/** Create or update a generic password (`-U`). The password never appears on argv or in errors. */
export async function keychainWrite(service: string, account: string, password: string, opts: KeychainOptions = {}): Promise<void> {
  assertKeychainNames(service, account);
  if (password === '') throw new SecretError('SECRET_REF_INVALID', 'Refusing to save an empty password in the Keychain');
  const bin = await securityBin(opts);
  const what = `service "${service}", account "${account}"`;
  const hex = Buffer.from(password, 'utf8').toString('hex');
  const redact = [password, hex];
  try {
    // Names are restricted to a safe charset (no spaces/quotes): no quoting needed in `security -i`.
    await runSecretTool(bin, ['-i'], runOpts(opts, { input: `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`, redact }));
  } catch (err) {
    throw mapKeychainError(err, what, opts, redact);
  }
  // `security -i` may exit 0 when the command inside failed: read the item back to be sure.
  let stored: string;
  try {
    stored = await keychainRead(service, account, opts);
  } catch (err) {
    if (err instanceof SecretError && err.code === 'SECRET_NOT_FOUND') {
      throw new SecretError('SECRET_KEYCHAIN_DENIED', `Could not save the password in the Keychain for ${what}: unlock the login keychain and try again`);
    }
    throw err;
  }
  if (stored !== password && stored.toLowerCase() !== hex) {
    throw new SecretError('SECRET_KEYCHAIN_DENIED', `The Keychain item for ${what} does not hold the saved password: try again`);
  }
}

/** Delete a generic password. Resolves false when there was nothing to delete. */
export async function keychainDelete(service: string, account: string, opts: KeychainOptions = {}): Promise<boolean> {
  assertKeychainNames(service, account);
  const bin = await securityBin(opts);
  try {
    await runSecretTool(bin, ['delete-generic-password', '-s', service, '-a', account], runOpts(opts));
    return true;
  } catch (err) {
    if (err instanceof ExecError && err.code === 'EXEC_NONZERO' && isNotFound(err)) return false;
    throw mapKeychainError(err, `service "${service}", account "${account}"`, opts);
  }
}
