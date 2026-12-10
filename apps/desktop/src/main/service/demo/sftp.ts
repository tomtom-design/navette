/*
 * Demo SFTP backend: simulated servers, host key pins and an in-memory "keychain" that keeps no
 * password. Never opens a connection, never runs `security`, never reads or writes a known-hosts file.
 *
 * Outcomes are deterministic so tests, screenshots and the e2e can show each of them:
 *  - a host containing "unreachable": SFTP_CONNECT_FAILED;
 *  - a user containing "invalid", or the typed password "wrong-password": SFTP_AUTH_FAILED;
 *  - a root containing "missing": the root does not exist; containing "empty": it exists but is not WordPress;
 *  - NAVETTE_DEMO_SFTP=hostkey-changed (read on each connection): the server presents a new host key
 *    (for that host, until the demo is reset), so the pinned one mismatches until "Trust the New Key"
 *    forgets it; the next connection then pins the new key;
 *  - a 1Password reference whose field is not a usual credential name (a typo such as `pasword`), or a
 *    Keychain item not saved in this session: SECRET_NOT_FOUND; no password and no reference: SECRET_REF_INVALID (as core);
 *  - NAVETTE_DEMO_OP (demo/op.ts): several 1Password accounts signed in (SECRET_OP_ACCOUNT_REQUIRED, previews
 *    included), an empty field, or a value with spaces around it (the login is refused);
 *  - otherwise it connects: the first connection to a host pins its key (`new`), later ones find it (`known`).
 * Like core, a result says where the password came from (`secret`), and errors once it is known carry it
 * (`details.secret`): never the value.
 */
import { createHash } from 'node:crypto';
import { NavetteError, parseSecretRef, SecretError } from '@navette/core';
import type { ConnectionTestSecret, Environment, SftpConnectionTest, SftpConnectionTestOptions, SftpTestHost } from '@navette/core';
import type { SftpBackend } from '../backends.js';
import { demoOpAccountCheck, demoOpRead, demoValueClass, withDemoSecret } from './op.js';
import { sleep } from './sleep.js';

export const DEMO_SFTP_ENV = 'NAVETTE_DEMO_SFTP';

/** 1Password field names the demo treats as existing. */
const KNOWN_FIELDS = new Set(['password', 'credential', 'secret', 'sftp-password', 'mot-de-passe']);

export interface DemoSftpOptions {
  /** Delay multiplier (0 = instant). */
  speed?: number;
  env?: NodeJS.ProcessEnv;
}

