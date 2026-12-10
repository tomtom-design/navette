/*
 * Site templates (contract: .teams/shared/CONTRACTS.md#site-templates): TemplateStore, SiteTemplateSchema,
 * applyTemplate (every step, safety checks, failures) and checkTemplate, against a local bare repository
 * holding a fictional boilerplate. Offline: commands are `node -e`, activation goes to a fake LocalTarget.
 */
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyTemplate,
  checkTemplate,
  DEFAULT_TEMPLATE_COMMANDS,
  enqueueApplyTemplate,
  expandTemplatePlaceholders,
  isTemplateRepoUrl,
  Job,
  JobManager,
  NavetteError,
  parseSiteTemplate,
  SiteSchema,
  SiteTemplateSchema,
  TEMPLATE_STEP_IDS,
  TEMPLATE_STEPS,
  TemplateStore,
} from '../src/index.js';
import type { ApplyTemplateOptions, ExecResult, LocalTarget, Site, SiteTemplateInput, TemplateResult } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';
import { git } from './helpers/git-repos.js';
import { isolatedGitEnv, makeStarterRepo, STARTER_BINARY, STARTER_FILES, starterTemplate } from './helpers/template-repo.js';

let base: string;
/** The spawning describes' current test promise (see `slowIt` below); awaited before cleanup touches `base`. */
let pending: Promise<unknown> | undefined;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-tpl-')));
  pending = undefined;
});
afterEach(async () => {
  // Under load a test can exceed vitest's testTimeout (vitest.config.js) while its clone/command child
  // process is still running; wait for it (it was tracked by `slowIt`) before `rm` can race it, and
  // retry in case it still is.
  if (pending) await pending.catch(() => undefined);
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * Budget of each `slowIt` test (T116): about a hundred times its usual run (under 1 s), so a machine many
 * times slower than usual cannot time it out; vitest.config.js's 20 s left only about twenty times.
 */
const SLOW_TEST_MS = 90_000;

/**
 * `it`, shadowed inside a describe whose tests spawn real git/node child processes (clone, commands):
 * the whole test's promise is tracked in `pending` so `afterEach` can wait for it even if the test
 * itself timed out (its own timeout: SLOW_TEST_MS).
 */
function slowIt(name: string, fn: () => Promise<void>): void {
  it(
    name,
    () => {
      pending = fn();
      return pending;
    },
    SLOW_TEST_MS,
  );
}

describe('SiteTemplateSchema', () => {
  const valid = (): SiteTemplateInput => starterTemplate('/repos/starter.git');

  it('accepts a full template and defaults the commands to npm install + npm run build', () => {
    const { commands: _c, ...noCommands } = valid();
    const t = parseSiteTemplate(noCommands);
    expect(t.commands).toEqual(DEFAULT_TEMPLATE_COMMANDS);
    expect(t.themePath).toBe('wp-content/themes/starter');
    expect(parseSiteTemplate({ ...valid(), themePath: 'wp-content/themes/starter/' }).themePath).toBe('wp-content/themes/starter');
    expect(parseSiteTemplate({ ...valid(), themePath: '.' }).themePath).toBe('.');
  });

  it('accepts https, ssh, scp-like, file:// and absolute local URLs; refuses other transports and option injection', () => {
    for (const url of ['https://git.example.com/acme/starter.git', 'ssh://git@git.example.com/acme/starter.git', 'git@git.example.com:acme/starter.git', 'work-alias:acme/starter.git', 'file:///repos/starter.git', '/Users/x/My Repos/starter.git']) {
      expect(isTemplateRepoUrl(url), url).toBe(true);
    }
    for (const url of ['ext::sh -c touch% /tmp/pwned', 'ext::helper', 'fd::3', 'git://git.example.com/a.git', 'http://git.example.com/a.git', '--upload-pack=touch /tmp/x', '-oProxyCommand=x:y', 'relative/path', 'https://-oProxy/x', 'line\nbreak']) {
      expect(isTemplateRepoUrl(url), url).toBe(false);
    }
  });

  it('refuses a theme path or glob leaving the repository, a bad branch, plugin or command', () => {
    const bad: Array<[string, Partial<SiteTemplateInput>]> = [
      ['themePath', { themePath: '../outside' }],
      ['themePath', { themePath: 'wp-content/../../x' }],
      ['themePath', { themePath: '/etc' }],
      ['themePath', { themePath: '.git/hooks' }],
      ['repo', { repo: { url: '/r.git', branch: '--upload-pack=x' } }],
      ['repo', { repo: { url: '/r.git', branch: 'a..b' } }],
      ['replacements', { replacements: [{ files: ['../wp-config.php'], find: 'a', with: 'b' }] }],
      ['replacements', { replacements: [{ files: ['/etc/hosts'], find: 'a', with: 'b' }] }],
      ['replacements', { replacements: [{ files: ['style.css'], find: '', with: 'b' }] }],
      ['activate', { activate: { theme: true, plugins: ['--all'] } }],
      ['commands', { commands: [['./build.sh']] }],
      ['commands', { commands: [[]] }],
    ];
    for (const [field, over] of bad) {
      const r = SiteTemplateSchema.safeParse({ ...valid(), ...over });
      expect(r.success, JSON.stringify(over)).toBe(false);
      expect(r.error?.issues[0]?.path[0]).toBe(field);
    }
    expect(() => parseSiteTemplate({ ...valid(), id: 'bad id' })).toThrow(expect.objectContaining({ code: 'TEMPLATE_INVALID' }));
    expect(parseSiteTemplate({ ...valid(), commands: [['/usr/local/bin/npm', 'ci']] }).commands).toEqual([['/usr/local/bin/npm', 'ci']]);
  });

  it('expands the placeholders anywhere in the replacement text', () => {
    expect(expandTemplatePlaceholders('Theme Name: {name} ({slug}) at {localUrl} {other}', { slug: 'acme', name: 'Acme $& Co', localUrl: 'https://acme.ddev.site' })).toBe(
      'Theme Name: Acme $& Co (acme) at https://acme.ddev.site {other}',
    );
  });

  it('notes and manualSteps are optional, trimmed (manualSteps) and limited; old templates without them still parse', () => {
    expect(parseSiteTemplate(valid()).notes).toBeUndefined();
    expect(parseSiteTemplate(valid()).manualSteps).toBeUndefined();

    const t = parseSiteTemplate({ ...valid(), notes: 'Ask the client for the logo file.', manualSteps: ['  Point the DNS at the new host.  ', 'Turn on the CDN'] });
    expect(t.notes).toBe('Ask the client for the logo file.');
    expect(t.manualSteps).toEqual(['Point the DNS at the new host.', 'Turn on the CDN']);

    expect(parseSiteTemplate({ ...valid(), notes: 'x'.repeat(4000) }).notes).toHaveLength(4000);
    expect(() => parseSiteTemplate({ ...valid(), notes: 'x'.repeat(4001) })).toThrow(expect.objectContaining({ code: 'TEMPLATE_INVALID' }));

    expect(parseSiteTemplate({ ...valid(), manualSteps: Array.from({ length: 50 }, (_, i) => `step ${i}`) }).manualSteps).toHaveLength(50);
    const bad: Array<[string, Partial<SiteTemplateInput>]> = [
      ['manualSteps', { manualSteps: Array.from({ length: 51 }, (_, i) => `step ${i}`) }],
      ['manualSteps', { manualSteps: [''] }],
      ['manualSteps', { manualSteps: ['   '] }],
      ['manualSteps', { manualSteps: ['x'.repeat(501)] }],
    ];
    for (const [field, over] of bad) {
      const r = SiteTemplateSchema.safeParse({ ...valid(), ...over });
      expect(r.success, JSON.stringify(over)).toBe(false);
      expect(r.error?.issues[0]?.path[0]).toBe(field);
    }
  });
});

describe('TemplateStore', () => {
  it('put / get / list / remove in <dataDir>/templates.json, mode 0600, validated', async () => {
    const dataDir = path.join(base, 'data');
    const store = new TemplateStore(dataDir);
    expect(await store.list()).toEqual([]);
    expect(await store.get('starter')).toBeUndefined();

    const stored = await store.put(starterTemplate('/repos/starter.git'));
    expect(stored.id).toBe('starter');
    await store.put(starterTemplate('/repos/other.git', { id: 'other', name: 'Other', commands: undefined }));
    expect(store.filePath).toBe(path.join(dataDir, 'templates.json'));
    expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect((await store.list()).map((t) => t.id)).toEqual(['starter', 'other']);
    expect((await store.get('other'))?.commands).toEqual(DEFAULT_TEMPLATE_COMMANDS);

    // put with an existing id replaces it in place
    await store.put(starterTemplate('/repos/starter.git', { name: 'Starter v2' }));
    expect((await store.list()).map((t) => `${t.id}:${t.name}`)).toEqual(['starter:Starter v2', 'other:Other']);

    // a second instance (the desktop app and the CLI share the file) sees the same data
    expect(await new TemplateStore(dataDir).get('starter')).toMatchObject({ name: 'Starter v2' });

    expect(await store.remove('starter')).toBe(true);
    expect(await store.remove('starter')).toBe(false);
    expect((await store.list()).map((t) => t.id)).toEqual(['other']);
    expect(JSON.parse(await readFile(store.filePath, 'utf8'))).toMatchObject({ schemaVersion: 1, templates: [{ id: 'other' }] });
  });

  it('refuses an invalid template (nothing written) and reports a corrupt file', async () => {
    const store = new TemplateStore(path.join(base, 'data'));
    await expect(store.put({ ...starterTemplate('/r.git'), themePath: '../x' })).rejects.toMatchObject({ code: 'TEMPLATE_INVALID' });
    expect(existsSync(store.filePath)).toBe(false);

    await mkdir(path.dirname(store.filePath), { recursive: true });
    await writeFile(store.filePath, '{ not json');
    await expect(store.list()).rejects.toMatchObject({ code: 'TEMPLATE_STORE_INVALID' });
    await writeFile(store.filePath, JSON.stringify({ schemaVersion: 1, templates: [{ id: 'x' }] }));
    await expect(store.list()).rejects.toMatchObject({ code: 'TEMPLATE_STORE_INVALID' });
  });

  it('serializes concurrent writes from one instance', async () => {
    const store = new TemplateStore(path.join(base, 'data'));
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => store.put(starterTemplate('/r.git', { id }))));
    expect((await store.list()).map((t) => t.id).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('parses an old store written before notes/manualSteps existed', async () => {
    const store = new TemplateStore(path.join(base, 'data'));
    const { notes: _n, manualSteps: _m, ...old } = starterTemplate('/repos/starter.git');
    await mkdir(path.dirname(store.filePath), { recursive: true });
    await writeFile(store.filePath, JSON.stringify({ schemaVersion: 1, templates: [old] }));
    const t = await store.get('starter');
    expect(t?.notes).toBeUndefined();
    expect(t?.manualSteps).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// applyTemplate
// ---------------------------------------------------------------------------

const SITE_OWN_PLUGIN_INDEX = '<?php\n// Silence is golden.\n';

/** A freshly installed site's docroot: default theme, akismet, plugins/index.php. Path with a space. */
async function makeSite(): Promise<Site> {
  const root = path.join(base, 'Sites Root', 'acme-blog');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(path.join(docroot, 'wp-content', 'themes', 'twentytwentyfive'), { recursive: true });
  await mkdir(path.join(docroot, 'wp-content', 'plugins', 'akismet'), { recursive: true });
  await writeFile(path.join(docroot, 'wp-content', 'plugins', 'index.php'), SITE_OWN_PLUGIN_INDEX);
  return SiteSchema.parse({
    id: 'site_acme',
    slug: 'acme-blog',
    name: 'Acme Blog',
    root,
    docroot,
    localUrl: 'https://acme-blog.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' } },
    environments: [],
  });
}

interface FakeLocal {
  local: LocalTarget;
  wpCalls: string[][];
}

function fakeLocal(site: Site, fail?: (args: string[]) => boolean): FakeLocal {
  const wpCalls: string[][] = [];
  const local = {
    site,
    docroot: site.docroot,
    wp: (args: string[]): Promise<ExecResult> => {
      wpCalls.push(args);
      if (fail?.(args)) return Promise.reject(new NavetteError('EXEC_NONZERO', `Command failed (exit code 1): wp ${args.join(' ')}\nError: no such plugin`));
      return Promise.resolve({ command: 'wp', exitCode: 0, signal: null, stdout: '', stderr: '', durationMs: 1 });
    },
  } as unknown as LocalTarget;
  return { local, wpCalls };
}

const inputs = { slug: 'acme-blog', name: 'Acme Blog' };

async function setup(over: Partial<SiteTemplateInput> = {}, repoOpts: Parameters<typeof makeStarterRepo>[1] = {}, fail?: (args: string[]) => boolean) {
  const repo = await makeStarterRepo(path.join(base, 'repos'), repoOpts);
  const site = await makeSite();
  const fake = fakeLocal(site, fail);
  const tmp = path.join(base, 'tmp');
  await mkdir(tmp, { recursive: true });
  const opts: ApplyTemplateOptions = {
    runtime: { localTarget: () => fake.local },
    dataDir: path.join(base, 'data'),
    processEnv: isolatedGitEnv(),
    tmpDir: tmp,
    fallbackDirs: [],
  };
  const template = parseSiteTemplate(starterTemplate(repo.bare, over));
  const themeDir = path.join(site.docroot, 'wp-content', 'themes', 'acme-blog');
  return { repo, site, template, opts, tmp, themeDir, ...fake };
}

/** The TEMPLATE_STEP_FAILED error of a failed applyTemplate. */
async function failure(p: Promise<TemplateResult>): Promise<NavetteError & { details: { step: string; reason: string; steps: TemplateResult['steps']; themeDir: string } }> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(NavetteError);
  expect((err as NavetteError).code).toBe('TEMPLATE_STEP_FAILED');
  return err as never;
}

const read = (file: string): Promise<string> => readFile(file, 'utf8');

describe('applyTemplate', () => {
  const it = slowIt; // every test here spawns git/node child processes (see slowIt)
  it('runs every step: theme renamed, replacements, plugins without overwrite, fresh git, commands, activation; temp clone removed', async () => {
    const s = await setup();
    const ctx = testCtx();
    const res = await applyTemplate(s.site, s.template, inputs, ctx, s.opts);

    expect(res.themeDir).toBe(s.themeDir);
    expect(res.steps.map((x) => `${x.id}:${x.status}`)).toEqual(TEMPLATE_STEP_IDS.map((id) => `${id}:ok`));
    // every step logged, in order, with its stable title
    const titles = ctx.lines.filter((l) => l.startsWith('info: == ')).map((l) => l.slice('info: == '.length));
    expect(titles).toEqual(TEMPLATE_STEP_IDS.map((id) => TEMPLATE_STEPS[id]));

    // theme: renamed and placeholders replaced; binary untouched; relative symlink kept as a symlink
    expect(await read(path.join(s.themeDir, 'style.css'))).toContain('Theme Name: Acme Blog\n');
    const pkg = JSON.parse(await read(path.join(s.themeDir, 'package.json'))) as { name: string; scripts: { sync: string } };
    expect(pkg.name).toBe('acme-blog');
    expect(pkg.scripts.sync).toBe("browser-sync start -p 'https://acme-blog.ddev.site:8443'");
    expect(await read(path.join(s.themeDir, 'functions.php'))).toContain("'https://acme-blog.ddev.site:8443'");
    expect(await readFile(path.join(s.themeDir, 'assets', 'logo.png'))).toEqual(STARTER_BINARY);
    expect(await read(path.join(s.themeDir, 'src', 'app.js'))).toBe(STARTER_FILES['wp-content/themes/starter/src/app.js']);
    expect(await readlink(path.join(s.themeDir, 'readme-link.md'))).toBe('README.md');
    expect(ctx.lines).toContain('info: assets/logo.png: left alone (binary)');

    // plugins: added, never overwritten; mu-plugins folder created
    expect(await read(path.join(s.site.docroot, 'wp-content/plugins/starter-helper/starter-helper.php'))).toContain('Plugin Name: Starter Helper');
    expect(await read(path.join(s.site.docroot, 'wp-content/plugins/index.php'))).toBe(SITE_OWN_PLUGIN_INDEX);
    expect(await read(path.join(s.site.docroot, 'wp-content/mu-plugins/starter-mu.php'))).toContain('Starter must-use plugin');
    expect(res.steps.find((x) => x.id === 'plugins')?.detail).toBe('1 added, 1 already there (kept)');

    // fresh git repo: one commit by Navette's fixed author (no git config here), no remote, made before the commands
    expect(git(s.themeDir, 'log', '--format=%an <%ae>|%s')).toBe('Navette <navette@example.invalid>|Initial commit from the Starter template');
    expect(git(s.themeDir, 'remote')).toBe('');
    expect(git(s.themeDir, 'ls-files')).toContain('style.css');
    expect(git(s.themeDir, 'status', '--porcelain')).toBe('?? build-marker.txt');

    // commands ran in the theme folder
    expect(await read(path.join(s.themeDir, 'build-marker.txt'))).toBe(`built in ${s.themeDir}`);
    // activation through LocalTarget.wp (writes: not readOnly)
    expect(s.wpCalls).toEqual([
      ['theme', 'activate', 'acme-blog'],
      ['plugin', 'activate', 'starter-helper'],
    ]);
    expect(await readdir(s.tmp)).toEqual([]);
    // the clone's own history never reaches the site
    expect(git(s.themeDir, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('never runs hooks (global hooksPath) during the clone and the commit, and uses the git config identity when there is one', async () => {
    const hooks = path.join(base, 'hooks');
    await mkdir(hooks, { recursive: true });
    for (const h of ['post-checkout', 'pre-commit', 'post-commit', 'commit-msg']) {
      await writeFile(path.join(hooks, h), `#!/bin/sh\necho ran > "${path.join(base, `hook-${h}`)}"\n`);
      await chmod(path.join(hooks, h), 0o755);
    }
    const globalConfig = path.join(base, 'gitconfig');
    await writeFile(globalConfig, `[core]\n\thooksPath = ${hooks}\n[user]\n\tname = Dev Person\n\temail = dev@example.invalid\n`);
    const s = await setup();
    await applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, processEnv: isolatedGitEnv(globalConfig) });
    expect((await readdir(base)).filter((f) => f.startsWith('hook-'))).toEqual([]);
    expect(git(s.themeDir, 'log', '--format=%an <%ae>')).toBe('Dev Person <dev@example.invalid>');
  });

  it('skips symlinks leaving the clone, copies an in-repo link target as a file', async () => {
    const outside = path.join(base, 'outside.txt');
    await writeFile(outside, 'host secret');
    const s = await setup({}, { links: { 'wp-content/themes/starter/escape.txt': outside, 'wp-content/themes/starter/helper-link.php': '../../plugins/starter-helper/starter-helper.php' } });
    const ctx = testCtx();
    await applyTemplate(s.site, s.template, inputs, ctx, s.opts);
    expect(existsSync(path.join(s.themeDir, 'escape.txt'))).toBe(false);
    expect(ctx.lines).toContain('warn: not copied: wp-content/themes/starter/escape.txt (symlink pointing outside the repository)');
    const helper = path.join(s.themeDir, 'helper-link.php');
    expect((await lstat(helper)).isFile()).toBe(true);
    expect(await read(helper)).toContain('Plugin Name: Starter Helper');
  });

  it('refuses a theme path that is a symlink out of the clone: theme step failed, nothing written in the site', async () => {
    const outsideTheme = path.join(base, 'outside-theme');
    await mkdir(outsideTheme, { recursive: true });
    await writeFile(path.join(outsideTheme, 'style.css'), 'Theme Name: Outside');
    const s = await setup({ themePath: 'wp-content/themes/evil' }, { links: { 'wp-content/themes/evil': outsideTheme } });
    const err = await failure(applyTemplate(s.site, s.template, inputs, testCtx(), s.opts));
    expect(err.details.step).toBe('theme');
    expect(err.details.reason).toMatch(/outside the repository/);
    expect(existsSync(s.themeDir)).toBe(false);
    expect(s.wpCalls).toEqual([]);
    expect(await readdir(s.tmp)).toEqual([]);
  });

  it('never touches an existing theme folder: theme step failed, later steps not run, site untouched', async () => {
    const s = await setup();
    await mkdir(s.themeDir, { recursive: true });
    await writeFile(path.join(s.themeDir, 'style.css'), 'Theme Name: Mine');
    const ctx = testCtx();
    const err = await failure(applyTemplate(s.site, s.template, inputs, ctx, s.opts));
    expect(err.details).toMatchObject({ step: 'theme', themeDir: s.themeDir });
    expect(err.details.reason).toMatch(/already exists/);
    expect(err.message).toBe(`${TEMPLATE_STEPS.theme} failed: ${err.details.reason}`);
    expect(err.details.steps.map((x) => `${x.id}:${x.status}`)).toEqual([
      'clone:ok', 'theme:failed', 'plugins:skipped', 'mu-plugins:skipped', 'replace:skipped', 'git:skipped', 'commands:skipped', 'activate:skipped',
    ]);
    expect(await read(path.join(s.themeDir, 'style.css'))).toBe('Theme Name: Mine');
    expect(await readdir(s.themeDir)).toEqual(['style.css']);
    expect(existsSync(path.join(s.site.docroot, 'wp-content/plugins/starter-helper'))).toBe(false);
    expect(s.wpCalls).toEqual([]);
    expect(await readdir(s.tmp)).toEqual([]);
    expect(ctx.lines.some((l) => l.startsWith('error: Copy the theme failed:'))).toBe(true);
  });

  it('keeps the site plugin of the same name (no merge, no overwrite)', async () => {
    const s = await setup();
    const own = path.join(s.site.docroot, 'wp-content/plugins/starter-helper');
    await mkdir(own, { recursive: true });
    await writeFile(path.join(own, 'starter-helper.php'), 'site own copy');
    const res = await applyTemplate(s.site, s.template, inputs, testCtx(), s.opts);
    expect(await read(path.join(own, 'starter-helper.php'))).toBe('site own copy');
    expect(await readdir(own)).toEqual(['starter-helper.php']);
    expect(res.steps.find((x) => x.id === 'plugins')?.detail).toBe('0 added, 2 already there (kept)');
  });

  it('a missing command fails the commands step with a clear reason; the site stays usable (theme kept, nothing activated)', async () => {
    const s = await setup({ commands: [['navette-no-such-tool', 'install']] });
    const err = await failure(applyTemplate(s.site, s.template, inputs, testCtx(), s.opts));
    expect(err.details.step).toBe('commands');
    expect(err.details.reason).toBe('navette-no-such-tool is not installed (not found on PATH): install it, or change the template\'s commands');
    expect(err.details.steps.map((x) => x.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'failed', 'skipped']);
    expect(await read(path.join(s.themeDir, 'style.css'))).toContain('Theme Name: Acme Blog');
    expect(s.wpCalls).toEqual([]);
    expect(await readdir(s.tmp)).toEqual([]);
  });

  it('a failing command stops the job (exit code in the reason); argv reaches the program without a shell', async () => {
    const s = await setup({
      commands: [
        ['node', '-e', "require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(1)))", 'a b', '$HOME', '; touch pwned', '`id`'],
        ['node', '-e', 'process.exit(3)'],
        ['node', '-e', "require('fs').writeFileSync('never.txt', '')"],
      ],
    });
    const err = await failure(applyTemplate(s.site, s.template, inputs, testCtx(), s.opts));
    expect(err.details.step).toBe('commands');
    expect(err.details.reason).toMatch(/exit code 3/);
    expect(JSON.parse(await read(path.join(s.themeDir, 'args.json')))).toEqual(['a b', '$HOME', '; touch pwned', '`id`']);
    expect(existsSync(path.join(s.themeDir, 'pwned'))).toBe(false);
    expect(existsSync(path.join(s.themeDir, 'never.txt'))).toBe(false);
  });

  it('ignores inherited GIT_DIR / GIT_INDEX_FILE (git steps and commands work on the theme, never on another repo)', async () => {
    const bogusIndex = path.join(base, 'other-index');
    const s = await setup({
      commands: [['node', '-e', "require('fs').writeFileSync('env.json', JSON.stringify({ dir: process.env.GIT_DIR ?? null, index: process.env.GIT_INDEX_FILE ?? null }))"]],
    });
    await applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, processEnv: { ...isolatedGitEnv(), GIT_DIR: path.join(base, 'nope.git'), GIT_INDEX_FILE: bogusIndex } });
    expect(JSON.parse(await read(path.join(s.themeDir, 'env.json')))).toEqual({ dir: null, index: null });
    expect(existsSync(bogusIndex)).toBe(false);
    expect(git(s.themeDir, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('a failed activation is reported as the activate step', async () => {
    const s = await setup({}, {}, (args) => args[0] === 'plugin');
    const err = await failure(applyTemplate(s.site, s.template, inputs, testCtx(), s.opts));
    expect(err.details.step).toBe('activate');
    expect(err.details.reason).toMatch(/no such plugin/);
  });

  it('steps the template turns off are skipped (not run as job steps)', async () => {
    const s = await setup({ copyPlugins: false, copyMuPlugins: false, replacements: [], gitMode: 'none', commands: [], activate: { theme: false, plugins: [] } });
    const ctx = testCtx();
    const res = await applyTemplate(s.site, s.template, inputs, ctx, s.opts);
    expect(res.steps.map((x) => `${x.id}:${x.status}`)).toEqual(['clone:ok', 'theme:ok', 'plugins:skipped', 'mu-plugins:skipped', 'replace:skipped', 'git:skipped', 'commands:skipped', 'activate:skipped']);
    expect(ctx.lines.filter((l) => l.startsWith('info: == '))).toEqual([`info: == ${TEMPLATE_STEPS.clone}`, `info: == ${TEMPLATE_STEPS.theme}`]);
    expect(await read(path.join(s.themeDir, 'style.css'))).toContain('Theme Name: Starter');
    expect(existsSync(path.join(s.themeDir, '.git'))).toBe(false);
    expect(existsSync(path.join(s.site.docroot, 'wp-content/mu-plugins'))).toBe(false);
    expect(s.wpCalls).toEqual([]);
  });

  it('a theme-only repository: themePath "." copies the clone without its .git', async () => {
    const s = await setup({ themePath: '.', copyPlugins: true, gitMode: 'none', commands: [], replacements: [], activate: { theme: false, plugins: [] } });
    const res = await applyTemplate(s.site, s.template, inputs, testCtx(), s.opts);
    expect(existsSync(path.join(s.themeDir, 'README.md'))).toBe(true);
    expect(existsSync(path.join(s.themeDir, '.git'))).toBe(false);
    expect(res.steps.find((x) => x.id === 'theme')?.status).toBe('ok');
  });

  it('replacements leave files over the size cap and files outside the globs alone', async () => {
    const big = `<?php // ${'x'.repeat(2 * 1024 * 1024)}\n// https://starter.local\n`;
    const s = await setup({}, { extra: { 'wp-content/themes/starter/big.php': big, 'wp-content/themes/starter/notes.txt': 'https://starter.local\n' } });
    const ctx = testCtx();
    await applyTemplate(s.site, s.template, inputs, ctx, s.opts);
    expect(await read(path.join(s.themeDir, 'big.php'))).toBe(big);
    expect(ctx.lines).toContain('info: big.php: left alone (bigger than 2 MB)');
    expect(await read(path.join(s.themeDir, 'notes.txt'))).toBe('https://starter.local\n');
  });

  it('a clone failure (unknown branch, missing repository) fails the clone step; temp dir removed, nothing written', async () => {
    const s = await setup({ repo: { url: '/nowhere/starter.git', branch: 'main' } });
    let err = await failure(applyTemplate(s.site, s.template, inputs, testCtx(), s.opts));
    expect(err.details.step).toBe('clone');
    const other = parseSiteTemplate(starterTemplate(s.repo.bare, { repo: { url: s.repo.bare, branch: 'no-such-branch' } }));
    err = await failure(applyTemplate(s.site, other, inputs, testCtx(), s.opts));
    expect(err.details.step).toBe('clone');
    expect(err.details.reason).toMatch(/no-such-branch/);
    expect(await readdir(s.tmp)).toEqual([]);
    expect(existsSync(s.themeDir)).toBe(false);
  });

  it('refuses invalid inputs before writing anything', async () => {
    const s = await setup();
    await expect(applyTemplate(s.site, s.template, { slug: '../evil', name: 'X' }, testCtx(), s.opts)).rejects.toMatchObject({ code: 'TEMPLATE_INVALID' });
    await expect(applyTemplate(s.site, s.template, { slug: 'ok', name: ' ' }, testCtx(), s.opts)).rejects.toMatchObject({ code: 'TEMPLATE_INVALID' });
    await expect(applyTemplate(s.site, { ...s.template, themePath: '../x' }, inputs, testCtx(), s.opts)).rejects.toMatchObject({ code: 'TEMPLATE_INVALID' });
    expect(await readdir(s.tmp)).toEqual([]);
    expect(await readdir(path.join(s.site.docroot, 'wp-content', 'themes'))).toEqual(['twentytwentyfive']);
  });

  it('TemplateResult carries notes/manualSteps from the template on success', async () => {
    const withExtras = { notes: 'Ask the client for brand colors.', manualSteps: ['Point DNS at the new host.', 'Turn on the CDN.'] };
    const s = await setup(withExtras);
    const res = await applyTemplate(s.site, s.template, inputs, testCtx(), s.opts);
    expect(res.notes).toBe(withExtras.notes);
    expect(res.manualSteps).toEqual(withExtras.manualSteps);
  });

  it('TemplateResult omits notes/manualSteps when the template has none', async () => {
    const noExtras = await setup();
    const res = await applyTemplate(noExtras.site, noExtras.template, inputs, testCtx(), noExtras.opts);
    expect(res.notes).toBeUndefined();
    expect(res.manualSteps).toBeUndefined();
  });

  it('a TEMPLATE_STEP_FAILED does not carry notes/manualSteps (desktop reads them from the template it ran)', async () => {
    const failing = await setup({
      notes: 'Ask the client for brand colors.',
      manualSteps: ['Point DNS at the new host.'],
      commands: [['navette-no-such-tool']],
    });
    const err = await failure(applyTemplate(failing.site, failing.template, inputs, testCtx(), failing.opts));
    expect(err.details).not.toHaveProperty('notes');
    expect(err.details).not.toHaveProperty('manualSteps');
  });

  it('as a job: kind site.template, step-start titles in order, result serializable', async () => {
    const s = await setup();
    const jobs = new JobManager();
    const job = enqueueApplyTemplate(jobs, s.site, s.template, inputs, s.opts);
    expect(job).toBeInstanceOf(Job);
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(job.kind).toBe('site.template');
    const starts = job.getEvents().flatMap((e) => (e.type === 'step-start' ? [`${e.stepId}=${e.title}`] : []));
    // the job's step ids are the result's step ids (New Site matches live steps to the result)
    expect(starts).toEqual(TEMPLATE_STEP_IDS.map((id) => `${id}=${TEMPLATE_STEPS[id]}`));
    expect(job.getEvents().filter((e) => e.type === 'step-end').map((e) => (e.type === 'step-end' ? `${e.stepId}:${e.status}` : ''))).toEqual(
      TEMPLATE_STEP_IDS.map((id) => `${id}:succeeded`),
    );
    expect(JSON.parse(JSON.stringify(snap.result))).toEqual(job.result);
  });
});

describe('applyTemplate extraPath', () => {
  const it = slowIt; // every test here spawns git/node child processes (see slowIt)
  it('runs a command found only in an extraPath dir (excluded from PATH and fallbackDirs)', async () => {
    const extraDir = path.join(base, 'extra-bin');
    await mkdir(extraDir, { recursive: true });
    const bin = path.join(extraDir, 'navette-marker-tool');
    await writeFile(bin, '#!/bin/sh\necho ran > marker.txt\n');
    await chmod(bin, 0o755);
    const s = await setup({ commands: [['navette-marker-tool']] });
    const res = await applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, extraPath: [extraDir] });
    expect(res.steps.find((x) => x.id === 'commands')?.status).toBe('ok');
    expect(await read(path.join(s.themeDir, 'marker.txt'))).toBe('ran\n');
  });

  it('prepends extraPath to the PATH given to the spawned commands, after the program\'s own folder', async () => {
    const extraDir = path.join(base, 'extra-path-dir');
    await mkdir(extraDir, { recursive: true });
    const s = await setup({ commands: [['node', '-e', "require('fs').writeFileSync('path.txt', process.env.PATH ?? '')"]] });
    await applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, extraPath: [extraDir] });
    const PATH = await read(path.join(s.themeDir, 'path.txt'));
    expect(PATH.split(path.delimiter)).toContain(extraDir);
  });

  it('rejects a relative extraPath entry or one containing path.delimiter: nothing cloned', async () => {
    const s = await setup();
    await expect(applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, extraPath: ['relative/dir'] })).rejects.toMatchObject({ code: 'TEMPLATE_INVALID' });
    await expect(applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, extraPath: [path.join(base, `weird${path.delimiter}dir`)] })).rejects.toMatchObject({
      code: 'TEMPLATE_INVALID',
    });
    await expect(applyTemplate(s.site, s.template, inputs, testCtx(), { ...s.opts, extraPath: [''] })).rejects.toMatchObject({ code: 'TEMPLATE_INVALID' });
    expect(await readdir(s.tmp)).toEqual([]);
    expect(await readdir(path.join(s.site.docroot, 'wp-content', 'themes'))).toEqual(['twentytwentyfive']);
  });
});

