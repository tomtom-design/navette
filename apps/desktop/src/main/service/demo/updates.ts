/*
 * Demo updates report (T78): what core's updatesReport would say, with fictional plugins and themes, deterministic
 * per site and location. Never runs WP-CLI, never connects, writes nothing: reports live in memory (the demo reset
 * forgets them).
 *
 * Core's rules: the local site is checked only while it runs (`unavailable` / SITE_NOT_RUNNING, never started); SFTP
 * and FTP environments have no shell (`unavailable` / NO_SHELL); a WP Engine environment without an install name fails
 * (SYNC_NEEDS_INSTALL). Demo only: an environment named `development` never answers (`timeout`, with the WordPress
 * version it gave before). Every site set up before the demo started (or was last reset) has a cached report from
 * the day before, so the Updates views have something to show before any check; a site created or set up since was
 * never checked (and the views do not depend on what ran before them).
 */
import type { Environment, JobContext, Site, UpdatesLocation, UpdatesPlugin, UpdatesReport, UpdatesTheme } from '@navette/core';
import type { SiteSetupState } from '../../../shared/adopt.js';
import type { RuntimeBackend, UpdatesBackend, UpdatesCheckInput } from '../backends.js';
import { rng } from './fixtures.js';
import { sleep } from './sleep.js';

/** How old the seeded "last check" is. */
export const DEMO_CACHED_AGE_MS = 26 * 60 * 60 * 1000;
/** The per-location timeout the demo pretends core used. */
const DEMO_TIMEOUT_S = 60;

interface Catalog<S> {
  name: string;
  title: string;
  status: S;
  /** Releases, oldest first: the last one is what WordPress offers. */
  versions: string[];
  /** `local`: only on the Mac (a developer tool); `remote`: only on the hosts (installed by the host). */
  only?: 'local' | 'remote';
  /** Not from wordpress.org: never an update. */
  custom?: boolean;
}

const CORE_VERSIONS = ['6.8.3', '6.9.0', '6.9.1'];

/** Fictional plugins (any likeness to a real one is a coincidence). */
const PLUGINS: Array<Catalog<UpdatesPlugin['status']>> = [
  { name: 'champs-avances', title: 'Champs avancés', status: 'active', versions: ['6.3.0', '6.3.1'] },
  { name: 'formulaire-express', title: 'Formulaire Express', status: 'active', versions: ['5.9.0', '5.9.2', '5.9.4'] },
  { name: 'galerie-plus', title: 'Galerie Plus', status: 'active', versions: ['2.4.1', '2.5.0'] },
  { name: 'cache-rapide', title: 'Cache Rapide', status: 'active', versions: ['3.0.2', '3.1.0'] },
  { name: 'redirections-simples', title: 'Redirections simples', status: 'active', versions: ['1.12.0'] },
  { name: 'seo-boussole', title: 'SEO Boussole', status: 'active', versions: ['24.3', '24.4', '24.5'] },
  { name: 'sauvegarde-nuage', title: 'Sauvegarde Nuage', status: 'inactive', versions: ['1.7.2', '1.8.0'] },
  { name: 'moniteur-requetes', title: 'Moniteur de requêtes', status: 'active', versions: ['3.17.0'], only: 'local' },
  { name: 'outils-hebergeur', title: 'Outils hébergeur', status: 'must-use', versions: ['2.1.0'], only: 'remote', custom: true },
];

function themes(site: Site): Array<Catalog<UpdatesTheme['status']>> {
  return [
    // The site's own child theme (its folder is named after the slug): released by hand, never offered an update.
    { name: site.slug, title: site.name, status: 'active', versions: ['1.4.0', '1.5.0'], custom: true },
    { name: 'boreal', title: 'Boréal', status: 'parent', versions: ['2.3.0', '2.4.0'] },
    { name: 'vingt-cinq', title: 'Vingt-Cinq', status: 'inactive', versions: ['1.2', '1.3'] },
  ];
}

export interface DemoUpdatesOptions {
  runtime: Pick<RuntimeBackend, 'status'>;
  setupState: (site: Site) => Promise<SiteSetupState>;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  now?: () => number;
}

export class DemoUpdates implements UpdatesBackend {
  private readonly speed: number;
  private readonly reports = new Map<string, UpdatesReport>();
  /** When the demo started or was last reset, on the registry's clock (sites created or set up later have no seeded check). */
  private epoch = Date.now();

