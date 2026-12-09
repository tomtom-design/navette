/*
 * T79: start/stop without `ddev describe` in the job, the cheap "already running" check, `docker info`
 * only after a failure, background status events, and read-only WP-CLI through `docker exec`.
 * Everything runs against a scripted DDEV/Docker (no process is spawned).
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configuredStatus,
  DdevRuntime,
  ExecError,
  isUpAndHealthy,
  mergeDdevConfigs,
  parsePs,
  parseReachableUrls,
  SiteSchema,
  writeProjectFiles,
} from '../src/index.js';
import type { ExecFn, ExecOptions, ExecResult, RuntimeStatusEvent, Site } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';
import { psRows, reachedAt } from './helpers/ddev-docker.js';

let base: string;
let home: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-t79-'));
  home = path.join(base, 'home');
  await mkdir(path.join(home, '.ddev'), { recursive: true });
  await writeFile(path.join(home, '.ddev', 'global_config.yaml'), 'project_tld: ddev.site\nrouter_http_port: "8080"\nrouter_https_port: "8443"\n');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function makeSite(opts: { slug?: string; localUrl?: string } = {}): Promise<Site> {
  const slug = opts.slug ?? 'acme';
  const root = path.join(base, 'sites', slug);
  const docroot = path.join(root, 'app', 'public');
  await mkdir(docroot, { recursive: true });
  const site = SiteSchema.parse({
    id: `id-${slug}`,
    slug,
    name: slug,
    root,
    docroot,
    localUrl: opts.localUrl ?? `https://${slug}.ddev.site:8443`,
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [],
  });
  await writeProjectFiles(site);
  return site;
}

type Containers = 'running' | 'starting' | 'paused' | 'none';

interface World {
  calls: Array<{ cmd: string; args: string[] }>;
  docker: 'up' | 'down';
  containers: Containers;
  /** approot label of the containers (another folder = a name collision). */
  approot?: string;
  router: boolean;
  dbPort: number;
  /** `docker exec` of the command (not the PATH lookup) exits with this code. */
  dockerExecExit?: number;
  /** `ddev start` exits non-zero (Docker up). */
  startFails?: boolean;
  /** `open -a Docker` brings Docker up. */
  dockerStarts: boolean;
}

const envelope = (raw: unknown): string => JSON.stringify({ level: 'info', msg: '', raw });

