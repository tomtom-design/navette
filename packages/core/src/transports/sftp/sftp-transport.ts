/*
 * SftpTransport: SFTP-only hosts (no shell, no WP-CLI).
 *
 * Files by manifest diff and the database through the temporary PHP bridge: see BridgedTransport
 * (shared/bridged-transport.ts), shared with FtpTransport. This class opens the SFTP session (ssh2, host
 * keys pinned on first use in a Navette-owned file) and provides the remote tree (RemoteTreeFs).
 */
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import type { Environment, SftpHost } from '../../types/index.js';
import { legacyBridgeKeys } from '../shared/bridge-journal.js';
import { BridgedTransport } from '../shared/bridged-transport.js';
import type { BridgedTransportOptions, RemoteTree } from '../shared/bridged-transport.js';
import { bridgeEndpointKey, bridgeHomeHostBlocker, checkBridgePublicUrl, normalizeRemoteRoot } from '../shared/remote-checks.js';
import { errMessage } from '../shared/tree.js';
import { RemoteTreeFs, SftpSession } from './sftp-client.js';
import type { HostKeyPolicy, SftpConnectOptions } from './sftp-client.js';

export { isLoopbackHost } from '../shared/remote-checks.js';

export interface SftpTransportOptions extends BridgedTransportOptions {
  /** Pinned host keys (default `<data dir>/sftp_known_hosts.json`). */
  knownHostsFile?: string;
  /** Record of the bridges currently uploaded (default `<data dir>/sftp_bridges.json`). */
  bridgeJournalFile?: string;
  /** `tofu` (default) pins a host key on first use; `strict` refuses unknown hosts. */
  hostKeyPolicy?: HostKeyPolicy;
  /** Session factory (tests: a fake SFTP session over a local directory). */
  openSession?: (opts: SftpConnectOptions) => Promise<SftpSession>;
}

/**
 * The remote root as used on the wire (no trailing slash; `/` stays `/`). Throws SFTP_UNSAFE_ROOT for a
 * relative root or one with a `..` segment. Shared by the transport and testSftpConnection.
 */
export function normalizeSftpRoot(root: string): string {
  return normalizeRemoteRoot(root, 'SFTP_UNSAFE_ROOT');
}

/**
 * The rule for the public URL the DB bridge is reached through (pure; shared by push/pull and
 * testSftpConnection). Plain `http:` is fine for loopback hosts; otherwise it throws SFTP_INSECURE_HTTP
 * for a protected environment, or unless the host sets `allowInsecureHttp`. Returns true when the URL is
 * plain HTTP and only allowed by that opt-in (the caller may warn), false otherwise.
 */
export function checkSftpPublicUrl(
  host: Pick<SftpHost, 'publicUrl' | 'allowInsecureHttp'>,
  opts: { protected: boolean; envName?: string },
): boolean {
  return checkBridgePublicUrl(host, opts, 'SFTP_INSECURE_HTTP');
}

/**
 * Plan blocker when the WordPress the bridge found (its home URL) is not the site of the environment's
 * public URL: the bridge would read or overwrite another site's database (a wp-config.php serving
 * several environments, a docroot shared between sites, a wrong root or URL in the settings).
 */
export function sftpHomeHostBlocker(host: SftpHost, remoteHome: string): string | undefined {
  return bridgeHomeHostBlocker(sftpEndpointLabel(host), host.publicUrl, remoteHome);
}

export function sftpEndpointLabel(host: SftpHost): string {
  return `sftp://${host.user}@${host.host}${host.port && host.port !== 22 ? `:${host.port}` : ''}${host.root}`;
}

/**
 * The DB bridge journal's key for this host (bridgeEndpointKey: host + port + user + root). SFTP has one
 * scheme, so this changes nothing in practice; it only drops the old `sftp://` label as the storage key.
 */
