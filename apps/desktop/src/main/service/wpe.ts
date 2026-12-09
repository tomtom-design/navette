/*
 * WP Engine API credentials in the main process. Only references are stored
 * (`<dataDir>/wpengine-api.json`: op:// or keychain: refs, the plain API user id, the notification
 * email); secret values are resolved by core when a call needs them and never leave main.
 * `keychain:` references are only ever generated here, from a password typed once in Settings.
 */
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  atomicWriteFile,
  isSecretRef,
  keychainRef,
  NavetteError,
  parseSecretRef,
  serializeError,
  WPE_API_KEYCHAIN_SERVICE,
  WpeApiSettingsSchema,
} from '@navette/core';
import type { JobContext, Site, WpeApiSettings, WpeInstall } from '@navette/core';
import { z } from 'zod';
import type { WpeCredentialStatus, WpeInstallChoice, WpeKeychainInput, WpeRefsInput, WpeTestResult } from '../../shared/types.js';
import { isEmail, isKeychainAccount, isOpRef, isPlainUserId, WPE_NOT_CONFIGURED } from '../../shared/wpe.js';
import type { WpeApiHandle, WpeBackend } from './backends.js';

// ---------------------------------------------------------------------------
// Input schemas (IPC + service). Issue messages never echo the input: a field may hold a pasted secret.
// ---------------------------------------------------------------------------

const opRef = (v: string) => isOpRef(v) && isSecretRef(v);

/** `op://vault/item/field` only: the renderer never sends `keychain:` references (main generates them). */
export const OpRefSchema = z.string().trim().min(1).max(1024).refine(opRef, 'must be a 1Password secret reference (op://vault/item/field)');

/** The plain API user id, or its 1Password reference. */
export const WpeUserSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((v) => (v.startsWith('op://') ? opRef(v) : isPlainUserId(v)), 'must be the API user id or its 1Password reference (op://…)');

/** `''` = no notification email. */
export const NotificationEmailSchema = z
  .string()
  .trim()
  .max(254)
  .refine((v) => v === '' || isEmail(v), 'must be an email address');

export const WpeRefsInputSchema = z
  .object({ user: WpeUserSchema, password: OpRefSchema, notificationEmail: NotificationEmailSchema.optional() })
  .strict();

export const WpeKeychainInputSchema = z
  .object({
    user: z.string().trim().refine(isKeychainAccount, 'must be the API user id (letters, digits and . _ @ + -)'),
    password: z.string().min(1).max(1024),
    notificationEmail: NotificationEmailSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** `<dataDir>/wpengine-api.json`: references only, validated with core's WpeApiSettingsSchema. */
export class WpeSettingsStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'wpengine-api.json');
  }

  /** Undefined when not configured (or the file is unreadable / invalid: configure again). */
  async get(): Promise<WpeApiSettings | undefined> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch {
      return undefined; // missing, or corrupt: not configured (saving again rewrites it)
    }
    const parsed = WpeApiSettingsSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  async set(settings: WpeApiSettings | undefined): Promise<void> {
    if (!settings) {
      await rm(this.filePath, { force: true });
      return;
    }
    await atomicWriteFile(this.filePath, JSON.stringify(WpeApiSettingsSchema.parse(settings), null, 2) + '\n');
  }
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** No WP Engine backend wired (tests): nothing is ever called. */
const UNAVAILABLE: WpeBackend = {
  createClient: () => {
    throw new NavetteError('WPE_API_UNAVAILABLE', 'The WP Engine API is not available in this build.');
  },
  keychainSetPassword: () => Promise.reject(new NavetteError('WPE_API_UNAVAILABLE', 'The Keychain is not available in this build.')),
  keychainDeletePassword: () => Promise.resolve(false),
  clearSecretCache: () => undefined,
  redact: (t) => t,
};

const notConfigured = () =>
  new NavetteError(WPE_NOT_CONFIGURED, 'The WP Engine API is not connected: add your API credentials in Settings › Hosting.');

function sourceOf(settings: WpeApiSettings): 'op' | 'keychain' {
  return parseSecretRef(settings.password).kind;
}

export function credentialStatus(settings: WpeApiSettings | undefined): WpeCredentialStatus {
  if (!settings) return { configured: false, source: 'none' };
  const source = sourceOf(settings);
  return {
    configured: true,
    source,
    user: settings.user,
    ...(source === 'op' ? { passwordRef: settings.password } : {}),
    ...(settings.notificationEmail ? { email: settings.notificationEmail } : {}),
  };
}

function withEmail(base: { user: string; password: string }, email: string | undefined): WpeApiSettings {
  const e = email?.trim();
  return { ...base, ...(e ? { notificationEmail: e } : {}) };
}

export class WpeCredentials {
  readonly backend: WpeBackend;
  private cached: WpeApiHandle | undefined;

  constructor(
    private readonly store: WpeSettingsStore,
    backend: WpeBackend | undefined,
  ) {
    this.backend = backend ?? UNAVAILABLE;
  }

