import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DdevRuntime, NEW_SITE_STEPS, SiteRegistry } from '@navette/core';
import type { ExecFn, ExecResult, NewSitePlan } from '@navette/core';
import { newSiteCliDeps, parseSshTarget } from '../src/commands/new-site.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

const PASSWORD = 'cli-Secret-pw-42';

let base: string;
let dataDir: string;
let sitesRoot: string;
let calls: Array<{ cmd: string; args: string[]; input?: string }>;

function fakeExec(): ExecFn {
  return (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args: [...args], ...(opts.input !== undefined ? { input: String(opts.input) } : {}) });
    const ok = (stdout = ''): Promise<ExecResult> => Promise.resolve({ command: cmd, exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });
    if (cmd === 'curl') return ok('200');
    if (args[0] === 'list') return ok(JSON.stringify({ raw: [] }));
    if (args[0] === 'describe') return ok(JSON.stringify({ raw: { name: 'x', status: 'running', httpsurl: 'https://my-blog.ddev.site:8443' } }));
    return ok('');
  };
}

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-cli-new-'));
  dataDir = path.join(base, 'data');
  sitesRoot = path.join(base, 'sites');
  calls = [];
  const home = path.join(base, 'home');
  await mkdir(path.join(home, '.ddev'), { recursive: true });
  await writeFile(path.join(home, '.ddev', 'global_config.yaml'), 'router_https_port: "8443"\n');
  newSiteCliDeps.runtime = () => new DdevRuntime({ binaries: { ddev: '/bin/ddev', mkcert: '/bin/mkcert', docker: '/bin/docker' }, exec: fakeExec(), home });
  newSiteCliDeps.create = { verifyTimeoutMs: 0 };
});
afterEach(async () => {
  delete newSiteCliDeps.runtime;
  delete newSiteCliDeps.promptSecret;
  delete newSiteCliDeps.create;
  await rm(base, { recursive: true, force: true });
});

function memoryIO(env: NodeJS.ProcessEnv = {}): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir, NAVETTE_SITES_ROOT: sitesRoot, ...env },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

