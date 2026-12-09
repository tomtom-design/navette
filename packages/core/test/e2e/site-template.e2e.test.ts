/*
 * Site template e2e (contract: .teams/shared/CONTRACTS.md#site-templates) through the REAL DDEV runtime:
 * a throwaway blank site is created (createSite), then applyTemplate applies a local bare repository
 * holding a fictional boilerplate (test/helpers/template-repo.ts). Commands are `node -e` (offline).
 *
 * Asserts: the theme folder with the renamed Theme Name, the replacements, the theme active (`wp theme
 * list`), the fixture plugin active, the mu-plugin loaded, a fresh git repository, the temp clone removed.
 *
 * Gated by NAVETTE_E2E=1. Needs Docker Desktop and DDEV (and network for the WordPress download).
 * Everything lives in a scratch dir (NAVETTE_E2E_DIR, default the OS temp dir) with a random slug; the
 * DDEV project is deleted in afterAll whatever happened. Never `ddev poweroff`, never touches other projects.
 *
 *   NAVETTE_E2E=1 pnpm --filter @navette/core exec vitest run test/e2e/site-template.e2e.test.ts
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyTemplate, createSite, DdevRuntime, parseList, parseSiteTemplate, planNewSite, SiteRegistry, TEMPLATE_STEP_IDS, TEMPLATE_STEPS } from '../../src/index.js';
import type { NewSiteInput } from '../../src/index.js';
import { testCtx } from '../helpers/ctx.js';
import { git } from '../helpers/git-repos.js';
import { isolatedGitEnv, makeStarterRepo, STARTER_BINARY, starterTemplate } from '../helpers/template-repo.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const MIN = 60_000;
const echo = process.env.NAVETTE_E2E_VERBOSE === '1';

async function ddevProjectNames(runtime: DdevRuntime): Promise<string[]> {
  const r = await runtime.cli.ddev(['list', '-j'], { cwd: tmpdir(), timeoutMs: MIN, logCommand: false });
  return parseList(r.stdout).map((p) => p.name);
}

/** Best-effort teardown that never throws: the DDEV project of a folder, if any. */
async function removeProject(runtime: DdevRuntime, root: string): Promise<void> {
  await stat(path.join(root, '.ddev', 'config.yaml')).then(
    () => runtime.cli.ddev(['delete', '-O', '-y'], { cwd: root, timeoutMs: 5 * MIN }).catch(() => undefined),
    () => undefined,
  );
}

async function httpCode(url: string): Promise<number> {
  const u = new URL(url);
  const { stdout } = await run('curl', ['-sk', '-o', '/dev/null', '--max-time', '60', '--resolve', `${u.hostname}:${u.port || 443}:127.0.0.1`, '-w', '%{http_code}', `${url}/`]);
  return Number(stdout.trim());
}

