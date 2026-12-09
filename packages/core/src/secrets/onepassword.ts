/*
 * 1Password provider: `op read [--account <account>] --no-newline <op://ref>` (1Password CLI 2.x with app
 * integration / Touch ID). The reference and the account are on argv (not secret); the value only ever
 * exists in memory.
 */
import { ExecError } from '../util/exec.js';
import { CancelledError } from '../jobs/job.js';
import type { ParsedSecretRef } from './refs.js';
import { OP_ACCOUNT_RE, SecretError } from './refs.js';
import { findExecutable, firstErrorLine, runSecretTool } from './process.js';
import type { SecretToolOptions } from './process.js';

export const OP_DEFAULT_DIRS: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'];

/** Time left to approve the Touch ID / unlock prompt before giving up. */
export const OP_READ_TIMEOUT_MS = 120_000;

/** How long `op account list` may take when explaining SECRET_OP_ACCOUNT_REQUIRED (it never prompts). */
const OP_ACCOUNT_LIST_TIMEOUT_MS = 10_000;

export interface OnePasswordOptions extends SecretToolOptions {
  timeoutMs?: number;
}

type OpRef = ParsedSecretRef & { kind: 'op' };

const FIX_SIGNIN =
  'open 1Password, unlock it and turn on Settings > Developer > "Integrate with 1Password CLI" (or run `op signin`), then try again';

/**
 * Read a 1Password field. An empty value is SECRET_NOT_FOUND unless `allowEmpty` (the connection tests
 * report it themselves). SECRET_OP_ACCOUNT_REQUIRED carries `details.accounts` when `op account list` answers.
 */
export async function opRead(ref: OpRef, opts: OnePasswordOptions & { signal?: AbortSignal; allowEmpty?: boolean } = {}): Promise<string> {
  const bin = await findExecutable('op', { ...opts, defaultFallbackDirs: OP_DEFAULT_DIRS });
  if (!bin) {
    throw new SecretError(
      'SECRET_OP_UNAVAILABLE',
      '1Password CLI (op) is not installed: install it (`brew install 1password-cli`) and turn on "Integrate with 1Password CLI" in 1Password',
    );
  }
  const timeoutMs = opts.timeoutMs ?? OP_READ_TIMEOUT_MS;
  let stdout: string;
  try {
    const args = ['read', ...(ref.account ? ['--account', ref.account] : []), '--no-newline', ref.ref];
    ({ stdout } = await runSecretTool(bin, args, {
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      timeoutMs,
    }));
  } catch (err) {
    const mapped = mapOpError(err, ref, timeoutMs, opts.signal);
    if (mapped instanceof SecretError && mapped.code === 'SECRET_OP_ACCOUNT_REQUIRED') {
      const accounts = await opAccounts(bin, opts);
      if (accounts) throw new SecretError(mapped.code, mapped.message, { accounts });
    }
    throw mapped;
  }
  // `--no-newline` already strips it; older CLIs print one.
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (value === '' && !opts.allowEmpty) throw new SecretError('SECRET_NOT_FOUND', `1Password field ${describeRef(ref)} is empty: check the secret reference`);
  return value;
}

/** The reference for messages: `op://…`, plus the account when one is named. */
function describeRef(ref: OpRef): string {
  return ref.account ? `${ref.ref} (account ${ref.account})` : ref.ref;
}

/**
 * Shorthands and sign-in addresses of the accounts `op account list --format=json` shows (never emails or
 * IDs); undefined when it fails or shows none. Read-only, no prompt.
 */
async function opAccounts(bin: string, opts: OnePasswordOptions & { signal?: AbortSignal }): Promise<string[] | undefined> {
  try {
    const { stdout } = await runSecretTool(bin, ['account', 'list', '--format=json'], {
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      timeoutMs: OP_ACCOUNT_LIST_TIMEOUT_MS,
    });
    const list: unknown = JSON.parse(stdout);
    if (!Array.isArray(list)) return undefined;
    const names = new Set<string>();
    for (const a of list as unknown[]) {
      if (typeof a !== 'object' || a === null) continue;
      const { shorthand, url } = a as { shorthand?: unknown; url?: unknown };
      if (typeof shorthand === 'string' && OP_ACCOUNT_RE.test(shorthand)) names.add(shorthand);
      const domain = typeof url === 'string' ? url.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : '';
      if (OP_ACCOUNT_RE.test(domain)) names.add(domain);
    }
    return names.size > 0 ? [...names].slice(0, 20) : undefined;
  } catch {
    return undefined;
  }
}

