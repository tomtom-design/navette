import { describe, expect, it, vi } from 'vitest';
import { createWpeApiClient, EnvironmentSchema, parseRetryAfter, resolveInstallCandidates, SecretError, serializeError } from '../src/index.js';
import type { WpeApiClientOptions, WpeApiSettings } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';

const BASE = 'https://api.test/v1';
const PASSWORD = 's3cret-Pa$$';
const SETTINGS: WpeApiSettings = { user: 'user-1', password: 'op://Private/WPE API/credential', notificationEmail: 'ops@example.com' };
const TOKEN = Buffer.from(`user-1:${PASSWORD}`).toString('base64');

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string | null;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function install(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `id-${name}`,
    name,
    account: { id: 'acc-1' },
    php_version: '8.2',
    status: 'active',
    site: { id: 'site-acme' },
    cname: `${name}.wpengine.com`,
    environment: 'production',
    primary_domain: `${name}.example.com`,
    is_multisite: false,
    ...extra,
  };
}

/** Mock fetch: handlers are tried in order; the first returning a Response wins (one-shot unless `sticky`). */
function mockApi(...handlers: Array<Handler | { sticky: Handler }>) {
  const calls: Call[] = [];
  const queue = [...handlers];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin + url.pathname.slice(0, 3)).toBe(`${BASE.slice(0, -3)}/v1`);
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace(/^\/v1/, ''),
      query: Object.fromEntries(url.searchParams),
      auth: headers.get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    expect(init?.redirect).toBe('error');
    const next = queue[0];
    if (!next) throw new Error(`unexpected call ${call.method} ${call.path}`);
    if (typeof next === 'function') {
      queue.shift();
      return next(call);
    }
    return next.sticky(call);
  });
  return { calls, fetch: fetchMock as unknown as typeof fetch };
}

function client(api: { fetch: typeof fetch }, opts: Partial<WpeApiClientOptions> & { settings?: WpeApiSettings } = {}) {
  const resolveSecret = vi.fn((ref: string) => {
    expect(ref).toBe(SETTINGS.password);
    return Promise.resolve(PASSWORD);
  });
  const sleeps: number[] = [];
  const c = createWpeApiClient(opts.settings ?? SETTINGS, {
    fetch: api.fetch,
    baseUrl: BASE,
    resolveSecret,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...opts,
  });
  return { c, resolveSecret, sleeps };
}

async function rejection(p: Promise<unknown>): Promise<Error & { code?: string; status?: number }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { code?: string; status?: number };
  }
  throw new Error('expected a rejection');
}

function expectNoCredentials(err: unknown): void {
  const text = JSON.stringify(serializeError(err, { includeStack: true })) + String(err);
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain(TOKEN);
}

describe('createWpeApiClient', () => {
  it('validates settings without echoing them and resolves secrets lazily', async () => {
    expect(() => createWpeApiClient({ user: 'user-1', password: 'plain-password-oops' }, { fetch: vi.fn() as unknown as typeof fetch })).toThrow(
      expect.objectContaining({ code: 'WPE_API_SETTINGS_INVALID', message: expect.not.stringContaining('plain-password-oops') as unknown }),
    );
    const api = mockApi({ sticky: () => json(200, { previous: null, next: null, count: 2, results: [{ id: 'a', name: 'a', nickname: 'a' }, { id: 'b' }] }) });
    const { c, resolveSecret } = client(api);
    expect(resolveSecret).not.toHaveBeenCalled();
    const ctx = createTestContext();
    const secrets: string[] = [];
    ctx.addSecret = (s) => void (s && secrets.push(s));
    expect(await c.testConnection({ ctx })).toEqual({ ok: true, accountCount: 2 });
    expect(api.calls[0]).toMatchObject({ method: 'GET', path: '/accounts', query: { limit: '100', offset: '0' }, auth: `Basic ${TOKEN}` });
    expect(secrets).toEqual(expect.arrayContaining([PASSWORD, TOKEN]));
    await c.testConnection();
    expect(resolveSecret).toHaveBeenCalledTimes(1);
  });

  it('resolves the user id too when it is a reference', async () => {
    const api = mockApi(() => json(200, { next: null, results: [] }));
    const resolveSecret = vi.fn((ref: string) => Promise.resolve(ref.startsWith('keychain:') ? 'pw' : 'uid-9\n'));
    const c = createWpeApiClient({ user: 'op://Private/WPE/username', password: 'keychain:navette.wpengine.api/uid-9' }, { fetch: api.fetch, baseUrl: BASE, resolveSecret });
    await c.testConnection();
    expect(api.calls[0]!.auth).toBe(`Basic ${Buffer.from('uid-9:pw').toString('base64')}`);
  });

  it('propagates secret errors and retries the resolution on the next call', async () => {
    const api = mockApi({ sticky: () => json(200, { next: null, results: [] }) });
    const resolveSecret = vi
      .fn<(ref: string) => Promise<string>>()
      .mockRejectedValueOnce(new SecretError('SECRET_OP_CANCELLED', '1Password access was not approved'))
      .mockResolvedValue(PASSWORD);
    const c = createWpeApiClient(SETTINGS, { fetch: api.fetch, baseUrl: BASE, resolveSecret });
    await expect(c.testConnection()).rejects.toMatchObject({ code: 'SECRET_OP_CANCELLED' });
    expect(api.calls).toHaveLength(0);
    await expect(c.testConnection()).resolves.toMatchObject({ ok: true });
  });
});

