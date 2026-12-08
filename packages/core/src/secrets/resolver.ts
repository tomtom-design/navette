/*
 * Secret resolution: reference → value, through a SecretProvider per scheme (1Password first, Keychain fallback).
 * Values live in an in-memory cache for the process lifetime (never on disk, never logged); when a job
 * context is given the value is registered with `ctx.addSecret` so it is redacted from that job's events.
 */
import type { JobContext } from '../jobs/job.js';
import { keychainDelete, keychainRead, keychainWrite, SECURITY_DEFAULT_DIRS } from './keychain.js';
import { opRead, OP_DEFAULT_DIRS } from './onepassword.js';
import type { ParsedSecretRef, SecretRef } from './refs.js';
import { keychainRef, parseSecretRef } from './refs.js';

export interface ResolveSecretOptions {
  signal?: AbortSignal;
  /** Job to register the value with (redaction). Its signal is used when `signal` is not given. */
  ctx?: JobContext;
}

/** One backend (1Password, Keychain). */
export interface SecretProvider {
  readonly kind: ParsedSecretRef['kind'];
  read(ref: ParsedSecretRef, opts: { signal?: AbortSignal }): Promise<string>;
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
        }),
    };
    const keychain: SecretProvider = {
      kind: 'keychain',
      read: (ref, o) => {
        const r = ref as ParsedSecretRef & { kind: 'keychain' };
        return keychainRead(r.service, r.account, this.keychainOpts(o.signal));
      },
    };
    this.providers = { op, keychain, ...opts.providers };
  }

  /** Resolve a reference (cached in memory; concurrent calls share one `op read`). */
  async resolve(ref: SecretRef, opts: ResolveSecretOptions = {}): Promise<string> {
    const parsed = parseSecretRef(ref);
    let pending = this.cache.get(parsed.ref);
    if (!pending) {
      const signal = opts.signal ?? opts.ctx?.signal;
      pending = this.providers[parsed.kind].read(parsed, signal ? { signal } : {});
      this.cache.set(parsed.ref, pending);
      pending.catch(() => {
        if (this.cache.get(parsed.ref) === pending) this.cache.delete(parsed.ref);
      });
    }
    const value = await pending;
    opts.ctx?.addSecret(value);
    return value;
  }

  /** Forget cached values (all, or one reference). */
  clearCache(ref?: SecretRef): void {
    if (ref === undefined) this.cache.clear();
    else this.cache.delete(ref);
  }

  async keychainSetPassword(service: string, account: string, password: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    const ref = keychainRef(service, account);
    this.cache.delete(ref);
    await keychainWrite(service, account, password, this.keychainOpts(opts.signal));
  }

  /** Resolves false when no such item existed. */
  async keychainDeletePassword(service: string, account: string, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    const ref = keychainRef(service, account);
    this.cache.delete(ref);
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

export function clearSecretCache(): void {
  defaultSecretResolver.clearCache();
}

export function keychainSetPassword(service: string, account: string, password: string): Promise<void> {
  return defaultSecretResolver.keychainSetPassword(service, account, password);
}

export function keychainDeletePassword(service: string, account: string): Promise<boolean> {
  return defaultSecretResolver.keychainDeletePassword(service, account);
}
