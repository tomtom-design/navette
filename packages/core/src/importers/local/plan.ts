import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { WPE_INSTALL_RE } from '../../types/common.js';
import { SiteSchema } from '../../types/site.js';
import type { Site } from '../../types/site.js';
import { newId } from '../../util/ids.js';
import { expandHome } from '../../util/paths.js';
import { scanWpeDump } from './dumps.js';
import type { DumpScanResult } from './dumps.js';
import { scanLocalLogs } from './logs.js';
import type { LogObservation, LogScanResult } from './logs.js';
import { defaultLocalDataDir, defaultLocalLogsDir } from './paths.js';
import type { LocalConnectEvent, LocalHostConnection, LocalSiteRecord } from './raw.js';
import { readConnectEvents, readLocalSites } from './reader.js';
import { mapLocalRuntime } from './runtime-map.js';
import { environmentFromPlanned } from './planned-env.js';
import { readRouterPorts } from '../../runtime/ddev/health.js';
import type { WpeInstall } from '../../wpengine/client.js';
import { suggestWpeEnvironments, wpeSuggestSiteFromSite } from '../../wpengine/suggest.js';
import type { WpeEnvironmentSuggestion, WpeSiteSuggestion } from '../../wpengine/suggest.js';

/** `wpe-api`: an install the user chose from the WP Engine API's suggestions (`plannedEnvironmentFromSuggestion`). */
export type InstallSource = 'local-logs' | 'connect-events' | 'db-dump' | 'wpe-api';

export interface InstallCandidate {
  install: string;
  source: InstallSource;
  detail: string;
}

export interface PlannedEnvironment {
  envId: string;
  name: string;
  /**
   * Where the environment comes from: Local's data, or (`wpe-api`) a WP Engine API suggestion the user
   * chose, appended by the caller with `plannedEnvironmentFromSuggestion` (never by the planner).
   */
  origin: 'host-connection' | 'connect-events' | 'wpe-api';
  /** Resolved WP Engine install (from Local's own ssh/rsync commands, or a chosen WP Engine API suggestion). */
  install?: string;
  installSource?: InstallSource;
  /** True when no install could be determined: sync is blocked until the user/API fills it. */
  needsInstall: boolean;
  /** Unconfirmed hints for the user (never auto-applied). */
  candidates: InstallCandidate[];
  /** Remote domain seen in Local's logs for this environment (informational). */
  urlHint?: string;
  wpeSiteId?: string;
  wpeAccountId?: string;
  lastEvent?: { direction: string; at: string };
}

export type PlanAction = 'create' | 'skip' | 'conflict' | 'error';

export interface LocalImportPlanItem {
  localSiteId: string;
  localName: string;
  action: PlanAction;
  reason?: string;
  /** The site that would be created (validated against SiteSchema when action is 'create'). */
  site: Site;
  environments: PlannedEnvironment[];
  /**
   * WP Engine sites whose installs probably belong to this site, ranked best first (see
   * `suggestWpeEnvironments`). Only when `wpeInstalls` was given, the item is created and Local's data
   * gave it no environment; `[]` when nothing matched. Never added to `environments` automatically.
   */
  wpeSuggestions?: WpeSiteSuggestion[];
  warnings: string[];
  notes: string[];
}

export interface LocalImportPlan {
  generatedAt: string;
  source: {
    localDir: string;
    sitesJson: string;
    connectEventFiles: number;
    logsDir?: string;
    logFiles: number;
    dumpsScanned: number;
  };
  items: LocalImportPlanItem[];
  warnings: string[];
  summary: {
    sites: number;
    create: number;
    skip: number;
    conflict: number;
    error: number;
    environments: number;
    resolvedInstalls: number;
    needsInstall: number;
  };
}

export interface PlanLocalImportOptions {
  /** Local's data dir (default `$NAVETTE_LOCAL_DIR` or `~/Library/Application Support/Local`). */
  localDir?: string;
  /** Dir with `local-lightning*.log` (default `$NAVETTE_LOCAL_LOGS_DIR` or `~/Library/Logs`); false to skip. */
  logsDir?: string | false;
  /** Also scan `<docroot>/_wpeprivate/autoload.sql` for install hints (slow on big dumps). */
  scanDumps?: boolean;
  /** Sites already in the Navette registry (for skip/conflict detection). */
  existingSites?: readonly Site[];
  /** DDEV router HTTPS port used in localUrl (8443 while Local holds 443). */
  routerHttpsPort?: number;
  /**
   * The WP Engine API's install list (`client.listInstalls()`, fetched once by the caller): sites with
   * no environment in Local's data get `wpeSuggestions`. The planner never calls the API itself.
   */
  wpeInstalls?: readonly WpeInstall[];
  home?: string;
  now?: () => Date;
}

