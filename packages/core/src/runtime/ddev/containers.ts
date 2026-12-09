/*
 * Cheap reads that spare a `ddev` call (≈0.4–0.5 s each): the project's containers through
 * `docker ps` (≈0.04 s), its config files, and the URL `ddev start` prints.
 */
import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { RuntimeSiteStatus } from '../types.js';
import type { ExecFn } from './cli.js';
import { ddevEnv } from './health.js';
import { toSiteStatus } from './parse.js';
import type { DdevProjectInfo } from './parse.js';

/** Containers DDEV names after the project (`ddev-<name>-<service>`), plus the shared router. */
export function containerName(project: string, service: 'web' | 'db'): string {
  return `ddev-${project}-${service}`;
}
export const ROUTER_CONTAINER = 'ddev-router';

export interface ContainerRow {
  id: string;
  name: string;
  /** Labels DDEV puts on project containers (empty on the router). */
  siteName: string;
  service: string;
  approot: string;
  /** Docker's machine state: running, paused, exited, created, restarting, dead. */
  state: string;
  /** Human status, e.g. `Up 3 minutes (healthy)`. */
  status: string;
}

const PS_FORMAT = ['{{.ID}}', '{{.Names}}', '{{.Label "com.ddev.site-name"}}', '{{.Label "com.docker.compose.service"}}', '{{.Label "com.ddev.approot"}}', '{{.State}}', '{{.Status}}'].join('\t');

export function parsePs(stdout: string): ContainerRow[] {
  const rows: ContainerRow[] = [];
  for (const line of stdout.split('\n')) {
    const f = line.split('\t');
    if (f.length < 7 || !f[0]) continue;
    rows.push({ id: f[0], name: f[1]!, siteName: f[2]!, service: f[3]!, approot: f[4]!, state: f[5]!, status: f.slice(6).join('\t') });
  }
  return rows;
}