describe('listInstalls', () => {
  it('follows limit/offset pages until `next` is null and maps the fields', async () => {
    const api = mockApi(
      (c) => {
        expect(c.query).toEqual({ limit: '100', offset: '0' });
        return json(200, { previous: null, next: `${BASE}/installs?limit=100&offset=2`, count: 3, results: [install('acmeprod'), install('acmestg', { environment: 'staging' })] });
      },
      (c) => {
        expect(c.query).toEqual({ limit: '100', offset: '2' });
        return json(200, {
          previous: `${BASE}/installs?limit=100&offset=0`,
          next: null,
          count: 3,
          results: [install('other', { site: null, environment: null, primary_domain: null, php_version: null })],
        });
      },
    );
    const { c } = client(api);
    const all = await c.listInstalls();
    expect(all.map((i) => i.name)).toEqual(['acmeprod', 'acmestg', 'other']);
    expect(all[0]).toEqual({
      id: 'id-acmeprod',
      name: 'acmeprod',
      environment: 'production',
      siteId: 'site-acme',
      primaryDomain: 'acmeprod.example.com',
      cname: 'acmeprod.wpengine.com',
      phpVersion: '8.2',
      status: 'active',
    });
    expect(all[2]).toEqual({ id: 'id-other', name: 'other', environment: null, siteId: null, cname: 'other.wpengine.com', status: 'active' });
  });

  it('filters by WP Engine site id; resolveInstallCandidates puts the matching environment first', async () => {
    const page = () =>
      json(200, {
        next: null,
        results: [install('acmeprod'), install('acmedev', { environment: 'development' }), install('acmestg', { environment: 'staging' }), install('zz', { site: { id: 'x' } })],
      });
    const api = mockApi(page, page);
    const { c } = client(api);
    expect((await c.listInstalls({ siteId: 'site-acme' })).map((i) => i.name)).toEqual(['acmeprod', 'acmedev', 'acmestg']);
    const env = EnvironmentSchema.parse({ id: 'env-stg', name: 'staging', host: { type: 'wpengine', wpeSiteId: 'site-acme' } });
    expect((await resolveInstallCandidates(c, env)).map((i) => i.name)).toEqual(['acmestg', 'acmedev', 'acmeprod']);
    const noSite = EnvironmentSchema.parse({ id: 'env-x', name: 'staging', host: { type: 'wpengine' } });
    expect(await resolveInstallCandidates(c, noSite)).toEqual([]);
    expect(api.calls).toHaveLength(2);
  });

  it('rejects an unexpected response shape', async () => {
    const { c } = client(mockApi(() => json(200, { results: [{ name: 'no-id' }] })));
    await expect(c.listInstalls()).rejects.toMatchObject({ code: 'WPE_API_HTTP', message: expect.stringMatching(/Unexpected response shape/) as unknown });
  });
});

