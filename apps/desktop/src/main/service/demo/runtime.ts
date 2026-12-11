import type { JobContext, RuntimeHealth, RuntimeSiteStatus, RuntimeStatusEvent, Site } from '@navette/core';
import type { RuntimeBackend } from '../backends.js';
import { int, rng } from './fixtures.js';
import { sleep } from './sleep.js';

export interface DemoRuntimeOptions {
  listSites: () => Promise<Site[]>;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  /** Site ids running at launch; default: the first two sites with a linked environment. */
  initiallyRunning?: string[];
}

/**
 * Dev switch for the health check (T148): a comma list of what this Mac lacks, read on each call (screenshot scenes
 * and e2e set it): `ddev-missing`, `docker-missing`, `docker-stopped`, `mkcert-missing`, `ca-untrusted`; checks that
 * could not finish (T171): `docker-check-timeout` (CHECK_TIMED_OUT), `mkcert-check-failed` (CHECK_FAILED, with core's
 * reason); `homebrew-missing` (main says Homebrew isn't installed, for the brew commands). Unset: all green. As on a
 * real Mac, without DDEV or with Docker missing or stopped `ddev list` fails: so does statusAll.
 */
export const DEMO_HEALTH_ENV = 'NAVETTE_DEMO_HEALTH';
export const DEMO_HEALTH_FLAGS = [
  'ddev-missing',
  'docker-missing',
  'docker-stopped',
  'docker-check-timeout',
  'mkcert-missing',
  'ca-untrusted',
  'mkcert-check-failed',
  'homebrew-missing',
] as const;
export type DemoHealthFlag = (typeof DEMO_HEALTH_FLAGS)[number];

export function demoHealthFlags(env: NodeJS.ProcessEnv = process.env): DemoHealthFlag[] {
  const wanted = (env[DEMO_HEALTH_ENV] ?? '').split(',').map((x) => x.trim().toLowerCase());
  return wanted.filter((x): x is DemoHealthFlag => (DEMO_HEALTH_FLAGS as readonly string[]).includes(x));
}

/** Homebrew installed, unless `homebrew-missing` (main asks when a fix is a brew command). */
export function demoHomebrew(env: NodeJS.ProcessEnv = process.env): boolean {
  return !demoHealthFlags(env).includes('homebrew-missing');
}

/**
 * The demo's health answer: core's checkHealth problems (runtime/ddev/health.ts: code, message and fix). Like core, one
 * problem per tool: a missing Docker is not also stopped, a check that didn't finish only when it's there, and the CA
 * is only checked once mkcert is there.
 */