const exactName = (name: string): string => `name=^/?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;

/** `docker ps` for exactly these container names (`all`: stopped and paused ones too). Throws when Docker does not answer. */
export async function psByName(run: ExecFn, docker: string, names: readonly string[], opts: { all?: boolean } = {}): Promise<ContainerRow[]> {
  const filters = names.flatMap((n) => ['--filter', exactName(n)]);
  const r = await run(docker, ['ps', ...(opts.all ? ['--all'] : []), ...filters, '--format', PS_FORMAT], {
    env: ddevEnv(),
    timeoutMs: 20_000,
    logCommand: false,
  });
  return parsePs(r.stdout);
}

async function samePath(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) return true;
  const real = (p: string): Promise<string> => realpath(p).catch(() => path.resolve(p));
  return (await real(a)) === (await real(b));
}

/** A project container whose labels say it is `service` of `project` at `approot`. */
export async function isProjectContainer(row: ContainerRow, project: string, service: 'web' | 'db', approot: string): Promise<boolean> {
  return row.name === containerName(project, service) && row.siteName === project && row.service === service && !!row.approot && (await samePath(row.approot, approot));
}

/** Running and, when it has a health check, healthy (never paused: that state is `paused`). */
export function isUpAndHealthy(row: ContainerRow | undefined): boolean {
  if (!row || row.state !== 'running') return false;
  if (/\(paused\)/i.test(row.status)) return false;
  return !/\((?:unhealthy|health: [^)]*)\)/i.test(row.status);
}

/**
 * Whether the project already serves: its web and db containers (verified by label, at this
 * approot) and the router are running and healthy. Anything else, including a starting or
 * paused container, is `false`: `ddev start` then does the real work.
 */
export async function projectServes(rows: ContainerRow[], project: string, approot: string): Promise<boolean> {
  for (const service of ['web', 'db'] as const) {
    const row = rows.find((r) => r.name === containerName(project, service));
    if (!row || !isUpAndHealthy(row) || !(await isProjectContainer(row, project, service, approot))) return false;
  }
  return isUpAndHealthy(rows.find((r) => r.name === ROUTER_CONTAINER));
}

// --- DDEV config files ------------------------------------------------------------------------

/** What Navette reads from `.ddev/config.yaml` + `config.*.yaml` (DDEV merges them in name order). */
export interface DdevConfigView {
  /** `additional_hostnames` (DDEV appends the project TLD). */
  additionalHostnames: string[];
  additionalFqdns: string[];
  projectTld?: string;
  routerHttpsPort?: string;
  phpVersion?: string;
  database?: { type: string; version: string };
  /** `hooks: pre-exec / post-exec`: `ddev exec` runs them, a plain `docker exec` would not. */
  execHooks: boolean;
  /** Bare `web_environment` names: `ddev exec` forwards their host values on every exec. */
  hostEnvNames: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);
const scalar = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : undefined);

/** Merge parsed config documents (later wins for scalars; lists add up, as DDEV appends them). */
export function mergeDdevConfigs(docs: unknown[]): DdevConfigView {
  const view: DdevConfigView = { additionalHostnames: [], additionalFqdns: [], execHooks: false, hostEnvNames: [] };
  for (const doc of docs) {
    if (!isObj(doc)) continue;
    view.additionalHostnames.push(...strings(doc.additional_hostnames));
    view.additionalFqdns.push(...strings(doc.additional_fqdns));
    view.projectTld = scalar(doc.project_tld) ?? view.projectTld;
    view.routerHttpsPort = scalar(doc.router_https_port) ?? view.routerHttpsPort;
    view.phpVersion = scalar(doc.php_version) ?? view.phpVersion;
    if (isObj(doc.database)) {
      const type = scalar(doc.database.type) ?? view.database?.type;
      const version = scalar(doc.database.version) ?? view.database?.version;
      if (type && version) view.database = { type, version };
    }
    if (isObj(doc.hooks) && Object.keys(doc.hooks).some((k) => k === 'pre-exec' || k === 'post-exec')) view.execHooks = true;
    view.hostEnvNames.push(...strings(doc.web_environment).filter((e) => !e.includes('=')));
  }
  return view;
}

/** Read and merge the project's config files; undefined when `.ddev/config.yaml` is missing or unreadable. */
export async function readDdevConfig(root: string): Promise<DdevConfigView | undefined> {
  const dir = path.join(root, '.ddev');
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /^config\.[^/]+\.yaml$/.test(n)).sort();
  } catch {
    return undefined;
  }
  const docs: unknown[] = [];
  for (const name of ['config.yaml', ...names]) {
    try {
      docs.push(parseYaml(await readFile(path.join(dir, name), 'utf8')));
    } catch {
      if (name === 'config.yaml') return undefined;
    }
  }
  return mergeDdevConfigs(docs);
}

// --- `ddev start` output ----------------------------------------------------------------------

/** URLs from `Your project can be reached at <url> [<url>…]` (the last such line wins). */
export function parseReachableUrls(output: string): string[] {
  let urls: string[] = [];
  for (const line of output.split('\n')) {
    if (!/can be reached at/i.test(line)) continue;
    const found = line.match(/https?:\/\/[^\s,'"]+/g) ?? [];
    urls = found.map((u) => u.replace(/[.;)]+$/, ''));
  }
  return urls;
}

const isLoopback = (host: string): boolean => host === '127.0.0.1' || host === 'localhost' || host === '[::1]';

export interface ConfiguredStatusInput {
  project: string;
  approot: string;
  state: 'running' | 'stopped';
  /** `site.localUrl`: the URL returned when DDEV serves its hostname (see servedLocalUrl). */
  localUrl?: string;
  performanceMode?: string;
  config: DdevConfigView | undefined;
  /** `~/.ddev/global_config.yaml`: router https port and project TLD. */
  global: { https: number; tld: string };
  /** What `ddev start` printed (parseReachableUrls): its https URL wins over the computed one. */
  printed?: string[];
}

/**
 * The status `ddev describe` would give, built without asking DDEV: URL and hostnames from the
 * config files (and `ddev start`'s output), PHP and database versions as configured. Per-start
 * details (db host port, Mailpit URL) are absent: the background refresh adds them.
 */
export function configuredStatus(input: ConfiguredStatusInput): RuntimeSiteStatus {
  const cfg = input.config;
  const tld = cfg?.projectTld ?? input.global.tld;
  const configuredPort = cfg?.routerHttpsPort ?? String(input.global.https);
  let primary: URL | undefined;
  for (const u of input.printed ?? []) {
    try {
      const url = new URL(u);
      if (url.protocol === 'https:' && !isLoopback(url.hostname)) {
        primary = url;
        break;
      }
    } catch {
      // not a URL
    }
  }
  primary ??= new URL(`https://${input.project}.${tld}${configuredPort === '443' ? '' : `:${configuredPort}`}`);
  const info: DdevProjectInfo = {
    name: input.project,
    approot: input.approot,
    status: input.state,
    httpsurl: primary.origin,
    hostnames: [
      primary.hostname,
      ...(cfg?.additionalHostnames ?? []).map((h) => `${h}.${tld}`),
      ...(cfg?.additionalFqdns ?? []),
    ],
    router_https_port: primary.port || '443',
    source: input.printed?.length ? 'ddev start output + config' : 'config',
  };
  if (cfg?.phpVersion) info.php_version = cfg.phpVersion;
  if (cfg?.database) {
    info.database_type = cfg.database.type;
    info.database_version = cfg.database.version;
  }
  return toSiteStatus(info, input.performanceMode, input.localUrl);
}
