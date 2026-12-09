/*
 * The prepend's WP Admin login hook (T73), run by the local `php` binary: `php -S` (several workers, so
 * requests really run at the same time) with the generated prepend as auto_prepend_file in front of a fake
 * WordPress that only has the API the hook uses and fires the pre-initialised `init` hooks the way
 * wp-includes/plugin.php does. Tokens are minted by the real adminLoginUrl into a scratch site's .ddev.
 * Skipped without a php binary (the e2e test runs the real thing in DDEV).
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADMIN_LOGIN_MAX_FUTURE_MS,
  adminLoginDir,
  adminLoginUrl,
  CONTAINER_ADMIN_LOGIN_DIR,
  generatePrepend,
  loginAllowedHosts,
  LOGIN_HOOK_MARKER,
  SiteSchema,
  writeProjectFiles,
} from '../src/index.js';
import type { RuntimeSiteStatus, Site, WpDbSettings } from '../src/index.js';
import { PHP_BIN } from './helpers/php-bridge-host.js';

const DB: WpDbSettings = { dbName: 'local', dbUser: 'root', dbPassword: "pa'ss\\word", source: 'wp-config', warnings: [] };

/** Just enough WordPress for the hook; `?echo_first=1` sends output before `init` (headers already sent). */
const FAKE_WORDPRESS = `<?php
class WP_User {
    public $ID; public $user_login; public $user_email; public $roles;
    public function __construct($id, $login, $email, $roles) { $this->ID = $id; $this->user_login = $login; $this->user_email = $email; $this->roles = $roles; }
}
function fake_users() {
    return array(
        new WP_User(1, 'editor-one', 'editor@example.test', array('editor')),
        new WP_User(5, 'admin-five', 'five@example.test', array('administrator')),
        new WP_User(2, 'admin-two', 'two@example.test', array('administrator')),
    );
}
function get_user_by($field, $value) {
    if ($value === 'explode') { throw new RuntimeException('boom'); }
    foreach (fake_users() as $u) {
        if (($field === 'login' && $u->user_login === $value) || ($field === 'email' && $u->user_email === $value) || ($field === 'id' && $u->ID === (int) $value)) { return $u; }
    }
    return false;
}
function get_users($args) {
    $ids = array();
    foreach (fake_users() as $u) { if (in_array($args['role'], $u->roles, true)) { $ids[] = (string) $u->ID; } }
    sort($ids, SORT_NUMERIC);
    return array_slice($ids, 0, $args['number']);
}
function is_multisite() { return false; }
function get_super_admins() { return array(); }
function wp_set_current_user($id) { header('X-Fake-Current: ' . $id); }
function wp_set_auth_cookie($id, $remember, $secure) { header('X-Fake-Login: ' . $id . ($remember ? ' remember' : '') . ($secure ? ' secure' : '')); }
function is_ssl() { return false; }
function admin_url() { return 'http://example.test/wp-admin/'; }
function wp_safe_redirect($location) { header('Location: ' . $location, true, 302); return true; }
if (isset($_GET['echo_first'])) { echo 'early output'; flush(); }
$init = isset($GLOBALS['wp_filter']['init']) ? $GLOBALS['wp_filter']['init'] : array();
ksort($init);
foreach ($init as $callbacks) { foreach ($callbacks as $cb) { call_user_func($cb['function']); } }
echo 'home page, init hooks: ' . count($init);
`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
  });
}

interface Server {
  url: string;
  stop(): void;
}