export class DemoSftp implements SftpBackend {
  /** `host:port` → pinned fingerprint. */
  private readonly pins = new Map<string, string>();
  /** Hosts whose key changed (sticky until reset). */
  private readonly rotated = new Set<string>();
  /** `service/account` of the items "written" (the password itself is dropped at once). */
  private readonly keychain = new Set<string>();
  private readonly speed: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: DemoSftpOptions = {}) {
    this.speed = opts.speed ?? 1;
    this.env = opts.env ?? process.env;
  }

  async test(host: SftpTestHost, opts: SftpConnectionTestOptions): Promise<SftpConnectionTest> {
    await sleep(250 * this.speed, opts.signal);
    const secret: ConnectionTestSecret = opts.password ? { provider: 'typed', value: demoValueClass(opts.password) } : this.resolveSecret(host.secretRef);
    try {
      const pinned = await this.connect(host.host, host.port ?? 22, opts.signal);
      // A 1Password value with spaces around it (NAVETTE_DEMO_OP=padded) is not the server's password.
      if (/invalid/i.test(host.user) || opts.password === 'wrong-password' || (secret.provider === '1password' && secret.value !== 'ok')) {
        throw new NavetteError('SFTP_AUTH_FAILED', `${endpoint(host)}: authentication failed (check the password)`);
      }
      await sleep(300 * this.speed, opts.signal);
      const root = host.root.replace(/\/+$/, '') || '/';
      if (/missing/i.test(root)) return { hostKey: pinned, root: { path: root, exists: false, looksLikeWordPress: false, found: [] }, secret };
      if (/empty/i.test(root)) return { hostKey: pinned, root: { path: root, exists: true, looksLikeWordPress: false, found: ['wp-content'] }, secret };
      return { hostKey: pinned, root: { path: root, exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] }, secret };
    } catch (err) {
      throw withDemoSecret(err, secret);
    }
  }

  forgetHostKey(_knownHostsFile: string, host: string, port: number): Promise<boolean> {
    return Promise.resolve(this.pins.delete(`${host}:${port}`));
  }

  keychainSetPassword(service: string, account: string, _password: string): Promise<void> {
    this.keychain.add(`${service}/${account}`);
    return Promise.resolve();
  }

  keychainDeletePassword(service: string, account: string): Promise<boolean> {
    return Promise.resolve(this.keychain.delete(`${service}/${account}`));
  }

  /**
   * The host key check of a sync of a saved SFTP environment (DemoSync's preflight): the same pins as
   * Test Connection, so a changed key blocks previews until it is trusted.
   */
  async preflight(env: Environment): Promise<void> {
    if (env.host.type !== 'sftp') return;
    // Several 1Password accounts signed in (NAVETTE_DEMO_OP): a reference without ?account= fails like core's resolver.
    const ref = env.host.secretRef;
    if (ref.startsWith('op://')) {
      const parsed = parseSecretRef(ref);
      if (parsed.kind === 'op') demoOpAccountCheck(parsed.account, this.env);
    }
    await this.connect(env.host.host, env.host.port ?? 22);
  }

  reset(): void {
    this.pins.clear();
    this.rotated.clear();
    this.keychain.clear();
  }

  /** Demo items written in this session (tests). */
  get keychainItems(): string[] {
    return [...this.keychain];
  }

  /** Pinned hosts (tests). */
  get pinnedHosts(): string[] {
    return [...this.pins.keys()];
  }

  private async connect(host: string, port: number, signal?: AbortSignal): Promise<SftpConnectionTest['hostKey']> {
    const id = `${host}:${port}`;
    if (/unreachable/i.test(host)) {
      await sleep(400 * this.speed, signal);
      throw new NavetteError('SFTP_CONNECT_FAILED', `Cannot connect to sftp://${host}${port === 22 ? '' : `:${port}`}: connect ETIMEDOUT`);
    }
    if (this.env[DEMO_SFTP_ENV]?.trim() === 'hostkey-changed' && !this.rotated.has(id)) {
      // The key Navette trusted before (pinned on an earlier connection), then the server's new one.
      if (!this.pins.has(id)) this.pins.set(id, fingerprint(id, 0));
      this.rotated.add(id);
    }
    const actual = fingerprint(id, this.rotated.has(id) ? 1 : 0);
    const pinned = this.pins.get(id);
    if (!pinned) {
      this.pins.set(id, actual);
      return { fingerprint: actual, pinned: 'new' };
    }
    if (pinned !== actual) {
      throw new NavetteError('SFTP_HOSTKEY_MISMATCH', `Host key of ${id} changed: pinned ${pinned}, server presented ${actual}`, {
        details: { host, port, expectedFingerprint: pinned, actualFingerprint: actual },
      });
    }
    return { fingerprint: actual, pinned: 'known' };
  }

  /** Like core's resolver: a missing 1Password field or Keychain item fails before connecting. What the value looked like, never a value. */
  private resolveSecret(ref: string | undefined): ConnectionTestSecret {
    if (!ref) throw new SecretError('SECRET_REF_INVALID', 'No password and no secret reference to test the connection with');
    const parsed = parseSecretRef(ref);
    if (parsed.kind === 'op') return demoOpRead(parsed, KNOWN_FIELDS, this.env);
    if (!this.keychain.has(`${parsed.service}/${parsed.account}`)) {
      throw new SecretError('SECRET_NOT_FOUND', `No Keychain password for service "${parsed.service}", account "${parsed.account}": save it again in Navette settings`);
    }
    return { provider: 'keychain', value: 'ok' };
  }
}

function endpoint(h: SftpTestHost): string {
  return `sftp://${h.user}@${h.host}${h.port && h.port !== 22 ? `:${h.port}` : ''}${h.root}`;
}

/** A stable `SHA256:<base64>` per host and key generation (ssh-keygen style, unpadded). */
function fingerprint(id: string, generation: number): string {
  return `SHA256:${createHash('sha256').update(`navette-demo-hostkey:${id}:${generation}`).digest('base64').replace(/=+$/, '')}`;
}