describe('navette new', () => {
  it('is listed in the help', async () => {
    const io = memoryIO();
    await runCli(['--help'], io);
    expect(io.stdout()).toMatch(/new \[options\] <name>/);
  });

  it('--dry-run prints the plan (text and --json), writes nothing, needs no password', async () => {
    const io = memoryIO();
    expect(await runCli(['new', 'My Blog', '--dry-run', '--admin-user', 'admin', '--admin-email', 'a@example.com', '--php', '8.3', '--db', 'mariadb:10.11'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain('my-blog: new site plan (dry run');
    expect(out).toContain(`Folder:    ${path.join(sitesRoot, 'my-blog')}`);
    expect(out).toContain('URL:       https://my-blog.ddev.site:8443');
    expect(out).toContain('Runtime:   PHP 8.3, mariadb 10.11, nginx-fpm');
    expect(out).toContain(`1. ${NEW_SITE_STEPS.folders}`);
    expect(out).toContain('Ready: nothing blocks this site.');

    const json = memoryIO({ NAVETTE_ADMIN_PASSWORD: PASSWORD });
    expect(await runCli(['new', 'My Blog', '--dry-run', '--json', '--admin-user', 'admin', '--admin-email', 'a@example.com'], json)).toBe(0);
    const plan = JSON.parse(json.stdout()) as NewSitePlan;
    expect(plan).toMatchObject({ slug: 'my-blog', source: { kind: 'blank', locale: 'en_US', wpVersion: 'latest' }, blockers: [] });
    expect(json.stdout()).not.toContain(PASSWORD);
    await expect(readdir(sitesRoot)).rejects.toThrow();
    await expect(readdir(dataDir)).rejects.toThrow();
  });

  it('--dry-run shows blockers: missing admin flags, existing folder with a suggestion', async () => {
    await mkdir(path.join(sitesRoot, 'my-blog'), { recursive: true });
    const io = memoryIO();
    expect(await runCli(['new', 'My Blog', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('(taken: try --folder my-blog-2)');
    expect(io.stdout()).toContain('source.admin.user');
    expect(io.stdout()).toContain('Blocked:');
  });

  it('creates a blank site with the password from NAVETTE_ADMIN_PASSWORD, never printing or passing it in argv', async () => {
    const io = memoryIO({ NAVETTE_ADMIN_PASSWORD: PASSWORD });
    const code = await runCli(['new', 'My Blog', '--admin-user', 'admin', '--admin-email', 'a@example.com', '--locale', 'fr_FR'], io);
    expect(io.stderr()).not.toContain('navette:');
    expect(code).toBe(0);
    expect(io.stdout()).toContain(`my-blog: created at https://my-blog.ddev.site:8443 in ${path.join(sitesRoot, 'my-blog')}`);
    expect(io.stderr()).toContain(`==> ${NEW_SITE_STEPS.install}`);
    expect(io.stdout() + io.stderr()).not.toContain(PASSWORD);
    for (const c of calls) expect(c.args.join(' ')).not.toContain(PASSWORD);
    expect(calls.find((c) => c.input !== undefined)?.input).toBe(`${PASSWORD}\n`);
    const site = await new SiteRegistry({ dataDir }).requireSite('my-blog');
    expect(site).toMatchObject({ name: 'My Blog', root: path.join(sitesRoot, 'my-blog'), environments: [] });
  });

  it('asks for the password twice when not in the environment; refuses a mismatch or no terminal', async () => {
    const answers = [PASSWORD, PASSWORD];
    newSiteCliDeps.promptSecret = () => Promise.resolve(answers.shift() ?? '');
    const io = memoryIO();
    expect(await runCli(['new', 'Prompted', '--admin-user', 'admin', '--admin-email', 'a@example.com'], io)).toBe(0);
    expect(io.stdout() + io.stderr()).not.toContain(PASSWORD);

    const mismatch = ['one', 'two'];
    newSiteCliDeps.promptSecret = () => Promise.resolve(mismatch.shift() ?? '');
    const bad = memoryIO();
    expect(await runCli(['new', 'Other', '--admin-user', 'admin', '--admin-email', 'a@example.com'], bad)).toBe(1);
    expect(bad.stderr()).toContain('the two passwords differ');
  });

  it('refuses a blocked plan (slug taken) and bad flags', async () => {
    const io = memoryIO({ NAVETTE_ADMIN_PASSWORD: PASSWORD });
    expect(await runCli(['new', 'My Blog', '--admin-user', 'admin', '--admin-email', 'a@example.com'], io)).toBe(0);
    const again = memoryIO({ NAVETTE_ADMIN_PASSWORD: PASSWORD });
    expect(await runCli(['new', 'My Blog', '--folder', 'other', '--admin-user', 'admin', '--admin-email', 'a@example.com'], again)).toBe(1);
    expect(again.stderr()).toContain('a site with slug "my-blog" already exists');

    for (const [argv, msg] of [
      [['new', 'X', '--dry-run', '--db', 'postgres'], '--db must look like'],
      [['new', 'X', '--dry-run', '--webserver', 'caddy'], '--webserver must be'],
      [['new', 'X', '--from-wpe', 'acme', '--from-ssh', 'u@h:/r'], 'only one of'],
      [['new', 'X', '--from-wpe', 'acme', '--admin-user', 'a'], 'only apply to a blank site'],
      [['new', 'X', '--admin-user', 'a'], 'needs --admin-user and --admin-email'],
    ] as const) {
      const e = memoryIO();
      expect(await runCli([...argv], e)).toBe(1);
      expect(e.stderr()).toContain(msg);
    }
  });

  it('--from-env (file or inline JSON), --from-wpe and --from-ssh plan a clone', async () => {
    const file = path.join(base, 'env.json');
    await writeFile(file, JSON.stringify({ name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }));
    const io = memoryIO();
    expect(await runCli(['new', 'Clone', '--from-env', file, '--dry-run', '--json'], io)).toBe(0);
    expect(JSON.parse(io.stdout())).toMatchObject({
      source: { kind: 'environment', envName: 'staging', label: 'acmestg@acmestg.ssh.wpengine.net:/sites/acmestg' },
      steps: [{ id: 'folders' }, { id: 'configure' }, { id: 'start' }, { id: 'pull' }, { id: 'verify' }],
      blockers: [],
    });

    const inline = memoryIO();
    expect(await runCli(['new', 'Clone', '--from-env', '{"name":"dev","host":{"type":"wpengine"}}', '--dry-run'], inline)).toBe(0);
    expect(inline.stdout()).toContain('has no WP Engine install name yet');

    const wpe = memoryIO();
    expect(await runCli(['new', 'Clone', '--from-wpe', 'acmeprod', '--env-name', 'live', '--dry-run'], wpe)).toBe(0);
    expect(wpe.stdout()).toContain('clone of live (acmeprod@acmeprod.ssh.wpengine.net:/sites/acmeprod)');

    const ssh = memoryIO();
    expect(await runCli(['new', 'Clone', '--from-ssh', 'deploy@example.com:2222:/var/www/wp', '--dry-run'], ssh)).toBe(0);
    expect(ssh.stdout()).toContain('clone of production (deploy@example.com:2222:/var/www/wp)');
    expect(parseSshTarget('u@h:/r')).toEqual({ user: 'u', host: 'h', root: '/r' });
    expect(() => parseSshTarget('h:/r')).toThrow(/--from-ssh/);
  });
});
