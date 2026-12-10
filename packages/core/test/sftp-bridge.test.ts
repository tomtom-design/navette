/*
 * DB bridge: generation, signing, and the generated PHP run by the local `php` binary (`php -S`):
 * signed requests pass; unsigned, tampered, stale, replayed and expired ones are refused; the client
 * removes the bridge after success, errors and cancellation.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BridgeClient,
  bridgeCanonicalString,
  bridgeStateFileName,
  generateBridge,
  isLoopbackHost,
  randomBridgeName,
  renderBridgePhp,
  SftpTransport,
  signBridgeRequest,
  transportDataFile,
} from '../src/index.js';
import type { BridgeFile, Environment, SftpHost, SftpSession, SftpTransportOptions } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { exists, PHP_BIN, startPhpHost } from './helpers/php-bridge-host.js';
import type { PhpHost } from './helpers/php-bridge-host.js';

const run = promisify(execFile);
const now = (): number => Math.floor(Date.now() / 1000);

describe('bridge generation and signing', () => {
  it('random 32-char names and secrets, expiry baked into the file', () => {
    const names = new Set(Array.from({ length: 200 }, () => randomBridgeName()));
    expect(names.size).toBe(200);
    for (const n of names) expect(n).toMatch(/^[a-z2-7]{32}$/);
    const b = generateBridge({ serverNow: 1_800_000_000 });
    expect(b.fileName).toBe(`${b.name}.php`);
    expect(b.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(b.expires).toBe(1_800_000_000 + 900);
    expect(b.source.startsWith('<?php\n')).toBe(true);
    expect(b.source).toContain(`define('NAVETTE_BRIDGE_EXPIRES', ${b.expires});`);
    expect(b.source).toContain(`define('NAVETTE_BRIDGE_NAME', '${b.name}');`);
    expect(b.source).toContain('hash_equals(');
    expect(b.source).not.toMatch(/\beval\s*\(/);
    expect(b.source).not.toContain('?>');
    expect(generateBridge({ serverNow: 1_800_000_000 }).secret).not.toBe(b.secret);
  });

  it('refuses unsafe template values', () => {
    const base = { name: 'a'.repeat(32), secret: 'b'.repeat(64), expires: 1, generatedAt: new Date() };
    expect(() => renderBridgePhp({ ...base, name: "x'; system('id'); //" })).toThrow();
    expect(() => renderBridgePhp({ ...base, secret: 'zz' })).toThrow();
    expect(() => renderBridgePhp({ ...base, expires: 1.5 })).toThrow();
  });

  it('signs action, flags, timestamp, nonce and the body hash; nothing in the URL', () => {
    const b = { name: 'n'.repeat(32), secret: 'a'.repeat(64) };
    const input = { action: 'export', timestamp: 1_800_000_000, nonce: 'c'.repeat(32), final: true, encoding: 'identity' as const, body: Buffer.from('{}') };
    const h = signBridgeRequest(b, input);
    expect(h['X-Navette-Signature']).toMatch(/^[a-f0-9]{64}$/);
    expect(bridgeCanonicalString(b.name, input).split('\n').slice(0, 7)).toEqual([
      'navette-bridge-v1',
      b.name,
      'export',
      '1800000000',
      'c'.repeat(32),
      '1',
      'identity',
    ]);
    const other = signBridgeRequest(b, { ...input, body: Buffer.from('{"tables":["x"]}') });
    expect(other['X-Navette-Signature']).not.toBe(h['X-Navette-Signature']);
    expect(new BridgeClient('https://example.test/sub/', generateBridge({ serverNow: 1 })).url).toMatch(/^https:\/\/example\.test\/sub\/[a-z2-7]{32}\.php$/);
  });

  it('state file name derives from the secret; a STALE answer corrects the clock only within ±1 h', async () => {
    expect(bridgeStateFileName('a'.repeat(64))).toMatch(/^\.nvb-[a-f0-9]{32}$/);
    expect(bridgeStateFileName('a'.repeat(64))).not.toBe(bridgeStateFileName('b'.repeat(64)));
    const stale = (offset: number): { calls: number[]; fetch: typeof fetch } => {
      const calls: number[] = [];
      return {
        calls,
        fetch: (_input, init) => {
          calls.push(Number(new Headers(init?.headers).get('X-Navette-Timestamp')));
          const body = JSON.stringify({ ok: false, code: 'STALE', error: 'stale', time: now() + offset });
          return Promise.resolve(new Response(body, { status: 403, headers: { 'content-type': 'application/json', 'x-navette-bridge': '1' } }));
        },
      };
    };
    const near = stale(600);
    await new BridgeClient('https://example.test', generateBridge({ serverNow: now() }), { fetch: near.fetch }).request('ping');
    expect(near.calls).toHaveLength(2);
    expect(near.calls[1]! - near.calls[0]!).toBeGreaterThanOrEqual(598);
    const far = stale(7200);
    const res = await new BridgeClient('https://example.test', generateBridge({ serverNow: now() }), { fetch: far.fetch }).request('ping');
    expect(far.calls).toHaveLength(1);
    expect(res.status).toBe(403);
  });

  it('loopback hosts', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '[::1]', 'app.localhost']) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ['example.com', '10.0.0.1', '128.0.0.1', 'localhost.example.com', '127.0.0.1.example.com']) expect(isLoopbackHost(h)).toBe(false);
  });
});

describe.skipIf(!PHP_BIN)('generated PHP (local php -S)', () => {
  let host: PhpHost;
  beforeAll(async () => {
    host = await startPhpHost();
  });
  afterAll(async () => {
    await host?.stop();
  });

  const deploy = async (opts: { expires?: number } = {}): Promise<{ file: BridgeFile; client: BridgeClient; path: string }> => {
    const file = generateBridge({ serverNow: now() });
    if (opts.expires !== undefined) {
      file.expires = opts.expires;
      file.source = renderBridgePhp({ name: file.name, secret: file.secret, expires: opts.expires, generatedAt: new Date() });
    }
    const p = path.join(host.docroot, file.fileName);
    await writeFile(p, file.source, { mode: 0o600 });
    return { file, client: new BridgeClient(host.url, file), path: p };
  };
  const post = (url: string, headers: Record<string, string>, body?: string): Promise<Response> =>
    fetch(url, { method: 'POST', headers, ...(body !== undefined ? { body } : {}) });

  it('passes php -l', async () => {
    const file = path.join(host.docroot, 'lint-me.txt');
    await writeFile(file, generateBridge({ serverNow: now() }).source);
    try {
      const { stdout } = await run(PHP_BIN!, ['-l', file]);
      expect(stdout).toMatch(/No syntax errors/);
    } finally {
      await rm(file, { force: true });
    }
  });

  it('answers a signed request and identifies itself', async () => {
    const { client, path: p } = await deploy();
    const res = await client.json<{ bridge: number; mysqli: boolean }>('ping');
    expect(res.bridge).toBe(1);
    expect(await exists(p)).toBe(true);
    await rm(p);
  });

  it('refuses unsigned, tampered, stale and replayed requests; GET is refused too', async () => {
    const { file, client, path: p } = await deploy();
    const sign = (o: Partial<{ ts: number; body: string; nonce: string; action: string }> = {}): Record<string, string> =>
      signBridgeRequest(file, {
        action: o.action ?? 'ping',
        timestamp: o.ts ?? now(),
        nonce: o.nonce ?? randomBytes(16).toString('hex'),
        final: false,
        encoding: 'identity',
        body: Buffer.from(o.body ?? ''),
      });
    const code = async (res: Response): Promise<[number, string | undefined]> => [res.status, ((await res.json()) as { code?: string }).code];

    expect(await code(await fetch(client.url))).toEqual([405, 'METHOD']);
    expect(await code(await post(client.url, {}))).toEqual([401, 'UNSIGNED']);
    // body changed after signing
    expect(await code(await post(client.url, sign({ body: '{}' }), '{"tables":["wp_users"]}'))).toEqual([403, 'BAD_SIGNATURE']);
    // action changed after signing
    expect(await code(await post(client.url, { ...sign(), 'X-Navette-Action': 'tables' }))).toEqual([403, 'BAD_SIGNATURE']);
    // wrong key
    const forged = signBridgeRequest({ name: file.name, secret: 'f'.repeat(64) }, { action: 'ping', timestamp: now(), nonce: 'a'.repeat(32), final: false, encoding: 'identity', body: Buffer.alloc(0) });
    expect(await code(await post(client.url, forged))).toEqual([403, 'BAD_SIGNATURE']);
    // malformed headers
    expect(await code(await post(client.url, { ...sign(), 'X-Navette-Nonce': 'xyz' }))).toEqual([400, 'BAD_REQUEST']);
    // timestamp outside the window (±120 s)
    expect(await code(await post(client.url, sign({ ts: now() - 3600 })))).toEqual([403, 'STALE']);
    expect(await code(await post(client.url, sign({ ts: now() + 200 })))).toEqual([403, 'STALE']);
    // replay: the same signed request twice
    const once = sign();
    expect((await post(client.url, once)).status).toBe(200);
    expect(await code(await post(client.url, once))).toEqual([403, 'REPLAY']);
    expect(await exists(p)).toBe(true);
    await rm(p);
  });

  it('an expired bridge refuses everything and deletes itself', async () => {
    const { client, path: p } = await deploy({ expires: now() - 1 });
    const res = await client.request('ping');
    expect(res.status).toBe(410);
    expect(((await res.json()) as { code: string }).code).toBe('EXPIRED');
    expect(await exists(p)).toBe(false);
  });

  it('X-Navette-Final deletes the bridge after the response', async () => {
    const { file, client, path: p } = await deploy();
    await client.json('ping', { final: true });
    expect(await exists(p)).toBe(false);
    expect(await exists(path.join(host.docroot, bridgeStateFileName(file.secret)))).toBe(false);
  });

  it('header values with a trailing newline are malformed ($ does not match before it)', async () => {
    const { file, path: p } = await deploy();
    const head = file.source.slice(0, file.source.indexOf('// ---- main'));
    const h = signBridgeRequest(file, { action: 'ping', timestamp: now(), nonce: 'a'.repeat(32), final: false, encoding: 'identity', body: Buffer.alloc(0) });
    const server = (action: string): string =>
      Buffer.from(
        JSON.stringify({
          REQUEST_METHOD: 'POST',
          HTTP_X_NAVETTE_ACTION: action,
          HTTP_X_NAVETTE_TIMESTAMP: h['X-Navette-Timestamp'],
          HTTP_X_NAVETTE_NONCE: h['X-Navette-Nonce'],
          HTTP_X_NAVETTE_FINAL: h['X-Navette-Final'],
          HTTP_X_NAVETTE_ENCODING: h['X-Navette-Encoding'],
          HTTP_X_NAVETTE_SIGNATURE: h['X-Navette-Signature'],
        }),
      ).toString('base64');
    const harness = path.join(host.docroot, `harness-${randomBytes(4).toString('hex')}.php`);
    const authenticate = async (action: string): Promise<unknown> => {
      await writeFile(
        harness,
        `${head}\n$_SERVER = array_merge($_SERVER, json_decode(base64_decode('${server(action)}'), true));\nnavette_bridge_authenticate();\necho json_encode(array('passed' => true));\n`,
      );
      return JSON.parse((await run(PHP_BIN!, [harness])).stdout);
    };
    try {
      expect(await authenticate('ping\n')).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(await authenticate('ping')).toEqual({ passed: true });
    } finally {
      await rm(harness, { force: true });
      await rm(p, { force: true });
      await rm(path.join(host.docroot, bridgeStateFileName(file.secret)), { force: true });
    }
  });

  it('keeps its request state in a file named from the secret, docroot first, never through a symlink', async () => {
    const { file, client, path: p } = await deploy();
    const state = path.join(host.docroot, bridgeStateFileName(file.secret));
    const tempState = path.join(tmpdir(), bridgeStateFileName(file.secret).slice(1));
    const victim = path.join(host.docroot, `victim-${randomBytes(3).toString('hex')}.txt`);
    await writeFile(victim, 'untouched');
    await symlink(victim, state);
    try {
      await client.json('ping');
      expect(await readFile(victim, 'utf8')).toBe('untouched');
      expect(await exists(tempState)).toBe(true); // fell back to the temp dir
      await rm(state);
      await client.json('ping');
      const st = await lstat(state);
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect((await readFile(state, 'utf8')).trim().split('\n')).toHaveLength(1);
    } finally {
      for (const f of [p, state, victim, tempState]) await rm(f, { force: true });
    }
  });

  it('a bridge that cannot delete itself says so, keeps its state and refuses every later request', async () => {
    const dir = path.join(host.docroot, `ro-${randomBytes(3).toString('hex')}`);
    await mkdir(dir);
    const file = generateBridge({ serverNow: now() });
    const p = path.join(dir, file.fileName);
    await writeFile(p, file.source, { mode: 0o600 });
    await chmod(dir, 0o555);
    const client = new BridgeClient(`${host.url}/${path.basename(dir)}`, file);
    const tempState = path.join(tmpdir(), bridgeStateFileName(file.secret).slice(1));
    try {
      expect(await client.json('cleanup', { final: true })).toEqual({ ok: true, deleted: false });
      expect(await exists(p)).toBe(true);
      expect(await readFile(tempState, 'utf8')).toMatch(/^closed$/m);
      const res = await client.request('ping');
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([410, 'CLOSED']);
      await chmod(dir, 0o755);
      await expect(client.json('cleanup', { final: true })).rejects.toMatchObject({ code: 'BRIDGE_CLOSED' }); // cleanup too: SFTP removes it
      expect(await exists(p)).toBe(true);
    } finally {
      await chmod(dir, 0o755);
      await rm(dir, { recursive: true, force: true });
      await rm(tempState, { force: true });
    }
  });

  it('a bridge that deletes itself answers deleted: true and removes its state', async () => {
    const { file, client, path: p } = await deploy();
    await client.json('ping');
    expect(await exists(path.join(host.docroot, bridgeStateFileName(file.secret)))).toBe(true);
    expect(await client.json('cleanup', { final: true })).toEqual({ ok: true, deleted: true });
    expect(await exists(p)).toBe(false);
    expect(await exists(path.join(host.docroot, bridgeStateFileName(file.secret)))).toBe(false);
  });

  describe('wp-config.php serving several environments is refused (CONFIG_UNSUPPORTED)', () => {
    const configOf = async (wpConfig: string): Promise<Record<string, unknown>> => {
      const dir = await mkdtemp(path.join(tmpdir(), 'navette-wpcfg-'));
      try {
        const file = generateBridge({ serverNow: now() });
        const head = file.source.slice(0, file.source.indexOf('// ---- main'));
        await writeFile(path.join(dir, 'wp-config.php'), wpConfig);
        await writeFile(path.join(dir, 'harness.php'), `${head}\necho json_encode(navette_bridge_config());\n`);
        return JSON.parse((await run(PHP_BIN!, [path.join(dir, 'harness.php')])).stdout) as Record<string, unknown>;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };
    const BASE = "define('DB_USER', 'u');\ndefine('DB_PASSWORD', 'p');\ndefine('DB_HOST', 'h');\n";

    it.each([
      ['a define repeated', "define('DB_NAME', 'staging');\ndefine('DB_NAME', 'production');\n", /DB_NAME is defined more than once/],
      [
        'if/else on the host name',
        "if ($_SERVER['HTTP_HOST'] === 'stg.example.com') {\n  define('DB_NAME', 'stg');\n} else {\n  define('DB_NAME', 'prod');\n}\n",
        /DB_NAME is defined conditionally/,
      ],
      ['an if without braces', "if (getenv('STAGING')) define('DB_NAME', 'stg');\ndefine('DB_CHARSET', 'utf8');\n", /DB_NAME is defined conditionally/],
      ['an else without braces', "define('DB_NAME', 'n');\nif (getenv('X')) $x = 1;\nelse define('DB_COLLATE', '');\n", /DB_COLLATE is defined conditionally/],
      ['alternative switch syntax', "switch (getenv('ENV')):\n  case 'stg':\n    define('DB_NAME', 'stg');\n    break;\nendswitch;\n", /DB_NAME is defined conditionally/],
      ['a short-circuit', "getenv('STAGING') && define('DB_NAME', 'stg');\n", /DB_NAME is defined conditionally/],
      ['a ternary', "define('DB_NAME', 'n');\n$stg ? define('WP_SITEURL', 'https://a.test') : null;\n", /WP_SITEURL is defined conditionally/],
      ['WP_HOME twice (upper-case DEFINE)', "define('DB_NAME', 'n');\ndefine('WP_HOME', 'https://a.test');\nDEFINE('WP_HOME', 'https://b.test');\n", /WP_HOME is defined more than once/],
      ['$table_prefix twice', "define('DB_NAME', 'n');\n$table_prefix = 'wp_';\n$table_prefix = 'stg_';\n", /\$table_prefix is assigned more than once/],
      ['$table_prefix appended', "define('DB_NAME', 'n');\n$table_prefix = 'wp_';\n$table_prefix .= 'x';\n", /\$table_prefix is assigned more than once/],
      ['$table_prefix in an if', "define('DB_NAME', 'n');\nif (getenv('STAGING')) { $table_prefix = 'stg_'; }\n", /\$table_prefix is assigned conditionally/],
    ])('%s', async (_name, body, message) => {
      expect(await configOf(`<?php\n${BASE}${body}`)).toMatchObject({ ok: false, code: 'CONFIG_UNSUPPORTED', error: expect.stringMatching(message) });
    });

    it('accepts one unconditional define each; comments, strings and other conditionals are fine', async () => {
      const cfg = await configOf(
        `<?php\n// define('DB_NAME', 'commented');\n$note = "define('DB_NAME', 'in a string'); $table_prefix = 'x_';";\n` +
          "if (isset($_SERVER['HTTP_X_FORWARDED_PROTO'])) { $_SERVER['HTTPS'] = 'on'; }\n" +
          `${BASE}define('DB_NAME', 'n');\n$table_prefix = 'nv_';\nif (!defined('ABSPATH')) { define('ABSPATH', __DIR__ . '/'); }\n`,
      );
      expect(cfg).toMatchObject({ name: 'n', user: 'u', password: 'p', host: 'h', prefix: 'nv_' });
    });
  });

  it('parses DB credentials and table prefix from wp-config.php without including it', async () => {
    const { file } = await deploy();
    const head = file.source.slice(0, file.source.indexOf('// ---- main'));
    const harness = path.join(host.docroot, `harness-${randomBytes(4).toString('hex')}.php`);
    await writeFile(harness, `${head}\necho json_encode(navette_bridge_config());\n`);
    try {
      const { stdout } = await run(PHP_BIN!, [harness], { env: { ...process.env, NAVETTE_TEST_DB_NAME: 'from_env' } });
      expect(JSON.parse(stdout)).toEqual({
        name: 'from_env',
        user: 'wordpress',
        password: "pa;ss)w'ord",
        host: '127.0.0.1:1',
        prefix: 'nv_',
        multisite: false,
        home: null,
        siteurl: null,
      });
    } finally {
      await rm(harness, { force: true });
      await rm(path.join(host.docroot, file.fileName), { force: true });
    }
  });
});

describe.skipIf(!PHP_BIN)('SftpTransport bridge cleanup (fake SFTP + php -S)', () => {
  let host: PhpHost;
  let home: string;
  let env: Environment;
  beforeAll(async () => {
    host = await startPhpHost();
    home = await mkdtemp(path.join(tmpdir(), 'navette-sftp-home-'));
    env = {
      id: 'env-sftp',
      name: 'staging',
      host: { type: 'sftp', host: '127.0.0.1', port: 1, user: 'u', root: host.remoteRoot, secretRef: 'keychain:navette.test/u', publicUrl: host.url },
    };
  });
  afterAll(async () => {
    await host?.stop();
    await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    expect(await host.extraFiles()).toEqual([]);
  });

  const transport = (extra: Partial<SftpTransportOptions> = {}, failUnlink = false): SftpTransport =>
    new SftpTransport(env, {
      home,
      secretResolver: { resolve: () => Promise.resolve('not-used') },
      openSession: () => Promise.resolve(host.session({ failUnlink })),
      ...extra,
    });

  it('removes the bridge after a DB error (no database here)', async () => {
    const t = transport();
    const ctx = createTestContext();
    try {
      await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' });
      await expect(t.probe(ctx)).rejects.toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' });
      const dest = path.join(home, 'dump.sql.gz');
      await expect(t.dbExport(dest, ctx)).rejects.toThrow(/database/i);
      expect(await exists(dest)).toBe(false);
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(t.leftoverBridges).toEqual([]);
  });

  it('removes the bridge when the job is cancelled while it is deployed', async () => {
    const ctx = createTestContext();
    const secrets: string[] = [];
    ctx.addSecret = (s) => {
      if (s) secrets.push(s);
    };
    let seen = '';
    const t = transport({
      onBridgeDeployed: (p) => {
        seen = p;
        ctx.abort();
      },
    });
    try {
      await expect(t.dbTables(ctx)).rejects.toThrow();
    } finally {
      await t.close();
    }
    expect(seen).toMatch(/^\/public_html\/[a-z2-7]{32}\.php$/);
    expect(await host.extraFiles()).toEqual([]); // the docroot state file included
    const secret = secrets.find((s) => /^[a-f0-9]{64}$/.test(s))!;
    expect(await exists(path.join(tmpdir(), bridgeStateFileName(secret).slice(1)))).toBe(false);
  });

  it('a bridge that deleted itself (final request) counts as removed even if SFTP delete fails', async () => {
    const t = transport({}, true);
    const ctx = createTestContext();
    try {
      const warnings = await t.flushCaches(ctx);
      expect(warnings).toEqual([expect.stringMatching(/wp-load\.php not found/)]);
      await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' });
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(ctx.lines.join('\n')).not.toMatch(/Could not delete the DB bridge/);
  });

  it('falls back to a signed cleanup request when the SFTP delete fails', async () => {
    const ctx = createTestContext();
    const t = transport({ onBridgeDeployed: () => ctx.abort() }, true);
    try {
      await expect(t.dbTables(ctx)).rejects.toThrow();
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(t.leftoverBridges).toEqual([]);
    expect(ctx.lines.join('\n')).not.toMatch(/Could not delete the DB bridge/);
  });

  const LABEL = 'sftp://u@127.0.0.1:1/public_html';
  // Storage key (bridgeEndpointKey: host + port + user + root), not the display label above.
  const KEY = 'u@127.0.0.1:1/public_html';
  const journalFile = (): string => transportDataFile('sftp_bridges.json', { home });
  const journal = async (): Promise<Record<string, unknown[]>> =>
    (JSON.parse(await readFile(journalFile(), 'utf8')) as { endpoints: Record<string, unknown[]> }).endpoints;

  it('reports a bridge it could not delete by any means, and deletes it at the next connection', async () => {
    const ctx = createTestContext();
    const t = transport({ onBridgeDeployed: () => ctx.abort(), fetch: () => Promise.reject(new Error('network down')) }, true);
    const leftovers: string[] = [];
    try {
      await expect(t.dbTables(ctx)).rejects.toThrow();
      leftovers.push(...t.leftoverBridges);
    } finally {
      await t.close();
    }
    expect(leftovers).toEqual([expect.stringMatching(/^\/public_html\/[a-z2-7]{32}\.php$/)]);
    const log = ctx.lines.join('\n');
    expect(log).toMatch(/Could not delete the DB bridge \/public_html\/[a-z2-7]{4}…\.php .*next connection/);
    expect(log).not.toContain(path.basename(leftovers[0]!));
    expect((await journal())[KEY]).toEqual([
      expect.objectContaining({ path: leftovers[0], stateFile: expect.stringMatching(/^\.nvb-[a-f0-9]{32}$/), pid: process.pid }),
    ]);
    expect(await host.extraFiles()).toEqual([path.basename(leftovers[0]!)]);

    const ctx2 = createTestContext();
    const t2 = transport();
    try {
      await t2.connect(ctx2);
    } finally {
      await t2.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(ctx2.lines.join('\n')).toMatch(/Deleted a DB bridge left behind by an earlier run on sftp:\/\/u@127\.0\.0\.1:1\/public_html \(\/public_html\/[a-z2-7]{4}…\.php\)/);
    expect(await journal()).toEqual({});
  });

  it('records the temp name of the upload before it starts; an upload lost midway leaves nothing behind', async () => {
    const seen: Array<{ temp: string | undefined; journal: string }> = [];
    let first = true;
    const t = transport({
      openSession: () => {
        const s = host.session();
        const write = s.writeFileAtomic.bind(s);
        let lost = false;
        return Promise.resolve(
          Object.create(s, {
            alive: { get: () => !lost && s.alive },
            writeFileAtomic: {
              value: async (p: string, data: Buffer, mode: number, opts: { temp?: string } = {}) => {
                seen.push({ temp: opts.temp, journal: await readFile(journalFile(), 'utf8').catch(() => '') });
                if (!first) return write(p, data, mode, opts);
                first = false;
                // The temp file is written, then the connection drops before the rename.
                await writeFile(path.join(host.docroot, path.posix.basename(opts.temp!)), data);
                lost = true;
                throw new Error('connection lost (test)');
              },
            },
          }) as SftpSession,
        );
      },
    });
    try {
      await expect(t.dbTables(createTestContext())).rejects.toThrow(/connection lost/);
    } finally {
      await t.close();
    }
    expect(seen[0]!.temp).toMatch(/^\/public_html\/\.[a-z2-7]{32}_php\.navette-[0-9a-f]{8}\.tmp$/);
    expect(seen[0]!.journal).toContain(`"tempFile": "${path.posix.basename(seen[0]!.temp!)}"`);
    expect(await host.extraFiles()).toEqual([]);
    expect(t.leftoverBridges).toEqual([]);
    expect(await journal()).toEqual({});
  });

  it('a leftover recorded under an old label no parser can read (IPv6 host, @ in the user name) is deleted at the next connection', async () => {
    const v6: Environment = { ...env, host: { ...(env.host as SftpHost), host: '::1', user: 'deploy@example.test' } };
    const name = `${'d'.repeat(32)}.php`;
    await writeFile(path.join(host.docroot, name), '<?php // leftover\n');
    const file = path.join(home, 'v6-bridges.json');
    const e = { path: `/public_html/${name}`, stateFile: `.nvb-${'e'.repeat(32)}`, expires: 1, pid: process.pid, recordedAt: '' };
    // The pre-T108 key: sftpEndpointLabel of that host (port 1), unbracketed.
    await writeFile(file, JSON.stringify({ version: 1, endpoints: { 'sftp://deploy@example.test@::1:1/public_html': [e] } }));
    const t = new SftpTransport(v6, { home, bridgeJournalFile: file, secretResolver: { resolve: () => Promise.resolve('x') }, openSession: () => Promise.resolve(host.session()) });
    const ctx = createTestContext();
    try {
      await t.connect(ctx);
    } finally {
      await t.close();
    }
    expect(await host.extraFiles()).toEqual([]);
    expect(ctx.lines.join('\n')).toMatch(/Deleted a DB bridge left behind by an earlier run/);
    expect((JSON.parse(await readFile(file, 'utf8')) as { endpoints: object }).endpoints).toEqual({});
  });

  it('a tampered bridge record never deletes anything but bridges', async () => {
    await mkdir(path.dirname(journalFile()), { recursive: true });
    const entry = { stateFile: `.nvb-${'a'.repeat(32)}`, expires: 1, pid: 999_999, recordedAt: '' };
    await writeFile(
      journalFile(),
      JSON.stringify({
        version: 1,
        endpoints: {
          [LABEL]: [
            { ...entry, path: '/public_html/wp-config.php' },
            { ...entry, path: '/public_html/index.php', stateFile: '../wp-config.php' },
            { ...entry, path: `/elsewhere/${'a'.repeat(32)}.php` },
          ],
        },
      }),
    );
    const t = transport();
    try {
      await t.connect(createTestContext());
    } finally {
      await t.close();
    }
    for (const f of ['wp-config.php', 'index.php']) expect(await exists(path.join(host.docroot, f))).toBe(true);
    expect(await journal()).toEqual({});
  });

  it('counts a cleanup answer only when the bridge reports its file deleted', async () => {
    // SFTP is lost right after the deploy: only the bridge's own answer can tell whether it is gone.
    let broken = false;
    const session = (): Promise<SftpSession> => {
      const s = host.session();
      const lost = (): Promise<never> => Promise.reject(new Error('connection lost (fake)'));
      return Promise.resolve(
        new Proxy(s, {
          get: (target, prop, recv): unknown => (broken && (prop === 'lstatMaybe' || prop === 'unlinkMaybe') ? lost : (Reflect.get(target, prop, recv) as unknown)),
        }),
      );
    };
    const notDeleted: typeof fetch = (input, init) => {
      if (new Headers(init?.headers).get('X-Navette-Action') !== 'cleanup') return fetch(input, init);
      const headers = { 'content-type': 'application/json', 'x-navette-bridge': '1' };
      return Promise.resolve(new Response(JSON.stringify({ ok: true, deleted: false }), { status: 200, headers }));
    };
    const run = async (f: typeof fetch | undefined): Promise<{ log: string; leftovers: string[] }> => {
      broken = false;
      const ctx = createTestContext();
      const t = transport({
        openSession: session,
        ...(f ? { fetch: f } : {}),
        onBridgeDeployed: () => {
          broken = true;
          ctx.abort();
        },
      });
      try {
        await expect(t.dbTables(ctx)).rejects.toThrow();
        return { log: ctx.lines.join('\n'), leftovers: t.leftoverBridges };
      } finally {
        broken = false;
        await t.close();
      }
    };
    const lying = await run(notDeleted);
    expect(lying.leftovers).toHaveLength(1);
    expect(lying.log).toMatch(/Could not delete the DB bridge .*connection lost/);
    expect(await host.extraFiles()).toEqual([]); // close() retried once SFTP was back

    const honest = await run(undefined); // the real bridge deletes itself: deleted: true
    expect(honest.leftovers).toEqual([]);
    expect(honest.log).not.toMatch(/Could not delete the DB bridge/);
    expect(await host.extraFiles()).toEqual([]);
  });

  describe('plain HTTP public URLs', () => {
    const viaHost: typeof fetch = (input, init) => fetch((input as string).replace('http://wp.example.test', host.url), init);
    const remote = (hostExtra: Partial<SftpHost>, envExtra: Partial<Environment> = {}): SftpTransport =>
      new SftpTransport(
        { ...env, ...envExtra, host: { ...(env.host as SftpHost), publicUrl: 'http://wp.example.test', ...hostExtra } },
        { home, secretResolver: { resolve: () => Promise.resolve('x') }, openSession: () => Promise.resolve(host.session()), fetch: viaHost },
      );
    const tables = async (t: SftpTransport): Promise<{ err: unknown; log: string }> => {
      const ctx = createTestContext();
      try {
        return { err: await t.dbTables(ctx).catch((e: unknown) => e), log: ctx.lines.join('\n') };
      } finally {
        await t.close();
      }
    };

    it('refused on a non-loopback host unless the host allows it; never for a protected environment', async () => {
      expect((await tables(remote({}))).err).toMatchObject({ code: 'SFTP_INSECURE_HTTP', message: expect.stringMatching(/plain HTTP/) });
      expect(await host.extraFiles()).toEqual([]); // refused before anything is uploaded

      const allowed = await tables(remote({ allowInsecureHttp: true }));
      expect(allowed.err).toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' }); // reached the bridge
      expect(allowed.log).toMatch(/plain HTTP \(allowed for this host\)/);

      expect((await tables(remote({ allowInsecureHttp: true }, { name: 'production' }))).err).toMatchObject({
        code: 'SFTP_INSECURE_HTTP',
        message: expect.stringMatching(/protected environment/),
      });
      expect((await tables(remote({ allowInsecureHttp: true }, { protected: true }))).err).toMatchObject({ code: 'SFTP_INSECURE_HTTP' });
      expect(await host.extraFiles()).toEqual([]);
    });
  });

  describe('www alias: the bridge reached through the home host (setBridgeUrl)', () => {
    /** Every URL requested; requests under `from` reach the php -S host, any other fails (no network). */
    const recording = (from: string): { urls: string[]; fetch: typeof fetch } => {
      const urls: string[] = [];
      return {
        urls,
        fetch: (input, init) => {
          const url = input as string;
          urls.push(url);
          return url.startsWith(`${from}/`) ? fetch(host.url + url.slice(from.length), init) : Promise.reject(new TypeError('fetch failed (test: unreachable)'));
        },
      };
    };
    const remote = (publicUrl: string, f: typeof fetch, hostExtra: Partial<SftpHost> = {}): SftpTransport =>
      new SftpTransport(
        { ...env, host: { ...(env.host as SftpHost), publicUrl, ...hostExtra } },
        { home, secretResolver: { resolve: () => Promise.resolve('x') }, openSession: () => Promise.resolve(host.session()), fetch: f },
      );

    it('every bridge request (server clock, ping, action, cleanup) goes to the bridge URL, public URL path kept; undefined restores the public URL', async () => {
      const rec = recording('http://www.wp.example.test/site');
      const t = remote('http://wp.example.test/site', rec.fetch, { allowInsecureHttp: true });
      const ctx = createTestContext();
      try {
        t.setBridgeUrl('http://www.wp.example.test/site');
        await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' }); // reached the bridge
        expect(rec.urls.length).toBeGreaterThanOrEqual(3);
        for (const u of rec.urls) expect(u).toMatch(/^http:\/\/www\.wp\.example\.test\/site\//);
        expect(ctx.lines.join('\n')).toMatch(/http:\/\/www\.wp\.example\.test\/site is plain HTTP \(allowed for this host\)/);

        t.setBridgeUrl(undefined);
        rec.urls.length = 0;
        await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'BRIDGE_UNREACHABLE' }); // the recorder only forwards www
        expect(rec.urls.length).toBeGreaterThan(0);
        for (const u of rec.urls) expect(u).toMatch(/^http:\/\/wp\.example\.test\/site\//);
      } finally {
        await t.close();
      }
      expect(await host.extraFiles()).toEqual([]);
      expect(t.leftoverBridges).toEqual([]);
    });

    it('the public URL rule applies to the URL actually used: plain HTTP there is refused without the opt-in', async () => {
      const rec = recording('http://www.wp.example.test');
      const t = remote('https://wp.example.test', rec.fetch);
      const ctx = createTestContext();
      try {
        t.setBridgeUrl('http://www.wp.example.test');
        await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'SFTP_INSECURE_HTTP', message: expect.stringMatching(/public URL http:\/\/www\.wp\.example\.test of staging is plain HTTP/) });
      } finally {
        await t.close();
      }
      expect(rec.urls).toEqual([]);
      expect(await host.extraFiles()).toEqual([]);
    });

    it('refuses a bridge URL that is neither the public URL host nor its www alias', async () => {
      const t = remote('https://wp.example.test', fetch);
      try {
        for (const u of ['https://other.example.test', 'https://shop.wp.example.test', 'https://www.wp.example.test:8443', 'not a url']) {
          expect(() => t.setBridgeUrl(u), u).toThrow(expect.objectContaining({ code: 'SYNC_BAD_REQUEST' }));
        }
        t.setBridgeUrl('https://www.wp.example.test');
        t.setBridgeUrl('https://wp.example.test');
        t.setBridgeUrl(undefined);
      } finally {
        await t.close();
      }
    });
  });

  it('ignores a Date header more than 1 h off; removes a bridge whose expiry does not match the server clock', async () => {
    const dateOff =
      (seconds: number): typeof fetch =>
      (input, init) =>
        init?.method === 'HEAD'
          ? Promise.resolve(new Response(null, { status: 200, headers: { date: new Date(Date.now() + seconds * 1000).toUTCString() } }))
          : fetch(input, init);
    const ctx = createTestContext();
    const t = transport({ fetch: dateOff(7200) });
    try {
      await expect(t.dbTables(ctx)).rejects.toMatchObject({ code: 'BRIDGE_DB_CONNECT_FAILED' });
    } finally {
      await t.close();
    }
    expect(ctx.lines.join('\n')).toMatch(/Date header is 7\d{3} s away from our clock .*ignoring it/);

    // 30 min ahead is believed: the bridge would live 45 min by the server's clock.
    const ctx2 = createTestContext();
    const t2 = transport({ fetch: dateOff(1800) });
    try {
      await expect(t2.dbTables(ctx2)).rejects.toMatchObject({ code: 'BRIDGE_CLOCK_MISMATCH' });
      expect(t2.leftoverBridges).toEqual([]);
    } finally {
      await t2.close();
    }
    expect(await host.extraFiles()).toEqual([]);
  });

  it('the job log never contains the bridge secret or full name', async () => {
    const ctx = createTestContext();
    const secrets: string[] = [];
    ctx.addSecret = (s) => {
      if (s) secrets.push(s);
    };
    const t = transport();
    try {
      await t.flushCaches(ctx);
    } finally {
      await t.close();
    }
    const bridgeSecret = secrets.find((s) => /^[a-f0-9]{64}$/.test(s));
    expect(bridgeSecret).toBeDefined();
    const log = ctx.lines.join('\n');
    expect(log).not.toContain(bridgeSecret!);
    expect(log).not.toMatch(/[a-z2-7]{32}\.php/);
  });

  describe('dbImport (import requests captured; ping/cleanup reach the real bridge)', () => {
    type Captured = { final: string; statements: string[] };
    const capture = (): { imports: Captured[]; fetch: typeof fetch } => {
      const imports: Captured[] = [];
      const fakeFetch: typeof fetch = (input, init) => {
        const h = new Headers(init?.headers);
        if (h.get('X-Navette-Action') !== 'import') return fetch(input, init);
        const raw = gunzipSync(Buffer.from(init!.body as Uint8Array));
        const statements: string[] = [];
        for (let off = 0; off < raw.length; ) {
          const len = raw.readUInt32BE(off);
          statements.push(raw.subarray(off + 4, off + 4 + len).toString());
          off += 4 + len;
        }
        imports.push({ final: h.get('X-Navette-Final')!, statements });
        const headers = { 'content-type': 'application/json', 'x-navette-bridge': '1' };
        return Promise.resolve(new Response(JSON.stringify({ ok: true, statements: statements.length }), { status: 200, headers }));
      };
      return { imports, fetch: fakeFetch };
    };
    const DUMP = [
      '/*!40101 SET NAMES utf8mb4 */;',
      "/*!40103 SET TIME_ZONE='+00:00' */;",
      'CREATE TABLE `wp_x` (id int);',
      'set autocommit=0;',
      ...Array.from({ length: 30 }, (_, i) => `INSERT INTO \`wp_x\` VALUES (${i});`),
      'commit;',
      '',
    ].join('\n');

    it.each(['dump.sql', 'dump.sql.gz'])('streams every statement in chunks, final flag on the last one only (%s)', async (name) => {
      const file = path.join(home, name);
      await writeFile(file, name.endsWith('.gz') ? gzipSync(DUMP) : DUMP);
      const { imports, fetch: f } = capture();
      const t = transport({ fetch: f, importChunkBytes: 200 });
      const ctx = createTestContext();
      try {
        await t.dbImport(file, ctx);
      } finally {
        await t.close();
      }
      expect(imports.length).toBeGreaterThan(2);
      expect(imports.map((c) => c.final)).toEqual([...imports.slice(1).map(() => '0'), '1']);
      const inserts = imports.flatMap((c) => c.statements.filter((s) => s.startsWith('INSERT')));
      expect(inserts).toEqual(Array.from({ length: 30 }, (_, i) => `INSERT INTO \`wp_x\` VALUES (${i})`));
      for (const c of imports.slice(1)) expect(c.statements.slice(0, 3)).toEqual(["/*!40101 SET NAMES utf8mb4 */", "/*!40103 SET TIME_ZONE='+00:00' */", 'set autocommit=0']);
      expect(ctx.lines.join('\n')).toMatch(/Remote database imported \(35 statements/);
      expect(await host.extraFiles()).toEqual([]);
    });

    it('refuses an import with no statements instead of reporting success', async () => {
      const file = path.join(home, 'empty.sql');
      await writeFile(file, '-- nothing here\n/* just comments */\n');
      const { imports, fetch: f } = capture();
      const t = transport({ fetch: f });
      try {
        await expect(t.dbImport(file, createTestContext())).rejects.toMatchObject({ code: 'DB_IMPORT_FAILED' });
      } finally {
        await t.close();
      }
      expect(imports).toEqual([]);
      expect(await host.extraFiles()).toEqual([]);
    });

    it('a cancel before the first chunk sends nothing and removes the bridge', async () => {
      const file = path.join(home, 'cancel.sql');
      await writeFile(file, DUMP);
      const { imports, fetch: f } = capture();
      const ctx = createTestContext();
      const t = transport({ fetch: f, onBridgeDeployed: () => ctx.abort() });
      try {
        await expect(t.dbImport(file, ctx)).rejects.toThrow(/Cancelled/);
      } finally {
        await t.close();
      }
      expect(imports).toEqual([]);
      expect(await host.extraFiles()).toEqual([]);
    });
  });

  it.each([
    ['an unsupported expression', "define( 'DB_NAME', my_secret_loader() );", /Cannot read DB_NAME/],
    [
      'a wp-config.php serving several environments',
      "if ( getenv('IS_STAGING') ) { define( 'DB_NAME', 'staging' ); } else { define( 'DB_NAME', 'production' ); }",
      /DB_NAME is defined conditionally .*several environments/,
    ],
  ])('probe refuses %s with BRIDGE_CONFIG_UNSUPPORTED', async (_name, replacement, message) => {
    const cfg = path.join(host.docroot, 'wp-config.php');
    const original = await readFile(cfg, 'utf8');
    await writeFile(cfg, original.replace("define( 'DB_NAME', getenv_docker('NAVETTE_TEST_DB_NAME', 'wordpress') );", replacement));
    const t = transport();
    try {
      await expect(t.probe(createTestContext())).rejects.toMatchObject({ code: 'BRIDGE_CONFIG_UNSUPPORTED', message: expect.stringMatching(message) });
    } finally {
      await t.close();
      await writeFile(cfg, original);
    }
    expect(await host.extraFiles()).toEqual([]);
  });
});