/** Max distance between a log line and the connect-event it belongs to. */
const EVENT_MATCH_BEFORE_MS = 10 * 60 * 1000; // event logged slightly before the command (rare)
const EVENT_MATCH_AFTER_MS = 6 * 60 * 60 * 1000; // events are written when the push/pull completes

/** Folder name → DNS-safe slug (also a valid DDEV project name). */
export function slugify(input: string): string {
  const s = input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
  return s || 'site';
}

/**
 * Build a READ-ONLY import plan from Local's data. Nothing is written anywhere; apply it with
 * `applyLocalImportPlan()`.
 */
export async function planLocalImport(opts: PlanLocalImportOptions = {}): Promise<LocalImportPlan> {
  const home = opts.home ?? homedir();
  const now = opts.now ?? (() => new Date());
  const localDir = opts.localDir ?? defaultLocalDataDir(process.env, home);
  const logsDir = opts.logsDir === false ? undefined : (opts.logsDir ?? defaultLocalLogsDir(process.env, home));
  const httpsPort = opts.routerHttpsPort ?? (await readRouterPorts(home))?.https ?? 8443;
  const existing = opts.existingSites ?? [];
  const globalWarnings: string[] = [];

  const sitesRead = await readLocalSites(localDir);
  for (const bad of sitesRead.invalid) globalWarnings.push(`Unreadable Local site record "${bad.key}": ${bad.error}`);
  const events = await readConnectEvents(localDir);
  for (const bad of events.invalidFiles) globalWarnings.push(`Unreadable ${path.basename(bad.file)}: ${bad.error}`);

  const roots = new Map(sitesRead.sites.map((s) => [s.id, path.resolve(expandHome(s.path, home))]));
  let logs: LogScanResult | undefined;
  if (logsDir) {
    logs = await scanLocalLogs(
      logsDir,
      sitesRead.sites.map((s) => ({ localSiteId: s.id, root: roots.get(s.id)!, domain: s.domain ?? undefined })),
    );
    if (logs.files.length === 0) {
      globalWarnings.push(`No Local log files (local-lightning*.log) in ${logsDir}: WP Engine install names cannot be resolved`);
    }
    if (logs.unattributedInstalls.length > 0) {
      globalWarnings.push(`WP Engine installs seen in Local's logs but not tied to a site: ${logs.unattributedInstalls.join(', ')}`);
    }
  }

  const usedSlugs = new Set(existing.map((s) => s.slug));
  const items: LocalImportPlanItem[] = [];
  let dumpsScanned = 0;
  const importedAt = now().toISOString();

  const ordered = [...sitesRead.sites].sort((a, b) => roots.get(a.id)!.localeCompare(roots.get(b.id)!));
  for (const rec of ordered) {
    const root = roots.get(rec.id)!;
    const dump = opts.scanDumps ? await scanWpeDump(path.join(root, 'app', 'public')).catch(() => undefined) : undefined;
    if (dump) dumpsScanned++;
    items.push(
      await planSite({
        rec,
        root,
        events: events.bySite.get(rec.id) ?? [],
        observations: logs?.observations.filter((o) => o.localSiteId === rec.id) ?? [],
        dump,
        existing,
        usedSlugs,
        httpsPort,
        importedAt,
        wpeInstalls: opts.wpeInstalls,
      }),
    );
  }

  const envs = items.filter((i) => i.action === 'create').flatMap((i) => i.environments);
  const count = (a: PlanAction) => items.filter((i) => i.action === a).length;
  const source: LocalImportPlan['source'] = {
    localDir,
    sitesJson: sitesRead.sitesJsonPath,
    connectEventFiles: events.files.length,
    logFiles: logs?.files.length ?? 0,
    dumpsScanned,
  };
  if (logsDir) source.logsDir = logsDir;
  return {
    generatedAt: importedAt,
    source,
    items,
    warnings: globalWarnings,
    summary: {
      sites: items.length,
      create: count('create'),
      skip: count('skip'),
      conflict: count('conflict'),
      error: count('error'),
      environments: envs.length,
      resolvedInstalls: envs.filter((e) => e.install).length,
      needsInstall: envs.filter((e) => e.needsInstall).length,
    },
  };
}

