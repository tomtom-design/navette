/*
 * 1Password secret references and what a connection test used as the password, as the form, the
 * results and main see them (pure, no imports: safe in every bundle). Contract: CONTRACTS.md
 * "secrets-1password-account" (T97). Core's parseSecretRef is authoritative (main checks with it):
 *   op://<vault>/<item>/[<section>/]<field>[?query]
 * `account=<shorthand or sign-in address>` in the query picks the 1Password account (`op read --account`);
 * every other parameter (e.g. `attribute=otp`) is op's and kept as is.
 */

/** Core's OP_ACCOUNT_RE: a shorthand (`my`), a sign-in address (`example.1password.com`) or an ID. */
export const OP_ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

/** Several 1Password accounts are signed in and the reference names none (`details.accounts`, when known). */
export const OP_ACCOUNT_REQUIRED = 'SECRET_OP_ACCOUNT_REQUIRED';

/** Inline problem of a reference whose `?account=` is not a valid account. */
export const OP_ACCOUNT_PROBLEM = 'After ?account=, give the 1Password account’s shorthand or sign-in address: letters, digits, . and - only (for example ?account=my).';

const MAX_REF = 1024;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

interface OpRefParts {
  /** `op://<vault>/<item>/[<section>/]<field>`, without the query. */
  base: string;
  /** Query parameters, in order (empty ones dropped). */
  params: string[];
  /** Values of every `account` parameter, in order. */
  accounts: string[];
}

const paramKey = (param: string) => {
  const eq = param.indexOf('=');
  return eq < 0 ? param : param.slice(0, eq);
};
const paramValue = (param: string) => {
  const eq = param.indexOf('=');
  return eq < 0 ? '' : param.slice(eq + 1);
};

/** The parts of an `op://` reference whose path is valid (the account is checked by the callers). */
function opRefParts(value: string): OpRefParts | undefined {
  if (!value.startsWith('op://') || value.length > MAX_REF || CONTROL_RE.test(value)) return undefined;
  const q = value.indexOf('?');
  const base = q < 0 ? value : value.slice(0, q);
  const segments = base.slice('op://'.length).split('/');
  if (segments.length < 3 || segments.length > 4 || segments.some((s) => s.trim() === '')) return undefined;
  const params = q < 0 ? [] : value.slice(q + 1).split('&').filter((p) => p !== '');
  return { base, params, accounts: params.filter((p) => paramKey(p) === 'account').map(paramValue) };
}

/** `ok`, `invalid` (not a 1Password reference) or `invalid-account` (its `?account=` is missing a value, repeated or malformed). */
export function opRefCheck(value: string): 'ok' | 'invalid' | 'invalid-account' {
  const parts = opRefParts(value);
  if (!parts) return 'invalid';
  if (parts.accounts.length > 1 || parts.accounts.some((a) => !OP_ACCOUNT_RE.test(a))) return 'invalid-account';
  return 'ok';
}

/** `op://<vault>/<item>/[<section>/]<field>[?account=<account>…]` (same rule as core's parseSecretRef). */
export function isOpRef(value: string): boolean {
  return opRefCheck(value) === 'ok';
}

/** The account a valid reference names (`?account=`), if any. */
export function opRefAccount(value: string): string | undefined {
  const parts = opRefParts(value);
  return parts && opRefCheck(value) === 'ok' ? parts.accounts[0] : undefined;
}

/** Inline problem of a 1Password reference field (undefined = fine; an empty field is the caller's "missing"). */
export function opRefProblem(value: string): string | undefined {
  switch (opRefCheck(value.trim())) {
    case 'ok':
      return undefined;
    case 'invalid-account':
      return OP_ACCOUNT_PROBLEM;
    case 'invalid':
      return 'Paste the 1Password reference (op://vault/item/field), not the password.';
  }
}

/**
 * The reference with `account=<account>`: an existing `account` parameter replaced in place (any repeat
 * dropped), appended otherwise; every other parameter kept, in order. Undefined when the reference's path
 * or the account is not valid.
 */
export function withOpAccount(ref: string, account: string): string | undefined {
  const parts = opRefParts(ref.trim());
  if (!parts || !OP_ACCOUNT_RE.test(account)) return undefined;
  const params: string[] = [];
  let placed = false;
  for (const p of parts.params) {
    if (paramKey(p) !== 'account') params.push(p);
    else if (!placed) {
      params.push(`account=${account}`);
      placed = true;
    }
  }
  if (!placed) params.push(`account=${account}`);
  return `${parts.base}?${params.join('&')}`;
}