describe('errors', () => {
  it.each([
    [401, 'WPE_API_AUTH', /rejected the credentials/],
    [403, 'WPE_API_AUTH', /not allowed/],
    [404, 'WPE_API_NOT_FOUND', /HTTP 404/],
    [500, 'WPE_API_HTTP', /HTTP 500/],
  ])('HTTP %i → %s, credentials never echoed', async (status, code, message) => {
    // A (hypothetical) server echoing the credentials must not leak them either. Sticky: a 401 retries once.
    const api = mockApi({ sticky: () => json(status, { message: `Bad Credentials for user-1:${PASSWORD} (${TOKEN})` }) });
    const { c } = client(api);
    const err = await rejection(c.testConnection());
    expect(err).toMatchObject({ code, status });
    expect(err.message).toMatch(message);
    expectNoCredentials(err);
    // A 401 is retried once (fresh credentials); every other status is not.
    expect(api.calls.length).toBe(status === 401 ? 2 : 1);
  });

  it('network failures and timeouts → WPE_API_NETWORK', async () => {
    const failing = vi.fn(() => Promise.reject(new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.test') })));
    const { c } = client({ fetch: failing });
    const err = await rejection(c.testConnection());
    expect(err).toMatchObject({ code: 'WPE_API_NETWORK' });
    expect(err.message).toMatch(/ENOTFOUND/);

    const hanging = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)))) as unknown as typeof fetch;
    const { c: slow } = client({ fetch: hanging }, { requestTimeoutMs: 50 });
    await expect(slow.testConnection()).rejects.toMatchObject({ code: 'WPE_API_NETWORK', message: expect.stringMatching(/did not answer/) as unknown });
  });

  it('429: honours Retry-After once, then WPE_API_RATE_LIMITED', async () => {
    const ok = () => json(200, { next: null, count: 1, results: [{ id: 'a' }] });
    const limited = (retryAfter?: string) => () =>
      json(429, { message: 'Too many requests' }, retryAfter !== undefined ? { 'retry-after': retryAfter } : {});

    const a = client(mockApi(limited('3'), ok));
    expect(await a.c.testConnection()).toEqual({ ok: true, accountCount: 1 });
    expect(a.sleeps).toEqual([3000]);

    const b = client(mockApi(limited('1'), limited('1')));
    const err = await rejection(b.c.testConnection());
    expect(err).toMatchObject({ code: 'WPE_API_RATE_LIMITED', status: 429 });
    expect(err.message).toMatch(/Too many requests/);
    expect(b.sleeps).toEqual([1000]);

    const noHeader = client(mockApi(limited()));
    await expect(noHeader.c.testConnection()).rejects.toMatchObject({ code: 'WPE_API_RATE_LIMITED' });
    expect(noHeader.sleeps).toEqual([]);

    const tooLong = client(mockApi(limited('3600')));
    await expect(tooLong.c.testConnection()).rejects.toMatchObject({ code: 'WPE_API_RATE_LIMITED', details: { retryAfterMs: 3_600_000 } });
    expect(tooLong.sleeps).toEqual([]);
  });

  it('parseRetryAfter reads seconds and HTTP dates', () => {
    expect(parseRetryAfter('5', 0)).toBe(5000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter('soon', 0)).toBeUndefined();
    expect(parseRetryAfter(null, 0)).toBeUndefined();
  });
});

