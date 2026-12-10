/*
 * `navette templates list|show|add|remove` and `navette new <name> --template <id>` (contract:
 * .teams/shared/CONTRACTS.md#site-templates). DDEV is faked; the template is a local bare repo with a
 * fictional boilerplate and `node -e` commands, so everything stays offline.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DdevRuntime, SiteRegistry, TEMPLATE_STEPS, TemplateStore } from '@navette/core';
import type { ExecFn, ExecResult, SiteTemplateInput } from '@navette/core';
import { isolatedGitEnv, makeStarterRepo, starterTemplate } from '../../core/test/helpers/template-repo.js';
import { newSiteCliDeps } from '../src/commands/new-site.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let base: string;
let dataDir: string;
let sitesRoot: string;
let tmp: string;
let calls: Array<{ cmd: string; args: string[] }>;
/**
 * The in-flight `runCli` promise of a git-clone test, set before it is awaited. If the test itself
 * times out under load, vitest moves on to `afterEach` while the clone/commands child processes
 * applyTemplate spawned are still running; awaiting this here first keeps `rm` below from racing
 * them (ENOTEMPTY) by letting them exit before the temp dirs are removed.
 */
let pending: Promise<unknown> | undefined;

/** Fake ddev: `wp core download` lays out wp-content like a fresh WordPress. */
function fakeExec(): ExecFn {
  return async (cmd, args = []) => {
    calls.push({ cmd, args: [...args] });
    const ok = (stdout = ''): ExecResult => ({ command: cmd, exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });
    if (cmd === 'curl') return ok('200');
    if (args[0] === 'list') return ok(JSON.stringify({ raw: [] }));
    if (args[0] === 'describe') return ok(JSON.stringify({ raw: { name: 'x', status: 'running', httpsurl: 'https://my-blog.ddev.site:8443' } }));
    if (args.includes('core') && args.includes('download')) {
      for (const d of ['themes/twentytwentyfive', 'plugins']) await mkdir(path.join(sitesRoot, 'my-blog', 'app', 'public', 'wp-content', d), { recursive: true });
    }
    return ok('');
  };
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-cli-tpl-')));
  dataDir = path.join(base, 'data');
  sitesRoot = path.join(base, 'sites');
  tmp = path.join(base, 'tmp');
  await mkdir(tmp, { recursive: true });
  calls = [];
  pending = undefined;
  const home = path.join(base, 'home');
  await mkdir(path.join(home, '.ddev'), { recursive: true });
  await writeFile(path.join(home, '.ddev', 'global_config.yaml'), 'router_https_port: "8443"\n');
  newSiteCliDeps.runtime = () => new DdevRuntime({ binaries: { ddev: '/bin/ddev', mkcert: '/bin/mkcert', docker: '/bin/docker' }, exec: fakeExec(), home });
  newSiteCliDeps.create = { verifyTimeoutMs: 0 };
  newSiteCliDeps.template = { processEnv: isolatedGitEnv(), tmpDir: tmp, fallbackDirs: [] };
});
afterEach(async () => {
  delete newSiteCliDeps.runtime;
  delete newSiteCliDeps.create;
  delete newSiteCliDeps.template;
  // Let any still-running clone/command child process exit before touching the temp dirs.
  if (pending) await pending.catch(() => undefined);
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function memoryIO(env: NodeJS.ProcessEnv = {}): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir, NAVETTE_SITES_ROOT: sitesRoot, NAVETTE_ADMIN_PASSWORD: 'cli-tpl-pw-42', ...env },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

async function templateFile(input: Partial<SiteTemplateInput> & Record<string, unknown>, name = 'tpl.json'): Promise<string> {
  const file = path.join(base, name);
  await writeFile(file, JSON.stringify(input));
  return file;
}

const NEW_ARGS = ['new', 'My Blog', '--admin-user', 'admin', '--admin-email', 'a@example.com'];

describe('navette templates', () => {
  it('add (id from the name) / list / show / remove, refusing a duplicate without --replace', async () => {
    let io = memoryIO();
    expect(await runCli(['templates', 'list'], io)).toBe(0);
    expect(io.stdout()).toContain('No site templates');

    const { id: _id, ...noId } = starterTemplate('/repos/starter.git', { name: 'Agency Starter' });
    const file = await templateFile(noId);
    io = memoryIO();
    expect(await runCli(['templates', 'add', file], io)).toBe(0);
    expect(io.stdout()).toBe('template agency-starter (Agency Starter) saved: /repos/starter.git (main), theme wp-content/themes/starter');

    io = memoryIO();
    expect(await runCli(['templates', 'add', file], io)).toBe(1);
    expect(io.stderr()).toContain('a template "agency-starter" already exists: pass --replace');
    expect(await runCli(['templates', 'add', file, '--replace'], memoryIO())).toBe(0);

    io = memoryIO();
    expect(await runCli(['templates', 'list'], io)).toBe(0);
    expect(io.stdout()).toMatch(/^ID\s+NAME\s+REPOSITORY\s+THEME PATH\n/);
    expect(io.stdout()).toContain('agency-starter  Agency Starter  /repos/starter.git (main)  wp-content/themes/starter');

    io = memoryIO();
    expect(await runCli(['templates', 'show', 'agency-starter'], io)).toBe(0);
    expect(JSON.parse(io.stdout())).toMatchObject({ id: 'agency-starter', gitMode: 'fresh', activate: { theme: true, plugins: ['starter-helper'] } });

    io = memoryIO();
    expect(await runCli(['templates', 'list', '--json'], io)).toBe(0);
    expect((JSON.parse(io.stdout()) as unknown[]).length).toBe(1);

    expect(await runCli(['templates', 'remove', 'agency-starter'], memoryIO())).toBe(0);
    io = memoryIO();
    expect(await runCli(['templates', 'remove', 'agency-starter'], io)).toBe(1);
    expect(io.stderr()).toContain('no template "agency-starter"');
    expect(await new TemplateStore(dataDir).list()).toEqual([]);
  });

  it('show prints notes and manualSteps when the template has them', async () => {
    const { id: _id, ...noId } = starterTemplate('/repos/starter.git', {
      name: 'Agency Starter',
      notes: 'Ask the client for brand colors before applying.',
      manualSteps: ['Point DNS at the new host.', 'Turn on the CDN.'],
    });
    const file = await templateFile(noId);
    expect(await runCli(['templates', 'add', file], memoryIO())).toBe(0);

    const io = memoryIO();
    expect(await runCli(['templates', 'show', 'agency-starter'], io)).toBe(0);
    expect(JSON.parse(io.stdout())).toMatchObject({
      notes: 'Ask the client for brand colors before applying.',
      manualSteps: ['Point DNS at the new host.', 'Turn on the CDN.'],
    });
  });

  it('show and list --json mask a token in the repo URL (username or password)', async () => {
    const FAKE_TOKEN = 'ghp_FAKEexampleTOKEN0000';
    const file = await templateFile({ ...starterTemplate(`https://${FAKE_TOKEN}@tpl.example.invalid/org/repo.git`), id: 'with-token', name: 'With Token' });
    expect(await runCli(['templates', 'add', file], memoryIO())).toBe(0);

    let io = memoryIO();
    expect(await runCli(['templates', 'show', 'with-token'], io)).toBe(0);
    expect(io.stdout()).not.toContain(FAKE_TOKEN);
    expect(JSON.parse(io.stdout())).toMatchObject({ id: 'with-token', repo: { url: 'https://***@tpl.example.invalid/org/repo.git' } });

    io = memoryIO();
    expect(await runCli(['templates', 'list', '--json'], io)).toBe(0);
    expect(io.stdout()).not.toContain(FAKE_TOKEN);
    expect((JSON.parse(io.stdout()) as Array<{ repo: { url: string } }>)[0]?.repo.url).toBe('https://***@tpl.example.invalid/org/repo.git');

    io = memoryIO();
    expect(await runCli(['templates', 'list'], io)).toBe(0);
    expect(io.stdout()).not.toContain(FAKE_TOKEN);
    expect(io.stdout()).toContain('https://***@tpl.example.invalid/org/repo.git');
  });

  it('add refuses an invalid template, listing the problem', async () => {
    const io = memoryIO();
    expect(await runCli(['templates', 'add', await templateFile({ ...starterTemplate('/r.git'), themePath: '../escape' })], io)).toBe(1);
    expect(io.stderr()).toContain('themePath: must be a path inside the repository');
    expect(existsSync(path.join(dataDir, 'templates.json'))).toBe(false);
  });
});

describe('navette new --template', () => {
  async function storeTemplate(over: Partial<SiteTemplateInput> = {}): Promise<void> {
    const repo = await makeStarterRepo(path.join(base, 'repos'));
    await new TemplateStore(dataDir).put(starterTemplate(repo.bare, over));
  }

  it('--dry-run never prints a token in the template repo URL (human or --json)', async () => {
    const FAKE_TOKEN = 'ghp_FAKEexampleTOKEN0000';
    await new TemplateStore(dataDir).put(starterTemplate(`https://${FAKE_TOKEN}@tpl.example.invalid/org/repo.git`, { id: 'starter' }));

    let io = memoryIO();
    expect(await runCli([...NEW_ARGS, '--template', 'starter', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).not.toContain(FAKE_TOKEN);
    expect(io.stdout()).toContain('from https://***@tpl.example.invalid/org/repo.git');

    io = memoryIO();
    expect(await runCli([...NEW_ARGS, '--template', 'starter', '--dry-run', '--json'], io)).toBe(0);
    expect(io.stdout()).not.toContain(FAKE_TOKEN);
    expect(JSON.parse(io.stdout())).toMatchObject({ template: { repo: 'https://***@tpl.example.invalid/org/repo.git (main)' } });
  });

  it('--dry-run shows the template steps; nothing cloned or written', async () => {
    await storeTemplate();
    const io = memoryIO();
    expect(await runCli([...NEW_ARGS, '--template', 'starter', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('Template:  Starter (starter) from ');
    expect(io.stdout()).toContain(`Theme:     wp-content/themes/starter -> ${path.join(sitesRoot, 'my-blog', 'app', 'public')}/wp-content/themes/my-blog`);
    expect(io.stdout()).toContain(`8. ${TEMPLATE_STEPS.activate}`);
    expect(existsSync(sitesRoot)).toBe(false);
    expect(await readdir(tmp)).toEqual([]);
  });

  it('creates the site, then applies the template: each step printed, theme in place, activation through ddev', async () => {
    await storeTemplate();
    const io = memoryIO();
    pending = runCli([...NEW_ARGS, '--template', 'starter'], io);
    const code = await pending;
    expect(io.stderr()).not.toContain('navette:');
    expect(code).toBe(0);
    for (const title of Object.values(TEMPLATE_STEPS)) expect(io.stderr()).toContain(`==> ${title}`);
    expect(io.stdout()).toContain('my-blog: created at https://my-blog.ddev.site:8443');
    expect(io.stdout()).toContain('Template Starter (starter): applied');
    expect(io.stdout()).toContain(`ok     ${TEMPLATE_STEPS.commands}: 1 command(s) run`);

    const themeDir = path.join(sitesRoot, 'my-blog', 'app', 'public', 'wp-content', 'themes', 'my-blog');
    expect(await readFile(path.join(themeDir, 'style.css'), 'utf8')).toContain('Theme Name: My Blog');
    expect(await readFile(path.join(themeDir, 'package.json'), 'utf8')).toContain("browser-sync start -p 'https://my-blog.ddev.site:8443'");
    expect(existsSync(path.join(themeDir, '.git'))).toBe(true);
    const wp = calls.filter((c) => c.args.includes('wp')).map((c) => c.args.slice(c.args.indexOf('wp') + 1).join(' '));
    expect(wp).toContain('theme activate my-blog');
    expect(wp).toContain('plugin activate starter-helper');
    expect(await readdir(tmp)).toEqual([]);
  });

  it('prints the manual steps at the end, after the template applied', async () => {
    await storeTemplate({ manualSteps: ['Point DNS at the new host.', 'Turn on the CDN.'] });
    const io = memoryIO();
    pending = runCli([...NEW_ARGS, '--template', 'starter'], io);
    expect(await pending).toBe(0);
    const out = io.stdout();
    expect(out).toContain('Template Starter (starter): applied');
    expect(out.indexOf('Manual steps:')).toBeGreaterThan(out.indexOf('Template Starter (starter): applied'));
    expect(out).toContain('Manual steps:\n  1. Point DNS at the new host.\n  2. Turn on the CDN.');
  });

  it('a failed step: exit 1, the failed step named, the site kept and usable', async () => {
    await storeTemplate({ commands: [['navette-no-such-tool', 'install']] });
    const io = memoryIO();
    pending = runCli([...NEW_ARGS, '--template', 'starter'], io);
    expect(await pending).toBe(1);
    expect(io.stdout()).toContain('my-blog: created at https://my-blog.ddev.site:8443');
    expect(io.stdout()).toContain('Template Starter (starter): failed at "commands"');
    expect(io.stdout()).toContain(`FAILED ${TEMPLATE_STEPS.commands}: navette-no-such-tool is not installed`);
    expect(io.stdout()).toContain(`--     ${TEMPLATE_STEPS.activate}: not run: commands failed`);
    expect(io.stderr()).toContain(`navette: template starter: step "commands" (${TEMPLATE_STEPS.commands}) failed: navette-no-such-tool is not installed`);
    expect(io.stderr()).toContain('The site was created and is usable: https://my-blog.ddev.site:8443');
    expect(await new SiteRegistry({ dataDir }).requireSite('my-blog')).toMatchObject({ name: 'My Blog' });
  });

  it('--json carries the template result', async () => {
    await storeTemplate({ commands: [], notes: 'Ask the client for brand colors.', manualSteps: ['Point DNS at the new host.'] });
    const io = memoryIO();
    pending = runCli([...NEW_ARGS, '--template', 'starter', '--json'], io);
    expect(await pending).toBe(0);
    const out = JSON.parse(io.stdout()) as {
      site: { slug: string };
      template: { id: string; ok: boolean; steps: Array<{ id: string; status: string }>; notes?: string; manualSteps?: string[] };
    };
    expect(out.site.slug).toBe('my-blog');
    expect(out.template).toMatchObject({ id: 'starter', ok: true, notes: 'Ask the client for brand colors.', manualSteps: ['Point DNS at the new host.'] });
    expect(out.template.steps.find((s) => s.id === 'commands')?.status).toBe('skipped');
  });

  it('refuses an unknown template, or a template on a clone, before creating anything', async () => {
    let io = memoryIO();
    expect(await runCli([...NEW_ARGS, '--template', 'nope'], io)).toBe(1);
    expect(io.stderr()).toContain('no template "nope" (see navette templates list)');
    await storeTemplate();
    io = memoryIO();
    expect(await runCli(['new', 'Clone', '--from-wpe', 'acmeprod', '--template', 'starter'], io)).toBe(1);
    expect(io.stderr()).toContain('--template only applies to a blank site');
    expect(existsSync(sitesRoot)).toBe(false);
  });
});