interface PlanSiteInput {
  rec: LocalSiteRecord;
  root: string;
  events: LocalConnectEvent[];
  observations: LogObservation[];
  dump: DumpScanResult | undefined;
  existing: readonly Site[];
  usedSlugs: Set<string>;
  httpsPort: number;
  importedAt: string;
  wpeInstalls: readonly WpeInstall[] | undefined;
}

async function planSite(input: PlanSiteInput): Promise<LocalImportPlanItem> {
  const { rec, root, events, observations, dump, existing, usedSlugs, httpsPort, importedAt, wpeInstalls } = input;
  const warnings: string[] = [];
  const notes: string[] = [];
  const localName = rec.name.trim() || path.basename(root);

  // --- Paths --------------------------------------------------------------------------------
  const folder = path.basename(root);
  const baseSlug = slugify(folder);
  if (baseSlug !== folder) notes.push(`Slug "${baseSlug}" normalized from folder name "${folder}"`);
  const docroot = path.join(root, 'app', 'public');
  if (!(await isDir(root))) warnings.push(`Site folder does not exist: ${root}`);
  else if (!(await isDir(docroot))) warnings.push(`Docroot does not exist: ${docroot}`);

  // --- Runtime ------------------------------------------------------------------------------
  const rt = mapLocalRuntime(rec);
  notes.push(...rt.notes);
  warnings.push(...rt.warnings);
  if (rec.multiSite && rec.multiSite !== '') {
    warnings.push(`Multisite (${String(rec.multiSite)}): no multisite-specific tooling yet`);
  }

  // --- Environments ---------------------------------------------------------------------------
  const environments = planEnvironments(rec, events, observations, dump, warnings, notes);

  // --- Slug / action --------------------------------------------------------------------------
  let action: PlanAction = 'create';
  let reason: string | undefined;
  const already = existing.find((s) => s.importedFrom?.tool === 'local' && s.importedFrom.localSiteId === rec.id);
  let slug = baseSlug;
  if (already) {
    action = 'skip';
    reason = `already imported as "${already.slug}"`;
    slug = already.slug;
  } else if (existing.some((s) => s.slug === baseSlug || path.resolve(s.root) === root)) {
    action = 'conflict';
    reason = `a Navette site with slug "${baseSlug}" or root ${root} already exists`;
  } else {
    for (let n = 2; usedSlugs.has(slug); n++) slug = `${baseSlug.slice(0, 60)}-${n}`;
    if (slug !== baseSlug) notes.push(`Slug "${baseSlug}" already used in this import; using "${slug}"`);
    usedSlugs.add(slug);
  }

  const localUrl = `https://${slug}.ddev.site${httpsPort === 443 ? '' : `:${httpsPort}`}`;
  const site: Site = {
    id: already?.id ?? newId('site'),
    slug,
    name: localName,
    root,
    docroot,
    localUrl,
    runtime: rt.runtime,
    environments: environments.map(environmentFromPlanned),
    importedFrom: {
      tool: 'local',
      localSiteId: rec.id,
      ...(rec.domain ? { localDomain: rec.domain } : {}),
      importedAt,
    },
  };

  if (action === 'create') {
    const res = SiteSchema.safeParse(site);
    if (!res.success) {
      action = 'error';
      reason = `invalid site: ${z.prettifyError(res.error)}`;
    }
  }

  const item: LocalImportPlanItem = { localSiteId: rec.id, localName, action, site, environments, warnings, notes };
  if (reason) item.reason = reason;
  if (wpeInstalls && action === 'create' && environments.length === 0) {
    // Same input as wpeSuggestSiteFromSite, plus the remote domains Local's logs tied to this site
    // (no environment to hang them on as urlHint).
    const input = wpeSuggestSiteFromSite(site);
    const logDomains = observations.flatMap((o) => (o.kind === 'remote-domain' ? [o.domain] : []));
    const domains = [...new Set([...(input.domains ?? []), ...logDomains])];
    item.wpeSuggestions = suggestWpeEnvironments({ ...input, ...(domains.length > 0 ? { domains } : {}) }, wpeInstalls);
  }
  return item;
}

/**
 * A planned environment for a WP Engine API suggestion the user chose (`origin`/`installSource`
 * `wpe-api`, install known). Callers append it to `item.environments` before `applyLocalImportPlan`.
 */