describe('401: evicts the cached credentials and retries once', () => {
  it('a stale resolved password gets a 401; eviction + re-resolving (now fresh) makes the retry succeed; the resolver ran twice', async () => {
    const api = mockApi(
      () => json(401, { message: 'Bad Credentials' }),
      () => json(200, { next: null, count: 1, results: [{ id: 'a' }] }),
      () => json(200, { next: null, count: 1, results: [{ id: 'a' }] }),
    );
    const resolveSecret = vi
      .fn<(ref: string) => Promise<string>>()
      .mockResolvedValueOnce('stale-password')
      .mockResolvedValueOnce(PASSWORD);
    const evictSecret = vi.fn<(ref: string) => void>();
    const c = createWpeApiClient(SETTINGS, { fetch: api.fetch, baseUrl: BASE, resolveSecret, evictSecret });

    expect(await c.testConnection()).toEqual({ ok: true, accountCount: 1 });

    expect(api.calls).toHaveLength(2);
    expect(api.calls[0]!.auth).toBe(`Basic ${Buffer.from(`user-1:stale-password`).toString('base64')}`);
    expect(api.calls[1]!.auth).toBe(`Basic ${TOKEN}`);
    expect(resolveSecret).toHaveBeenCalledTimes(2);
    expect(evictSecret).toHaveBeenCalledTimes(1);
    expect(evictSecret).toHaveBeenCalledWith(SETTINGS.password);

    // The now-fresh credentials are cached: a further call does not resolve or evict again.
    await c.testConnection();
    expect(resolveSecret).toHaveBeenCalledTimes(2);
    expect(evictSecret).toHaveBeenCalledTimes(1);
  });

  it('also evicts the user id when it is a reference, not when it is a plain API user id', async () => {
    const api = mockApi(() => json(401, { message: 'Bad Credentials' }), () => json(401, { message: 'Bad Credentials' }));
    const evictSecret = vi.fn<(ref: string) => void>();
    const c = createWpeApiClient(
      { user: 'op://Private/WPE/username', password: 'keychain:navette.wpengine.api/uid-9' },
      { fetch: api.fetch, baseUrl: BASE, resolveSecret: (ref) => Promise.resolve(ref.startsWith('keychain:') ? 'pw' : 'uid-9'), evictSecret },
    );
    await expect(c.testConnection()).rejects.toMatchObject({ code: 'WPE_API_AUTH' });
    expect(evictSecret).toHaveBeenCalledWith('op://Private/WPE/username');
    expect(evictSecret).toHaveBeenCalledWith('keychain:navette.wpengine.api/uid-9');
    expect(evictSecret).toHaveBeenCalledTimes(2);

    // SETTINGS.user ('user-1') is a plain id, not a reference: only the password is ever evicted for it.
    const evictSecret2 = vi.fn<(ref: string) => void>();
    const api2 = mockApi(() => json(401, { message: 'Bad Credentials' }), () => json(401, { message: 'Bad Credentials' }));
    const c2 = createWpeApiClient(SETTINGS, { fetch: api2.fetch, baseUrl: BASE, resolveSecret: () => Promise.resolve(PASSWORD), evictSecret: evictSecret2 });
    await expect(c2.testConnection()).rejects.toMatchObject({ code: 'WPE_API_AUTH' });
    expect(evictSecret2).toHaveBeenCalledTimes(1);
    expect(evictSecret2).toHaveBeenCalledWith(SETTINGS.password);
  });

  it('two 401s in a row: WPE_API_AUTH as before, exactly one retry (two calls, not three)', async () => {
    const api = mockApi({ sticky: () => json(401, { message: 'Bad Credentials' }) });
    const resolveSecret = vi.fn(() => Promise.resolve(PASSWORD));
    const evictSecret = vi.fn();
    const c = createWpeApiClient(SETTINGS, { fetch: api.fetch, baseUrl: BASE, resolveSecret, evictSecret });

    const err = await rejection(c.testConnection());
    expect(err).toMatchObject({ code: 'WPE_API_AUTH', status: 401 });
    expect(api.calls).toHaveLength(2);
    expect(resolveSecret).toHaveBeenCalledTimes(2);
    expect(evictSecret).toHaveBeenCalledTimes(1); // only once: the retry's own 401 is not retried again
  });

  it('a 403 (access, not credentials) is not retried', async () => {
    const api = mockApi(() => json(403, { message: 'Forbidden' }));
    const evictSecret = vi.fn();
    const { c } = client(api, { evictSecret });
    await expect(c.testConnection()).rejects.toMatchObject({ code: 'WPE_API_AUTH', status: 403 });
    expect(api.calls).toHaveLength(1);
    expect(evictSecret).not.toHaveBeenCalled();
  });
});