  constructor(private readonly opts: DemoUpdatesOptions) {
    this.speed = opts.speed ?? 1;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  async report(site: Site, ctx: JobContext, input: UpdatesCheckInput): Promise<UpdatesReport> {
    const names = ['local', ...site.environments.map((e) => e.name)];
    const total = names.length;
    let done = 0;
    ctx.info(`Checking for updates (read-only): ${names.join(', ')}`);
    ctx.progress(0, total, { unit: 'location' });
    const finished = (l: UpdatesLocation): UpdatesLocation => {
      const name = l.location === 'local' ? 'local' : l.location.envName;
      ctx.info(l.status === 'ok' ? `${name}: checked (${updatesIn(l)} updates)` : `${name}: ${l.status}: ${l.error?.message ?? ''}`);
      ctx.progress(++done, total, { unit: 'location', message: name });
      return l;
    };

    const running = input.localRunnable !== false && (await this.opts.runtime.status(site).catch(() => undefined))?.state === 'running';
    const local = (async () => {
      await sleep(500 * this.speed, ctx.signal);
      if (running) ctx.debug('[local] wp core version: 412 ms');
      return finished(running ? location(site, 'local', 'local') : notRunning(site, input.localRunnable === false ? 'missing' : 'stopped'));
    })();
    const remotes = site.environments.map(async (env, i) => {
      const outcome = envOutcome(env);
      await sleep((outcome === 'timeout' ? 2600 : 900 + 250 * i) * this.speed, ctx.signal);
      if (outcome === 'ok') ctx.debug(`[${env.name}] wp plugin list: ${640 + 90 * i} ms`);
      return finished(remoteLocation(site, env));
    });
    const locations = await Promise.all([local, ...remotes]);
    ctx.throwIfCancelled();
    const report: UpdatesReport = { generatedAt: new Date(this.now()).toISOString(), locations };
    this.reports.set(site.id, report);
    return structuredClone(report);
  }

  async cached(site: Site): Promise<UpdatesReport | undefined> {
    const known = this.reports.get(site.id);
    if (known) return structuredClone(known);
    // Seeded: a check the day before, as if the site was running then. A Local import not set up, and a site created or
    // set up since the demo started, were never checked.
    if (!this.existedBefore(site) || (await this.opts.setupState(site).catch(() => undefined)) !== 'set-up') return undefined;
    const report: UpdatesReport = {
      generatedAt: new Date(this.now() - DEMO_CACHED_AGE_MS).toISOString(),
      locations: [location(site, 'local', 'local'), ...site.environments.map((env) => remoteLocation(site, env))],
    };
    this.reports.set(site.id, report);
    return structuredClone(report);
  }

  reset(): void {
    this.reports.clear();
    this.epoch = Date.now();
  }

  private existedBefore(site: Site): boolean {
    const since = [site.createdAt, site.importedFrom?.adoptedAt].map((t) => (t ? Date.parse(t) : Number.NaN)).filter((t) => !Number.isNaN(t));
    return since.every((t) => t <= this.epoch);
  }
}

function updatesIn(l: UpdatesLocation): number {
  return (l.core?.update ? 1 : 0) + (l.plugins ?? []).filter((p) => p.update).length + (l.themes ?? []).filter((t) => t.update).length;
}

type Outcome = 'ok' | 'no-shell' | 'needs-install' | 'timeout';

function envOutcome(env: Environment): Outcome {
  if (env.host.type === 'sftp' || env.host.type === 'ftp') return 'no-shell';
  if (env.host.type === 'wpengine' && !env.host.install) return 'needs-install';
  return env.name === 'development' ? 'timeout' : 'ok';
}

function notRunning(site: Site, state: string): UpdatesLocation {
  return {
    location: 'local',
    status: 'unavailable',
    error: { code: 'SITE_NOT_RUNNING', message: `${site.name} is not running (${state}): start it to check its updates` },
  };
}

function remoteLocation(site: Site, env: Environment): UpdatesLocation {
  const where = { envId: env.id, envName: env.name };
  switch (envOutcome(env)) {
    case 'no-shell': {
      const kind = env.host.type.toUpperCase();
      return { location: where, status: 'unavailable', error: { code: 'NO_SHELL', message: `Not available without a shell (${kind})` } };
    }
    case 'needs-install':
      return {
        location: where,
        status: 'error',
        error: { code: 'SYNC_NEEDS_INSTALL', message: `Environment "${env.name}" has no WP Engine install name yet: set it before syncing` },
      };
    case 'timeout': {
      // Core keeps what the location gave before its deadline: here, WordPress's version.
      const { core } = location(site, env.name, 'remote');
      return { location: where, status: 'timeout', error: { code: 'UPDATES_TIMEOUT', message: `No answer within ${DEMO_TIMEOUT_S} s` }, ...(core ? { core } : {}) };
    }
    case 'ok':
      return location(site, env.name, 'remote', where);
  }
}

/**
 * What one location has installed, deterministic per site and location: the local copy is the most recent (a few
 * releases still to take), production lags the most, the others in between. Some sites are up to date everywhere.
 */
function location(site: Site, key: string, side: 'local' | 'remote', where?: { envId: string; envName: string }): UpdatesLocation {
  const siteRandom = rng(`updates:${site.slug}`);
  const upToDate = siteRandom() > 0.9;
  const r = rng(`updates:${site.slug}:${key}`);
  const baseLag = side === 'local' ? 0 : key === 'production' ? 2 : 1;
  const installed = (versions: readonly string[], custom?: boolean): { version: string; update?: string } => {
    const newest = versions.at(-1)!;
    if (upToDate) return { version: custom ? versions.at(side === 'local' ? -1 : -2) ?? newest : newest };
    // Locally, about a third of the items still lag one release behind what WordPress offers.
    const lag = Math.min(versions.length - 1, side === 'local' ? (r() < 0.35 ? 1 : 0) : Math.max(0, baseLag - (r() < 0.3 ? 1 : 0)));
    const version = versions[versions.length - 1 - lag]!;
    return { version, ...(!custom && version !== newest ? { update: newest } : {}) };
  };
  const coreVersions = installed(CORE_VERSIONS);
  const plugins: UpdatesPlugin[] = PLUGINS.filter((p) => !p.only || p.only === side).map((p) => {
    const v = installed(p.versions, p.custom);
    return { name: p.name, title: p.title, version: v.version, ...(v.update ? { update: v.update } : {}), status: p.status };
  });
  const siteThemes: UpdatesTheme[] = themes(site).map((t) => {
    // The site's own theme: the local copy holds the next release, not deployed yet.
    const v = t.custom ? { version: t.versions.at(side === 'local' ? -1 : -2)! } : installed(t.versions);
    return { name: t.name, title: t.title, version: v.version, ...(v.update ? { update: v.update } : {}), status: t.status };
  });
  return {
    location: where ?? 'local',
    status: 'ok',
    core: { version: coreVersions.version, ...(coreVersions.update ? { update: coreVersions.update } : {}) },
    plugins,
    themes: siteThemes,
  };
}