async function startServer(docroot: string, prepend: string, env: Record<string, string>): Promise<Server> {
  const port = await freePort();
  const child: ChildProcess = spawn(PHP_BIN!, ['-d', `auto_prepend_file=${prepend}`, '-S', `127.0.0.1:${port}`, '-t', docroot], {
    stdio: 'ignore',
    env: { PATH: process.env.PATH ?? '', PHP_CLI_SERVER_WORKERS: '6', ...env },
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${url}/index.php`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return { url, stop: () => child.kill('SIGTERM') };
}

interface RawAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/**
 * A GET with an explicit `Host` header, independent of the hostname/port actually dialled: `fetch()`
 * treats `Host` as a forbidden header and silently ignores it, so this is how the tests simulate the
 * DDEV router rewriting `Host` to the project's hostname (and, for the host-check tests, to the wrong one).
 */
async function rawGet(url: string, host: string): Promise<RawAnswer> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const iso = (offsetMs: number): string => new Date(Math.floor((Date.now() + offsetMs) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const running = { status: () => Promise.resolve<RuntimeSiteStatus>({ state: 'running', url: 'https://acme.ddev.site:8443' }) };

describe('generated login hook (text)', () => {
  const php = generatePrepend(DB);

  it('is part of every prepend, after the DB constants, for web requests on DDEV only', () => {
    expect(php).toContain(`// ${LOGIN_HOOK_MARKER}:`);
    expect(php.indexOf("define('DB_HOST', 'db');")).toBeLessThan(php.indexOf(LOGIN_HOOK_MARKER));
    expect(php).toContain("if (getenv('IS_DDEV_PROJECT') === 'true' && PHP_SAPI !== 'cli' && isset($_GET['navette_login'])");
    expect(php).toContain("$GLOBALS['wp_filter']['init'][0][] = array('accepted_args' => 0, 'function' => static function () {");
    expect(CONTAINER_ADMIN_LOGIN_DIR).toBe('/var/www/html/.ddev/navette-login');
    expect(php).toContain(`$file = '${CONTAINER_ADMIN_LOGIN_DIR}/' . $hash . '.json';`);
    // the claim is an exclusive rename (concurrent unlink() can succeed twice on macOS APFS)
    expect(php).toContain("if ($hash !== '' && @rename($file, $file . '.used')) {");
    expect(php).toContain("hash_equals($entry['hash'], $hash)");
    expect(php).toContain('wp_set_auth_cookie($user->ID, false, is_ssl());');
    // one file per token: no shared file, no lock, never a write into the docroot / wp-content
    expect(php).not.toMatch(/flock|fwrite|file_put_contents|wp-content|mkdir\(/);
  });

  it('can be left out (the prepend of before the hook)', () => {
    expect(generatePrepend(DB, { loginHook: false })).not.toContain('navette_login');
    expect(php.startsWith(generatePrepend(DB, { loginHook: false }))).toBe(true);
  });
});

