import type { RuntimeSiteStatus, RuntimeState } from '../types.js';

/**
 * `ddev list -j` / `ddev describe -j` print log-style envelopes `{"level","msg","raw","time"}`
 * (one per line; there can be extra warning lines). The payload is in `raw`, `msg` is a pretty table.
 */
export function parseEnvelopes(stdout: string): unknown[] {
  const payloads: unknown[] = [];
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj && typeof obj === 'object' && 'raw' in obj && obj.raw != null) payloads.push(obj.raw);
  }
  return payloads;
}

export interface DdevProjectInfo {
  name: string;
  approot: string;
  docroot?: string;
  status?: string;
  httpsurl?: string;
  httpurl?: string;
  mailpit_https_url?: string;
  mailpit_url?: string;
  php_version?: string;
  database_type?: string;
  database_version?: string;
  dbinfo?: { published_port?: number | string };
  performance_mode?: string;
  /** Every hostname DDEV serves (project name + additional_hostnames/fqdns). */
  hostnames?: string[];
  router_https_port?: string | number;
  [k: string]: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Payload of `ddev list -j`: array of projects. */
export function parseList(stdout: string): DdevProjectInfo[] {
  const out: DdevProjectInfo[] = [];
  for (const p of parseEnvelopes(stdout)) {
    if (Array.isArray(p)) for (const e of p) if (isObj(e) && typeof e.name === 'string') out.push(e as DdevProjectInfo);
  }
  return out;
}

/** Payload of `ddev describe -j`: one project object. */
export function parseDescribe(stdout: string): DdevProjectInfo | undefined {
  for (const p of parseEnvelopes(stdout).reverse()) {
    if (isObj(p) && typeof p.name === 'string') return p as DdevProjectInfo;
  }
  return undefined;
}

export function mapState(status: string | undefined): RuntimeState {
  const s = (status ?? '').toLowerCase();
  if (s === 'running') return 'running';
  if (s === 'stopped') return 'stopped';
  if (s === 'paused') return 'paused';
  if (s.includes('missing') || s === 'not found') return 'missing';
  if (s.includes('unhealthy') || s.includes('exited')) return 'unhealthy';
  return 'unknown';
}

/** `performance_mode:` from a project's config.yaml (describe's own field is unreliable, see the spike). */
export function readPerformanceMode(configYaml: string): string | undefined {
  const m = /^performance_mode:\s*["']?([A-Za-z0-9_-]+)["']?\s*(?:#.*)?$/m.exec(configYaml);
  return m?.[1];
}

/**
 * `localUrl` (the site's canonical URL, see runtime-edits) when DDEV serves its hostname on the
 * router's https port, else undefined.
 */
export function servedLocalUrl(info: DdevProjectInfo, localUrl: string | undefined): string | undefined {
  if (!localUrl) return undefined;
  let u: URL;
  try {
    u = new URL(localUrl);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:') return undefined;
  const hosts = Array.isArray(info.hostnames) ? info.hostnames.filter((h): h is string => typeof h === 'string') : [];
  if (!hosts.includes(u.hostname)) return undefined;
  const routerPort = info.router_https_port;
  if (routerPort !== undefined && routerPort !== '' && String(routerPort) !== (u.port || '443')) return undefined;
  return `${u.protocol}//${u.host}`;
}

/** `localUrl`: the site's canonical URL, returned as `url` when DDEV serves it (see servedLocalUrl). */
export function toSiteStatus(info: DdevProjectInfo, performanceMode?: string, localUrl?: string): RuntimeSiteStatus {
  // `primary_url` is http on the http port: always use `httpsurl`.
  const url = servedLocalUrl(info, localUrl) ?? (info.httpsurl || undefined);
  const urls = [...new Set([url, info.httpsurl, info.httpurl].filter((u): u is string => typeof u === 'string' && u !== ''))];
  const port = Number(info.dbinfo?.published_port);
  const status: RuntimeSiteStatus = { state: mapState(info.status), raw: { ...info, performanceMode } };
  if (url) status.url = url;
  if (urls.length) status.urls = urls;
  const mail = info.mailpit_https_url || info.mailpit_url;
  if (mail) status.mailpitUrl = mail;
  if (Number.isFinite(port) && port > 0) status.dbHostPort = port;
  if (info.php_version) status.phpVersion = info.php_version;
  if (info.database_type && info.database_version) {
    status.database = { type: info.database_type, version: info.database_version };
  }
  return status;
}