describe('checkTemplate', () => {
  const it = slowIt; // every test here spawns a real git clone (see slowIt)
  it('clones into a temp dir (removed) and checks the theme path; writes nothing else', async () => {
    const repo = await makeStarterRepo(path.join(base, 'repos'));
    const tmp = path.join(base, 'tmp');
    await mkdir(tmp, { recursive: true });
    const o = { processEnv: isolatedGitEnv(), tmpDir: tmp };
    expect(await checkTemplate(parseSiteTemplate(starterTemplate(repo.bare)), o)).toEqual({ ok: true, themePathFound: true });

    const missing = await checkTemplate(parseSiteTemplate(starterTemplate(repo.bare, { themePath: 'wp-content/themes/other' })), o);
    expect(missing).toMatchObject({ ok: false, themePathFound: false, error: { code: 'TEMPLATE_THEME_NOT_FOUND' } });
    expect(missing.error?.message).toContain('wp-content/themes/other is not a folder in');

    const noRepo = await checkTemplate(parseSiteTemplate(starterTemplate(path.join(base, 'nope.git'))), o);
    expect(noRepo).toMatchObject({ ok: false, themePathFound: false, error: { code: 'TEMPLATE_CLONE_FAILED' } });

    const invalid = await checkTemplate({ ...parseSiteTemplate(starterTemplate(repo.bare)), themePath: '../x' }, o);
    expect(invalid).toMatchObject({ ok: false, error: { code: 'TEMPLATE_INVALID' } });
    expect(await readdir(tmp)).toEqual([]);
  });

  it('accepts extraPath (valid entries clone as usual, invalid ones report TEMPLATE_INVALID)', async () => {
    const repo = await makeStarterRepo(path.join(base, 'repos'));
    const tmp = path.join(base, 'tmp');
    await mkdir(tmp, { recursive: true });
    const extraDir = path.join(base, 'extra');
    const o = { processEnv: isolatedGitEnv(), tmpDir: tmp, extraPath: [extraDir] };
    expect(await checkTemplate(parseSiteTemplate(starterTemplate(repo.bare)), o)).toEqual({ ok: true, themePathFound: true });

    const invalid = await checkTemplate(parseSiteTemplate(starterTemplate(repo.bare)), { ...o, extraPath: ['relative'] });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'TEMPLATE_INVALID' } });
    expect(await readdir(tmp)).toEqual([]);
  });
});
