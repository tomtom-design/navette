/*
 * Real WP Engine backend: core's 1Password / Keychain resolvers and HTTPS API client.
 * Every dependency is injectable so tests never run `op`, `security` or reach the network.
 */
import {
  clearSecretCache as coreClearSecretCache,
  createRedactor,
  createWpeApiClient,
  keychainDeletePassword as coreKeychainDelete,
  keychainSetPassword as coreKeychainSet,
  resolveSecret as coreResolveSecret,
} from '@navette/core';
import type { ResolveSecretOptions } from '@navette/core';
import type { WpeBackend } from '../backends.js';

export interface RealWpeBackendOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  resolveSecret?: (ref: string, opts?: ResolveSecretOptions) => Promise<string>;
  keychainSetPassword?: (service: string, account: string, password: string) => Promise<void>;
  keychainDeletePassword?: (service: string, account: string) => Promise<boolean>;
  clearSecretCache?: () => void;
}

export function createRealWpeBackend(opts: RealWpeBackendOptions = {}): WpeBackend {
  const resolve = opts.resolveSecret ?? coreResolveSecret;
  const clear = opts.clearSecretCache ?? coreClearSecretCache;
  /** Values resolved in this process (core's resolver caches them anyway): only used to mask outgoing text. */
  const seen = new Set<string>();
  let redactor = createRedactor([]);
  const remember = (value: string) => {
    // Very short values would mask ordinary words: real API passwords and ids are long.
    if (value.length < 4 || seen.has(value)) return;
    seen.add(value);
    redactor = createRedactor([...seen]);
  };

  return {
    createClient: (settings) =>
      createWpeApiClient(settings, {
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        resolveSecret: async (ref, o) => {
          const value = await resolve(ref, o);
          remember(value);
          remember(value.trim());
          return value;
        },
      }),
    keychainSetPassword: async (service, account, password) => {
      remember(password);
      await (opts.keychainSetPassword ?? coreKeychainSet)(service, account, password);
    },
    keychainDeletePassword: (service, account) => (opts.keychainDeletePassword ?? coreKeychainDelete)(service, account),
    clearSecretCache: () => {
      clear();
      seen.clear();
      redactor = createRedactor([]);
    },
    redact: (text) => redactor(text),
  };
}
