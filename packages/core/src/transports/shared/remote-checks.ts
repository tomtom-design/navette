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

/**
 * Plan blocker when the WordPress the bridge found (its home URL) is not the site of the environment's
 * public URL: the bridge would read or overwrite another site's database (a wp-config.php serving
 * several environments, a docroot shared between sites, a wrong root or URL in the settings).
 */
export function bridgeHomeHostBlocker(endpointLabel: string, publicUrl: string, remoteHome: string): string | undefined {
  let expected: string;
  let actual: string;
  try {
    expected = new URL(publicUrl).host.toLowerCase();
    actual = new URL(remoteHome).host.toLowerCase();
  } catch {
    return `The remote home URL "${remoteHome}" is not a valid URL: cannot check that the DB bridge reached the right site`;
  }
  if (expected === actual) return undefined;
  return (
    `The WordPress found at ${endpointLabel} has its home URL on ${actual}, but this environment's public URL is on ${expected}. ` +
    'The DB bridge may be reading the database of another site or environment (wp-config.php shared by several environments, wrong remote root or public URL): fix the environment settings so both point at the same site'
  );
}