export function plannedEnvironmentFromSuggestion(
  s: WpeEnvironmentSuggestion,
  wpeSiteId: string | null,
): PlannedEnvironment {
  return {
    envId: newId('env'),
    name: s.environment,
    origin: 'wpe-api',
    install: s.install,
    installSource: 'wpe-api',
    needsInstall: false,
    candidates: [],
    ...(wpeSiteId ? { wpeSiteId } : {}),
  };
}

function planEnvironments(
  rec: LocalSiteRecord,
  events: LocalConnectEvent[],
  observations: LogObservation[],
  dump: DumpScanResult | undefined,
  warnings: string[],
  notes: string[],
): PlannedEnvironment[] {
  const envs = new Map<string, PlannedEnvironment>();
  const connByEnv = new Map<string, LocalHostConnection>();

  for (const hc of rec.hostConnections ?? []) {
    if (hc.hostId !== 'wpe') {
      warnings.push(`Host connection "${hc.hostId}" is not WP Engine; skipped`);
      continue;
    }
    const name = normalizeEnvName(hc.remoteSiteEnv);
    if (!name) {
      warnings.push('WP Engine connection without an environment name; skipped');
      continue;
    }
    connByEnv.set(name, hc);
    if (!envs.has(name)) envs.set(name, newPlannedEnv(name, 'host-connection'));
  }

  // Environments only present in the push/pull history.
  for (const ev of events) {
    const name = normalizeEnvName(ev.environment);
    if (name && !envs.has(name)) envs.set(name, newPlannedEnv(name, 'connect-events'));
  }

  // WP Engine site/account ids: the current connection's ids apply to its env; history-only envs
  // inherit them only if their events name the same WPE site.
  const siteNameOf = (env: string) =>
    new Set(events.filter((e) => normalizeEnvName(e.environment) === env && e.remoteInstallName).map((e) => e.remoteInstallName!));
  for (const [name, env] of envs) {
    const hc = connByEnv.get(name);
    if (hc) {
      if (hc.remoteSiteId) env.wpeSiteId = hc.remoteSiteId;
      if (hc.accountId) env.wpeAccountId = hc.accountId;
      continue;
    }
    const mine = siteNameOf(name);
    const donor = [...connByEnv.entries()].find(([n]) => {
      const theirs = siteNameOf(n);
      return mine.size > 0 && [...mine].every((x) => theirs.has(x));
    });
    if (donor) {
      if (donor[1].remoteSiteId) env.wpeSiteId = donor[1].remoteSiteId;
      if (donor[1].accountId) env.wpeAccountId = donor[1].accountId;
    } else {
      notes.push(`Environment "${name}" comes from push/pull history only (WP Engine site id unknown)`);
    }
  }

  // Last activity per env.
  for (const ev of events) {
    const env = envs.get(normalizeEnvName(ev.environment) ?? '');
    if (env && !env.lastEvent) env.lastEvent = { direction: ev.direction, at: new Date(ev.timestamp).toISOString() };
  }

  // Install names from Local's own ssh/rsync commands, attributed to an env by time.
  const envNames = [...envs.keys()];
  const installsByEnv = new Map<string, Set<string>>();
  const domainsByEnv = new Map<string, { domain: string; ts: number }>();
  const unassigned = new Set<string>();
  for (const o of observations) {
    const envName = correlateEnv(o.ts, events, envNames);
    if (o.kind === 'ssh-install') {
      if (!envName) {
        unassigned.add(o.install);
        continue;
      }
      const set = installsByEnv.get(envName) ?? new Set<string>();
      set.add(o.install);
      installsByEnv.set(envName, set);
    } else if (envName) {
      const prev = domainsByEnv.get(envName);
      const ts = o.ts ?? 0;
      if (!prev || ts >= prev.ts) domainsByEnv.set(envName, { domain: o.domain, ts });
    }
  }

  const installOwners = new Map<string, string[]>();
  for (const [envName, set] of installsByEnv) {
    const env = envs.get(envName)!;
    const installs = [...set].sort();
    if (installs.length === 1) {
      env.install = installs[0]!;
      env.installSource = 'local-logs';
      installOwners.set(installs[0]!, [...(installOwners.get(installs[0]!) ?? []), envName]);
    } else {
      warnings.push(`Environment "${envName}": several installs in Local's logs (${installs.join(', ')}); please choose`);
      for (const i of installs) env.candidates.push({ install: i, source: 'local-logs', detail: 'conflicting log entries' });
    }
  }
  for (const [install, owners] of installOwners) {
    if (owners.length > 1) {
      warnings.push(`Install "${install}" matched several environments (${owners.join(', ')}); left unresolved`);
      for (const o of owners) {
        const env = envs.get(o)!;
        delete env.install;
        delete env.installSource;
        env.candidates.push({ install, source: 'local-logs', detail: 'matched several environments' });
      }
    }
  }
  for (const i of unassigned) {
    if ([...envs.values()].some((e) => e.install === i)) continue;
    for (const env of envs.values()) {
      if (!env.install) env.candidates.push({ install: i, source: 'local-logs', detail: 'seen in logs, environment unknown' });
    }
  }

  // Weak hints: connect-events "remoteInstallName" (usually the WP Engine site display name).
  // WP Engine installs are often the site name squashed to [a-z0-9], with a stg/dev suffix for
  // non-production installs. Candidates only: never applied automatically.
  for (const env of envs.values()) {
    const names = new Set(
      events
        .filter((e) => normalizeEnvName(e.environment) === env.name && e.remoteInstallName)
        .map((e) => e.remoteInstallName!),
    );
    const suffix = env.name === 'staging' ? 'stg' : env.name === 'development' ? 'dev' : undefined;
    for (const n of names) {
      const squashed = squash(n);
      const guesses: Array<[string, string]> = [[squashed, `derived from WP Engine site name "${n}"`]];
      if (suffix) guesses.push([squashed + suffix, `site name "${n}" + "${suffix}" (naming convention guess)`]);
      for (const [install, detail] of guesses) {
        if (!WPE_INSTALL_RE.test(install) || install === env.install) continue;
        if (env.candidates.some((c) => c.install === install)) continue;
        env.candidates.push({ install, source: 'connect-events', detail });
      }
    }
  }

  // Weak hints: last WPE DB dump left by Local.
  if (dump && dump.hints.length > 0) {
    const top = dump.hints.slice(0, 4);
    notes.push(
      `_wpeprivate/autoload.sql (${new Date(dump.mtimeMs).toISOString().slice(0, 10)}) mentions: ` +
        top.map((h) => `${h.install} (${h.kind} x${h.count})`).join(', '),
    );
    const open = [...envs.values()].filter((e) => !e.install);
    if (open.length === 1) {
      for (const h of top) {
        if (!open[0]!.candidates.some((c) => c.install === h.install)) {
          open[0]!.candidates.push({ install: h.install, source: 'db-dump', detail: `${h.kind} x${h.count} in last DB dump` });
        }
      }
    }
  }

  for (const [envName, d] of domainsByEnv) envs.get(envName)!.urlHint = `https://${d.domain}`;

  for (const env of envs.values()) {
    env.needsInstall = !env.install;
    if (env.needsInstall) {
      const c = env.candidates.map((x) => x.install);
      warnings.push(
        `Environment "${env.name}": WP Engine install unknown (needsInstall)` +
          (c.length > 0 ? `; candidates: ${[...new Set(c)].join(', ')}` : ''),
      );
    }
  }

  const order = ['production', 'staging', 'development'];
  return [...envs.values()].sort((a, b) => rank(order, a.name) - rank(order, b.name) || a.name.localeCompare(b.name));
}

