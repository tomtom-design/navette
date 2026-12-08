/*
 * 1Password provider: `op read --no-newline <op://ref>` (1Password CLI 2.x with app integration / Touch ID).
 * The reference is on argv (not secret); the value only ever exists in memory.
 */
import { ExecError } from '../util/exec.js';
import { CancelledError } from '../jobs/job.js';
import type { ParsedSecretRef } from './refs.js';
import { SecretError } from './refs.js';
import { findExecutable, firstErrorLine, runSecretTool } from './process.js';
import type { SecretToolOptions } from './process.js';

export const OP_DEFAULT_DIRS: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'];

/** Time left to approve the Touch ID / unlock prompt before giving up. */
export const OP_READ_TIMEOUT_MS = 120_000;

export interface OnePasswordOptions extends SecretToolOptions {
  timeoutMs?: number;
}

const FIX_SIGNIN =
  'open 1Password, unlock it and turn on Settings > Developer > "Integrate with 1Password CLI" (or run `op signin`), then try again';

export async function opRead(ref: ParsedSecretRef & { kind: 'op' }, opts: OnePasswordOptions & { signal?: AbortSignal } = {}): Promise<string> {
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
    ({ stdout } = await runSecretTool(bin, ['read', '--no-newline', ref.ref], {
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      timeoutMs,
    }));
  } catch (err) {
    throw mapOpError(err, ref.ref, timeoutMs, opts.signal);
  }
  // `--no-newline` already strips it; older CLIs print one.
  const value = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (value === '') throw new SecretError('SECRET_NOT_FOUND', `1Password field ${ref.ref} is empty: check the secret reference`);
  return value;
}

/** Map an `op read` failure to a SecretError (or the cancellation). Never includes stdout. */
export function mapOpError(err: unknown, ref: string, timeoutMs: number, signal?: AbortSignal): Error {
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
  const detail = firstErrorLine(err.result?.stderr ?? '');
  const said = detail ? ` (op: ${detail})` : '';
  const code = classifyOpStderr(err.result?.stderr ?? '');
  switch (code) {
    case 'SECRET_OP_CANCELLED':
      return new SecretError(code, `1Password access was not approved (Touch ID / unlock prompt dismissed): try again and approve the prompt${said}`);
    case 'SECRET_OP_NOT_SIGNED_IN':
      return new SecretError(code, `1Password CLI is not signed in or 1Password is locked: ${FIX_SIGNIN}${said}`);
    case 'SECRET_REF_INVALID':
      return new SecretError(code, `1Password rejected the secret reference ${ref}: copy it again with "Copy Secret Reference" in 1Password${said}`);
    case 'SECRET_NOT_FOUND':
      return new SecretError(code, `1Password item or field not found for ${ref}: check the vault, item and field names${said}`);
    default:
      return new SecretError('SECRET_OP_UNAVAILABLE', `1Password CLI failed to read ${ref}${said}`);
  }
}

/** Classify op 2.x stderr. Order matters: a dismissed prompt is not "not signed in". */
export function classifyOpStderr(stderr: string): 'SECRET_OP_CANCELLED' | 'SECRET_OP_NOT_SIGNED_IN' | 'SECRET_REF_INVALID' | 'SECRET_NOT_FOUND' | undefined {
  // Names from the reference (vault, item...) appear quoted in op's messages: never classify on them.
  const s = stderr
    .toLowerCase()
    .replace(/"[^"\n]*"/g, '""')
    .replace(/(^|[\s(:])'[^'\n]*'/g, '$1""') // not the apostrophe of "isn't"
    .replace(/op:\/\/[^\s'"]+/g, 'op://ref');
  if (/dismissed|cancel+ed|denied by (the )?user|user (declined|rejected|denied)|authori[sz]ation (was )?(denied|declined|rejected)/.test(s)) {
    return 'SECRET_OP_CANCELLED';
  }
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
