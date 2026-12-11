/*
 * The host an environment points at, as recorded on a push's history entry (contract backups-remote-restore,
 * T136): a remote restore puts a push's backups back only where the push wrote them.
 */
import type { Environment } from '../types/index.js';
import type { HistoryEndpoint } from './types.js';

const WPE_GATEWAY_DOMAIN = 'ssh.wpengine.net';

const cleanRoot = (root: string): string => (root.length > 1 ? root.replace(/\/+$/, '') || '/' : root);

/**
 * The endpoint of an environment's saved host: type, host (lowercased), port (when the environment names
 * one), user and WordPress root (no trailing slash). A WP Engine environment is its SSH gateway
 * (`<install>@<install>.ssh.wpengine.net:/sites/<install>`, or the gateway override); undefined when it has
 * no install name yet.
 */
export function environmentEndpoint(env: Environment): HistoryEndpoint | undefined {
  const h = env.host;
  if (h.type === 'wpengine') {
    if (!h.install) return undefined;
    return {
      type: 'wpengine',
      host: (h.gateway?.host ?? `${h.install}.${WPE_GATEWAY_DOMAIN}`).toLowerCase(),
      ...(h.gateway?.port !== undefined ? { port: h.gateway.port } : {}),
      user: h.gateway?.user ?? h.install,
      root: `/sites/${h.install}`,
    };
  }
  return { type: h.type, host: h.host.toLowerCase(), ...(h.port !== undefined ? { port: h.port } : {}), user: h.user, root: cleanRoot(h.root) };
}

/** The port a connection uses when none is named (FTP: 21; implicit FTPS names its own when it differs). */
function defaultPort(type: HistoryEndpoint['type']): number {
  return type === 'ftp' ? 21 : 22;
}

/** Same host: type, host (any case), port (absent = the default), user and root (trailing slashes aside). */
export function sameEndpoint(a: HistoryEndpoint, b: HistoryEndpoint): boolean {
  return (
    a.type === b.type &&
    a.host.toLowerCase() === b.host.toLowerCase() &&
    (a.port ?? defaultPort(a.type)) === (b.port ?? defaultPort(b.type)) &&
    (a.user ?? '') === (b.user ?? '') &&
    cleanRoot(a.root) === cleanRoot(b.root)
  );
}

/** `user@host[:port]:root`, for messages. */
export function endpointText(e: HistoryEndpoint): string {
  return `${e.user !== undefined ? `${e.user}@` : ''}${e.host}${e.port !== undefined ? `:${e.port}` : ''}:${e.root}`;
}