  async status(): Promise<WpeCredentialStatus> {
    return credentialStatus(await this.store.get());
  }

  async saveRefs(input: WpeRefsInput): Promise<WpeCredentialStatus> {
    const v = WpeRefsInputSchema.parse(input);
    const next = withEmail({ user: v.user, password: v.password }, v.notificationEmail);
    await this.store.set(next);
    this.changed({ refs: true });
    return credentialStatus(next);
  }

  /** The password goes to the login keychain; only its reference is stored. */
  async saveKeychain(input: WpeKeychainInput): Promise<WpeCredentialStatus> {
    const v = WpeKeychainInputSchema.parse(input);
    await this.backend.keychainSetPassword(WPE_API_KEYCHAIN_SERVICE, v.user, v.password);
    const next = withEmail({ user: v.user, password: keychainRef(WPE_API_KEYCHAIN_SERVICE, v.user) }, v.notificationEmail);
    await this.store.set(next);
    this.changed({ refs: true });
    return credentialStatus(next);
  }

  async setEmail(email: string): Promise<WpeCredentialStatus> {
    const e = NotificationEmailSchema.parse(email);
    const current = await this.store.get();
    if (!current) throw notConfigured();
    const next = withEmail({ user: current.user, password: current.password }, e);
    await this.store.set(next);
    this.changed({ refs: false });
    return credentialStatus(next);
  }

  /** Forget the settings; a Keychain item Navette wrote is deleted first (kept, with the settings, if that fails). */
  async remove(): Promise<WpeCredentialStatus> {
    const current = await this.store.get();
    if (current) {
      const ref = parseSecretRef(current.password);
      if (ref.kind === 'keychain' && ref.service === WPE_API_KEYCHAIN_SERVICE) {
        await this.backend.keychainDeletePassword(ref.service, ref.account);
      }
    }
    await this.store.set(undefined);
    this.changed({ refs: true });
    return credentialStatus(undefined);
  }

  async requireConfigured(): Promise<void> {
    if (!(await this.store.get())) throw notConfigured();
  }

  /** Client for the stored settings (cached until they change), undefined when not configured. */
  async handle(): Promise<WpeApiHandle | undefined> {
    const settings = await this.store.get();
    if (!settings) return undefined;
    const key = JSON.stringify(settings); // references and email: not secret
    if (this.cached?.key === key) return this.cached;
    this.cached = { key, client: this.backend.createClient(settings) };
    return this.cached;
  }

  async test(ctx: JobContext): Promise<WpeTestResult> {
    const h = await this.handle();
    if (!h) throw notConfigured();
    const res = await h.client.testConnection({ ctx });
    return { accountCount: res.accountCount };
  }

  /** Every install the API user can see, as the API lists them (environment suggestions, "Find on WP Engine…"). */
  async rawInstalls(ctx: JobContext): Promise<WpeInstall[]> {
    const h = await this.handle();
    if (!h) throw notConfigured();
    return h.client.listInstalls({}, { ctx });
  }

  /**
   * An error safe to send to the renderer: code + message only (no details, no cause), any value the
   * backend resolved masked. Core's messages never contain one; this is the second fence.
   */
  sanitize(err: unknown): NavetteError {
    const e = serializeError(err);
    return new NavetteError(e.code ?? 'WPE_API_FAILED', this.backend.redact(e.message));
  }

  private changed({ refs }: { refs: boolean }): void {
    this.cached = undefined;
    if (refs) this.backend.clearSecretCache();
  }
}

const ENV_RANK = { production: 0, staging: 1, development: 2 } as const;

/**
 * "Find on WP Engine…" (New Site, Add/Edit Environment): the API's installs, production first within each
 * WP Engine site, each marked when an environment of a registered site already uses it.
 */
export function installChoices(sites: readonly Site[], found: readonly WpeInstall[]): WpeInstallChoice[] {
  const linked = new Map<string, string>();
  for (const site of sites) {
    for (const e of site.environments) if (e.host.type === 'wpengine' && e.host.install) linked.set(e.host.install, `${site.name} · ${e.name}`);
  }
  const rank = (env: WpeInstallChoice['environment']) => (env ? ENV_RANK[env] : 3);
  return found
    .map(
      (i): WpeInstallChoice => ({
        name: i.name,
        environment: i.environment,
        ...(i.primaryDomain ? { primaryDomain: i.primaryDomain } : i.cname ? { primaryDomain: i.cname } : {}),
        ...(i.siteId ? { siteId: i.siteId } : {}),
        ...(i.siteName ? { siteName: i.siteName } : {}),
        ...(linked.has(i.name) ? { usedBy: linked.get(i.name)! } : {}),
      }),
    )
    .sort((a, b) => (a.siteName ?? '').localeCompare(b.siteName ?? '') || rank(a.environment) - rank(b.environment) || a.name.localeCompare(b.name));
}