export function demoHealth(flags: readonly DemoHealthFlag[]): RuntimeHealth {
  const on = (f: DemoHealthFlag) => flags.includes(f);
  const problems: RuntimeHealth['problems'] = [];
  if (on('ddev-missing')) problems.push({ code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' });
  if (on('docker-missing')) {
    problems.push({ code: 'DOCKER_NOT_INSTALLED', message: 'Docker is not installed', fix: 'Install Docker Desktop: brew install --cask docker  (then open it once)' });
  } else if (on('docker-stopped')) {
    problems.push({ code: 'DOCKER_NOT_RUNNING', message: 'Docker is not running', fix: 'open -a Docker  (then wait for Docker Desktop to be ready)' });
  } else if (on('docker-check-timeout')) {
    problems.push({ code: 'CHECK_TIMED_OUT', tool: 'docker', message: 'Docker did not answer in time, so Navette could not check it. Try again in a moment.' });
  }
  if (on('mkcert-missing')) problems.push({ code: 'MKCERT_NOT_INSTALLED', message: 'mkcert is not installed (needed for trusted local HTTPS)', fix: 'brew install mkcert' });
  else if (on('ca-untrusted')) {
    problems.push({
      code: 'MKCERT_CA_NOT_TRUSTED',
      message: 'The mkcert local CA is not installed/trusted: browsers will warn on https://*.ddev.site',
      fix: '/opt/homebrew/bin/mkcert -install  (asks for your password once)',
    });
  } else if (on('mkcert-check-failed')) {
    problems.push({ code: 'CHECK_FAILED', tool: 'mkcert', message: 'Navette could not check mkcert: Command failed (exit code 1): /opt/homebrew/bin/mkcert -CAROOT' });
  }
  const providerInstalled = !on('ddev-missing');
  const dockerRunning = !on('docker-missing') && !on('docker-stopped') && !on('docker-check-timeout');
  return {
    ok: problems.length === 0,
    dockerRunning,
    providerInstalled,
    ...(providerInstalled ? { providerVersion: 'v1.25.6 (demo)' } : {}),
    routerPorts: { http: 8080, https: 8443 },
    problems,
  };
}

/** How long after a start or restart the demo pushes the full status (DDEV: a `ddev describe` in the background). */
export const DEMO_STATUS_DELAY_MS = 1_000;

/**
 * Fake DDEV runtime: in-memory states, start/stop jobs that stream DDEV-like output.
 * Never touches Docker, DDEV or the site folders.
 *
 * Behaves like core's DdevRuntime since T79: start/restart resolve with what the start itself knows (no
 * DB port nor Mailpit URL), and the full status follows about a second later through `onStatus`; a stop
 * pushes the stopped state; a site that already runs is left as is by `start` (`restart` applies config).
 * A status older than a later start/stop/restart of the same site is dropped.
 */
export class DemoRuntime implements RuntimeBackend {
  private readonly states = new Map<string, RuntimeSiteStatus>();
  private seeded = false;
  private readonly speed: number;
  private readonly listeners = new Set<(event: RuntimeStatusEvent) => void>();
  /** Per site id: the last start/stop/restart (a pushed status from an earlier one is dropped). */
  private readonly generations = new Map<string, number>();
  private generation = 0;

  constructor(private readonly opts: DemoRuntimeOptions) {
    this.speed = opts.speed ?? 1;
  }

  /** All green unless NAVETTE_DEMO_HEALTH (read on each call) names what this Mac lacks. */
  health(): Promise<RuntimeHealth> {
    return Promise.resolve(demoHealth(demoHealthFlags()));
  }

  async status(site: Site): Promise<RuntimeSiteStatus> {
    await this.seed();
    return this.states.get(site.id) ?? stopped(site);
  }

  /** Like `ddev list`: fails without DDEV, or with Docker missing or stopped (NAVETTE_DEMO_HEALTH, read on each call). */
  async statusAll(): Promise<Map<string, RuntimeSiteStatus>> {
    const flags = demoHealthFlags();
    if (flags.includes('ddev-missing')) throw new Error('Failed to start: ddev: spawn ddev ENOENT (demo)');
    if (flags.includes('docker-missing') || flags.includes('docker-stopped')) {
      throw new Error('Command failed (exit code 1): ddev list -j\nCould not connect to a docker provider. Please start or install a docker provider. (demo)');
    }
    return this.simulatedStates();
  }

  /** The simulated state of every site, whatever NAVETTE_DEMO_HEALTH says (the demo setup's seed). */
  async simulatedStates(): Promise<Map<string, RuntimeSiteStatus>> {
    await this.seed();
    const sites = await this.opts.listSites();
    return new Map(sites.map((s) => [s.id, this.states.get(s.id) ?? stopped(s)]));
  }

  onStatus(listener: (event: RuntimeStatusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus> {
    await this.seed();
    const gen = this.nextGeneration(site.id);
    if (this.states.get(site.id)?.state === 'running') {
      ctx.info(`${site.slug} is already running`);
      this.pushLater(site.id, gen);
      return startedStatus(site);
    }
    await this.boot(site, ctx);
    this.pushLater(site.id, gen);
    return startedStatus(site);
  }

  async stop(site: Site, ctx: JobContext): Promise<void> {
    await this.seed();
    const gen = this.nextGeneration(site.id);
    await this.halt(site, ctx);
    if (this.generations.get(site.id) === gen) this.emit(site.id, stopped(site));
  }

  /** A full stop then start (applies config changes); same result as start. No stopped state is pushed in between. */
  async restart(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus> {
    await this.seed();
    const gen = this.nextGeneration(site.id);
    await this.halt(site, ctx);
    await this.boot(site, ctx);
    this.pushLater(site.id, gen);
    return startedStatus(site);
  }

  /** The containers up (DDEV-like output); the site's full status kept for `status()`. */
  private async boot(site: Site, ctx: JobContext): Promise<void> {
    const project = site.slug;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    await ctx.step('Check Docker and DDEV', async () => {
      ctx.info('Docker Desktop 29.9.2 is running');
      await d(180);
      ctx.info('DDEV v1.25.6, router traefik on :8080 / :8443');
      await d(120);
    });
    await ctx.step(`Configure ${project}`, async () => {
      ctx.log('info', `Using ${site.root}/.ddev/config.yaml (php ${site.runtime.php}, ${site.runtime.database.type} ${site.runtime.database.version}, ${site.runtime.webserver})`, { stream: 'stdout' });
      await d(220);
      ctx.log('info', 'performance_mode: none (VirtioFS), disable_settings_management: true', { stream: 'stdout' });
      await d(160);
    });
    await ctx.step('Start containers', async () => {
      const lines = [
        `Starting ${project}...`,
        'Network ddev_default  Created',
        'Container ddev-ssh-agent  Running',
        'Building project images...',
        'Project images built in 2.1s.',
        `Container ddev-${project}-db  Created`,
        `Container ddev-${project}-web  Created`,
        `Container ddev-${project}-db  Started`,
        `Container ddev-${project}-web  Started`,
        'Waiting for web/db containers to become ready: [web db]',
      ];
      for (const [i, line] of lines.entries()) {
        ctx.log('info', line, { stream: 'stdout' });
        ctx.progress(i + 1, lines.length, { unit: 'steps' });
        await d(260);
      }
    });
    await ctx.step('Wait for router', async () => {
      ctx.log('info', 'Starting ddev-router if necessary...', { stream: 'stdout' });
      await d(400);
      ctx.log('info', 'Container ddev-router  Running', { stream: 'stdout' });
      await d(300);
      ctx.log('info', 'All project containers are now ready.', { stream: 'stdout' });
    });
    const status = running(site);
    await ctx.step('Health check', async () => {
      await d(350);
      ctx.info(`GET ${status.url}/ → 200 (0.094 s)`);
      ctx.info(`Successfully started ${project}`);
      ctx.info(`Your project can be reached at ${status.url}`);
    });
    this.states.set(site.id, status);
  }

  private async halt(site: Site, ctx: JobContext): Promise<void> {
    const project = site.slug;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    await ctx.step('Stop containers', async () => {
      for (const line of [
        `Container ddev-${project}-web  Stopping`,
        `Container ddev-${project}-db  Stopping`,
        `Container ddev-${project}-web  Stopped`,
        `Container ddev-${project}-db  Stopped`,
        `Project ${project} has been stopped.`,
      ]) {
        ctx.log('info', line, { stream: 'stdout' });
        await d(240);
      }
    });
    this.states.set(site.id, stopped(site));
  }

  /** Drop a project (a failed demo setup removes the one it started); a status still on its way is dropped. */
  forget(siteId: string): void {
    this.states.delete(siteId);
    this.generations.delete(siteId);
  }

  /** Back to the launch states (screenshot mode: each theme pass starts from the same sites). */
  reset(): void {
    this.states.clear();
    this.generations.clear();
    this.seeded = false;
  }

  private nextGeneration(siteId: string): number {
    const gen = ++this.generation;
    this.generations.set(siteId, gen);
    return gen;
  }

  /** The full status (DB port, Mailpit URL) about a second after the call returned, unless a later call superseded it. */
  private pushLater(siteId: string, gen: number): void {
    if (this.listeners.size === 0) return;
    const timer = setTimeout(() => {
      const status = this.states.get(siteId);
      if (status && this.generations.get(siteId) === gen) this.emit(siteId, status);
    }, DEMO_STATUS_DELAY_MS * this.speed);
    timer.unref?.();
  }

  private emit(siteId: string, status: RuntimeSiteStatus): void {
    for (const listener of [...this.listeners]) {
      try {
        listener({ siteId, status });
      } catch {
        // a listener's failure is its own
      }
    }
  }

  private async seed(): Promise<void> {
    if (this.seeded) return;
    this.seeded = true;
    const sites = await this.opts.listSites();
    const ids =
      this.opts.initiallyRunning ??
      [...sites]
        .sort((a, b) => a.slug.localeCompare(b.slug))
        .filter((s) => s.environments.some((e) => e.host.type !== 'wpengine' || e.host.install))
        .slice(0, 2)
        .map((s) => s.id);
    for (const s of sites) if (ids.includes(s.id)) this.states.set(s.id, running(s));
  }
}

function stopped(site: Site): RuntimeSiteStatus {
  return {
    state: 'stopped',
    url: site.localUrl,
    phpVersion: site.runtime.php,
    database: { type: site.runtime.database.type, version: site.runtime.database.version },
  };
}

/** What a start knows when it returns (core: from `ddev start`'s output and the config): no DB port nor Mailpit URL yet. */
function startedStatus(site: Site): RuntimeSiteStatus {
  const { mailpitUrl: _mailpit, dbHostPort: _port, ...known } = running(site);
  return known;
}

function running(site: Site): RuntimeSiteStatus {
  const host = new URL(site.localUrl).hostname;
  const r = rng(site.id);
  return {
    state: 'running',
    url: site.localUrl,
    urls: [site.localUrl, `http://${host}:8080`],
    mailpitUrl: `https://${host}:8026`,
    dbHostPort: int(r, 32_100, 32_999),
    phpVersion: site.runtime.php,
    database: { type: site.runtime.database.type, version: site.runtime.database.version },
  };
}
