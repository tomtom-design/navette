/*
 * Secret resolution: reference → value, through a SecretProvider per scheme (1Password first, Keychain fallback).
 * Values live in an in-memory cache (never on disk, never logged) until the process quits, `clearCache`,
 * or `evict`: callers evict a reference when the host refuses the login it gave (a stale or wrong value
 * must not be reused). When a job context is given the value is registered with `ctx.addSecret` so it is
 * redacted from that job's events.
 */
import type { JobContext } from '../jobs/job.js';
import { keychainDelete, keychainRead, keychainWrite, SECURITY_DEFAULT_DIRS } from './keychain.js';
import { opRead, OP_DEFAULT_DIRS } from './onepassword.js';
import type { ParsedSecretRef, SecretRef } from './refs.js';
import { isSecretRef, keychainRef, parseSecretRef } from './refs.js';

export interface ResolveSecretOptions {
  signal?: AbortSignal;
  /** Job to register the value with (redaction). Its signal is used when `signal` is not given. */
  ctx?: JobContext;
  /**
   * Read the provider again: the cached value of this reference is dropped (the next plain resolve reads
   * again too) and the value read is not cached. For connection tests.
   */
  fresh?: boolean;
  /** Return an empty value as '' instead of SECRET_NOT_FOUND (implies `fresh`). */
  allowEmpty?: boolean;
}

/** One backend (1Password, Keychain). */
export interface SecretProvider {
  readonly kind: ParsedSecretRef['kind'];
  read(ref: ParsedSecretRef, opts: { signal?: AbortSignal; allowEmpty?: boolean }): Promise<string>;
}

export interface SecretResolverOptions {
  /** Child environment and PATH used to find `op` / `security` (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Searched after PATH. Defaults: op → /opt/homebrew/bin, /usr/local/bin; security → /usr/bin. */
  fallbackDirs?: { op?: readonly string[]; security?: readonly string[] };
  /** How long `op read` may wait for Touch ID / unlock approval. */
  opTimeoutMs?: number;
  /** Replace a provider (tests, other backends). */
  providers?: Partial<Record<ParsedSecretRef['kind'], SecretProvider>>;
}

/**
 * Cache key: what the provider reads. For 1Password, the reference without `account` plus the account
 * (so the parameter's position in the query does not matter, and two accounts never share a value).
 */
function cacheKey(parsed: ParsedSecretRef): string {
  return parsed.kind === 'op' && parsed.account ? `${parsed.ref}\u0000account=${parsed.account}` : parsed.ref;
}

export class SecretResolver {
  private readonly cache = new Map<string, Promise<string>>();
  private readonly providers: Record<ParsedSecretRef['kind'], SecretProvider>;

  constructor(private readonly opts: SecretResolverOptions = {}) {
    const env = opts.env;
    const op: SecretProvider = {
      kind: 'op',
      read: (ref, o) =>
        opRead(ref as ParsedSecretRef & { kind: 'op' }, {
          ...(env ? { env } : {}),
          fallbackDirs: opts.fallbackDirs?.op ?? OP_DEFAULT_DIRS,
          ...(opts.opTimeoutMs !== undefined ? { timeoutMs: opts.opTimeoutMs } : {}),
          ...(o.signal ? { signal: o.signal } : {}),
          ...(o.allowEmpty ? { allowEmpty: true } : {}),
        }),
    };
    const keychain: SecretProvider = {
      kind: 'keychain',
      read: (ref, o) => {
        const r = ref as ParsedSecretRef & { kind: 'keychain' };
        return keychainRead(r.service, r.account, { ...this.keychainOpts(o.signal), ...(o.allowEmpty ? { allowEmpty: true } : {}) });
      },
    };
    this.providers = { op, keychain, ...opts.providers };
  }

  /** Resolve a reference (cached in memory; concurrent calls share one `op read`; see `fresh`). */
  async resolve(ref: SecretRef, opts: ResolveSecretOptions = {}): Promise<string> {
    const parsed = parseSecretRef(ref);
    const key = cacheKey(parsed);
    const signal = opts.signal ?? opts.ctx?.signal;
    const readOpts = { ...(signal ? { signal } : {}), ...(opts.allowEmpty ? { allowEmpty: true } : {}) };
    let pending: Promise<string> | undefined;
    if (opts.fresh || opts.allowEmpty) {
      this.cache.delete(key);
      pending = this.providers[parsed.kind].read(parsed, readOpts);
    } else {
      pending = this.cache.get(key);
      if (!pending) {
        const p = this.providers[parsed.kind].read(parsed, readOpts);
        pending = p;
        this.cache.set(key, p);
        p.catch(() => {
          if (this.cache.get(key) === p) this.cache.delete(key);
        });
      }
    }
    const value = await pending;
    if (value !== '') opts.ctx?.addSecret(value);
    return value;
  }

  /**
   * Forget the cached value of one reference (as resolved: a 1Password reference with its account). For a
   * login the host refused with that value. Never throws (an invalid reference has nothing cached).
   */
  evict(ref: SecretRef): void {
    if (isSecretRef(ref)) this.cache.delete(cacheKey(parseSecretRef(ref)));
  }

  /** Forget cached values (all, or one reference). */
  clearCache(ref?: SecretRef): void {
    if (ref === undefined) this.cache.clear();
    else this.evict(ref);
  }

  async keychainSetPassword(service: string, account: string, password: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    const ref = keychainRef(service, account);
    this.evict(ref);
    await keychainWrite(service, account, password, this.keychainOpts(opts.signal));
  }

  /** Resolves false when no such item existed. */
  async keychainDeletePassword(service: string, account: string, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    const ref = keychainRef(service, account);
    this.evict(ref);
    return keychainDelete(service, account, this.keychainOpts(opts.signal));
  }

  private keychainOpts(signal: AbortSignal | undefined) {
    return {
      ...(this.opts.env ? { env: this.opts.env } : {}),
      fallbackDirs: this.opts.fallbackDirs?.security ?? SECURITY_DEFAULT_DIRS,
      ...(signal ? { signal } : {}),
    };
  }
}

export function createSecretResolver(opts: SecretResolverOptions = {}): SecretResolver {
  return new SecretResolver(opts);
}

/** Process-wide resolver behind the function forms below. */
export const defaultSecretResolver = new SecretResolver();

export function resolveSecret(ref: SecretRef, opts?: ResolveSecretOptions): Promise<string> {
  return defaultSecretResolver.resolve(ref, opts);
}

/** Forget the process-wide cached value of one reference (after the host refused the login it gave). */
export function evictSecret(ref: SecretRef): void {
  defaultSecretResolver.evict(ref);
}

export function clearSecretCache(): void {
  defaultSecretResolver.clearCache();
}

export function keychainSetPassword(service: string, account: string, password: string): Promise<void> {
  return defaultSecretResolver.keychainSetPassword(service, account, password);
}

export function keychainDeletePassword(service: string, account: string): Promise<boolean> {
  return defaultSecretResolver.keychainDeletePassword(service, account);
}
