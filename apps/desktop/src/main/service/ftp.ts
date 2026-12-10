/*
 * FTP environments in the main process: Test Connection, "Trust This Certificate…", the password to the
 * login keychain, and the rules every stored FTP host meets (sites.update). CONTRACTS.md "ftp-transport".
 *
 * Secrets: as for SFTP (./sftp.ts). A password typed in the form reaches main once per action (test or
 * save), is registered as a job secret, never logged and never sent back. Environments store
 * `host.secretRef` only: the user's `op://` reference, or the `keychain:navette.ftp/<user>@<host>:<port>`
 * reference main derives, so a renderer can never point an environment at another Keychain item.
 * TLS: a certificate valid through the system CAs is accepted; any other must match a pin in
 * `<dataDir>/ftp_tls_pins.json`. Nothing is pinned implicitly (no trust on first use): "Trust This
 * Certificate…" pins the fingerprint main itself saw in a recent test or preview of this site (the renderer
 * sends the id main issued, never a host nor a fingerprint), and only with the explicit confirmation flag.
 * Plain FTP: only with `allowInsecureFtp` (FTP_INSECURE without it), protected environments included since engine
 * T120 (T121: the form confirms it first); a test's result then carries core's `securityWarnings`, validated here.
 * T127: on a protected environment the opt-in holds for the server (host, user, port connected to) it was confirmed
 * for: a save or test for another one, a new environment or Protection turned on carries `plainFtpConfirmed: true`.
 */
import path from 'node:path';
import { createRedactor, FtpSecuritySchema, IdSchema, isEnvironmentProtected, isSecretRef, NavetteError, newId, SecurityWarningSchema } from '@navette/core';
import type { Environment, JobSnapshot, SecurityWarning, SerializedError, Site } from '@navette/core';
import { z } from 'zod';
import {
  certificateDetailsOf,
  FTP_KEYCHAIN_SERVICE,
  FTP_TEST_JOB_KIND,
  ftpHostOf,
  ftpHostProblem,
  ftpKeychainAccount,
  ftpKeychainRef,
  ftpPort,
} from '../../shared/ftp.js';
import type {
  FtpCertificateDetails,
  FtpDraft,
  FtpHost,
  FtpHostFields,
  FtpPasswordInput,
  FtpPasswordSaved,
  FtpTestOptions,
  FtpTestView,
  FtpTrustResult,
  FtpTrustTarget,
} from '../../shared/ftp.js';
import { connectionSecretOf, secretErrorDetails } from '../../shared/op-ref.js';
import { isInsecurePublicUrl, isKeychainPart, isSftpHostName, isSftpRoot, isSftpUser, sftpHostProblem } from '../../shared/sftp.js';
import { withTransportDetails } from '../../shared/transport-errors.js';
import type { BackendKind } from '../../shared/types.js';
import type { FtpBackend } from './backends.js';
import type { FtpTestHost } from './ftp-core.js';
import type { JobHub } from './jobs.js';
import {
  deleteUnusedKeychainItems,
  HostNameSchema,
  isHttpUrl,
  navetteKeychainAccounts,
  OpRefSchema,
  PortSchema,
  sanitize,
  SftpPasswordSchema,
  UserSchema,
} from './sftp.js';

/** Navette's pinned FTPS certificates, in its data dir (CONTRACTS.md "ftp-transport"). */
export const FTP_TLS_PINS_FILE = 'ftp_tls_pins.json';

export function ftpTlsPinsFile(dataDir: string): string {
  return path.join(dataDir, FTP_TLS_PINS_FILE);
}

// ---------------------------------------------------------------------------
// Input schemas (IPC + service). Issue messages never echo the input: a field may hold a pasted secret.
// ---------------------------------------------------------------------------

/**
 * The FTP form as Test Connection sends it. Structural checks here; the plain-FTP, https / insecure-http
 * and unsafe-root rules are reported by the service with core's codes (FTP_INSECURE, FTP_INSECURE_HTTP,
 * FTP_UNSAFE_ROOT).
 */
export const FtpDraftSchema = z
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
    security: FtpSecuritySchema,
    allowInsecureFtp: z.boolean().optional(),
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

/** `plainFtpConfirmed` (T127): "Use Plain FTP" answered for this server (plainFtpUnconfirmed); `true` or absent. */
export const PlainFtpConfirmedSchema = z.literal(true).optional();

export const FtpTestOptionsSchema = z.object({ password: SftpPasswordSchema.optional(), envId: IdSchema.optional(), plainFtpConfirmed: PlainFtpConfirmedSchema }).strict();