function scripted(site: Site, init: Partial<World> = {}): { world: World; run: ExecFn } {
  const world: World = { calls: [], docker: 'up', containers: 'none', router: true, dbPort: 32001, dockerStarts: true, ...init };
  const result = (stdout = '', exitCode = 0): ExecResult => ({ command: 'x', exitCode, signal: null, stdout, stderr: '', durationMs: 1 });
  const fail = (code: number, stderr: string): Promise<ExecResult> =>
    Promise.reject(new ExecError('EXEC_NONZERO', `exited with code ${code}: ${stderr}`, { ...result('', code), stderr }));
  const run: ExecFn = (cmd, args = [], _opts: ExecOptions = {}) => {
    world.calls.push({ cmd, args: [...args] });
    const a = args.join(' ');
    if (cmd === 'open') {
      if (world.dockerStarts) world.docker = 'up';
      return Promise.resolve(result());
    }
    if (cmd === '/bin/docker') {
      if (world.docker === 'down') return fail(1, 'Cannot connect to the Docker daemon');
      if (args[0] === 'info') return Promise.resolve(result('29.0.0'));
      if (args[0] === 'ps') {
        if (world.containers === 'none') return Promise.resolve(result(''));
        const state = world.containers === 'paused' ? 'paused' : world.containers === 'starting' ? 'starting' : 'running';
        const rows = parsePs(psRows({ project: site.slug, approot: world.approot ?? site.root, state, router: world.router }));
        // `--all` lists paused ones too; without it docker's status=running filter is not used: callers check State
        return Promise.resolve(result(rows.map((r) => [r.id, r.name, r.siteName, r.service, r.approot, r.state, r.status].join('\t')).join('\n')));
      }
      if (args[0] === 'exec') {
        if (world.containers !== 'running') return fail(125, 'Error response from daemon: container is not running');
        if (a.includes('echo $PATH')) return Promise.resolve(result('/home/me/.local/bin:/var/www/html/vendor/bin:/usr/local/bin:/usr/bin:/bin\n'));
        if (world.dockerExecExit !== undefined) return fail(world.dockerExecExit, 'docker exec failed');
        if (a.includes('option get home')) return Promise.resolve(result(`${site.localUrl}\n`));
        return Promise.resolve(result('ok\n'));
      }
      return Promise.reject(new Error(`unexpected docker ${a}`));
    }
    if (cmd !== '/bin/ddev') return Promise.reject(new Error(`unexpected ${cmd} ${a}`));
    if (world.docker === 'down' && ['start -y', 'restart', 'stop', 'describe -j'].includes(a)) return fail(1, 'Docker error: failed to connect to the docker API');
    if (a === 'start -y' || a === 'restart') {
      if (world.startFails) return fail(1, 'web container failed to become healthy');
      world.containers = 'running';
      return Promise.resolve(result(reachedAt(`https://${site.slug}.ddev.site:8443`)));
    }
    if (a === 'stop') {
      world.containers = 'none';
      return Promise.resolve(result(`Project ${site.slug} has been stopped.`));
    }
    if (a === 'describe -j') {
      const running = world.containers === 'running';
      return Promise.resolve(
        result(
          envelope({
            name: site.slug,
            approot: site.root,
            status: running ? 'running' : world.containers === 'paused' ? 'paused' : 'stopped',
            httpsurl: `https://${site.slug}.ddev.site:8443`,
            hostnames: [`${site.slug}.ddev.site`],
            router_https_port: '8443',
            mailpit_https_url: `https://${site.slug}.ddev.site:8026`,
            php_version: '8.2',
            database_type: 'mysql',
            database_version: '8.0',
            ...(running ? { dbinfo: { published_port: world.dbPort } } : {}),
          }),
        ),
      );
    }
    if (args[0] === 'exec') {
      if (a.includes('option get home')) return Promise.resolve(result(`${site.localUrl}\n`));
      return Promise.resolve(result('ok\n'));
    }
    return Promise.resolve(result());
  };
  return { world, run };
}

const runtimeWith = (run: ExecFn): DdevRuntime =>
  new DdevRuntime({ binaries: { ddev: '/bin/ddev', mkcert: '/bin/mkcert', docker: '/bin/docker' }, exec: run, home });

const cmds = (w: World): string[] => w.calls.map((c) => `${c.cmd.replace(/^\/bin\//, '')} ${c.args[0] ?? ''}`.trim());

