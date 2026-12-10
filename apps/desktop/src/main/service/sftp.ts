/*
 * SFTP-only environments in the main process: Test Connection, "Trust the New Key", the password to
 * the login keychain, and the rules every stored SFTP host meets (sites.update).
 *
 * Secrets: a password typed in the form reaches main once per action (test or save), is registered as
 * a job secret (masked in every log line, step and error), never logged and never sent back.
 * Environments store `host.secretRef` only: the user's `op://` reference, or the `keychain:` reference
 * main derives from user, host and port (core's sftpKeychainRef), so a renderer can never point an
 * environment at another Keychain item.
 * Host keys: pinned by core in `<dataDir>/sftp_known_hosts.json` (never ~/.ssh); a pin is forgotten only
 * for a saved environment or a host a recent test of this site saw mismatching (the renderer never
 * names a host), and only with the explicit confirmation flag.
 */
import path from 'node:path';
import {
  createRedactor,
  IdSchema,
  isEnvironmentProtected,
  isSecretRef,
  NavetteError,
  newId,
  SFTP_KEYCHAIN_SERVICE,
  sftpKeychainRef,
} from '@navette/core';
import type { Environment, EnvironmentInput, JobSnapshot, SerializedError, SftpHost, SftpTestHost, Site } from '@navette/core';
import { z } from 'zod';
import { connectionSecretOf, secretErrorDetails } from '../../shared/op-ref.js';
import { syncSafetyDetails } from '../../shared/sync-safety.js';
import { withTransportDetails } from '../../shared/transport-errors.js';
import {
  hostKeyDetailsOf,
  isInsecurePublicUrl,
  isKeychainPart,
  isOpRef,
  isSftpHostName,
  isSftpRoot,
  isSftpUser,
  keychainRefParts,
  SFTP_DEFAULT_PORT,
  SFTP_TEST_JOB_KIND,
  sftpHostProblem,
  sftpKeychainAccount,
} from '../../shared/sftp.js';
import type {
  SftpDraft,
  SftpHostKeyDetails,
  SftpPasswordInput,
  SftpPasswordSaved,
  SftpTestOptions,
  SftpTestView,
  SftpTrustResult,
  SftpTrustTarget,
} from '../../shared/sftp.js';
import type { BackendKind } from '../../shared/types.js';
import type { SftpBackend } from './backends.js';
import type { JobHub } from './jobs.js';

/** Navette's pinned SFTP host keys, in its data dir (CONTRACTS.md "sftp-transport": never ~/.ssh). */
export const SFTP_KNOWN_HOSTS_FILE = 'sftp_known_hosts.json';

export function sftpKnownHostsFile(dataDir: string): string {
  return path.join(dataDir, SFTP_KNOWN_HOSTS_FILE);
}

// ---------------------------------------------------------------------------
// Input schemas (IPC + service). Issue messages never echo the input: a field may hold a pasted secret.
// ---------------------------------------------------------------------------

/** A password typed in the form. */
export const SftpPasswordSchema = z
  .string()
  .min(1, 'the password is empty')
  .max(1024, 'the password is too long')
  .refine((v) => !/[\r\n\0]/.test(v), 'the password must be a single line');

export const isHttpUrl = (v: string) => {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

export const HostNameSchema = z.string().trim().refine(isSftpHostName, 'must be a host name or IP address (no spaces, / or @)');
export const UserSchema = z.string().trim().refine(isSftpUser, 'must be a user name (no spaces, / or :)');
export const PortSchema = z.number().int().min(1).max(65535);

/** `op://vault/item/field` only: the renderer never sends `keychain:` references (main derives them). */
export const OpRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((v) => isOpRef(v) && isSecretRef(v), 'must be a 1Password secret reference (op://vault/item/field)');

/**
 * The SFTP form as Test Connection sends it. Structural checks here; the https / insecure-http and
 * unsafe-root rules are reported by the service with core's codes (SFTP_INSECURE_HTTP, SFTP_UNSAFE_ROOT).
 */
export const SftpDraftSchema = z
  .object({
    host: HostNameSchema,
    port: PortSchema.optional(),
    user: UserSchema,
    root: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((v) => v.startsWith('/'), 'must be an absolute path'),
    publicUrl: z.string().trim().max(2048).refine(isHttpUrl, 'must be an https:// URL'),
    allowInsecureHttp: z.boolean().optional(),
    protected: z.boolean(),
    secret: z.discriminatedUnion('kind', [z.object({ kind: z.literal('op'), ref: OpRefSchema }).strict(), z.object({ kind: z.literal('keychain') }).strict()]),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.secret.kind === 'keychain' && !(isKeychainPart(d.user) && isKeychainPart(d.host))) {
      ctx.addIssue({ code: 'custom', path: ['secret'], message: 'a Keychain password needs a user and host made of letters, digits and . _ @ + -' });
    }
  });