/** Map an `op read` failure to a SecretError (or the cancellation). Never includes stdout. */
export function mapOpError(err: unknown, opRef: OpRef, timeoutMs: number, signal?: AbortSignal): Error {
  if (!(err instanceof ExecError)) return err instanceof Error ? err : new Error(String(err));
  if (err.code === 'EXEC_ABORTED') {
    const reason: unknown = signal?.reason;
    return reason instanceof Error ? reason : new CancelledError();
  }
  if (err.code === 'EXEC_TIMEOUT') {
    return new SecretError(
      'SECRET_OP_CANCELLED',
      `1Password did not answer within ${Math.round(timeoutMs / 1000)} s (Touch ID / unlock prompt not approved): try again and approve the prompt`,
    );
  }
  if (err.code === 'EXEC_SPAWN_FAILED') {
    return new SecretError('SECRET_OP_UNAVAILABLE', '1Password CLI (op) could not be started: reinstall it (`brew install 1password-cli`)');
  }
  const ref = describeRef(opRef);
  const stderr = err.result?.stderr ?? '';
  const detail = firstErrorLine(stderr);
  const said = detail ? ` (op: ${detail})` : '';
  const code = classifyOpStderr(stderr);
  switch (code) {
    case 'SECRET_OP_ACCOUNT_REQUIRED':
      return new SecretError(
        code,
        opRef.account
          ? `The 1Password account "${opRef.account}" matches several signed-in 1Password accounts: use its full sign-in address or its ID (\`op account list\`) in ?account=${said}`
          : `Several 1Password accounts are signed in: add ?account=<shorthand> to the reference (e.g. ${opRef.ref}?account=my) so the right account is read${said}`,
      );
    case 'SECRET_OP_CANCELLED':
      return new SecretError(code, `1Password access was not approved (Touch ID / unlock prompt dismissed): try again and approve the prompt${said}`);
    case 'SECRET_OP_NOT_SIGNED_IN':
      if (opRef.account && NO_ACCOUNT_FOR_FILTER.test(normalizeStderr(stderr))) {
        return new SecretError(
          code,
          `The 1Password account "${opRef.account}" is not signed in in 1Password (or ?account= is misspelled): add the account in 1Password or fix the reference${said}`,
        );
      }
      return new SecretError(code, `1Password CLI is not signed in or 1Password is locked: ${FIX_SIGNIN}${said}`);
    case 'SECRET_REF_INVALID':
      return new SecretError(code, `1Password rejected the secret reference ${ref}: copy it again with "Copy Secret Reference" in 1Password${said}`);
    case 'SECRET_NOT_FOUND':
      return new SecretError(code, `1Password item or field not found for ${ref}: check the vault, item and field names${said}`);
    default:
      return new SecretError('SECRET_OP_UNAVAILABLE', `1Password CLI failed to read ${ref}${said}`);
  }
}

/** op 2.x: `found no accounts for filter "<account>"` (the `--account` value matches no signed-in account). */
const NO_ACCOUNT_FOR_FILTER = /found no accounts?|no accounts? (found )?for (the )?filter/;

/** Lower case, with quoted names (vault, item, account...) and references blanked: never classify on them. */
function normalizeStderr(stderr: string): string {
  return stderr
    .toLowerCase()
    .replace(/"[^"\n]*"/g, '""')
    .replace(/(^|[\s(:])'[^'\n]*'/g, '$1""') // not the apostrophe of "isn't"
    .replace(/op:\/\/[^\s'"]+/g, 'op://ref');
}

/**
 * Classify op 2.x stderr. Order matters: a dismissed prompt is not "not signed in", and several signed-in
 * accounts (op 2.x: `multiple accounts found. Use the --account flag or set the OP_ACCOUNT environment
 * variable to select an account.`, or `found multiple accounts for filter "…"`) is not a sign-in problem.
 */
export function classifyOpStderr(
  stderr: string,
): 'SECRET_OP_CANCELLED' | 'SECRET_OP_ACCOUNT_REQUIRED' | 'SECRET_OP_NOT_SIGNED_IN' | 'SECRET_REF_INVALID' | 'SECRET_NOT_FOUND' | undefined {
  const s = normalizeStderr(stderr);
  if (/dismissed|cancel+ed|denied by (the )?user|user (declined|rejected|denied)|authori[sz]ation (was )?(denied|declined|rejected)/.test(s)) {
    return 'SECRET_OP_CANCELLED';
  }
  if (
    /multiple accounts|more than one account|several accounts|account (is |was )?not specified|no account (is |was )?specified|(specify|select|choose) (an|the|which|one) account/.test(
      s,
    )
  ) {
    return 'SECRET_OP_ACCOUNT_REQUIRED';
  }
  if (NO_ACCOUNT_FOR_FILTER.test(s)) return 'SECRET_OP_NOT_SIGNED_IN';
  if (
    /not (currently )?signed in|sign ?in to|no accounts? (configured|found|have been)|session (has )?expired|is locked|\block(ed)?\b|unlock|desktop app|app integration|connect(ing)? (to|with) (the )?1password|authenticat/.test(
      s,
    )
  ) {
    return 'SECRET_OP_NOT_SIGNED_IN';
  }
  if (/invalid (secret )?reference|invalid character|could not parse|is not a valid secret reference|more than one (item|field|vault)/.test(s)) {
    return 'SECRET_REF_INVALID';
  }
  if (/not found|isn't (a|an) (item|vault|field|section)|is not (a|an) (item|vault|field|section)|could not (find|get)|no (item|vault|field)s? (found|matched)|doesn't exist|does not exist/.test(s)) {
    return 'SECRET_NOT_FOUND';
  }
  return undefined;
}
