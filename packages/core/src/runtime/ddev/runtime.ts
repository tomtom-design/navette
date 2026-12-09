import { spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import type { Site } from '../../types/index.js';
import { isNotFound } from '../../util/fs.js';
import type { ExecResult } from '../../util/exec.js';
import type { RuntimeHealth, RuntimeProvider, RuntimeSiteStatus, RuntimeStatusEvent } from '../types.js';
import { DdevCli } from './cli.js';
import type { DdevRuntimeOptions } from './cli.js';
import { configuredStatus, containerName, parseReachableUrls, projectServes, psByName, readDdevConfig, ROUTER_CONTAINER } from './containers.js';
import { checkHealth, ddevEnv, ensureDocker, isDockerRunning, parseRouterPorts } from './health.js';
import { parseDescribe, parseList, readPerformanceMode, toSiteStatus } from './parse.js';
import { projectName } from './paths.js';
import { readProjectMeta, writeProjectFiles } from './project.js';
import { DdevLocalTarget } from './target.js';
import { WebExec } from './web-exec.js';

/** True when `<approot>/.ddev/navette.json` exists (the marker Navette writes). */
export async function isNavetteProject(approot: string): Promise<boolean> {
  try {
    await stat(path.join(approot, '.ddev', 'navette.json'));
    return true;
  } catch {
    return false;
  }
}

/**
 * - `set-up`: Navette's DDEV project exists (`.ddev/navette.json`) and, for a Local-imported site,
 *   Local's database was imported and rewritten (`adoptedAt` in navette.json).
 * - `foreign-ddev`: a `.ddev/config.yaml` that Navette did not write (adopt backs it up).
 * - `not-set-up`: anything else, including a Local-imported site whose adopt never finished.
 */
export type SiteSetupState = 'set-up' | 'not-set-up' | 'foreign-ddev';

/** Whether a site is set up to run in DDEV. Filesystem only: no DDEV or Docker call. */
export async function siteSetupState(site: Site): Promise<SiteSetupState> {
  if (await isNavetteProject(site.root)) {
    if (!site.importedFrom?.localDomain) return 'set-up';
    const adoptedAt = (await readProjectMeta(site.root))?.adoptedAt;
    return typeof adoptedAt === 'string' && !Number.isNaN(Date.parse(adoptedAt)) ? 'set-up' : 'not-set-up';
  }
  try {
    await stat(path.join(site.root, '.ddev', 'config.yaml'));
    return 'foreign-ddev';
  } catch {
    return 'not-set-up';
  }
}

/** `project_tld:` from `~/.ddev/global_config.yaml` (DDEV default: ddev.site). */
export function parseProjectTld(globalConfigYaml: string): string {
  return /^project_tld:\s*["']?([A-Za-z0-9.-]+)["']?\s*(?:#.*)?$/m.exec(globalConfigYaml)?.[1] ?? 'ddev.site';
}

/** The https URL DDEV serves a project at: `https://<name>.<tld>`, plus `:<port>` unless 443. */
export function ddevSiteUrl(slug: string, httpsPort = 443, tld = 'ddev.site'): string {
  return `https://${projectName(slug)}.${tld}${httpsPort === 443 ? '' : `:${httpsPort}`}`;
}

const START_TIMEOUT_MS = 20 * 60_000; // first start pulls ~4 GB of images

/** A `ddev start`/`restart` failed and `docker info` says Docker is down. */
const DOCKER_NOT_RUNNING = 'DOCKER_NOT_RUNNING';

export class DdevRuntime implements RuntimeProvider {
  readonly id = 'ddev' as const;
  readonly cli: DdevCli;
  /** Read-only WP-CLI through `docker exec` (DdevLocalTarget's `readOnly` calls). */
  readonly web: WebExec;
  private readonly home: string;
  private readonly listeners = new Set<(event: RuntimeStatusEvent) => void>();
  /** Per site id: bumped by every start/stop/restart, so a background status older than the last one is dropped. */
  private readonly generations = new Map<string, number>();
  /** Site roots whose DDEV files ensureProject rewrote since their last start: a running one must restart to use them. */
  private readonly configChanged = new Set<string>();

  constructor(private readonly opts: DdevRuntimeOptions = {}) {
    this.cli = new DdevCli(opts.binaries, opts.exec);
    this.web = new WebExec(this.cli);
    this.home = opts.home ?? homedir();
  }

  onStatus(listener: (event: RuntimeStatusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(siteId: string, status: RuntimeSiteStatus): void {
    for (const l of [...this.listeners]) {
      try {
        l({ siteId, status });
      } catch {
        // a listener's failure is its own
      }
    }
  }

  private nextGeneration(site: Site): number {
    const gen = (this.generations.get(site.id) ?? 0) + 1;
    this.generations.set(site.id, gen);
    return gen;
  }

  /**
   * After the call that started the site has returned: `ddev describe` for the details that change
   * per start (db host port, Mailpit URL), pushed to onStatus listeners unless a later
   * start/stop/restart of the site superseded it. Nothing runs without listeners (the CLI).
   */
  private refreshInBackground(site: Site, gen: number): void {
    if (this.listeners.size === 0) return;
    setImmediate(() => {
      if (this.generations.get(site.id) !== gen) return;
      void this.status(site).then(
        (status) => {
          if (this.generations.get(site.id) === gen) this.emit(site.id, status);
        },
        () => undefined,
      );
    });
  }

  private async globalDdev(): Promise<{ https: number; tld: string }> {
    const text = await readFile(path.join(this.home, '.ddev', 'global_config.yaml'), 'utf8').catch(() => '');
    return { https: parseRouterPorts(text).https, tld: parseProjectTld(text) };
  }

  /** The status DDEV would describe, from the config files (+ what `ddev start` printed): no DDEV call. */
  private async configuredStatus(site: Site, state: 'running' | 'stopped', printed?: string[]): Promise<RuntimeSiteStatus> {
    const [config, global, perf] = await Promise.all([readDdevConfig(site.root), this.globalDdev(), this.performanceMode(site.root)]);
    return configuredStatus({
      project: projectName(site.slug),
      approot: site.root,
      state,
      localUrl: site.localUrl,
      ...(perf ? { performanceMode: perf } : {}),
      config,
      global,
      ...(printed ? { printed } : {}),
    });
  }

  /**
   * Cheap check (`docker ps`, ≈0.04 s against ≈0.5 s for `ddev list`/`describe`): the site's web and
   * db containers (verified by label and approot) and the router run and are healthy. False when
   * Docker does not answer: `ddev start` then explains.
   */
  async isServing(site: Site): Promise<boolean> {
    const project = projectName(site.slug);
    try {
      const rows = await psByName(this.cli.run, (await this.cli.bins()).docker, [
        containerName(project, 'web'),
        containerName(project, 'db'),
        ROUTER_CONTAINER,
      ]);
      return await projectServes(rows, project, site.root);
    } catch {
      return false;
    }
  }

  /** `docker info` fails (only asked after a DDEV command failed). */
  private async dockerDown(): Promise<boolean> {
    return !(await isDockerRunning(await this.cli.bins(), this.cli.run));
  }

  /**
   * `ddev start`/`restart`, no Docker check up front. When it fails and `docker info` says Docker is
   * down, Docker Desktop is started (as before) and the command runs once more; if Docker can't be
   * started the error says so.
   */
  private async ddevUp(args: string[], site: Site, ctx: JobContext): Promise<ExecResult> {
    const run = (): Promise<ExecResult> => this.cli.ddev(args, { cwd: site.root, log: ctx, signal: ctx.signal, timeoutMs: START_TIMEOUT_MS });
    try {
      return await run();
    } catch (err) {
      if (ctx.signal.aborted || !(await this.dockerDown())) throw err;
      try {
        await this.ensureDocker(ctx);
      } catch (dockerErr) {
        const why = dockerErr instanceof Error ? dockerErr.message : String(dockerErr);
        throw new NavetteError(DOCKER_NOT_RUNNING, `Docker isn't running, and Docker Desktop could not be started: ${why}`, { cause: err });
      }
      return run();
    }
  }

  async health(_ctx?: JobContext): Promise<RuntimeHealth> {
    return checkHealth(await this.cli.bins(), this.home, this.cli.run);
  }

  /**
   * The URL DDEV will serve this site at, computed read-only from `~/.ddev/global_config.yaml`
   * (router https port, project TLD): no DDEV/Docker call, works before the project exists.
   */
  async expectedUrl(site: Site): Promise<string> {
    const text = await readFile(path.join(this.home, '.ddev', 'global_config.yaml'), 'utf8').catch(() => '');
    return ddevSiteUrl(site.slug, parseRouterPorts(text).https, parseProjectTld(text));
  }

  /** Start Docker Desktop if it is not running and wait until it answers. */
  async ensureDocker(ctx: JobContext): Promise<void> {
    await ensureDocker(await this.cli.bins(), ctx, { run: this.cli.run });
  }

  /** Refuse to reuse a DDEV project name that already belongs to another folder. */
  private async assertNoNameCollision(site: Site): Promise<void> {
    const name = projectName(site.slug);
    let projects;
    try {
      const r = await this.cli.ddev(['list', '-j'], { cwd: this.home, timeoutMs: 60_000, logCommand: false });
      projects = parseList(r.stdout);
    } catch {
      return; // DDEV/Docker unavailable: the check will happen at start time
    }
    const real = async (p: string): Promise<string> => realpath(p).catch(() => path.resolve(p));
    const mine = await real(site.root);
    for (const p of projects) {
      if (p.name === name && (await real(p.approot)) !== mine) {
        throw new NavetteError(
          'RUNTIME_PROJECT_NAME_COLLISION',
          `A DDEV project named "${name}" already exists at ${p.approot}; refusing to reuse the name for ${site.root}. Remove or rename that project first.`,
        );
      }
    }
  }

  async ensureProject(site: Site, ctx: JobContext): Promise<void> {
    await this.assertNoNameCollision(site);
    const res = await writeProjectFiles(site);
    if (res.written.length > 0) this.configChanged.add(path.resolve(site.root));
    for (const f of res.written) ctx.info(`wrote ${path.relative(site.root, f)}`);
    if (res.written.length === 0) ctx.info('DDEV project files already up to date');
    if (res.backedUp) ctx.warn(`existing .ddev/config.yaml was not generated by Navette: saved as ${path.relative(site.root, res.backedUp)}`);
    for (const w of res.meta.warnings) ctx.warn(w);
    ctx.info(`database name: ${res.meta.dbName} (${res.meta.dbNameSource})`);
  }

  /**
   * Running from `ddev start`'s exit code, URL from its output: no `ddev describe` before returning
   * (the db host port etc. follow through onStatus). A site already serving (cheap `docker ps`
   * check) is left alone, unless ensureProject rewrote its config since its last start.
   */
  async start(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus> {
    const gen = this.nextGeneration(site);
    const root = path.resolve(site.root);
    if (!this.configChanged.has(root) && (await this.isServing(site))) {
      ctx.info(`${projectName(site.slug)} is already running`);
      const status = await this.configuredStatus(site, 'running');
      this.refreshInBackground(site, gen);
      return status;
    }
    return this.up(['start', '-y'], site, ctx, gen);
  }

  /** Always a full `ddev restart` (applies config changes); same result as start. */
  async restart(site: Site, ctx: JobContext): Promise<RuntimeSiteStatus> {
    return this.up(['restart'], site, ctx, this.nextGeneration(site));
  }

  private async up(args: string[], site: Site, ctx: JobContext, gen: number): Promise<RuntimeSiteStatus> {
    const r = await this.ddevUp(args, site, ctx);
    this.configChanged.delete(path.resolve(site.root));
    const status = await this.configuredStatus(site, 'running', parseReachableUrls(`${r.stdout}\n${r.stderr}`));
    this.refreshInBackground(site, gen);
    return status;
  }

  /**
   * A full `ddev stop`; stopped from its exit code (and pushed through onStatus). When it fails
   * and Docker is down, the site is not running either: a warning says why, the stop succeeds.
   */
  async stop(site: Site, ctx: JobContext): Promise<void> {
    const gen = this.nextGeneration(site);
    try {
      await this.cli.ddev(['stop'], { cwd: site.root, log: ctx, signal: ctx.signal, timeoutMs: 5 * 60_000 });
    } catch (err) {
      if (ctx.signal.aborted || !(await this.dockerDown())) throw err;
      ctx.warn(`Docker isn't running, so ${projectName(site.slug)} isn't running either: nothing to stop`);
    }
    if (this.listeners.size > 0 && this.generations.get(site.id) === gen) {
      this.emit(site.id, await this.configuredStatus(site, 'stopped'));
    }
  }

  private async performanceMode(root: string): Promise<string | undefined> {
    try {
      return readPerformanceMode(await readFile(path.join(root, '.ddev', 'config.yaml'), 'utf8'));
    } catch {
      return undefined;
    }
  }

  async status(site: Site): Promise<RuntimeSiteStatus> {
    try {
      await stat(path.join(site.root, '.ddev', 'config.yaml'));
    } catch (err) {
      if (isNotFound(err)) return { state: 'missing' };
      throw err;
    }
    // No web or db container at all (what `ddev stop` leaves): stopped, and DDEV would say so too.
    // `docker ps` (≈0.04 s) instead of `ddev describe` (≈0.4 s); paused or other states still ask DDEV.
    const project = projectName(site.slug);
    try {
      const rows = await psByName(this.cli.run, (await this.cli.bins()).docker, [containerName(project, 'web'), containerName(project, 'db')], {
        all: true,
      });
      if (rows.length === 0) return await this.configuredStatus(site, 'stopped');
    } catch {
      // Docker did not answer: describe below decides (and checks Docker)
    }
    const perf = await this.performanceMode(site.root);
    try {
      const r = await this.cli.ddev(['describe', '-j'], { cwd: site.root, timeoutMs: 60_000, logCommand: false, capture: true });
      const info = parseDescribe(r.stdout);
      if (info) return toSiteStatus(info, perf, site.localUrl);
      return { state: 'unknown', raw: { performanceMode: perf } };
    } catch {
      // describe fails when Docker is down or the project is unknown to DDEV: both mean "not running".
      const docker = await isDockerRunning(await this.cli.bins(), this.cli.run);
      return { state: 'stopped', raw: { dockerRunning: docker, performanceMode: perf } };
    }
  }

  async statusAll(): Promise<Map<string, RuntimeSiteStatus>> {
    const out = new Map<string, RuntimeSiteStatus>();
    const r = await this.cli.ddev(['list', '-j'], { cwd: this.home, timeoutMs: 60_000, logCommand: false });
    const sites = this.opts.listSites ? await this.opts.listSites() : [];
    const byProject = new Map(sites.map((s) => [projectName(s.slug), s] as const));
    for (const info of parseList(r.stdout)) {
      // Navette-owned = same name AND folder as a registry site, or a `.ddev/navette.json` marker.
      let site = byProject.get(info.name);
      if (site && path.resolve(site.root) !== path.resolve(info.approot)) site = undefined;
      if (!site && !(await isNavetteProject(info.approot))) continue;
      const key = site?.id ?? info.name;
      out.set(key, toSiteStatus(info, site ? await this.performanceMode(site.root) : undefined, site?.localUrl));
    }
    // Sites that DDEV does not list (never started, or removed) are simply absent from the map.
    return out;
  }

  /**
   * Remove containers and volumes; site files stay. By default DDEV snapshots the database first
   * (kept in `<root>/.ddev/db_snapshots/`); pass `keepDatabase: false` to skip the snapshot.
   */
  async remove(site: Site, ctx: JobContext, opts: { keepDatabase?: boolean } = {}): Promise<void> {
    const st = await this.status(site);
    if (st.state === 'missing') {
      ctx.info('no DDEV project for this site; nothing to remove');
      return;
    }
    const args = opts.keepDatabase === false ? ['delete', '--omit-snapshot', '--yes'] : ['delete', '--yes'];
    await this.cli.ddev(args, { cwd: site.root, log: ctx, signal: ctx.signal, timeoutMs: 10 * 60_000 });
  }

  localTarget(site: Site): DdevLocalTarget {
    return new DdevLocalTarget(site, this.cli, this.web);
  }

  /** `ddev logs` for a service as a stream (the process is killed when `signal` aborts or the stream is destroyed). */
  logs(site: Site, service: 'web' | 'db', opts: { follow?: boolean; signal?: AbortSignal } = {}): Readable {
    const out = new PassThrough();
    void this.cli.bins().then(
      ({ ddev }) => {
        const child = spawn(ddev, ['logs', '-s', service, ...(opts.follow ? ['-f'] : [])], {
          cwd: site.root,
          env: { ...process.env, ...ddevEnv() },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.pipe(out, { end: false });
        child.stderr.pipe(out, { end: false });
        child.once('close', () => out.end());
        child.once('error', (err) => out.destroy(err));
        out.once('close', () => child.kill('SIGTERM'));
        opts.signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
      },
      (err: unknown) => out.destroy(err instanceof Error ? err : new NavetteError('RUNTIME_LOGS', String(err))),
    );
    return out;
  }
}