export const SftpTestOptionsSchema = z.object({ password: SftpPasswordSchema.optional(), envId: IdSchema.optional() }).strict();

/** The Keychain account is `<user>@<host>:<port>`: both parts within core's Keychain charset. */
export const SftpPasswordInputSchema = z
  .object({
    user: z.string().trim().refine((v) => isKeychainPart(v) && isSftpUser(v), 'must be a user name of letters, digits and . _ @ + -'),
    host: z.string().trim().refine((v) => isKeychainPart(v) && isSftpHostName(v), 'must be a host name of letters, digits and . _ + -'),
    port: PortSchema.optional(),
    password: SftpPasswordSchema,
  })
  .strict();

export const SftpTrustTargetSchema = z.union([z.object({ envId: IdSchema }).strict(), z.object({ testId: IdSchema }).strict()]);

/** "Trust the New Key" only with the explicit confirmation flag (the sheet asks first). */
export const SftpTrustOptionsSchema = z.object({ confirmed: z.literal(true) }).strict();

// ---------------------------------------------------------------------------
// Rules of a stored SFTP host
// ---------------------------------------------------------------------------

type HostRuleFields = Pick<SftpHost, 'host' | 'user' | 'root' | 'publicUrl'> & { port?: number | undefined; allowInsecureHttp?: boolean | undefined };

/** Core's codes for the rules it also enforces at connection time; SFTP_ENV_INVALID for the rest. */
export function sftpRuleError(h: HostRuleFields, protectedEnv: boolean): NavetteError | undefined {
  const problem = sftpHostProblem(h, protectedEnv);
  if (!problem) return undefined;
  if (h.root.startsWith('/') && !isSftpRoot(h.root)) return new NavetteError('SFTP_UNSAFE_ROOT', problem);
  if ((h.allowInsecureHttp && protectedEnv) || isInsecurePublicUrl(h.publicUrl)) return new NavetteError('SFTP_INSECURE_HTTP', problem);
  return new NavetteError('SFTP_ENV_INVALID', problem);
}

const samePlace = (a: Pick<SftpHost, 'user' | 'host' | 'port'>, b: Pick<SftpHost, 'user' | 'host' | 'port'>) =>
  a.user === b.user && a.host === b.host && (a.port ?? SFTP_DEFAULT_PORT) === (b.port ?? SFTP_DEFAULT_PORT);

/**
 * Throws when an SFTP environment, as it would be stored, breaks a rule: https public URL (insecure
 * http only when explicitly allowed and never when protected), safe root, and a password reference that
 * is the user's `op://` one or Navette's Keychain item for exactly this user, host and port. `before`:
 * the stored environment (an unchanged reference of an unchanged host is kept, e.g. one the CLI set).
 */
