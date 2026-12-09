/*
 * One-click WP Admin login (T73) through the REAL DDEV runtime, on a throwaway WordPress site:
 * the URL logs in once (302 to /wp-admin/ + wordpress_logged_in_* cookie, then the dashboard answers 200), also
 * under concurrent requests and while other URLs are minted,
 * a reused or expired URL does not, --user logs in as that user, adminUsers lists the administrators,
 * a project configured before the hook gets it, and nothing named navette lands in the docroot.
 *
 * Gated by NAVETTE_E2E=1 (needs Docker Desktop + DDEV). Scratch dir: NAVETTE_E2E_DIR (default the OS temp dir).
 * The DDEV project is deleted in afterAll whatever happened. Never touches other projects.
 *
 *   NAVETTE_E2E=1 pnpm --filter @navette/core exec vitest run test/e2e/admin-login.e2e.test.ts
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminLoginDir, adminLoginUrl, adminUsers, DdevRuntime, generateFiles, generatePrepend, LOGIN_HOOK_MARKER, readWpConfig, resolveDbSettings, SiteSchema } from '../../src/index.js';
import type { Site } from '../../src/index.js';
import { testCtx } from '../helpers/ctx.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const MIN = 60_000;
const ctx = testCtx({ echo: process.env.NAVETTE_E2E_VERBOSE === '1' });

interface Answer {
  code: number;
  location: string;
  cookies: string[];
  body: string;
}

describe.skipIf(!E2E)('WP Admin login e2e (throwaway DDEV site)', () => {
  const hex = randomBytes(3).toString('hex');
  const slug = `e2e-login-${hex}`;
  let scratch: string;
  let site: Site;
  let runtime: DdevRuntime;
  let n = 0;

  /** One request, redirects NOT followed, cookies kept in `jar`. */
  const request = async (url: string, jar: string): Promise<Answer> => {
    const u = new URL(url);
    const body = path.join(scratch, `body-${n++}.html`);
    const { stdout } = await run(
      'curl',
      ['-sk', '--max-time', '60', '--resolve', `${u.hostname}:${u.port || 443}:127.0.0.1`, '-c', jar, '-b', jar, '-D', '-', '-o', body, url],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    const lines = stdout.split(/\r?\n/);
    const header = (name: string): string[] =>
      lines.filter((l) => l.toLowerCase().startsWith(`${name}:`)).map((l) => l.slice(name.length + 1).trim());
    return {
      code: Number(/^HTTP\/[\d.]+ (\d+)/.exec(lines[0] ?? '')?.[1]),
      location: header('location')[0] ?? '',
      cookies: header('set-cookie'),
      body: await readFile(body, 'utf8').catch(() => ''),
    };
  };
  const newJar = async (): Promise<string> => {
    const jar = path.join(scratch, `jar-${n++}.txt`);
    await writeFile(jar, '');
    return jar;
  };
  const loggedInAs = (a: Answer): string | undefined =>
    a.cookies.map((c) => /^wordpress_logged_in_[0-9a-f]+=([^%;]+)%7C/.exec(c)?.[1]).find((v) => v !== undefined);
  const siteUrl = (): string => new URL(site.localUrl).origin;
  /** Everything in `.ddev/navette-login/` (claimed copies included). */
  const tokenFiles = async (): Promise<string[]> => (await readdir(adminLoginDir(site)).catch(() => [] as string[])).sort();
  const mint = async (user?: string): Promise<string> => (await adminLoginUrl(site, { dataDir: scratch, runtime, ...(user ? { user } : {}) })).url;

  beforeAll(async () => {
    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette e2e-login-${hex}`);
    const root = path.join(scratch, slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    await writeFile(
      path.join(docroot, 'wp-config.php'),
      `<?php
define( 'DB_NAME', 'local' );
define( 'DB_USER', 'root' );
define( 'DB_PASSWORD', 'root' );
define( 'DB_HOST', 'localhost' );
define( 'DB_CHARSET', 'utf8' );
define( 'DB_COLLATE', '' );
$table_prefix = 'wp_';
define( 'WP_DEBUG', false );
if ( ! defined( 'ABSPATH' ) ) { define( 'ABSPATH', __DIR__ . '/' ); }
require_once ABSPATH . 'wp-settings.php';
`,
    );
    site = SiteSchema.parse({
      id: slug,
      slug,
      name: slug,
      root,
      docroot,
      localUrl: `https://${slug}.ddev.site:8443`,
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
    });
    runtime = new DdevRuntime({ listSites: () => Promise.resolve([site]) });
    await runtime.ensureProject(site, ctx);
    const st = await runtime.start(site, ctx);
    expect(st.state).toBe('running');
    const t = runtime.localTarget(site);
    await t.wp(['core', 'download'], ctx, { timeoutMs: 10 * MIN });
    await t.wp(['db', 'create'], ctx);
    await t.wp(
      ['core', 'install', `--url=${siteUrl()}`, '--title=E2E', '--admin_user=admin', '--admin_password=admin-pw-e2e', '--admin_email=a@example.com', '--skip-email'],
      ctx,
      { timeoutMs: 5 * MIN },
    );
    await t.wp(['user', 'create', 'editor-one', 'editor@example.com', '--role=editor', '--user_pass=x-e2e-pw'], ctx);
    await t.wp(['user', 'create', 'admin-two', 'admin2@example.com', '--role=administrator', '--display_name=Admin Two', '--user_pass=x-e2e-pw'], ctx);
  }, 20 * MIN);

  afterAll(async () => {
    if (runtime && site) {
      await runtime.remove(site, testCtx(), { keepDatabase: false }).catch(() => undefined);
      await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
    }
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }, 10 * MIN);

  it('the generated prepend passes php -l in the web container', async () => {
    const r = await runtime.cli.ddev(['exec', '--raw', '--', 'php', '-l', '/var/www/html/.ddev/navette-prepend.php'], { cwd: site.root });
    expect(r.stdout).toContain('No syntax errors');
  });

  it('adminUsers lists the administrators (read-only WP-CLI)', async () => {
    const users = await adminUsers(site, { runtime });
    expect(users).toEqual([
      { login: 'admin', displayName: 'admin', email: 'a@example.com' },
      { login: 'admin-two', displayName: 'Admin Two', email: 'admin2@example.com' },
    ]);
  });

  it('the URL logs the first administrator in once: 302 to /wp-admin/ with a login cookie, then the dashboard', async () => {
    const { url } = await adminLoginUrl(site, { dataDir: scratch, runtime });
    expect(url.startsWith(`${siteUrl()}/?navette_login=`)).toBe(true);
    const jar = await newJar();
    const first = await request(url, jar);
    expect(first.code).toBe(302);
    expect(first.location).toBe(`${siteUrl()}/wp-admin/`);
    expect(loggedInAs(first)).toBe('admin');
    const dashboard = await request(`${siteUrl()}/wp-admin/`, jar);
    expect(dashboard.code).toBe(200);
    expect(dashboard.body).toContain('Dashboard');

    // reused: no login; WP Admin then sends the visitor to the normal login page
    const jar2 = await newJar();
    const again = await request(url, jar2);
    expect(again.code).toBe(302);
    expect(loggedInAs(again)).toBeUndefined();
    const wpAdmin = await request(`${siteUrl()}/wp-admin/`, jar2);
    expect(wpAdmin.code).toBe(302);
    expect(wpAdmin.location).toContain('/wp-login.php');
    expect(await tokenFiles()).toEqual([]);
  });

  it('an expired URL does not log in (and its file is gone)', async () => {
    const { url, expiresAt } = await adminLoginUrl(site, { dataDir: scratch, runtime, now: () => new Date(Date.now() - 2 * MIN) });
    expect(Date.parse(expiresAt)).toBeLessThan(Date.now());
    const r = await request(url, await newJar());
    expect(r.code).toBe(302);
    expect(loggedInAs(r)).toBeUndefined();
    expect(await tokenFiles()).toEqual([]);
  });

  it('--user logs in as that user (login or email); an unknown user is not logged in', async () => {
    const asEditor = await adminLoginUrl(site, { dataDir: scratch, runtime, user: 'editor-one' });
    expect(loggedInAs(await request(asEditor.url, await newJar()))).toBe('editor-one');
    const byEmail = await adminLoginUrl(site, { dataDir: scratch, runtime, user: 'admin2@example.com' });
    expect(loggedInAs(await request(byEmail.url, await newJar()))).toBe('admin-two');
    const ghost = await adminLoginUrl(site, { dataDir: scratch, runtime, user: 'nobody' });
    const r = await request(ghost.url, await newJar());
    expect(r.code).toBe(302);
    expect(loggedInAs(r)).toBeUndefined();
  });

  it('of concurrent requests with one URL (real PHP-FPM workers), exactly one logs in', async () => {
    for (let round = 0; round < 3; round++) {
      const url = await mint();
      const jars = await Promise.all(Array.from({ length: 8 }, () => newJar()));
      const answers = await Promise.all(jars.map((jar) => request(url, jar)));
      expect(answers.every((a) => a.code === 302)).toBe(true);
      expect(answers.map(loggedInAs).filter((u) => u !== undefined)).toEqual(['admin']);
      expect(await tokenFiles()).toEqual([]);
    }
  });

  it('a URL minted while another is being used never brings the used one back', async () => {
    const used = await mint();
    const [a, b, ...minted] = await Promise.all([request(used, await newJar()), request(used, await newJar()), mint(), mint(), mint()]);
    expect([loggedInAs(a), loggedInAs(b)].filter((u) => u !== undefined)).toEqual(['admin']);
    expect(loggedInAs(await request(used, await newJar()))).toBeUndefined();
    for (const url of minted) expect(loggedInAs(await request(url, await newJar()))).toBe('admin');
    expect(await tokenFiles()).toEqual([]);
  });

  it('an older Navette prepend (no hook) is regenerated whole at the first login URL, and it works at once', async () => {
    const prepend = path.join(site.root, '.ddev', 'navette-prepend.php');
    const db = resolveDbSettings(await readWpConfig(site.docroot));
    await writeFile(prepend, generatePrepend(db, { loginHook: false }));
    // the old prepend still serves the site
    expect((await request(`${siteUrl()}/`, await newJar())).code).toBe(200);
    const { url } = await adminLoginUrl(site, { dataDir: scratch, runtime });
    expect(await readFile(prepend, 'utf8')).toBe((await generateFiles(site)).prependPhp);
    expect(await readFile(prepend, 'utf8')).toContain(LOGIN_HOOK_MARKER);
    // opcache revalidates PHP files every couple of seconds
    await new Promise((r) => setTimeout(r, 3_000));
    expect(loggedInAs(await request(url, await newJar()))).toBe('admin');
  });

  it('nothing named navette was written into the docroot', async () => {
    const files = await readdir(site.docroot, { recursive: true });
    expect(files.filter((f) => /navette/i.test(String(f)))).toEqual([]);
  });

  it('is unavailable once the site is stopped', async () => {
    await runtime.stop(site, ctx);
    await expect(adminLoginUrl(site, { dataDir: scratch, runtime })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    await expect(adminUsers(site, { runtime })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
  });
});
