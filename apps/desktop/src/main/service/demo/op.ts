/*
 * The demo backends' `op read` (DemoSftp, DemoFtp): never runs `op`, reads no vault. A 1Password reference
 * whose field is a usual credential name resolves; NAVETTE_DEMO_OP (read on each call) stages the cases of
 * core's T97 (CONTRACTS.md "secrets-1password-account"):
 *  - `accounts`: two 1Password accounts are signed in (fictional: DEMO_OP_ACCOUNTS); a reference without
 *    `?account=` fails with SECRET_OP_ACCOUNT_REQUIRED and `details.accounts`, previews included;
 *  - `accounts-unlisted`: the same, without `details.accounts` (as when `op account list` does not answer);
 *  - `padded`: the field's value starts or ends with a space (value class `surrounding-whitespace`): the
 *    demo servers refuse that login, as a real one would;
 *  - `empty`: the field is empty: SECRET_NOT_FOUND with `details.secret`, before any connection (as core).
 */
import { NavetteError, SecretError } from '@navette/core';
import type { ConnectionTestSecret } from '@navette/core';

export const DEMO_OP_ENV = 'NAVETTE_DEMO_OP';

/** The fictional accounts signed in with NAVETTE_DEMO_OP=accounts: a shorthand and a sign-in address. */
export const DEMO_OP_ACCOUNTS = ['studio', 'my.1password.com'] as const;

const mode = (env: NodeJS.ProcessEnv) => env[DEMO_OP_ENV]?.trim();

/** SECRET_OP_ACCOUNT_REQUIRED for a reference that names no account, when several are signed in (NAVETTE_DEMO_OP). */
export function demoOpAccountCheck(account: string | undefined, env: NodeJS.ProcessEnv): void {
  const m = mode(env);
  if (account || (m !== 'accounts' && m !== 'accounts-unlisted')) return;
  throw new SecretError(
    'SECRET_OP_ACCOUNT_REQUIRED',
    'Several 1Password accounts are signed in: add ?account=<shorthand> to the reference',
    m === 'accounts' ? { accounts: [...DEMO_OP_ACCOUNTS] } : undefined,
  );
}

/**
 * Resolve a parsed 1Password reference like core's resolver (`ref`: without `account`): the account check,
 * a missing field (SECRET_NOT_FOUND), an empty value (SECRET_NOT_FOUND with `details.secret`). Returns what
 * the value looked like, never a value.
 */
export function demoOpRead(parsed: { ref: string; account?: string }, knownFields: ReadonlySet<string>, env: NodeJS.ProcessEnv): ConnectionTestSecret {
  demoOpAccountCheck(parsed.account, env);
  const field = (parsed.ref.split('?')[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
  if (!knownFields.has(field)) throw new SecretError('SECRET_NOT_FOUND', `1Password could not resolve the reference: no field "${field}" in that item`);
  const m = mode(env);
  const secret: ConnectionTestSecret = {
    provider: '1password',
    ...(parsed.account ? { account: parsed.account } : {}),
    value: m === 'empty' ? 'empty' : m === 'padded' ? 'surrounding-whitespace' : 'ok',
  };
  if (secret.value === 'empty') {
    const where = `The 1Password field ${parsed.ref}${parsed.account ? ` (account ${parsed.account})` : ''}`;
    throw new SecretError('SECRET_NOT_FOUND', `${where} is empty: nothing was sent to the server. Check the secret reference or save the password again`, { secret });
  }
  return secret;
}

/** Core's secretValueClass: `empty`, `surrounding-whitespace` or `ok` (the value itself goes nowhere). */
export function demoValueClass(value: string): ConnectionTestSecret['value'] {
  if (value === '') return 'empty';
  return value.trim() === value ? 'ok' : 'surrounding-whitespace';
}

/** Core's withSecretDetails: an error leaving a connection test carries what it used as the password. */
export function withDemoSecret(err: unknown, secret: ConnectionTestSecret): unknown {
  if (err instanceof NavetteError) {
    const e = err as NavetteError & { details?: Record<string, unknown> };
    e.details = { ...err.details, secret: { ...secret } };
  }
  return err;
}