export function assertSftpEnvironment(env: Pick<Environment, 'name' | 'protected' | 'host'>, before?: Environment): void {
  if (env.host.type !== 'sftp') return;
  const h = env.host;
  const rule = sftpRuleError(h, isEnvironmentProtected(env as Environment));
  if (rule) throw rule;
  const ref = h.secretRef;
  if (ref.startsWith('op://')) {
    if (!isSecretRef(ref)) throw new NavetteError('SFTP_ENV_INVALID', 'The password reference must be a 1Password secret reference (op://vault/item/field).');
    return;
  }
  if (ref === sftpKeychainRef(h.user, h.host, h.port ?? SFTP_DEFAULT_PORT)) return;
  const prev = before?.host.type === 'sftp' ? before.host : undefined;
  if (prev && prev.secretRef === ref && samePlace(prev, h)) return;
  throw new NavetteError(
    'SFTP_ENV_INVALID',
    prev && prev.secretRef === ref
      ? 'The host, user or port changed: type the password again so Navette saves it for the new server.'
      : 'Set the password: a 1Password reference, or type it to save it in the Keychain.',
  );
}

/**
 * Accounts of the Keychain items Navette wrote under `service` (navette.sftp, navette.ftp) that some
 * environment of any site references.
 */
export function navetteKeychainAccounts(sites: Site[], service: string): Set<string> {
  const out = new Set<string>();
  for (const site of sites) {
    for (const e of site.environments) {
      const ref = 'secretRef' in e.host ? e.host.secretRef : undefined;
      const parts = ref ? keychainRefParts(ref) : undefined;
      if (parts?.service === service) out.add(parts.account);
    }
  }
  return out;
}

/** Accounts of the Keychain items Navette wrote for SFTP passwords that some environment references. */
export function navetteSftpAccounts(sites: Site[]): Set<string> {
  return navetteKeychainAccounts(sites, SFTP_KEYCHAIN_SERVICE);
}

/**
 * Delete the Keychain items of `service` that were referenced before a change and no longer are (host,
 * user or port changed, password moved to 1Password, environment removed). Best effort: resolves the
 * accounts removed.
 */