function rank(order: string[], name: string): number {
  const i = order.indexOf(name);
  return i === -1 ? order.length : i;
}

function newPlannedEnv(name: string, origin: PlannedEnvironment['origin']): PlannedEnvironment {
  return { envId: newId('env'), name, origin, needsInstall: true, candidates: [] };
}

/** "Harbor Bakery!" → "harborbakery" */
function squash(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function normalizeEnvName(name: string | undefined): string | undefined {
  const n = name?.trim().toLowerCase();
  return n ? n : undefined;
}

/**
 * Which environment a log observation belongs to: the connect-event closest in time (events are
 * written when the push/pull completes), else the only environment if there is just one.
 */
function correlateEnv(ts: number | undefined, events: LocalConnectEvent[], envNames: string[]): string | undefined {
  if (ts !== undefined) {
    let best: { env: string; d: number } | undefined;
    for (const e of events) {
      const delta = e.timestamp - ts;
      if (delta < -EVENT_MATCH_BEFORE_MS || delta > EVENT_MATCH_AFTER_MS) continue;
      const env = normalizeEnvName(e.environment);
      if (env && (!best || Math.abs(delta) < best.d)) best = { env, d: Math.abs(delta) };
    }
    if (best) return best.env;
  }
  return envNames.length === 1 ? envNames[0] : undefined;
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}