/** Resolve once the runtime has pushed `n` events (background refresh runs on setImmediate). */
async function events(rt: DdevRuntime, n: number, run: () => Promise<unknown>): Promise<RuntimeStatusEvent[]> {
  const seen: RuntimeStatusEvent[] = [];
  const off = rt.onStatus((e) => seen.push(e));
  await run();
  for (let i = 0; i < 50 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  off();
  return seen;
}

describe('start / restart / stop (criteria 1-3)', () => {
  it('cold start: `docker ps` then `ddev start`; running + URL from its output; no docker info, no describe in the call', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site);
    const st = await runtimeWith(run).start(site, testCtx());
    expect(st).toMatchObject({ state: 'running', url: 'https://acme.ddev.site:8443', phpVersion: '8.2', database: { type: 'mysql', version: '8.0' } });
    expect(st.dbHostPort).toBeUndefined();
    expect(cmds(world)).toEqual(['docker ps', 'ddev start']);
  });

  it('the details follow as one onStatus event after the call (db host port, Mailpit); none without listeners', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { dbPort: 32777 });
    const rt = runtimeWith(run);
    const seen = await events(rt, 1, () => rt.start(site, testCtx()));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ siteId: site.id, status: { state: 'running', dbHostPort: 32777, mailpitUrl: 'https://acme.ddev.site:8026' } });
    expect(cmds(world)).toEqual(['docker ps', 'ddev start', 'docker ps', 'ddev describe']);

    // no listener (the CLI): nothing runs after the call
    world.calls.length = 0;
    world.containers = 'none';
    await rt.start(site, testCtx());
    await new Promise((r) => setTimeout(r, 30));
    expect(cmds(world)).toEqual(['docker ps', 'ddev start']);
  });

  it('a later stop drops the pending refresh of an earlier start (no stale "running" event)', async () => {
    const site = await makeSite();
    const { run } = scripted(site);
    const rt = runtimeWith(run);
    const seen = await events(rt, 1, async () => {
      await rt.start(site, testCtx());
      await rt.stop(site, testCtx()); // the start's refresh has not run yet
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(seen.map((e) => e.status.state)).toEqual(['stopped']);
  });

  it('already running (web + db healthy, labels match, router up): returns at once, no ddev call; restart still restarts', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running' });
    const rt = runtimeWith(run);
    const ctx = testCtx();
    const st = await rt.start(site, ctx);
    expect(st).toMatchObject({ state: 'running', url: 'https://acme.ddev.site:8443' });
    expect(cmds(world)).toEqual(['docker ps']);
    expect(ctx.lines).toContain('info: acme is already running');

    world.calls.length = 0;
    expect((await rt.restart(site, testCtx())).state).toBe('running');
    expect(cmds(world)).toEqual(['ddev restart']);
  });

  it.each([
    ['paused containers', { containers: 'paused' as const }],
    ['containers still starting (health: starting)', { containers: 'starting' as const }],
    ['containers of another folder with the same name', { containers: 'running' as const, approot: '/elsewhere/acme' }],
    ['no router', { containers: 'running' as const, router: false }],
  ])('not fooled by %s: runs `ddev start`', async (_label, init) => {
    const site = await makeSite();
    const { world, run } = scripted(site, init);
    await runtimeWith(run).start(site, testCtx());
    expect(cmds(world)).toEqual(['docker ps', 'ddev start']);
  });

  it('a running site whose config ensureProject just rewrote is started for real (applies it)', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running' });
    const rt = runtimeWith(run);
    await rm(path.join(site.root, '.ddev', 'config.yaml'));
    await rt.ensureProject(site, testCtx());
    await rt.start(site, testCtx());
    expect(cmds(world).filter((c) => c.startsWith('ddev') && c !== 'ddev list')).toEqual(['ddev start']);
    world.calls.length = 0;
    await rt.start(site, testCtx()); // started since: back to the cheap check
    expect(cmds(world)).toEqual(['docker ps']);
  });

  it('Docker down: `ddev start` fails, then (only then) docker info, Docker Desktop is started and the start retried', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { docker: 'down' });
    const st = await runtimeWith(run).start(site, testCtx());
    expect(st.state).toBe('running');
    expect(cmds(world)).toEqual(['docker ps', 'ddev start', 'docker info', 'docker info', 'open -a', 'docker info', 'ddev start']);
  }, 10_000);

  it('Docker down and Docker Desktop cannot start: DOCKER_NOT_RUNNING says so', async () => {
    const site = await makeSite();
    const { run } = scripted(site, { docker: 'down', dockerStarts: false });
    const failingOpen: ExecFn = (cmd, args, opts) =>
      cmd === 'open' ? Promise.reject(new Error('Unable to find application named Docker')) : run(cmd, args, opts);
    await expect(runtimeWith(failingOpen).start(site, testCtx())).rejects.toMatchObject({
      code: 'DOCKER_NOT_RUNNING',
      message: expect.stringContaining("Docker isn't running"),
    });
  });

  it('a start that fails with Docker up keeps its own error (one docker info, no retry)', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { startFails: true });
    await expect(runtimeWith(run).start(site, testCtx())).rejects.toMatchObject({ code: 'EXEC_NONZERO' });
    expect(cmds(world)).toEqual(['docker ps', 'ddev start', 'docker info']);
  });

  it('stop: a full `ddev stop`, stopped from its exit code (event); status() then answers from `docker ps` alone', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running' });
    const rt = runtimeWith(run);
    const seen = await events(rt, 1, () => rt.stop(site, testCtx()));
    expect(seen.map((e) => e.status.state)).toEqual(['stopped']);
    expect(cmds(world)).toEqual(['ddev stop']);
    world.calls.length = 0;
    expect(await rt.status(site)).toMatchObject({ state: 'stopped', url: 'https://acme.ddev.site:8443', phpVersion: '8.2' });
    expect(cmds(world)).toEqual(['docker ps']);
  });

  it('stop with Docker down: succeeds with a warning saying why; status() is stopped', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { docker: 'down' });
    const rt = runtimeWith(run);
    const ctx = testCtx();
    await rt.stop(site, ctx);
    expect(ctx.lines.join('\n')).toContain("Docker isn't running, so acme isn't running either");
    expect(cmds(world)).toEqual(['ddev stop', 'docker info']);
    expect((await rt.status(site)).state).toBe('stopped');
  });

  it('paused containers: status() still asks DDEV', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'paused' });
    expect((await runtimeWith(run).status(site)).state).toBe('paused');
    expect(cmds(world)).toEqual(['docker ps', 'ddev describe']);
  });
});

