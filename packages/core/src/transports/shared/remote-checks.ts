/*
 * Rules shared by the SFTP and FTP transports (and their connection tests): the remote root, the public
 * URL the DB bridge is reached through, and the plan blocker when the bridge reached another site.
 * Each protocol passes its own error codes (`SFTP_*` / `FTP_*`).
 */
import { NavetteError } from '../../errors.js';

/** Loopback hosts: the bridge traffic never leaves the machine (local test remotes). */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * The remote root as used on the wire (no trailing slash; `/` stays `/`). Throws `code` for a relative
 * root or one with a `..` segment.
 */
export function normalizeRemoteRoot(root: string, code: string): string {
  const normalized = root.replace(/\/+$/, '') || '/';
  if (!normalized.startsWith('/') || normalized.split('/').includes('..')) {
    throw new NavetteError(code, `Unsupported remote root ${root}`);
  }
  return normalized;
}

/**
 * The DB bridge journal's key for a host (contract ftp-real-host-followups, "Leftover DB bridges"): host
 * (lowercase) + port + user + root, whatever the scheme, so FTP, explicit FTPS and implicit FTPS at the
 * same port share one key (pure; no trailing slash, `/` stays `/`). An IPv6 host is bracketed (`[::1]`,
 * given with or without brackets), so the port stays apart; the user is kept as is (`name@domain` too).
 */
export function bridgeEndpointKey(parts: { host: string; port: number; user: string; root: string }): string {
  const root = parts.root.replace(/\/+$/, '') || '/';
  const bare = parts.host.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const host = bare.includes(':') ? `[${bare}]` : bare;
  return `${parts.user}@${host}:${parts.port}${root}`;
}

/** `root` + relative path (`''` = root). */
export function remoteJoin(root: string, rel: string): string {
  if (rel === '') return root;
  return root === '/' ? `/${rel}` : `${root}/${rel}`;
}

/** Absolute remote path of a tree-relative path; refuses anything that could leave the root. */
export function remoteAbs(root: string, rel: string): string {
  if (rel !== '' && (rel.startsWith('/') || rel.split('/').some((s) => s === '..' || s === '.' || s === ''))) {
    throw new NavetteError('SYNC_BAD_PATH', `Unsafe relative path ${JSON.stringify(rel)}`);
  }
  return remoteJoin(root, rel);
}

/**
 * The rule for the public URL the DB bridge is reached through (pure). Plain `http:` is fine for loopback
 * hosts; otherwise it throws `code` for a protected environment, or unless the host sets
 * `allowInsecureHttp`. Returns true when the URL is plain HTTP and only allowed by that opt-in (the
 * caller may warn), false otherwise.
 */
export function checkBridgePublicUrl(
  host: { publicUrl: string; allowInsecureHttp?: boolean | undefined },
  opts: { protected: boolean; envName?: string },
  code: string,
): boolean {
  const u = new URL(host.publicUrl);
  if (u.protocol !== 'http:' || isLoopbackHost(u.hostname)) return false;
  if (opts.protected) {
    throw new NavetteError(
      code,
      `${opts.envName ?? 'This environment'} is a protected environment and its public URL ${host.publicUrl} is plain HTTP: the database would travel unencrypted. Use an https:// public URL`,
    );
  }
  if (host.allowInsecureHttp !== true) {
    throw new NavetteError(
      code,
      `The public URL ${host.publicUrl} of ${opts.envName ?? 'this environment'} is plain HTTP: the database would travel unencrypted (requests are signed, not encrypted). Use an https:// public URL, or allow insecure HTTP for this host explicitly`,
    );
  }
  return true;
}

function parseUrl(u: string): URL | undefined {
  try {
    return new URL(u);
  } catch {
    return undefined;
  }
}

const isHttp = (u: URL): boolean => u.protocol === 'http:' || u.protocol === 'https:';

/**
 * Origin of the remote home URL as reported (detectedUrl): in https when either URL is https, never
 * downgraded to http because the home URL says so (desktop's "Use <url>" saves it as the public URL).
 */
function detectedOrigin(home: URL, pub: URL | undefined): string {
  const u = new URL(home.origin);
  if (pub?.protocol === 'https:') u.protocol = 'https:';
  return u.origin;
}

/** Hostnames (already lowercase in a parsed URL) that differ only by one leading `www.`, either way. */
function isWwwPair(a: string, b: string): boolean {
  return a === `www.${b}` || b === `www.${a}`;
}

/**
 * How the WordPress the bridge found (its home URL) relates to the environment's public URL (pure, the
 * alias rule of contract sync-public-url-alias):
 * - `same`: same host and port (case-insensitive, scheme ignored);
 * - `www-alias`: `host` vs `www.` + `host`, either way, same port, http(s) only (a scheme difference
 *   alone does not break it);
 * - `mismatch`: anything else (another subdomain or domain, another port, an invalid URL).
 */