describe.skipIf(!E2E)('site template e2e: a boilerplate applied to a new DDEV site', () => {
  const hex = randomBytes(3).toString('hex');
  const slug = `e2e-tpl-${hex}`;
  const name = 'Acme Starter Site';
  let scratch: string;
  let registry: SiteRegistry;
  let runtime: DdevRuntime;
  const roots: string[] = [];

  beforeAll(async () => {
    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette-site-template-${hex}`);
    await mkdir(scratch, { recursive: true });
    registry = new SiteRegistry({ dataDir: path.join(scratch, 'data') });
    runtime = new DdevRuntime({ listSites: () => registry.listSites() });
  });

  afterAll(async () => {
    for (const root of roots) await removeProject(runtime, root);
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    const left = await ddevProjectNames(runtime).catch(() => []);
    expect(left.filter((n) => n.startsWith(slug))).toEqual([]);
  }, 15 * MIN);

  it('creates a blank site, applies the template, and WordPress runs the new theme and plugin', { timeout: 20 * MIN }, async () => {
    const repo = await makeStarterRepo(path.join(scratch, 'repos'));
    const sitesRoot = path.join(scratch, 'Sites Root');
    const input: NewSiteInput = {
      name,
      slug,
      source: { kind: 'blank', admin: { user: 'admin', email: 'admin@example.com', password: randomBytes(12).toString('hex') } },
    };
    const plan = await planNewSite(input, { runtime, registry, sitesRoot });
    expect(plan.blockers).toEqual([]);
    roots.push(plan.root);
    const ctx = testCtx({ echo });
    const created = await createSite(plan, input, ctx, { runtime, registry, sitesRoot });

    const tmp = path.join(scratch, 'tmp');
    await mkdir(tmp, { recursive: true });
    const template = parseSiteTemplate(starterTemplate(repo.bare));
    const res = await applyTemplate(created.site, template, { slug, name }, ctx, {
      runtime,
      dataDir: registry.dataDir,
      processEnv: isolatedGitEnv(),
      tmpDir: tmp,
    });
    expect(res.steps.map((s) => `${s.id}:${s.status}`)).toEqual(TEMPLATE_STEP_IDS.map((id) => `${id}:ok`));
    for (const id of TEMPLATE_STEP_IDS) expect(ctx.lines).toContain(`info: == ${TEMPLATE_STEPS[id]}`);

    // files: renamed theme, replacements, binary untouched, commands ran in the theme folder
    const themeDir = path.join(created.site.docroot, 'wp-content', 'themes', slug);
    expect(res.themeDir).toBe(themeDir);
    expect(await readFile(path.join(themeDir, 'style.css'), 'utf8')).toContain(`Theme Name: ${name}\n`);
    const pkg = JSON.parse(await readFile(path.join(themeDir, 'package.json'), 'utf8')) as { name: string; scripts: { sync: string } };
    expect(pkg).toMatchObject({ name: slug, scripts: { sync: `browser-sync start -p '${created.url}'` } });
    expect(await readFile(path.join(themeDir, 'functions.php'), 'utf8')).toContain(`'${created.url}'`);
    expect(await readFile(path.join(themeDir, 'assets', 'logo.png'))).toEqual(STARTER_BINARY);
    expect(await readFile(path.join(themeDir, 'build-marker.txt'), 'utf8')).toBe(`built in ${await realpath(themeDir)}`);

    // a fresh git repository: one commit by Navette's author, no remote
    expect(git(themeDir, 'log', '--format=%an <%ae>|%s')).toBe('Navette <navette@example.invalid>|Initial commit from the Starter template');
    expect(git(themeDir, 'remote')).toBe('');

    // WordPress: the theme and the plugin are active, the mu-plugin is loaded
    const local = runtime.localTarget(created.site);
    const wpJson = async <T>(args: string[]): Promise<T> => JSON.parse((await local.wp([...args, '--format=json'], ctx, { readOnly: true })).stdout) as T;
    const themes = await wpJson<Array<{ name: string; status: string }>>(['theme', 'list']);
    expect(themes.find((t) => t.name === slug)?.status).toBe('active');
    expect((await local.wp(['eval', 'echo wp_get_theme()->get("Name");'], ctx, { readOnly: true })).stdout.trim()).toBe(name);
    const plugins = await wpJson<Array<{ name: string; status: string }>>(['plugin', 'list']);
    expect(plugins.find((p) => p.name === 'starter-helper')?.status).toBe('active');
    expect(plugins.find((p) => p.name === 'starter-mu')?.status).toBe('must-use');
    // the site's own plugins/index.php was kept (never overwritten)
    expect(await readFile(path.join(created.site.docroot, 'wp-content', 'plugins', 'index.php'), 'utf8')).not.toContain('boilerplate copy');

    // the site still answers, and the temp clone is gone
    expect(await httpCode(created.url)).toBe(200);
    expect(await readdir(tmp)).toEqual([]);
    expect(existsSync(path.join(themeDir, 'wp-content'))).toBe(false);
  });
});
