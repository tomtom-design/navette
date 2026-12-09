/*
 * One-click WP Admin login (T73): adminLoginUrl / adminUsers against a scratch site folder and a fake runtime,
 * and the guarantee that a sync never carries the token files or the prepend (both live in `<root>/.ddev`).
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADMIN_LOGIN_MAX_FUTURE_MS,
  ADMIN_LOGIN_TTL_MS,
  adminLoginDir,
  adminLoginUrl,
  adminUsers,
  buildFilterRules,
  filterArgs,
  generateFiles,
  generatePrepend,
  GENERATED_MARKER,
  loginAllowedHosts,
  LOGIN_HOOK_MARKER,
  normalizeSelectedPaths,
  parseAdminUsers,
  refreshLoginHook,
  resolveDbSettings,
  readWpConfig,
  selectPaths,
  SiteSchema,
  writeProjectFiles,
} from '../src/index.js';
import type { LocalTarget, RuntimeSiteStatus, Site } from '../src/index.js';
import { LocalTreeFs, walkTree } from '../src/transports/shared/tree.js';

let base: string;
let site: Site;
const NOW = new Date('2026-12-09T10:00:00.250Z');
const running = (url?: string) => ({ status: () => Promise.resolve<RuntimeSiteStatus>({ state: 'running', ...(url ? { url } : {}) }) });
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function makeSite(root: string, docroot: string): Site {
  return SiteSchema.parse({
    id: 'acme',
    slug: 'acme',
    name: 'Acme',
    root,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [],
  });
}

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-admin-login-'));
  const root = path.join(base, 'acme');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(docroot, { recursive: true });
  await writeFile(path.join(docroot, 'wp-config.php'), "<?php\ndefine( 'DB_NAME', 'local' );\ndefine( 'DB_USER', 'root' );\ndefine( 'DB_PASSWORD', 'root' );\n");
  site = makeSite(root, docroot);
  await writeProjectFiles(site);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const tokenOf = (url: string): string => new URL(url).searchParams.get('navette_login') ?? '';
const names = async (): Promise<string[]> => (await readdir(adminLoginDir(site)).catch(() => [] as string[])).sort();
const tokenFile = (token: string): string => path.join(adminLoginDir(site), `${sha256(token)}.json`);
const readToken = async (token: string): Promise<unknown> => JSON.parse(await readFile(tokenFile(token), 'utf8'));
const ago = async (file: string, ms: number): Promise<void> => {
  const t = new Date(Date.now() - ms);
  await utimes(file, t, t);
};

describe('adminLoginUrl', () => {
  it('returns <local https URL>/?navette_login=<32 random bytes, base64url>; only the SHA-256 is stored, one 0600 file per token', async () => {
    const r = await adminLoginUrl(site, { dataDir: base, runtime: running('https://acme.ddev.site:8443'), now: () => NOW });
    expect(r.url).toMatch(/^https:\/\/acme\.ddev\.site:8443\/\?navette_login=[A-Za-z0-9_-]{43}$/);
    const token = tokenOf(r.url);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(r.expiresAt).toBe('2026-12-09T10:01:00Z');
    expect(Date.parse(r.expiresAt) - NOW.getTime()).toBeLessThanOrEqual(ADMIN_LOGIN_TTL_MS);

    expect(adminLoginDir(site)).toBe(path.join(site.root, '.ddev', 'navette-login'));
    expect((await stat(adminLoginDir(site))).mode & 0o777).toBe(0o700);
    expect(await names()).toEqual([`${sha256(token)}.json`]);
    expect((await stat(tokenFile(token))).mode & 0o777).toBe(0o600);
    expect(await readFile(tokenFile(token), 'utf8')).not.toContain(token);
    expect(await readToken(token)).toEqual({ hash: sha256(token), expiresAt: '2026-12-09T10:01:00Z' });
  });

  it('stores the requested user (trimmed); a blank one means the first administrator', async () => {
    const a = tokenOf((await adminLoginUrl(site, { dataDir: base, user: '  editor-one ', runtime: running(), now: () => NOW })).url);
    const b = tokenOf((await adminLoginUrl(site, { dataDir: base, user: '   ', runtime: running(), now: () => NOW })).url);
    expect(await readToken(a)).toMatchObject({ user: 'editor-one' });
    expect(await readToken(b)).not.toHaveProperty('user');
    await expect(adminLoginUrl(site, { dataDir: base, user: 'bad\nname', runtime: running() })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_FAILED' });
  });

  it('gives a new token every time and prunes only expired files (live ones are never rewritten)', async () => {
    const one = tokenOf((await adminLoginUrl(site, { dataDir: base, runtime: running(), now: () => NOW })).url);
    const two = tokenOf((await adminLoginUrl(site, { dataDir: base, runtime: running(), now: () => new Date(NOW.getTime() + 30_000) })).url);
    expect(one).not.toBe(two);
    const twoBefore = await stat(tokenFile(two));
    // 61 s later the first one has expired: pruned on the next mint; the second is untouched
    const three = tokenOf((await adminLoginUrl(site, { dataDir: base, runtime: running(), now: () => new Date(NOW.getTime() + 61_000) })).url);
    expect(await names()).toEqual([tokenFile(two), tokenFile(three)].map((f) => path.basename(f)).sort());
    expect((await stat(tokenFile(two))).mtimeMs).toBe(twoBefore.mtimeMs);
  });

  it('prunes unreadable, claimed and temp leftovers by age only; files that are not token files stay', async () => {
    const dir = adminLoginDir(site);
    await mkdir(dir, { recursive: true });
    const h = (s: string): string => sha256(s);
    const oldCorrupt = path.join(dir, `${h('a')}.json`);
    const newCorrupt = path.join(dir, `${h('b')}.json`);
    const oldUsed = path.join(dir, `${h('c')}.json.used`);
    const oldTemp = path.join(dir, `.${h('d')}.json.123.abcdef012345.tmp`);
    const other = path.join(dir, 'README.txt');
    for (const f of [oldCorrupt, newCorrupt, oldUsed, oldTemp, other]) await writeFile(f, '{oops');
    for (const f of [oldCorrupt, oldUsed, oldTemp, other]) await ago(f, 2 * ADMIN_LOGIN_TTL_MS);
    const token = tokenOf((await adminLoginUrl(site, { dataDir: base, runtime: running() })).url);
    expect(await names()).toEqual([path.basename(newCorrupt), path.basename(tokenFile(token)), 'README.txt'].sort());
  });

  it("uses the runtime's URL, else site.localUrl (as Open Site does)", async () => {
    // a different port on the same project hostname proves the runtime's own URL wins
    const custom = await adminLoginUrl(site, { dataDir: base, runtime: running('https://acme.ddev.site:9999') });
    expect(custom.url.startsWith('https://acme.ddev.site:9999/?navette_login=')).toBe(true);
    const fallback = await adminLoginUrl(site, { dataDir: base, runtime: running() });
    expect(fallback.url.startsWith('https://acme.ddev.site:8443/?navette_login=')).toBe(true);
  });

  it('is unavailable unless the site is a running Navette DDEV site served over https, on one of its own DDEV hosts', async () => {
    const stopped = { status: () => Promise.resolve<RuntimeSiteStatus>({ state: 'stopped' }) };
    const failing = { status: () => Promise.reject(new Error('docker down')) };
    await expect(adminLoginUrl(site, { dataDir: base, runtime: stopped })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE', message: expect.stringMatching(/not running/) });
    await expect(adminLoginUrl(site, { dataDir: base, runtime: failing })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    await expect(adminLoginUrl(site, { dataDir: base, runtime: running('http://acme.ddev.site:8080') })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    // (L3) a URL whose host isn't one of this project's DDEV hosts is refused, even though it is https
    await expect(adminLoginUrl(site, { dataDir: base, runtime: running('https://evil.example.com:8443') })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    expect(await names()).toEqual([]);

    const bare = makeSite(path.join(base, 'bare'), path.join(base, 'bare', 'public'));
    await expect(adminLoginUrl(bare, { dataDir: base, runtime: running() })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE', message: expect.stringMatching(/not set up/) });
    await expect(stat(adminLoginDir(bare))).rejects.toThrow();
    await expect(stat(adminLoginDir(site))).rejects.toThrow();
  });

  it('loginAllowedHosts: the default <slug>.ddev.site plus whatever localUrl adds (additional_hostnames / additional_fqdns)', () => {
    expect(loginAllowedHosts(site)).toEqual(['acme.ddev.site']);
    expect(loginAllowedHosts({ slug: 'acme', localUrl: 'https://other.acme.ddev.site:8443' })).toEqual(['acme.ddev.site', 'other.acme.ddev.site']);
    expect(loginAllowedHosts({ slug: 'acme', localUrl: 'https://acme.test:8443' })).toEqual(['acme.ddev.site', 'acme.test']);
  });

  it('prunes a token file whose expiresAt claims to reach past ADMIN_LOGIN_MAX_FUTURE_MS, same as PHP refuses it', async () => {
    const dir = adminLoginDir(site);
    await mkdir(dir, { recursive: true });
    const farFuture = sha256('far-future');
    await writeFile(
      path.join(dir, `${farFuture}.json`),
      JSON.stringify({ hash: farFuture, expiresAt: new Date(NOW.getTime() + ADMIN_LOGIN_MAX_FUTURE_MS + 5_000).toISOString() }),
      { mode: 0o600 },
    );
    const token = tokenOf((await adminLoginUrl(site, { dataDir: base, runtime: running(), now: () => NOW })).url);
    expect(await names()).toEqual([path.basename(tokenFile(token))]);
  });

  it('fails with ADMIN_LOGIN_FAILED when the token file cannot be written (and never says the token)', async () => {
    await writeFile(adminLoginDir(site), 'not a folder');
    const err = (await adminLoginUrl(site, { dataDir: base, runtime: running() }).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('ADMIN_LOGIN_FAILED');
    expect(err.message).not.toMatch(/navette_login=/);
  });

  it("regenerates an older Navette prepend (GENERATED_MARKER, no current hook) from the site's data, like ensureProject", async () => {
    const prepend = path.join(site.root, '.ddev', 'navette-prepend.php');
    const db = resolveDbSettings(await readWpConfig(site.docroot));
    // written by an older Navette, with DB settings that differ from today's wp-config.php
    const old = generatePrepend({ ...db, dbPassword: 'older' }, { loginHook: false });
    expect(old).toContain(GENERATED_MARKER);
    await writeFile(prepend, old);
    await adminLoginUrl(site, { dataDir: base, runtime: running() });
    const now = await readFile(prepend, 'utf8');
    expect(now).toBe((await generateFiles(site)).prependPhp);
    expect(now).toContain(LOGIN_HOOK_MARKER);
    // already current: left as is
    const { mtimeMs } = await stat(prepend);
    await adminLoginUrl(site, { dataDir: base, runtime: running() });
    expect((await stat(prepend)).mtimeMs).toBe(mtimeMs);
  });

  it("refreshLoginHook regenerates the prepend when its baked-in host list is stale (site.localUrl's hostname changed)", async () => {
    const prepend = path.join(site.root, '.ddev', 'navette-prepend.php');
    const before = await readFile(prepend, 'utf8');
    expect(before).toContain("array('acme.ddev.site')");

    // same root, a site.localUrl that now adds a hostname (as if the site had been reconfigured)
    const movedHost: Site = { ...site, localUrl: 'https://acme.test:8443' };
    expect(await refreshLoginHook(movedHost)).toBe('refreshed');
    const after = await readFile(prepend, 'utf8');
    expect(after).not.toBe(before);
    expect(after).toContain("array('acme.ddev.site', 'acme.test')");

    // baked-in list now matches: a second call is a no-op
    expect(await refreshLoginHook(movedHost)).toBe('current');
    expect(await readFile(prepend, 'utf8')).toBe(after);
  });

  it('refuses (ADMIN_LOGIN_UNAVAILABLE) a prepend that is not Navette’s, or none, and leaves it alone', async () => {
    const prepend = path.join(site.root, '.ddev', 'navette-prepend.php');
    const mine = "<?php\n// hand-written\ndefine('DB_HOST', 'db');\n";
    await writeFile(prepend, mine);
    await expect(adminLoginUrl(site, { dataDir: base, runtime: running() })).rejects.toMatchObject({
      code: 'ADMIN_LOGIN_UNAVAILABLE',
      message: expect.stringMatching(/not written by Navette/),
    });
    expect(await readFile(prepend, 'utf8')).toBe(mine);
    await rm(prepend);
    await expect(adminLoginUrl(site, { dataDir: base, runtime: running() })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    await expect(stat(prepend)).rejects.toThrow();
    expect(await names()).toEqual([]);
  });
});

describe('adminUsers', () => {
  const target = (stdout: string | Error) => {
    const calls: Array<{ args: string[]; opts: unknown; signal: AbortSignal | undefined }> = [];
    const wp: LocalTarget['wp'] = (args, ctx, opts) => {
      calls.push({ args, opts, signal: ctx?.signal });
      return stdout instanceof Error ? Promise.reject(stdout) : Promise.resolve({ stdout, stderr: '', exitCode: 0, durationMs: 1 } as never);
    };
    return { calls, runtime: { ...running(), localTarget: () => ({ wp }) as unknown as LocalTarget } };
  };

  it('lists administrators through read-only WP-CLI (PHP notices before the JSON are ignored)', async () => {
    const { calls, runtime } = target(
      'PHP Notice: something in a plugin\n[{"user_login":"admin-two","display_name":"Admin Two","user_email":"two@example.test"},{"user_login":"admin-five","display_name":"Five","user_email":"five@example.test"}]\n',
    );
    const signal = new AbortController().signal;
    expect(await adminUsers(site, { runtime, signal })).toEqual([
      { login: 'admin-two', displayName: 'Admin Two', email: 'two@example.test' },
      { login: 'admin-five', displayName: 'Five', email: 'five@example.test' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.slice(0, 3)).toEqual(['user', 'list', '--role=administrator']);
    expect(calls[0]?.args).toContain('--format=json');
    expect(calls[0]?.opts).toMatchObject({ readOnly: true });
    expect(calls[0]?.signal).toBe(signal);
  });

  it('is unavailable when the site is stopped, WP-CLI fails or prints no list', async () => {
    const stopped = { status: () => Promise.resolve<RuntimeSiteStatus>({ state: 'stopped' }), localTarget: () => ({}) as LocalTarget };
    await expect(adminUsers(site, { runtime: stopped })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    await expect(adminUsers(site, { runtime: target(new Error('wp failed')).runtime })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    await expect(adminUsers(site, { runtime: target('Error: Error establishing a database connection.').runtime })).rejects.toMatchObject({
      code: 'ADMIN_LOGIN_UNAVAILABLE',
    });
  });

  it('parseAdminUsers: empty list, missing fields, garbage', () => {
    expect(parseAdminUsers('[]')).toEqual([]);
    expect(parseAdminUsers('[{"user_login":"solo"}]')).toEqual([{ login: 'solo', displayName: 'solo', email: '' }]);
    expect(parseAdminUsers('nothing')).toBeUndefined();
    expect(parseAdminUsers('[{"display_name":"no login"}]')).toBeUndefined();
  });
});

describe('the token file and the prepend are never synced', () => {
  const TOKEN = `.ddev/navette-login/${'a'.repeat(64)}.json`;
  const SECRET_PATHS = ['.ddev', '.ddev/navette-login', TOKEN, `${TOKEN}.used`, '.ddev/navette-prepend.php', '.ddev/php', '.ddev/php/navette.ini', '.ddev/navette.json'];
  const HOSTILE_IGNORE = '!.ddev\n!/.ddev/\n!.ddev/**\n!navette-login/\n!*.json\n!*.used\n!navette-prepend.php\n!**/.ddev/**\n';

  for (const direction of ['push', 'pull'] as const) {
    it(`${direction}: no rule list (defaults + ignore files re-including them + --files naming them) selects .ddev/ (docroot = site root)`, () => {
      const dirs = new Set(['.ddev', '.ddev/navette-login', '.ddev/php', 'wp-content']);
      const all = [...SECRET_PATHS, 'index.php', 'wp-content', 'wp-content/x.php'];
      for (const paths of [[], [TOKEN, '.ddev/navette-prepend.php'], ['.ddev/navette-login'], ['.ddev'], ['wp-content', '.ddev/php']]) {
        const rules = buildFilterRules({ direction, ignoreFiles: [{ name: '.navette-ignore', text: HOSTILE_IGNORE }], paths });
        const selected = selectPaths(rules, all, dirs);
        expect(selected.filter((p) => p === '.ddev' || p.startsWith('.ddev/'))).toEqual([]);
        // rsync gets the same list, the .ddev exclude before any include
        const args = filterArgs(rules);
        const ddevExclude = args.indexOf('--exclude=.ddev');
        const firstInclude = args.findIndex((a) => a.startsWith('--include='));
        expect(ddevExclude).toBeGreaterThanOrEqual(0);
        expect(firstInclude).toBeGreaterThan(ddevExclude);
      }
    });
  }

  it('the SFTP/FTP manifest walk of a docroot that is the site root never lists .ddev/', async () => {
    const root = site.root;
    await adminLoginUrl(site, { dataDir: base, runtime: running() });
    await writeFile(path.join(root, 'index.php'), '<?php');
    for (const direction of ['push', 'pull'] as const) {
      const rules = buildFilterRules({ direction, ignoreFiles: [{ name: '.navette-ignore', text: HOSTILE_IGNORE }], paths: [] });
      const { manifest } = await walkTree(new LocalTreeFs(root), rules);
      expect([...manifest.keys()]).toContain('index.php');
      expect([...manifest.keys()].filter((p) => p === '.ddev' || p.startsWith('.ddev/'))).toEqual([]);
    }
  });

  it('a docroot-relative plan cannot reach <root>/.ddev from a docroot below the root', () => {
    expect(path.relative(site.docroot, adminLoginDir(site)).startsWith('..')).toBe(true);
    expect(() => normalizeSelectedPaths([`../../.ddev/navette-login/${'a'.repeat(64)}.json`])).toThrow(/relative to the docroot/);
    expect(() => new LocalTreeFs(site.docroot).abs('../../.ddev/navette-prepend.php')).toThrow(/Unsafe relative path/);
  });
});

describe('.ddev/.gitignore (L7: never git the login token folder or the generated prepend)', () => {
  const gitignorePath = (): string => path.join(site.root, '.ddev', '.gitignore');

  it('writeProjectFiles creates it with the Navette-managed block', async () => {
    const text = await readFile(gitignorePath(), 'utf8');
    expect(text).toMatch(/^# navette:begin\n[\s\S]*\/navette-login\/\n\/navette-prepend\.php\n# navette:end\n$/);
  });

  it('is idempotent: writing again (writeProjectFiles or refreshLoginHook) does not touch the file', async () => {
    const before = await stat(gitignorePath());
    await writeProjectFiles(site);
    expect((await stat(gitignorePath())).mtimeMs).toBe(before.mtimeMs);
    await adminLoginUrl(site, { dataDir: base, runtime: running() });
    expect((await stat(gitignorePath())).mtimeMs).toBe(before.mtimeMs);
  });

  it("preserves the user's own lines, wherever the Navette block sits, and rewrites only that block", async () => {
    await writeFile(gitignorePath(), 'node_modules/\n# navette:begin\nold stuff\n# navette:end\n*.log\n');
    await writeProjectFiles(site);
    const text = await readFile(gitignorePath(), 'utf8');
    expect(text).toBe(
      ['node_modules/', '# navette:begin', '# Generated by Navette: WP Admin login tokens and the generated prepend, never meant for git.', '/navette-login/', '/navette-prepend.php', '# navette:end', '*.log', ''].join(
        '\n',
      ),
    );
  });

  it('creates the block (appended) in a .gitignore that lacked it, keeping the existing lines', async () => {
    await writeFile(gitignorePath(), 'README-only.txt\n');
    await adminLoginUrl(site, { dataDir: base, runtime: running() });
    const text = await readFile(gitignorePath(), 'utf8');
    expect(text.startsWith('README-only.txt\n')).toBe(true);
    expect(text).toContain('# navette:begin');
    expect(text).toContain('# navette:end');
  });
});