describe('backups and cache purge', () => {
  const byName = (c: Call) => {
    expect(c).toMatchObject({ method: 'GET', path: '/installs', query: { names: 'acmeprod', limit: '100', offset: '0' } });
    return json(200, { next: null, results: [install('acmeprod')] });
  };

  it('createBackup resolves the install id (cached) and sends description + notification_emails', async () => {
    const api = mockApi(
      byName,
      (c) => {
        expect(c).toMatchObject({
          method: 'POST',
          path: '/installs/id-acmeprod/backups',
          body: { description: 'before push', notification_emails: ['ops@example.com'] },
        });
        return json(202, { id: 'bk-1', status: 'requested', description: 'before push' });
      },
      (c) => {
        expect(c).toMatchObject({ method: 'POST', path: '/installs/id-acmeprod/purge_cache', body: { type: 'object' } });
        return new Response(null, { status: 202 });
      },
    );
    const { c } = client(api);
    expect(await c.createBackup('acmeprod', 'before push')).toEqual({ id: 'bk-1' });
    await c.purgeCache('acmeprod', 'object');
    expect(api.calls.filter((x) => x.path === '/installs')).toHaveLength(1);
  });

  it('createBackup accepts a response with only an id, or an empty status (seen in production despite the docs)', async () => {
    const onlyId = client(mockApi(byName, () => json(202, { id: 'bk-2' })));
    expect(await onlyId.c.createBackup('acmeprod', 'x')).toEqual({ id: 'bk-2' });

    const emptyStatus = client(mockApi(byName, () => json(202, { id: 'bk-3', status: '' })));
    expect(await emptyStatus.c.createBackup('acmeprod', 'x')).toEqual({ id: 'bk-3' });
  });

  it('createBackup reads any non-string status (null, number, object) as requested: only the id matters', async () => {
    for (const status of [null, 3, { state: 'x' }]) {
      const { c } = client(mockApi(byName, () => json(202, { id: 'bk-9', status })));
      await expect(c.createBackup('acmeprod', 'x')).resolves.toEqual({ id: 'bk-9' });
    }
  });

  it('createBackup without an id → WPE_API_HTTP, details limited to field names and the issue path/code', async () => {
    const { c } = client(mockApi(byName, () => json(202, { description: 'oops' })));
    const err = await rejection(c.createBackup('acmeprod', 'x'));
    const details = (err as { details?: Record<string, unknown> }).details;
    expect(err).toMatchObject({ code: 'WPE_API_HTTP' });
    expect(details).toEqual({ fields: ['description'], issues: [{ path: 'id', code: 'invalid_type' }] });
    expect(err.message).not.toContain('oops');
  });

  it('createBackup needs a notification email; unknown installs → WPE_API_NOT_FOUND', async () => {
    const api = mockApi(() => json(200, { next: null, results: [install('other')] }));
    const noEmail = client(api, { settings: { user: SETTINGS.user, password: SETTINGS.password } });
    await expect(noEmail.c.createBackup('acmeprod', 'x')).rejects.toMatchObject({ code: 'WPE_BACKUP_FAILED' });
    expect(api.calls).toHaveLength(0);
    const { c } = client(api);
    await expect(c.createBackup('acmeprod', 'x')).rejects.toMatchObject({ code: 'WPE_API_NOT_FOUND' });
    await expect(c.purgeCache('Bad Name', 'page')).rejects.toMatchObject({ code: 'WPE_API_NOT_FOUND' });
  });

  it('waitForBackup polls through an undocumented status until completed, logging each status once', async () => {
    const statuses = ['requested', 'in_progress', 'queued_for_retry', 'completed'];
    const api = mockApi(byName, {
      sticky: (c) => {
        expect(c.path).toBe('/installs/id-acmeprod/backups/bk-1');
        return json(200, { id: 'bk-1', status: statuses.shift(), complete_time: null });
      },
    });
    const { c, sleeps } = client(api);
    const ctx = createTestContext();
    const done = await c.waitForBackup('acmeprod', 'bk-1', { timeoutMs: 60_000, pollIntervalMs: 5000, ctx });
    expect(done).toMatchObject({ id: 'bk-1', status: 'completed' });
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(ctx.lines.filter((l) => l.includes('bk-1'))).toHaveLength(4);
  });

  it('waitForBackup: a missing status is still-running, logged as "unknown", and does not crash the poll', async () => {
    const bodies = [{ id: 'bk-1' }, { id: 'bk-1', status: '' }, { id: 'bk-1', status: 'completed' }];
    const api = mockApi(byName, { sticky: () => json(200, bodies.shift()) });
    const { c, sleeps } = client(api);
    const ctx = createTestContext();
    const done = await c.waitForBackup('acmeprod', 'bk-1', { timeoutMs: 60_000, pollIntervalMs: 5000, ctx });
    expect(done).toMatchObject({ id: 'bk-1', status: 'completed' });
    expect(sleeps).toEqual([5000, 5000]);
    expect(ctx.lines.filter((l) => l.includes('bk-1') && l.includes('unknown'))).toHaveLength(1);
  });

  it.each(['aborted', 'failed', 'cancelled'])('waitForBackup: %s → WPE_BACKUP_FAILED with details', async (status) => {
    const { c } = client(mockApi(byName, () => json(200, { id: 'bk-1', status })));
    await expect(c.waitForBackup('acmeprod', 'bk-1', { timeoutMs: 60_000 })).rejects.toMatchObject({
      code: 'WPE_BACKUP_FAILED',
      details: { backupId: 'bk-1', status },
    });
  });

  it('waitForBackup: too slow → WPE_BACKUP_TIMEOUT', async () => {
    let now = 0;
    const slow = client(mockApi(byName, { sticky: () => json(200, { id: 'bk-1', status: 'in_progress' }) }), {
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
    });
    await expect(slow.c.waitForBackup('acmeprod', 'bk-1', { timeoutMs: 25_000, pollIntervalMs: 10_000 })).rejects.toMatchObject({
      code: 'WPE_BACKUP_TIMEOUT',
      details: { backupId: 'bk-1', status: 'in_progress' },
    });
    expect(now).toBe(25_000);
  });

  it('waitForBackup stops when cancelled (real abortable sleep)', async () => {
    const api = mockApi(byName, { sticky: () => json(200, { id: 'bk-1', status: 'in_progress' }) });
    const c = createWpeApiClient(SETTINGS, { fetch: api.fetch, baseUrl: BASE, resolveSecret: () => Promise.resolve(PASSWORD) });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    const err = await rejection(c.waitForBackup('acmeprod', 'bk-1', { timeoutMs: 600_000, pollIntervalMs: 60_000, signal: ac.signal }));
    expect(err.name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