export async function deleteUnusedKeychainItems(
  backend: { keychainDeletePassword(service: string, account: string): Promise<boolean> } | undefined,
  service: string,
  before: Set<string>,
  after: Set<string>,
): Promise<string[]> {
  if (!backend) return [];
  const removed: string[] = [];
  for (const account of before) {
    if (after.has(account)) continue;
    try {
      if (await backend.keychainDeletePassword(service, account)) removed.push(account);
    } catch (err) {
      console.warn(`[navette] could not delete the Keychain item ${service}/${account}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Service part
// ---------------------------------------------------------------------------

/** A host key mismatch a test of this site reported: the only hosts "Trust the New Key" may forget besides saved environments. */
interface SeenMismatch {
  siteId: string;
  host: string;
  port: number;
  expiresAt: number;
}

const MISMATCH_TTL_MS = 15 * 60_000;

export interface SftpEnvironmentsOptions {
  dataDir: string;
  kind: BackendKind;
  hub: JobHub;
  backend?: SftpBackend | undefined;
  now: () => number;
}

export class SftpEnvironments {
  readonly knownHostsFile: string;
  private readonly mismatches = new Map<string, SeenMismatch>();

  constructor(private readonly opts: SftpEnvironmentsOptions) {
    this.knownHostsFile = sftpKnownHostsFile(opts.dataDir);
  }

  private backend(): SftpBackend {
    if (!this.opts.backend) throw new NavetteError('SFTP_UNAVAILABLE', 'SFTP environments are not available here.');
    return this.opts.backend;
  }

  /**
   * Connect read-only (core's testSftpConnection) as a hidden, cancellable job: it may wait for Touch ID
   * (1Password) or a Keychain prompt. The typed password is a job secret. Core logs each step to the job (T114),
   * whose log main saves (T112): the result's `jobId`, a failed test's `details.testJobId`.
   */
  async test(site: Site, draft: SftpDraft, o: SftpTestOptions = {}): Promise<SftpTestView> {
    const backend = this.backend();
    const port = draft.port ?? SFTP_DEFAULT_PORT;
    const rule = sftpRuleError(draft, draft.protected);
    if (rule) throw rule;
    const env = o.envId ? site.environments.find((e) => e.id === o.envId) : undefined;
    if (o.envId && !env) throw new NavetteError('ENV_NOT_FOUND', `${site.name} has no environment "${o.envId}"`);
    const secretRef = o.password ? undefined : this.secretRefFor(draft, env);
    const host: SftpTestHost = {
      type: 'sftp',
      host: draft.host,
      user: draft.user,
      root: draft.root,
      publicUrl: draft.publicUrl,
      ...(draft.port !== undefined ? { port: draft.port } : {}),
      ...(draft.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      ...(secretRef ? { secretRef } : {}),
    };
    const password = o.password;
    const job = this.opts.hub.run(
      {
        kind: SFTP_TEST_JOB_KIND,
        title: `Test SFTP connection to ${draft.host}`,
        meta: { siteId: site.id, ...(env ? { envId: env.id } : {}), action: 'sftp-test' },
        // Registered before the job starts: masked in every log line, step and error.
        ...(password ? { secrets: [password] } : {}),
      },
      (ctx) =>
        backend.test(
          host,
          {
            knownHostsFile: this.knownHostsFile,
            protected: draft.protected,
            ...(password ? { password } : {}),
            signal: ctx.signal,
          },
          ctx,
        ),
    );
    const snap = await job.done;
    if (snap.status !== 'succeeded' || job.result === undefined) throw this.testError(snap, job.id, site.id, draft.host, port, password);
    const r = job.result;
    const secret = connectionSecretOf(r.secret);
    return { hostKey: r.hostKey, root: r.root, ...(secret ? { secret } : {}), jobId: job.id, ...(this.opts.kind === 'demo' ? { demo: true } : {}) };
  }

  /** Forget the pinned key of a saved environment's host, or of a host a recent test of this site saw mismatching. */
  async trust(site: Site, target: SftpTrustTarget): Promise<SftpTrustResult> {
    const backend = this.backend();
    let host: string;
    let port: number;
    if ('envId' in target) {
      const env = site.environments.find((e) => e.id === target.envId);
      if (!env) throw new NavetteError('ENV_NOT_FOUND', `${site.name} has no environment "${target.envId}"`);
      if (env.host.type !== 'sftp') throw new NavetteError('ENV_NOT_SFTP', `${env.name} is not an SFTP environment.`);
      host = env.host.host;
      port = env.host.port ?? SFTP_DEFAULT_PORT;
    } else {
      this.sweep();
      const seen = this.mismatches.get(target.testId);
      if (!seen || seen.siteId !== site.id) throw new NavetteError('SFTP_TEST_EXPIRED', 'This test result is out of date: test the connection again.');
      this.mismatches.delete(target.testId); // single use
      ({ host, port } = seen);
    }
    return { forgotten: await backend.forgetHostKey(this.knownHostsFile, host, port) };
  }

  /** Write the password to the login keychain; only its reference comes back. */
  async savePassword(input: SftpPasswordInput): Promise<SftpPasswordSaved> {
    const backend = this.backend();
    const port = input.port ?? SFTP_DEFAULT_PORT;
    try {
      await backend.keychainSetPassword(SFTP_KEYCHAIN_SERVICE, sftpKeychainAccount(input.user, input.host, port), input.password);
    } catch (err) {
      throw sanitize(err, 'SECRET_KEYCHAIN_DENIED', input.password); // `security` failures: never echo what was typed
    }
    return { secretRef: sftpKeychainRef(input.user, input.host, port) };
  }

  /**
   * After environments changed: delete the Keychain items Navette wrote that no environment references
   * any more (host, user or port changed, password moved to 1Password, environment removed). Best effort.
   */
  collectKeychain(before: Set<string>, after: Set<string>): Promise<string[]> {
    return deleteUnusedKeychainItems(this.opts.backend, SFTP_KEYCHAIN_SERVICE, before, after);
  }

  /** Demo only: forget the mismatches seen (screenshot passes). */
  reset(): void {
    this.mismatches.clear();
  }

  /** Keychain mode without a typed password: the environment's own item when the server is unchanged, else Navette's item for this server. */
  private secretRefFor(draft: SftpDraft, env: Environment | undefined): string {
    if (draft.secret.kind === 'op') return draft.secret.ref;
    const prev = env?.host.type === 'sftp' ? env.host : undefined;
    if (prev && prev.secretRef.startsWith('keychain:') && samePlace(prev, draft)) return prev.secretRef;
    return sftpKeychainRef(draft.user, draft.host, draft.port ?? SFTP_DEFAULT_PORT);
  }

  /**
   * A failed test as code + plain message; a host key mismatch keeps its fingerprints and a trust target.
   * `details.testJobId`: the test's job, whose saved log is the result's Show Log (T112).
   */
  private testError(snap: JobSnapshot, testJobId: string, siteId: string, host: string, port: number, password: string | undefined): NavetteError {
    const e: SerializedError | undefined = snap.error;
    const message = createRedactor(password ? [password] : [])(e?.message ?? 'The connection test failed');
    if (snap.status === 'cancelled') return new NavetteError('CANCELLED', 'The connection test was cancelled.', { details: { testJobId } });
    const hk = hostKeyDetailsOf(e);
    if (hk && e?.code === 'SFTP_HOSTKEY_MISMATCH') {
      this.sweep();
      while (this.mismatches.size >= 20) this.mismatches.delete(this.mismatches.keys().next().value!);
      const testId = newId('sftptest');
      this.mismatches.set(testId, { siteId, host, port, expiresAt: this.opts.now() + MISMATCH_TTL_MS });
      const details: SftpHostKeyDetails = { ...hk, host, port, testId };
      return new NavetteError(e.code, message, { details: { ...details, testJobId } });
    }
    if (hk) return new NavetteError(e!.code!, message, { details: { ...hk, host, port, testJobId } });
    // The 1Password accounts to choose from, and what the test used as the password (T97): checked, never a value.
    const secretDetails = secretErrorDetails(e);
    return new NavetteError(e?.code ?? 'SFTP_TEST_FAILED', message, { details: { ...secretDetails, testJobId } });
  }

  private sweep(): void {
    const now = this.opts.now();
    for (const [id, m] of this.mismatches) if (m.expiresAt < now) this.mismatches.delete(id);
  }
}

/** Code + message only (no details, no cause), any typed value masked. */
export function sanitize(err: unknown, fallbackCode: string, secret: string): NavetteError {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return new NavetteError(typeof code === 'string' ? code : fallbackCode, createRedactor([secret])(message));
}

/**
 * A job error for the renderer: code + message, plus the details of a host key error (host, port,
 * fingerprints: what the warning shows) or the secret details (the 1Password accounts of
 * SECRET_OP_ACCOUNT_REQUIRED, what a test used as the password), or of a sync safety refusal (the colliding
 * names of SYNC_NAME_COLLISION, the file of SYNC_BACKUP_FAILED, T81). Other details stay in main.
 */
export function rendererJobError(e: SerializedError | undefined, fallbackCode: string, fallbackMessage: string): NavetteError {
  // T109: FTP_DATA_UNREACHABLE's security and SYNC_STEP_TIMEOUT's step, validated, for the plain words; kept next to
  // the password source when the error carries both.
  const details = hostKeyDetailsOf(e) ?? syncSafetyDetails(e) ?? withTransportDetails(secretErrorDetails(e), e);
  return new NavetteError(e?.code ?? fallbackCode, e?.message ?? fallbackMessage, details ? { details: { ...details } } : undefined);
}

/** Environments of a site update, as they would be stored (for the SFTP rules). */
export function storedEnvironments(site: Site, patch: { updateEnvironments?: Array<{ id: string; patch: Partial<EnvironmentInput> }>; addEnvironments?: EnvironmentInput[] }): Array<{ env: EnvironmentInput; before?: Environment }> {
  const out: Array<{ env: EnvironmentInput; before?: Environment }> = [];
  for (const u of patch.updateEnvironments ?? []) {
    const before = site.environments.find((e) => e.id === u.id);
    if (before) out.push({ env: { ...before, ...u.patch }, before });
  }
  for (const env of patch.addEnvironments ?? []) out.push({ env });
  return out;
}