export function publicUrlRelation(publicUrl: string, remoteHome: string): 'same' | 'www-alias' | 'mismatch' {
  const pub = parseUrl(publicUrl);
  const home = parseUrl(remoteHome);
  if (!pub || !home) return 'mismatch';
  if (pub.host.toLowerCase() === home.host.toLowerCase()) return 'same';
  if (isHttp(pub) && isHttp(home) && pub.port === home.port && isWwwPair(pub.hostname, home.hostname)) return 'www-alias';
  return 'mismatch';
}

/** Result of the DB bridge's site check (see bridgeSiteCheck). */
export type BridgeSiteCheck =
  | { relation: 'same' }
  | {
      relation: 'www-alias';
      /** Origin of the remote home URL (host + port, no path), in https when either URL is https. */
      detectedUrl: string;
      /**
       * Base URL the bridge is reached through: the public URL with the home's host (and path kept), in
       * https when either URL is https (never downgraded to http because the home URL says so).
       */
      bridgeUrl: string;
      /** The INFO line for the job log. */
      message: string;
    }
  | {
      relation: 'mismatch';
      /** Origin of the remote home URL, in https when either URL is https; absent when it is not a valid http(s) URL. */
      detectedUrl?: string;
      /** Blocker text for a plan with a database step (the DB bridge may reach another site's database). */
      message: string;
      /**
       * Text for a files-only push: files would be written (and deleted) in that WordPress root. Blocker
       * on a protected environment, warning otherwise (see the sync engine).
       */
      filesPushMessage: string;
      /** Warning for a files-only pull: the files come from that WordPress root. */
      filesPullMessage: string;
    };

/**
 * The DB bridge's site check (pure): did the bridge reach the site of the environment's public URL? A
 * mismatch means the bridge may read or overwrite another site's database (a wp-config.php serving
 * several environments, a docroot shared between sites, a wrong root or URL in the settings). `host` vs
 * `www.host` is the same site: the bridge is then reached through the home's host (see `bridgeUrl`).
 */
export function bridgeSiteCheck(endpointLabel: string, publicUrl: string, remoteHome: string): BridgeSiteCheck {
  const pub = parseUrl(publicUrl);
  const home = parseUrl(remoteHome);
  if (!pub || !home) {
    const invalid = `The remote home URL "${remoteHome}" is not a valid URL`;
    return {
      relation: 'mismatch',
      ...(home && isHttp(home) ? { detectedUrl: detectedOrigin(home, pub) } : {}),
      message: `${invalid}: cannot check that the DB bridge reached the right site`,
      filesPushMessage: `${invalid}: cannot check that the files go to the site of this environment's public URL`,
      filesPullMessage: `${invalid}: cannot check that the files come from the site of this environment's public URL`,
    };
  }
  const expected = pub.host.toLowerCase();
  const actual = home.host.toLowerCase();
  const relation = publicUrlRelation(publicUrl, remoteHome);
  if (relation === 'same') return { relation };
  if (relation === 'www-alias') {
    const bridge = new URL(pub.href);
    if (home.protocol === 'https:') bridge.protocol = 'https:';
    bridge.hostname = home.hostname; // same port (alias rule)
    const bridgeUrl = bridge.href.replace(/\/+$/, '');
    return {
      relation,
      detectedUrl: detectedOrigin(home, pub),
      bridgeUrl,
      message:
        `The WordPress found at ${endpointLabel} has its home URL on ${actual} and this environment's public URL is on ${expected}: ` +
        `the same site (with and without www). The DB bridge is reached through ${bridgeUrl}`,
    };
  }
  const found = `The WordPress found at ${endpointLabel} has its home URL on ${actual}, but this environment's public URL is on ${expected}`;
  const check = 'which may belong to another site or environment (wrong remote root or public URL). Check that the remote root and the public URL point at the same site';
  return {
    relation,
    ...(isHttp(home) ? { detectedUrl: detectedOrigin(home, pub) } : {}),
    message:
      `${found}. ` +
      'The DB bridge may be reading the database of another site or environment (wp-config.php shared by several environments, wrong remote root or public URL): fix the environment settings so both point at the same site',
    filesPushMessage: `${found}: files will be written (and deleted, if the plan deletes) in that WordPress root, ${check}`,
    filesPullMessage: `${found}: the files come from that WordPress root, ${check}`,
  };
}

/**
 * Plan blocker text when the WordPress the bridge found is not the site of the environment's public URL
 * (bridgeSiteCheck's mismatch); undefined for the same site or its www alias.
 */
export function bridgeHomeHostBlocker(endpointLabel: string, publicUrl: string, remoteHome: string): string | undefined {
  const check = bridgeSiteCheck(endpointLabel, publicUrl, remoteHome);
  return check.relation === 'mismatch' ? check.message : undefined;
}