export function sftpEndpointKey(host: SftpHost): string {
  return bridgeEndpointKey({ host: host.host, port: host.port ?? 22, user: host.user, root: host.root });
}

function sftpHostOf(env: Environment): SftpHost {
  if (env.host.type !== 'sftp') throw new NavetteError('TRANSPORT_UNSUPPORTED', `Environment "${env.name}" is not an SFTP host`);
  return env.host;
}

/** Budget of the fresh connection that removes the temp files an interrupted transfer left. */
const TEMP_CLEANUP_TIMEOUT_MS = 60_000;

export class SftpTransport extends BridgedTransport<SftpHost, SftpSession, SftpTransportOptions> {
  readonly kind = 'sftp' as const;
  /** Temp files a write could not remove on its own connection (removed in afterTransfer). */
  private readonly tempLeftovers = new Set<string>();

  constructor(env: Environment, opts: SftpTransportOptions = {}) {
    const host = sftpHostOf(env);
    super(env, host, opts, {
      protocol: { name: 'SFTP', disconnectedCode: 'SFTP_DISCONNECTED', insecureHttpCode: 'SFTP_INSECURE_HTTP', journalFileName: 'sftp_bridges.json' },
      root: normalizeSftpRoot(host.root),
      label: sftpEndpointLabel(host),
      bridgeKey: sftpEndpointKey(host),
      legacyKeys: legacyBridgeKeys(host),
    });
  }

  protected override usesDefaultDataFiles(): boolean {
    return super.usesDefaultDataFiles() || this.opts.knownHostsFile === undefined;
  }

  private knownHostsFile(): string {
    return this.dataFile(this.opts.knownHostsFile, 'sftp_known_hosts.json');
  }

  protected openSession(password: string, ctx: JobContext | undefined, signal: AbortSignal, onLogin: () => void): Promise<SftpSession> {
    const open = this.opts.openSession ?? ((o: SftpConnectOptions) => SftpSession.open(o));
    return open({
      host: this.host.host,
      port: this.host.port ?? 22,
      username: this.host.user,
      password,
      knownHostsFile: this.knownHostsFile(),
      ...(this.opts.hostKeyPolicy ? { hostKeyPolicy: this.opts.hostKeyPolicy } : {}),
      signal,
      onLogin,
      ...(ctx ? { log: (m: string) => ctx.info(m) } : {}),
    });
  }

  protected remoteTree(session: () => SftpSession): RemoteTree {
    return new RemoteTreeFs(session, this.root, this.label, { onTempLeft: (tmp) => this.tempLeftovers.add(tmp) });
  }

  /**
   * After every transfer: the temp files a write could not remove (its connection lost, e.g. closed by a
   * step timeout) are removed over a live or fresh connection; one that still cannot be is reported.
   * Never throws.
   */
  protected override async afterTransfer(ctx: JobContext): Promise<void> {
    if (this.tempLeftovers.size === 0) return;
    let session: SftpSession | undefined;
    try {
      session = await this.remote(undefined, AbortSignal.timeout(TEMP_CLEANUP_TIMEOUT_MS));
    } catch (err) {
      ctx.warn(`Could not reconnect to ${this.label} to remove ${this.tempLeftovers.size} partial temp file(s) (${errMessage(err)}): ${this.leftoverList()}`);
      return;
    }
    for (const tmp of [...this.tempLeftovers]) {
      try {
        await session.unlinkMaybe(tmp);
        this.tempLeftovers.delete(tmp);
      } catch (err) {
        ctx.warn(`Could not remove the partial temp file ${tmp} on ${this.label} (${errMessage(err)}): delete it manually`);
      }
    }
    if (this.tempLeftovers.size === 0) ctx.info(`Removed the partial temp file(s) of the interrupted transfer on ${this.label}`);
  }

  private leftoverList(): string {
    return `delete ${[...this.tempLeftovers].join(', ')} manually (hidden files, never executed by the web server)`;
  }
}