describe('read-only WP-CLI through docker exec (criterion 5)', () => {
  const execs = (w: World) => w.calls.filter((c) => c.args[0] === 'exec');

  it('readOnly: verified web container, ddev exec’s PATH (looked up once per container), docroot as working dir', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running' });
    const target = runtimeWith(run).localTarget(site);
    expect(await target.homeUrl(testCtx())).toBe(site.localUrl);
    const r = await target.wp(['option', 'get', 'stylesheet'], testCtx(), { readOnly: true });
    expect(r.stdout).toBe('ok\n');
    const docker = execs(world);
    expect(docker.map((c) => c.cmd)).toEqual(['/bin/docker', '/bin/docker', '/bin/docker']);
    expect(docker[0]!.args).toEqual(['exec', 'c0ffee000001', 'bash', '-c', 'set -eu && ( echo $PATH )']);
    expect(docker[1]!.args.slice(0, 5)).toEqual(['exec', '-w', '/var/www/html/app/public', '-e', 'PATH=/home/me/.local/bin:/var/www/html/vendor/bin:/usr/local/bin:/usr/bin:/bin']);
    expect(docker[1]!.args.slice(docker[1]!.args.indexOf('c0ffee000001') + 1)).toEqual(['wp', 'option', 'get', 'home', '--skip-plugins', '--skip-themes']);
    expect(docker[2]!.args.slice(docker[2]!.args.indexOf('c0ffee000001') + 1)).toEqual(['wp', 'option', 'get', 'stylesheet']);
    expect(world.calls.some((c) => c.cmd === '/bin/ddev')).toBe(false);
  });

  it('never without the opt-in: plain wp() and writes (search-replace) keep ddev exec', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running' });
    const target = runtimeWith(run).localTarget(site);
    await target.wp(['option', 'get', 'home'], testCtx());
    await target.searchReplace([{ from: 'https://a.test', to: 'https://b.test' }], testCtx());
    expect(world.calls.filter((c) => c.cmd === '/bin/docker')).toEqual([]);
    expect(world.calls.every((c) => c.cmd === '/bin/ddev' && c.args[0] === 'exec' && c.args[1] === '--raw')).toBe(true);
  });

  it.each([
    ['no web container (stopped project)', { containers: 'none' as const }, ['docker ps', 'ddev exec']],
    ['a container of another folder', { containers: 'running' as const, approot: '/elsewhere/acme' }, ['docker ps', 'ddev exec']],
    ['Docker refuses the exec (125)', { containers: 'running' as const, dockerExecExit: 125 }, ['docker ps', 'docker exec', 'docker exec', 'ddev exec']],
    ['wp not found in the container (127)', { containers: 'running' as const, dockerExecExit: 127 }, ['docker ps', 'docker exec', 'docker exec', 'ddev exec']],
  ])('falls back to ddev exec: %s', async (_label, init, expected) => {
    const site = await makeSite();
    const { world, run } = scripted(site, init);
    expect(await runtimeWith(run).localTarget(site).homeUrl(testCtx())).toBe(site.localUrl);
    expect(cmds(world)).toEqual(expected);
  });

  it('a command that ran and failed in the container fails as is (no second run through ddev exec)', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running', dockerExecExit: 1 });
    await expect(runtimeWith(run).localTarget(site).wp(['option', 'get', 'nope'], testCtx(), { readOnly: true })).rejects.toMatchObject({ code: 'EXEC_NONZERO' });
    expect(world.calls.some((c) => c.cmd === '/bin/ddev')).toBe(false);
  });

  it('a project with pre-exec hooks or host web_environment names keeps ddev exec', async () => {
    const site = await makeSite();
    const { world, run } = scripted(site, { containers: 'running' });
    const target = runtimeWith(run).localTarget(site);
    await writeFile(path.join(site.root, '.ddev', 'config.hooks.yaml'), 'hooks:\n  pre-exec:\n    - exec: echo hi\n');
    await target.homeUrl(testCtx());
    await rm(path.join(site.root, '.ddev', 'config.hooks.yaml'));
    await writeFile(path.join(site.root, '.ddev', 'config.local.yaml'), 'web_environment:\n  - FROM_HOST\n  - FIXED=1\n');
    await target.homeUrl(testCtx());
    expect(cmds(world)).toEqual(['ddev exec', 'ddev exec']);
  });
});