/** The Keychain account is `<user>@<host>:<port>` (the port connected to): both parts within core's Keychain charset. */
export const FtpPasswordInputSchema = z
  .object({
    user: z.string().trim().refine((v) => isKeychainPart(v) && isSftpUser(v), 'must be a user name of letters, digits and . _ @ + -'),
    host: z.string().trim().refine((v) => isKeychainPart(v) && isSftpHostName(v), 'must be a host name of letters, digits and . _ + -'),
    port: PortSchema,
    password: SftpPasswordSchema,
  })
  .strict();

/** Only an id main issued: never a host, a port or a fingerprint. */
export const FtpTrustTargetSchema = z.object({ testId: IdSchema }).strict();

/** "Trust This Certificate" only with the explicit confirmation flag (the form asks first). */
export const FtpTrustOptionsSchema = z.object({ confirmed: z.literal(true) }).strict();

/** Core's `securityWarnings` (engine T120), as main passes them on: well-formed and not empty, else undefined. */
const SecurityWarningsSchema = z.array(SecurityWarningSchema).min(1);

export function securityWarningsOf(value: unknown): SecurityWarning[] | undefined {
  const parsed = SecurityWarningsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// ---------------------------------------------------------------------------
// Rules of a stored FTP host
// ---------------------------------------------------------------------------

/** Core's codes for the rules it also enforces at connection time; FTP_ENV_INVALID for the rest. */
export function ftpRuleError(h: FtpHostFields, protectedEnv: boolean): NavetteError | undefined {
  const problem = ftpHostProblem(h, protectedEnv);
  if (!problem) return undefined;
  if (!sftpHostProblem(h, protectedEnv)) return new NavetteError('FTP_INSECURE', problem); // the plain-FTP opt-in
  if (h.root.startsWith('/') && !isSftpRoot(h.root)) return new NavetteError('FTP_UNSAFE_ROOT', problem);
  if ((h.allowInsecureHttp && protectedEnv) || isInsecurePublicUrl(h.publicUrl)) return new NavetteError('FTP_INSECURE_HTTP', problem);
  return new NavetteError('FTP_ENV_INVALID', problem);
}

type Place = Pick<FtpHost, 'user' | 'host' | 'port' | 'security'>;
const samePlace = (a: Place, b: Place) => a.user === b.user && a.host === b.host && ftpPort(a) === ftpPort(b);

/**
 * T127: why plain FTP on a protected environment still needs "Use Plain FTP" for this server (undefined = it doesn't).
 * The opt-in holds for the server (host, user, port connected to) it was confirmed for: `before`, the stored
 * environment, protected plain FTP opted in at the same place. Another host, user or port, a new environment,
 * plain FTP newly chosen or Protection turned on: the request must carry `plainFtpConfirmed: true`.
 */
export function plainFtpUnconfirmed(h: Place, protectedEnv: boolean, before?: Environment): string | undefined {
  if (h.security !== 'plain' || !protectedEnv) return undefined;
  const prev = ftpHostOf(before?.host);
  const optedIn = !!before && !!prev && prev.security === 'plain' && prev.allowInsecureFtp === true && isEnvironmentProtected(before);
  if (optedIn && samePlace(prev, h)) return undefined;
  return optedIn
    ? 'The host, user or port changed: confirm plain FTP again for this server (Use Plain FTP).'
    : 'Confirm plain FTP for this protected environment first (Use Plain FTP).';
}

/**
 * Throws when an FTP environment, as it would be stored, breaks a rule: plain FTP only when opted in (protected
 * or not, engine T120; protected: confirmed for this server, T127), https public URL (insecure http only when
 * explicitly allowed and never when protected), safe root, and a password reference that is the user's `op://`
 * one or Navette's Keychain item for exactly this user, host and port. `before`: the stored environment (an
 * unchanged reference of an unchanged host is kept, e.g. one the CLI set; so is a protected opt-in of an
 * unchanged server). `plainFtpConfirmed`: the request's flag (sites.update).
 */
export function assertFtpEnvironment(env: Pick<Environment, 'name' | 'protected' | 'host'>, before?: Environment, o: { plainFtpConfirmed?: boolean } = {}): void {
  const h = ftpHostOf(env.host);
  if (!h) return;
  const protectedEnv = isEnvironmentProtected(env as Environment);
  const rule = ftpRuleError(h, protectedEnv);
  if (rule) throw rule;
  const unconfirmed = o.plainFtpConfirmed ? undefined : plainFtpUnconfirmed(h, protectedEnv, before);
  if (unconfirmed) throw new NavetteError('FTP_INSECURE', unconfirmed);
  const ref = h.secretRef;
  if (ref.startsWith('op://')) {
    if (!isSecretRef(ref)) throw new NavetteError('FTP_ENV_INVALID', 'The password reference must be a 1Password secret reference (op://vault/item/field).');
    return;
  }
  if (ref === ftpKeychainRef(h.user, h.host, ftpPort(h))) return;
  const prev = ftpHostOf(before?.host);
  if (prev && prev.secretRef === ref && samePlace(prev, h)) return;
  throw new NavetteError(
    'FTP_ENV_INVALID',
    prev && prev.secretRef === ref
      ? 'The host, user or port changed: type the password again so Navette saves it for the new server.'
      : 'Set the password: a 1Password reference, or type it to save it in the Keychain.',
  );
}

/** Accounts of the Keychain items Navette wrote for FTP passwords that some environment references. */
export function navetteFtpAccounts(sites: Site[]): Set<string> {
  return navetteKeychainAccounts(sites, FTP_KEYCHAIN_SERVICE);
}

// ---------------------------------------------------------------------------
// Service part
// ---------------------------------------------------------------------------

/** A certificate a test or preview of this site reported: the only ones "Trust This Certificate…" may pin. */
interface SeenCertificate {
  siteId: string;
  host: string;
  port: number;
  fingerprint256: string;
  /** FTP_TLS_PIN_MISMATCH: the pin it replaces is forgotten first. */
  replaces: boolean;
  expiresAt: number;
}

const SEEN_TTL_MS = 15 * 60_000;

export interface FtpEnvironmentsOptions {
  dataDir: string;
  kind: BackendKind;
  hub: JobHub;
  backend?: FtpBackend | undefined;
  now: () => number;
}

export class FtpEnvironments {
  readonly tlsPinsFile: string;
  private readonly seen = new Map<string, SeenCertificate>();

  constructor(private readonly opts: FtpEnvironmentsOptions) {
    this.tlsPinsFile = ftpTlsPinsFile(opts.dataDir);
  }

  private backend(): FtpBackend {
    if (!this.opts.backend) throw new NavetteError('FTP_UNAVAILABLE', 'FTP environments are not available here.');
    return this.opts.backend;
  }

  /**
   * Connect read-only (core's testFtpConnection: nothing written on the server, nothing pinned) as a
   * hidden, cancellable job: it may wait for Touch ID (1Password) or a Keychain prompt. The typed password
   * is a job secret. Core logs each step to the job, whose log main saves (T112): the result's `jobId`, a
   * failed test's `details.testJobId`.
   */
  async test(site: Site, draft: FtpDraft, o: FtpTestOptions = {}): Promise<FtpTestView> {
    const backend = this.backend();
    const port = ftpPort(draft);
    const rule = ftpRuleError(draft, draft.protected);
    if (rule) throw rule;
    const env = o.envId ? site.environments.find((e) => e.id === o.envId) : undefined;
    if (o.envId && !env) throw new NavetteError('ENV_NOT_FOUND', `${site.name} has no environment "${o.envId}"`);
    // T127: plain FTP on a protected environment, for a server other than the saved one: confirmed first.
    const unconfirmed = o.plainFtpConfirmed ? undefined : plainFtpUnconfirmed({ ...draft, port }, draft.protected, env);
    if (unconfirmed) throw new NavetteError('FTP_INSECURE', unconfirmed);
    const secretRef = o.password ? undefined : this.secretRefFor(draft, env);
    const host: FtpTestHost = {
      type: 'ftp',
      host: draft.host,
      user: draft.user,
      root: draft.root,
      publicUrl: draft.publicUrl,
      ...(draft.port !== undefined ? { port: draft.port } : {}),
      ...(draft.security !== 'ftps-explicit' ? { security: draft.security } : {}),
      ...(draft.security === 'plain' ? { allowInsecureFtp: true } : {}),
      ...(draft.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      ...(secretRef ? { secretRef } : {}),
    };
    const password = o.password;
    const job = this.opts.hub.run(
      {
        kind: FTP_TEST_JOB_KIND,
        title: `Test FTP connection to ${draft.host}`,
        meta: { siteId: site.id, ...(env ? { envId: env.id } : {}), action: 'ftp-test' },
        // Registered before the job starts: masked in every log line, step and error.
        ...(password ? { secrets: [password] } : {}),
      },
      (ctx) =>
        backend.test(
          host,
          {
            tlsPinsFile: this.tlsPinsFile,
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
    const securityWarnings = securityWarningsOf(r.securityWarnings);
    return {
      tls: r.tls,
      root: r.root,
      ...(secret ? { secret } : {}),
      jobId: job.id,
      ...(securityWarnings ? { securityWarnings } : {}),
      ...(this.opts.kind === 'demo' ? { demo: true } : {}),
    };
  }

  /**
   * A failed preview or table list of a saved FTP environment: an untrusted or changed certificate keeps
   * its details and gets a trust id (the sync sheet offers "Trust This Certificate…"). Undefined for any
   * other error.
   */
  previewError(site: Site, env: Environment, e: SerializedError | undefined): NavetteError | undefined {
    const h = ftpHostOf(env.host);
    if (!h || !certificateDetailsOf(e)) return undefined;
    return this.certificateError(e!, site.id, h.host, ftpPort(h), e!.message);
  }

  /** Pin the certificate a recent test or preview of this site reported (forgetting the one it replaces). */
  async trust(site: Site, target: FtpTrustTarget): Promise<FtpTrustResult> {
    const backend = this.backend();
    this.sweep();
    const seen = this.seen.get(target.testId);
    if (!seen || seen.siteId !== site.id) throw new NavetteError('FTP_TEST_EXPIRED', 'This test result is out of date: test the connection again.');
    this.seen.delete(target.testId); // single use
    const replaced = seen.replaces ? await backend.forgetPin(this.tlsPinsFile, seen.host, seen.port) : false;
    await backend.pinCertificate(this.tlsPinsFile, seen.host, seen.port, seen.fingerprint256);
    return { fingerprint256: seen.fingerprint256, replaced };
  }

  /** Write the password to the login keychain; only its reference comes back. */
  async savePassword(input: FtpPasswordInput): Promise<FtpPasswordSaved> {
    const backend = this.backend();
    try {
      await backend.keychainSetPassword(FTP_KEYCHAIN_SERVICE, ftpKeychainAccount(input.user, input.host, input.port), input.password);
    } catch (err) {
      throw sanitize(err, 'SECRET_KEYCHAIN_DENIED', input.password); // `security` failures: never echo what was typed
    }
    return { secretRef: ftpKeychainRef(input.user, input.host, input.port) };
  }

  /** After environments changed: delete the FTP Keychain items Navette wrote that no environment references any more. */
  collectKeychain(before: Set<string>, after: Set<string>): Promise<string[]> {
    return deleteUnusedKeychainItems(this.opts.backend, FTP_KEYCHAIN_SERVICE, before, after);
  }

  /** Demo only: forget the certificates seen (screenshot passes). */
  reset(): void {
    this.seen.clear();
  }

  /** Keychain mode without a typed password: the environment's own item when the server is unchanged, else Navette's item for this server. */
  private secretRefFor(draft: FtpDraft, env: Environment | undefined): string {
    if (draft.secret.kind === 'op') return draft.secret.ref;
    const prev = ftpHostOf(env?.host);
    if (prev && prev.secretRef.startsWith('keychain:') && samePlace(prev, draft)) return prev.secretRef;
    return ftpKeychainRef(draft.user, draft.host, ftpPort(draft));
  }

  /**
   * A failed test as code + plain message; an untrusted or changed certificate keeps its details and a trust id.
   * `details.testJobId`: the test's job, whose saved log is the result's Show Log (T112).
   */
  private testError(snap: JobSnapshot, testJobId: string, siteId: string, host: string, port: number, password: string | undefined): NavetteError {
    const e: SerializedError | undefined = snap.error;
    const message = createRedactor(password ? [password] : [])(e?.message ?? 'The connection test failed');
    if (snap.status === 'cancelled') return new NavetteError('CANCELLED', 'The connection test was cancelled.', { details: { testJobId } });
    if (e && certificateDetailsOf(e)) return this.certificateError(e, siteId, host, port, message, testJobId);
    // The 1Password accounts to choose from, and what the test used as the password (T97): checked, never a value.
    // FTP_DATA_UNREACHABLE (T109): its security, for the plain words; kept next to the password source.
    const details = withTransportDetails(secretErrorDetails(e), e);
    return new NavetteError(e?.code ?? 'FTP_TEST_FAILED', message, { details: { ...details, testJobId } });
  }

  /**
   * Remember the certificate (host and port from main's own host, not from the error) and hand out a trust id;
   * `testJobId`: a test's job (a preview's certificate has none here).
   */
  private certificateError(e: SerializedError, siteId: string, host: string, port: number, message: string, testJobId?: string): NavetteError {
    const cert = certificateDetailsOf(e)!;
    this.sweep();
    while (this.seen.size >= 20) this.seen.delete(this.seen.keys().next().value!);
    const testId = newId('ftptest');
    this.seen.set(testId, { siteId, host, port, fingerprint256: cert.fingerprint256, replaces: e.code === 'FTP_TLS_PIN_MISMATCH', expiresAt: this.opts.now() + SEEN_TTL_MS });
    const details: FtpCertificateDetails = { ...cert, host, port, testId };
    return new NavetteError(e.code!, message, { details: { ...details, ...(testJobId ? { testJobId } : {}) } });
  }

  private sweep(): void {
    const now = this.opts.now();
    for (const [id, m] of this.seen) if (m.expiresAt < now) this.seen.delete(id);
  }
}
