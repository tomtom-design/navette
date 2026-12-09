/*
 * New site e2e (contract: .teams/shared/CONTRACTS.md#new-site) through the REAL DDEV runtime.
 *
 *   (a) blank WordPress: created in a scratch sites root (path with a space), home page 200, the admin
 *       password works and never reached a log line, title/locale as asked; an existing folder is refused;
 *       a failure rolls back (DDEV project + folder removed); the project is removed at the end.
 *   (b) clone of test/remotes `ssh-wp` as a WP Engine environment (gateway override, test key): full pull of
 *       files + database, environment attached in the registry. The remote is only read.
 *
 * Gated by NAVETTE_E2E=1. Needs Docker Desktop and DDEV; (b) also test/remotes up (it does NOT reset them).
 * Everything lives in a scratch dir (NAVETTE_E2E_DIR, default the OS temp dir) with random slugs; every
 * DDEV project created here is deleted in afterAll whatever happened. Never `ddev poweroff`, never touches
 * other projects.
 *
 *   NAVETTE_E2E=1 pnpm --filter @navette/core exec vitest run test/e2e/new-site.e2e.test.ts -t blank
 *   NAVETTE_E2E=1 NAVETTE_REMOTES_DIR=<main checkout>/test/remotes pnpm --filter @navette/core exec vitest run test/e2e/new-site.e2e.test.ts -t clone
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSite, DdevRuntime, NEW_SITE_STEPS, parseList, parseWpConfig, planNewSite, readSyncHistory, SiteRegistry } from '../../src/index.js';
import type { NewSiteInput, Site } from '../../src/index.js';
import { composeFile } from '../helpers/docker-local-target.js';
import { testCtx } from '../helpers/ctx.js';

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

async function curl(url: string): Promise<{ code: number; body: string }> {
  const u = new URL(url);
  const { stdout } = await run(
    'curl',
    ['-sk', '--max-time', '60', '--resolve', `${u.hostname}:${u.port || 443}:127.0.0.1`, '-w', '\n%{http_code}', `${url}/`],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const i = stdout.lastIndexOf('\n');
  return { code: Number(stdout.slice(i + 1)), body: stdout.slice(0, i) };
}

async function scratchDir(prefix: string): Promise<string> {
  const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
  const scratch = path.join(dir, `${prefix}-${randomBytes(3).toString('hex')}`);
  await mkdir(scratch, { recursive: true });
  return scratch;
}

describe.skipIf(!E2E)('new site e2e: blank WordPress in DDEV', () => {
  const hex = randomBytes(3).toString('hex');
  const slug = `e2e-new-${hex}`;
  const password = `pw ${randomBytes(6).toString('hex')} 'quoted' "dq" $HOME \`x\``;
  const name = `E2E Blank 'quoted' "dq" $HOME site`;
  let scratch: string;
  let sitesRoot: string;
  let registry: SiteRegistry;
  let runtime: DdevRuntime;
  let site: Site | undefined;
  const roots: string[] = [];

  const input = (over: Partial<NewSiteInput> = {}): NewSiteInput => ({
    name,
    slug,
    source: { kind: 'blank', locale: 'fr_FR', admin: { user: 'admin', email: 'admin@example.com', password } },
    ...over,
  });
  const opts = () => ({ runtime, registry, sitesRoot });

  beforeAll(async () => {
    scratch = await scratchDir('navette-new-site');
    sitesRoot = path.join(scratch, 'Sites Root');
    registry = new SiteRegistry({ dataDir: path.join(scratch, 'data') });
    runtime = new DdevRuntime({ listSites: () => registry.listSites() });
  });

  afterAll(async () => {
    for (const root of roots) await removeProject(runtime, root);
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    const left = await ddevProjectNames(runtime).catch(() => []);
    expect(left.filter((n) => n.startsWith(`e2e-new-${hex}`))).toEqual([]);
  }, 15 * MIN);

  it('creates a blank site: Local layout, DDEV, WordPress installed, home page 200, password works and never logged', { timeout: 20 * MIN }, async () => {
    const plan = await planNewSite(input(), opts());
    expect(plan.blockers).toEqual([]);
    expect(plan.root).toBe(path.join(sitesRoot, slug));
    roots.push(plan.root);
    const ctx = testCtx({ echo }); // raw lines: no secret redaction, so a leak would show
    const res = await createSite(plan, input(), ctx, opts());
    site = res.site;

    expect(res.url).toBe(plan.url);
    expect(ctx.lines.join('\n')).not.toContain(password);
    expect(JSON.stringify(res)).not.toContain(password);
    for (const id of ['folders', 'configure', 'start', 'download', 'install', 'verify'] as const) expect(ctx.lines).toContain(`info: == ${NEW_SITE_STEPS[id]}`);

    // Local layout + our wp-config; registry entry
    expect((await readdir(plan.root)).sort()).toEqual(['.ddev', 'app']);
    expect((await readdir(path.join(plan.root, 'app'))).sort()).toEqual(['public', 'sql']);
    expect(parseWpConfig(await readFile(path.join(plan.docroot, 'wp-config.php'), 'utf8')).constants.DB_NAME).toEqual({ kind: 'literal', value: 'db' });
    expect(await registry.requireSite(slug)).toMatchObject({ id: plan.siteId, name, root: plan.root, docroot: plan.docroot, localUrl: res.url });
    expect(await readFile(registry.filePath, 'utf8')).not.toContain(password);

    // WordPress: title (shell-hostile characters intact), locale, home URL, home page 200
    const local = runtime.localTarget(res.site);
    const wp = async (args: string[]): Promise<string> => (await local.wp(args, ctx)).stdout.trim();
    // WordPress stores the title esc_html()'d
    expect(await wp(['option', 'get', 'blogname'])).toBe(name.replace(/'/g, '&#039;').replace(/"/g, '&quot;'));
    expect(await wp(['option', 'get', 'home'])).toBe(res.url);
    const home = await curl(res.url);
    expect(home.code).toBe(200);

    // T83: WordPress.org may or may not have published French's core language pack for whatever is
    // "latest" today — either way the site is always the newest WordPress, always in the registry, and
    // WPLANG is always fr_FR (so a later update can pick up a pack that was not there yet); only whether
    // the pack is actually installed (home page truly in French vs just the lang attribute) differs.
    expect(await wp(['option', 'get', 'WPLANG'])).toBe('fr_FR');
    expect(home.body).toContain('lang="fr-FR"');
    if (res.warnings.length === 0) {
      // the pack was available: fully installed and active
      const languages = JSON.parse(await wp(['language', 'core', 'list', '--format=json'])) as Array<{ language: string; status: string }>;
      expect(languages).toEqual(expect.arrayContaining([expect.objectContaining({ language: 'fr_FR', status: 'active' })]));
    } else {
      // not published yet (or any other failure installing it): kept, English, one documented warning
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatch(/French \(France\)|fr_FR/);
    }

    // stdin reaches WP-CLI byte for byte (the path the password takes)
    const echoed = await local.wp(['eval', 'echo "SHA:" . sha1(rtrim(fgets(STDIN), "\\n"));'], ctx, { input: `${password}\n` });
    expect(echoed.stdout).toContain(`SHA:${createHash('sha1').update(password).digest('hex')}`);
    // ...and the typed password logs the admin in through wp-login.php, like a person would
    const pwFile = path.join(scratch, 'pw.txt');
    await writeFile(pwFile, password, { mode: 0o600 });
    const u = new URL(res.url);
    const login = await run(
      'curl',
      [
        '-sk', '--max-time', '60', '--resolve', `${u.hostname}:${u.port || 443}:127.0.0.1`, '-o', '/dev/null', '-D', '-',
        '-b', 'wordpress_test_cookie=WP%20Cookie%20check', '--data-urlencode', 'log=admin', '--data-urlencode', `pwd@${pwFile}`,
        '--data-urlencode', 'testcookie=1', `${res.url}/wp-login.php`,
      ],
      { maxBuffer: 1024 * 1024 },
    );
    await rm(pwFile);
    expect(login.stdout).toMatch(/^HTTP\/\S+ 302/m);
    expect(login.stdout).toMatch(/^set-cookie: wordpress_logged_in_/im);
    expect(await ddevProjectNames(runtime)).toContain(slug);
  });

  it('refuses an existing folder (with a suggestion) and a taken slug, touching nothing', { timeout: 10 * MIN }, async () => {
    // same input again: folder exists, slug taken in the registry and by the DDEV project
    const again = await planNewSite(input(), opts());
    expect(again.suggestedFolderName).toBe(`${slug}-2`);
    expect(again.blockers).toEqual([
      expect.stringContaining('already exists: use another folder name'),
      expect.stringContaining(`a site with slug "${slug}" already exists in Navette`),
      expect.stringContaining(`a DDEV project named "${slug}" already exists`),
    ]);
    const ctx = testCtx({ echo });
    await expect(createSite(again, input(), ctx, opts())).rejects.toMatchObject({ code: 'SITE_CREATE_DEST_EXISTS' });

    // a fresh slug whose folder is already there (someone else's)
    const other = `${slug}-own`;
    const theirs = path.join(sitesRoot, other);
    await mkdir(theirs, { recursive: true });
    await writeFile(path.join(theirs, 'notes.txt'), 'mine\n');
    const p = await planNewSite(input({ slug: other }), opts());
    expect(p.blockers).toEqual([expect.stringContaining(`${theirs} already exists`)]);
    await expect(createSite(p, input({ slug: other }), ctx, opts())).rejects.toMatchObject({
      code: 'SITE_CREATE_DEST_EXISTS',
      details: { suggestedFolderName: `${other}-2` },
    });
    expect(await readdir(theirs)).toEqual(['notes.txt']);
    expect(await ddevProjectNames(runtime)).not.toContain(other);
    expect((await registry.listSites()).map((s) => s.slug)).toEqual([slug]);
  });

  it('a failure rolls back: the DDEV project and the folder are removed, the registry untouched', { timeout: 15 * MIN }, async () => {
    const failing = `${slug}-fail`;
    const bad = input({ slug: failing, source: { kind: 'blank', wpVersion: '0.1', admin: { user: 'admin', email: 'a@example.com', password } } });
    const p = await planNewSite(bad, opts());
    expect(p.blockers).toEqual([]);
    roots.push(p.root);
    const ctx = testCtx({ echo });
    await expect(createSite(p, bad, ctx, opts())).rejects.toThrow();
    expect(ctx.lines.join('\n')).toContain(NEW_SITE_STEPS.download);
    await expect(stat(p.root)).rejects.toThrow();
    expect(await ddevProjectNames(runtime)).not.toContain(failing);
    expect((await registry.listSites()).map((s) => s.slug)).toEqual([slug]);
  });

  it('removes the DDEV project: ddev list no longer shows it', { timeout: 10 * MIN }, async () => {
    expect(site).toBeDefined();
    await runtime.remove(site!, testCtx({ echo }), { keepDatabase: false });
    expect(await ddevProjectNames(runtime)).not.toContain(slug);
  });
});

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string; url: string };
}

describe.skipIf(!E2E)('new site e2e: clone from ssh-wp as a WP Engine environment', () => {
  const hex = randomBytes(3).toString('hex');
  const slug = `e2e-clone-${hex}`;
  let scratch: string;
  let sitesRoot: string;
  let dataDir: string;
  let controlDir: string;
  let registry: SiteRegistry;
  let runtime: DdevRuntime;
  let input: NewSiteInput;
  let root: string | undefined;

  beforeAll(async () => {
    const conn = JSON.parse(await readFile(path.join(path.dirname(composeFile), 'connection.json'), 'utf8')) as Conn;
    scratch = await scratchDir('navette-new-clone');
    sitesRoot = path.join(scratch, 'Sites Root');
    dataDir = path.join(scratch, 'navette data');
    controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
    registry = new SiteRegistry({ dataDir });
    runtime = new DdevRuntime({ listSites: () => registry.listSites() });
    input = {
      name: 'E2E Clone',
      slug,
      source: {
        kind: 'environment',
        environment: {
          name: 'staging',
          url: conn.sshWp.url,
          host: {
            type: 'wpengine',
            install: 'testsite',
            gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user },
            ssh: { identityFile: conn.sshWp.keyPath, options: { IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' } },
          },
        },
      },
    };
  });

  afterAll(async () => {
    if (root) await removeProject(runtime, root);
    for (const d of [scratch, controlDir]) if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined);
    expect(await ddevProjectNames(runtime).catch(() => [])).not.toContain(slug);
  }, 15 * MIN);

  it('creates the site as a full copy of the environment (files + database) and attaches it', { timeout: 30 * MIN }, async () => {
    const plan = await planNewSite(input, { runtime, registry, sitesRoot });
    expect(plan.blockers).toEqual([]);
    expect(plan.source).toMatchObject({ kind: 'environment', envName: 'staging' });
    root = plan.root;
    const ctx = testCtx({ echo });
    const res = await createSite(plan, input, ctx, {
      runtime,
      registry,
      sitesRoot,
      transportOptions: { ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch') } },
    });
    for (const id of ['folders', 'configure', 'start', 'pull', 'verify'] as const) expect(ctx.lines).toContain(`info: == ${NEW_SITE_STEPS[id]}`);

    // registry: the environment is attached
    const site = await registry.requireSite(slug);
    expect(site.environments).toHaveLength(1);
    expect(site.environments[0]).toMatchObject({ name: 'staging', host: { type: 'wpengine', install: 'testsite' } });
    expect(res.site).toEqual(site);

    // the content is the remote's, URLs are local, the placeholder admin is gone (full DB)
    const local = runtime.localTarget(site);
    const wp = async (args: string[]): Promise<string> => (await local.wp(args, ctx)).stdout.trim();
    expect(await wp(['option', 'get', 'home'])).toBe(res.url);
    expect(await wp(['option', 'get', 'siteurl'])).toBe(res.url);
    expect(await wp(['post', 'list', '--post_type=post', '--field=post_title'])).toContain('SSH Remote Alpha Post');
    expect(await wp(['user', 'list', '--field=user_login'])).not.toContain('navette-placeholder');
    const home = await curl(res.url);
    expect(home.code).toBe(200);
    expect(home.body).toContain('SSH Remote Alpha Post');

    // files: the remote theme arrived; wp-config.php is the new site's own
    expect(await readFile(path.join(site.docroot, 'wp-content/themes/navette-test/style.css'), 'utf8')).toContain('Theme Name: Navette Test');
    expect(parseWpConfig(await readFile(path.join(site.docroot, 'wp-config.php'), 'utf8')).constants.DB_NAME).toEqual({ kind: 'literal', value: 'db' });

    // a pull's safety: local snapshot first, recorded in the sync history
    expect((await readdir(path.join(site.root, '.ddev', 'db_snapshots'))).some((f) => f.includes('pre-pull'))).toBe(true);
    const history = await readSyncHistory(dataDir, site.id);
    expect(history[0]).toMatchObject({ direction: 'pull', status: 'succeeded', envName: 'staging', db: { mode: 'full' } });
    expect(await readdir(controlDir)).toEqual([]);
  });
});