describe('parsing helpers', () => {
  it('parseReachableUrls reads the last "can be reached at" line', () => {
    const out = 'Starting acme...\nSuccessfully started acme\nYour project can be reached at https://acme.ddev.site:8443 https://127.0.0.1:32770\n';
    expect(parseReachableUrls(out)).toEqual(['https://acme.ddev.site:8443', 'https://127.0.0.1:32770']);
    expect(parseReachableUrls('nothing here')).toEqual([]);
  });

  it('configuredStatus: localUrl when DDEV serves its hostname (alias or fqdn), else the primary URL', () => {
    const base = { project: 'acme', approot: '/s/acme', state: 'running' as const, global: { https: 8443, tld: 'ddev.site' } };
    const config = mergeDdevConfigs([{ additional_hostnames: ['acme-alt'], php_version: '8.3', database: { type: 'mariadb', version: '11.4' } }, { additional_fqdns: ['acme.test'] }]);
    expect(configuredStatus({ ...base, config, localUrl: 'https://acme-alt.ddev.site:8443', printed: ['https://acme.ddev.site:8443'] })).toMatchObject({
      state: 'running',
      url: 'https://acme-alt.ddev.site:8443',
      urls: ['https://acme-alt.ddev.site:8443', 'https://acme.ddev.site:8443'],
      phpVersion: '8.3',
      database: { type: 'mariadb', version: '11.4' },
    });
    expect(configuredStatus({ ...base, config, localUrl: 'https://acme.test:8443' }).url).toBe('https://acme.test:8443');
    expect(configuredStatus({ ...base, config, localUrl: 'https://other.test:8443' }).url).toBe('https://acme.ddev.site:8443');
    // the router port DDEV printed wins over the global config
    expect(configuredStatus({ ...base, config: undefined, localUrl: 'https://acme.ddev.site', printed: ['https://acme.ddev.site'] }).url).toBe('https://acme.ddev.site');
  });

  it('isUpAndHealthy: running and healthy (or no health check); never paused, starting or unhealthy', () => {
    const row = (state: string, status: string) => ({ id: 'x', name: 'n', siteName: 's', service: 'web', approot: '/a', state, status });
    expect(isUpAndHealthy(row('running', 'Up 3 minutes (healthy)'))).toBe(true);
    expect(isUpAndHealthy(row('running', 'Up 3 minutes'))).toBe(true);
    expect(isUpAndHealthy(row('running', 'Up 3 seconds (health: starting)'))).toBe(false);
    expect(isUpAndHealthy(row('running', 'Up 3 minutes (unhealthy)'))).toBe(false);
    expect(isUpAndHealthy(row('paused', 'Up 3 minutes (Paused)'))).toBe(false);
    expect(isUpAndHealthy(row('exited', 'Exited (0) 1 minute ago'))).toBe(false);
    expect(isUpAndHealthy(undefined)).toBe(false);
  });
});