describe.skipIf(!PHP_BIN)('generated login hook (local php -S)', () => {
  let base: string;
  let site: Site;
  let dir: string;
  let prependFile: string;
  let server: Server;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'navette-login-php-'));
    const root = path.join(base, 'acme');
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    await writeFile(path.join(docroot, 'wp-config.php'), "<?php\ndefine( 'DB_NAME', 'local' );\n");
    await writeFile(path.join(docroot, 'index.php'), FAKE_WORDPRESS);
    site = SiteSchema.parse({
      id: 'acme',
      slug: 'acme',
      name: 'Acme',
      root,
      docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
    });
    await writeProjectFiles(site);
    dir = adminLoginDir(site);
    // same hook, pointed at the host folder instead of the container path, same baked-in host list
    prependFile = path.join(base, 'harness-prepend.php');
    await writeFile(prependFile, generatePrepend(DB, { loginTokenDir: dir, loginHosts: loginAllowedHosts(site) }));
    server = await startServer(docroot, prependFile, { IS_DDEV_PROJECT: 'true' });
  });

  afterAll(async () => {
    server?.stop();
    await rm(base, { recursive: true, force: true });
  });

  // The project's own Host, as the DDEV router would send it (hostname + router port).
  const DEFAULT_HOST = 'acme.ddev.site:8443';

  const tokenOf = (url: string): string => new URL(url).searchParams.get('navette_login') ?? '';
  const mint = async (user?: string): Promise<string> =>
    tokenOf((await adminLoginUrl(site, { dataDir: base, runtime: running, ...(user ? { user } : {}) })).url);
  /** Everything in the token folder (claimed `.used` copies and temp files included: none may be left). */
  const tokenFiles = async (): Promise<string[]> => (await readdir(dir).catch(() => [] as string[])).sort();
  const writeToken = async (token: string, content: object): Promise<void> => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${sha256(token)}.json`), JSON.stringify(content), { mode: 0o600 });
  };
  const visit = async (query: string, host: string = DEFAULT_HOST) => {
    const r = await rawGet(`${server.url}/index.php${query}`, host);
    const header = (name: string): string | null => {
      const v = r.headers[name];
      return typeof v === 'string' ? v : Array.isArray(v) ? v[0] ?? null : null;
    };
    return { status: r.status, location: header('location'), login: header('x-fake-login'), body: r.body };
  };
  const login = (token: string, host?: string) => visit(`?navette_login=${encodeURIComponent(token)}`, host);

  it('passes php -l (the harness copy and the prepend writeProjectFiles wrote)', () => {
    for (const file of [prependFile, path.join(site.root, '.ddev', 'navette-prepend.php')]) {
      const r = spawnSync(PHP_BIN!, ['-l', file], { encoding: 'utf8' });
      expect(r.stdout).toContain('No syntax errors');
      expect(r.status).toBe(0);
    }
  });

  it('registers nothing without ?navette_login (the site is untouched)', async () => {
    await mint();
    const before = await tokenFiles();
    const r = await visit('');
    expect(r).toMatchObject({ status: 200, location: null, login: null });
    expect(r.body).toBe('home page, init hooks: 0');
    expect(await tokenFiles()).toEqual(before);
    await rm(dir, { recursive: true, force: true });
  });

  it('logs in the first administrator (lowest ID) once: the token file is gone, a reuse does not log in', async () => {
    const other = await mint();
    const token = await mint();
    const r = await login(token);
    expect(r).toMatchObject({ status: 302, location: 'http://example.test/wp-admin/', login: '2' });
    expect(await tokenFiles()).toEqual([`${sha256(other)}.json`]);
    expect(await login(token)).toMatchObject({ status: 302, location: 'http://example.test/wp-admin/', login: null });
    expect((await login(other)).login).toBe('2');
    expect(await tokenFiles()).toEqual([]);
  });

  it('logs in the requested user by login or email', async () => {
    expect((await login(await mint('editor-one'))).login).toBe('1');
    expect((await login(await mint('five@example.test'))).login).toBe('5');
    expect(await tokenFiles()).toEqual([]);
  });

  it('falls through (no login, token consumed) for an unknown user or a failing lookup', async () => {
    expect(await login(await mint('nobody'))).toMatchObject({ status: 302, login: null });
    expect(await login(await mint('explode'))).toMatchObject({ status: 302, login: null });
    expect(await tokenFiles()).toEqual([]);
  });

  it('does not log in with an expired, wrong, empty, array or oversized token', async () => {
    await writeToken('old', { hash: sha256('old'), expiresAt: iso(-5_000) });
    expect(await login('old')).toMatchObject({ status: 302, login: null });
    const live = await mint();
    for (const q of ['?navette_login=wrong', '?navette_login=', `?navette_login[]=${live}`, `?navette_login=${'x'.repeat(300)}`]) {
      expect((await visit(q)).login).toBeNull();
    }
    expect(await tokenFiles()).toEqual([`${sha256(live)}.json`]);
    expect((await login(live)).login).toBe('2');
  });

  it('(L1) does not log in with a token whose expiresAt claims to reach further than ADMIN_LOGIN_MAX_FUTURE_MS out, and still consumes it', async () => {
    await writeToken('far-future', { hash: sha256('far-future'), expiresAt: iso(ADMIN_LOGIN_MAX_FUTURE_MS + 5_000) });
    expect(await login('far-future')).toMatchObject({ status: 302, login: null });
    expect(await tokenFiles()).toEqual([]);
  });

  it("(L3) acts only for the project's own Host (case-insensitive, with or without the router port); a mismatched Host never touches the token", async () => {
    const token = await mint();
    expect(await login(token, 'evil.example.com')).toMatchObject({ status: 200, login: null });
    expect((await visit('', 'evil.example.com')).body).toBe('home page, init hooks: 0');
    expect(await tokenFiles()).toEqual([`${sha256(token)}.json`]); // untouched: the hook never ran
    // the right host, without a port, and the right host upper-cased with the router port, both work
    expect((await login(token, 'acme.ddev.site')).login).toBe('2');
    expect(await tokenFiles()).toEqual([]);
    const token2 = await mint();
    expect((await login(token2, 'ACME.DDEV.SITE:8443')).login).toBe('2');
    expect(await tokenFiles()).toEqual([]);
  });

  it('does not log in from a corrupt file or one whose stored hash is not the token’s (hash_equals)', async () => {
    await writeToken('swapped', { hash: sha256('something else'), expiresAt: iso(60_000) });
    expect(await login('swapped')).toMatchObject({ status: 302, login: null });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${sha256('corrupt')}.json`), '{not json', { mode: 0o600 });
    expect(await login('corrupt')).toMatchObject({ status: 302, login: null });
    expect(await tokenFiles()).toEqual([]);
  });

  it('does not log in when the token file cannot be claimed (a token that cannot be consumed is never used)', async () => {
    const token = await mint();
    await chmod(dir, 0o500);
    try {
      expect(await login(token)).toMatchObject({ status: 302, login: null });
    } finally {
      await chmod(dir, 0o700);
    }
    expect(await tokenFiles()).toEqual([`${sha256(token)}.json`]);
    expect((await login(token)).login).toBe('2');
  });

  it('(L3) claims the token even when output already happened, though it cannot log in (headers already sent); a second use fails', async () => {
    const token = await mint();
    const r = await visit(`?navette_login=${token}&echo_first=1`);
    expect(r).toMatchObject({ status: 200, login: null });
    expect(r.body.startsWith('early output')).toBe(true);
    // claimed above headers_sent(): gone, even though no cookie could be set
    expect(await tokenFiles()).toEqual([]);
    expect((await login(token)).login).toBeNull();
  });

  it('of concurrent requests with one token, exactly one logs in', async () => {
    for (let round = 0; round < 5; round++) {
      const token = await mint();
      const answers = await Promise.all(Array.from({ length: 8 }, () => login(token)));
      expect(answers.every((a) => a.status === 302)).toBe(true);
      expect(answers.filter((a) => a.login !== null).map((a) => a.login)).toEqual(['2']);
      expect(await tokenFiles()).toEqual([]);
    }
  });

  it('a token minted while another is being used never brings the used one back', async () => {
    for (let round = 0; round < 5; round++) {
      const used = await mint();
      const [a, b, ...minted] = await Promise.all([login(used), login(used), mint(), mint(), mint()]);
      expect([a.login, b.login].filter((l) => l !== null)).toEqual(['2']);
      expect(await tokenFiles()).not.toContain(`${sha256(used)}.json`);
      expect((await login(used)).login).toBeNull();
      for (const t of minted) expect((await login(t)).login).toBe('2');
      expect(await tokenFiles()).toEqual([]);
    }
  });

  it('does nothing outside DDEV (no IS_DDEV_PROJECT)', async () => {
    const plain = await startServer(site.docroot, prependFile, {});
    try {
      const token = await mint();
      const r = await fetch(`${plain.url}/index.php?navette_login=${token}`, { redirect: 'manual' });
      expect(r.status).toBe(200);
      expect(await r.text()).toBe('home page, init hooks: 0');
      expect(await tokenFiles()).toEqual([`${sha256(token)}.json`]);
    } finally {
      plain.stop();
    }
  });
});
