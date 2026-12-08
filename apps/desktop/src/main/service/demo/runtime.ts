import type { JobContext, RuntimeHealth, RuntimeSiteStatus, Site } from '@navette/core';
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
 * Fake DDEV runtime: in-memory states, start/stop jobs that stream DDEV-like output.
 * Never touches Docker, DDEV or the site folders.
 */
export class DemoRuntime implements RuntimeBackend {
  private readonly states = new Map<string, RuntimeSiteStatus>();
  private seeded = false;
  private readonly speed: number;

  constructor(private readonly opts: DemoRuntimeOptions) {
    this.speed = opts.speed ?? 1;
  }

  health(): Promise<RuntimeHealth> {
    return Promise.resolve({
      ok: true,
      dockerRunning: true,
      providerInstalled: true,
      providerVersion: 'v1.25.6 (demo)',
      routerPorts: { http: 8080, https: 8443 },
      problems: [],
    });
  }

  async status(site: Site): Promise<RuntimeSiteStatus> {
    await this.seed();
    return this.states.get(site.id) ?? stopped(site);
  }

  async statusAll(): Promise<Map<string, RuntimeSiteStatus>> {
    await this.seed();
    const sites = await this.opts.listSites();
    return new Map(sites.map((s) => [s.id, this.states.get(s.id) ?? stopped(s)]));
  }

  async start(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus> {
    await this.seed();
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
    return status;
  }

  async stop(site: Site, ctx: JobContext): Promise<void> {
    await this.seed();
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

  async restart(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus> {
    await this.stop(site, ctx);
    return this.start(site, ctx);
  }

  /** Drop a project (a failed demo setup removes the one it started). */
  forget(siteId: string): void {
    this.states.delete(siteId);
  }

  /** Back to the launch states (screenshot mode: each theme pass starts from the same sites). */
  reset(): void {
    this.states.clear();
    this.seeded = false;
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