/** A host whose `secretRef` is a 1Password reference, with `account=<account>` in it (undefined for any other host). */
export function hostWithOpAccount<H extends object>(host: H, account: string): H | undefined {
  const ref = (host as { secretRef?: unknown }).secretRef;
  if (typeof ref !== 'string' || !ref.startsWith('op://')) return undefined;
  const next = withOpAccount(ref, account);
  return next ? { ...host, secretRef: next } : undefined;
}

/**
 * The accounts of a SECRET_OP_ACCOUNT_REQUIRED error (`details.accounts`): valid account names only, each
 * once. Undefined for any other error, or when none is listed (`op account list` did not answer).
 */
export function opAccountsOf(err: { code?: string | undefined; details?: Record<string, unknown> | undefined } | undefined): string[] | undefined {
  if (err?.code !== OP_ACCOUNT_REQUIRED) return undefined;
  const raw = err.details?.accounts;
  if (!Array.isArray(raw)) return undefined;
  const accounts = [...new Set(raw.filter((a): a is string => typeof a === 'string' && OP_ACCOUNT_RE.test(a)))].slice(0, 20);
  return accounts.length ? accounts : undefined;
}

/** SECRET_OP_ACCOUNT_REQUIRED in plain words: with `accounts`, the choice is offered next to it ("Use <account>"). */
export function opAccountProblem(accounts?: readonly string[]): { title: string; fix: string } {
  return {
    title: 'Several 1Password accounts are signed in',
    fix: accounts?.length
      ? 'Choose the account that holds this password: Navette adds ?account=<account> to the reference.'
      : 'Add ?account=<shorthand> to the password reference (for example ?account=my; op account list shows the shorthands), then try again.',
  };
}

// ---------------------------------------------------------------------------
// What a connection test used as the password (core's ConnectionTestSecret)
// ---------------------------------------------------------------------------

/** Where the password came from and what it looked like. Never the value, its length or any part of it. */
export interface ConnectionSecret {
  provider: 'typed' | 'keychain' | '1password';
  /** The 1Password account the reference names (`?account=`); absent when op used its default account. */
  account?: string;
  value: 'ok' | 'empty' | 'surrounding-whitespace';
}

const PROVIDERS = new Set<unknown>(['typed', 'keychain', '1password']);
const VALUES = new Set<unknown>(['ok', 'empty', 'surrounding-whitespace']);

/** A ConnectionSecret as given (a test result's `secret`, an error's `details.secret`), else undefined. Unknown keys dropped. */
export function connectionSecretOf(v: unknown): ConnectionSecret | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const s = v as Record<string, unknown>;
  if (!PROVIDERS.has(s.provider) || !VALUES.has(s.value)) return undefined;
  const account = s.provider === '1password' && typeof s.account === 'string' && OP_ACCOUNT_RE.test(s.account) ? s.account : undefined;
  return { provider: s.provider as ConnectionSecret['provider'], ...(account ? { account } : {}), value: s.value as ConnectionSecret['value'] };
}

/** "Password from 1Password (account studio)", "Password from the Keychain", "Password typed in". */
export function secretSourceText(s: ConnectionSecret): string {
  switch (s.provider) {
    case '1password':
      return s.account ? `Password from 1Password (account ${s.account})` : 'Password from 1Password';
    case 'keychain':
      return 'Password from the Keychain';
    case 'typed':
      return 'Password typed in';
  }
}

/** What is odd about the value (undefined when nothing is): empty, or spaces around it (a wrong field or a pasted value). */
export function secretValueWarning(s: ConnectionSecret): string | undefined {
  if (s.value === 'empty') return 'The password is empty';
  if (s.value !== 'surrounding-whitespace') return undefined;
  const where = s.provider === '1password' ? 'check the 1Password field' : s.provider === 'keychain' ? 'type it again and save the environment' : 'check what you typed';
  return `The password starts or ends with a space: ${where}`;
}

/**
 * The secret details of an error leaving main for the renderer: `accounts` (SECRET_OP_ACCOUNT_REQUIRED) and
 * `secret` (what a connection test used as the password), checked; undefined when it has neither.
 */
export function secretErrorDetails(
  err: { code?: string | undefined; details?: Record<string, unknown> | undefined } | undefined,
): { accounts?: string[]; secret?: ConnectionSecret } | undefined {
  const accounts = opAccountsOf(err);
  const secret = connectionSecretOf(err?.details?.secret);
  if (!accounts && !secret) return undefined;
  return { ...(accounts ? { accounts } : {}), ...(secret ? { secret } : {}) };
}
