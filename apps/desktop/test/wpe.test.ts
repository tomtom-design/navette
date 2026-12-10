/*
 * WP Engine API credentials and install lookup (T8). Nothing here runs `op` or `security`, touches the
 * Keychain or reaches the network: the real backend gets a fake fetch, a fake secret resolver and mocked
 * Keychain writes; the demo backend never calls any of them.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SecretError, SiteRegistry } from '@navette/core';
import type { DbTableInfo, JobContext, LocalTarget, SyncDeps, SyncPlan } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { DemoSetup } from '../src/main/service/demo/setup.js';
import { DemoWpe, demoInstalls } from '../src/main/service/demo/wpe.js';
import { CoreSyncBackend } from '../src/main/service/real/sync.js';
import type { SyncSessionLike } from '../src/main/service/real/sync.js';
import { createRealWpeBackend } from '../src/main/service/real/wpe.js';
import { createNavetteService } from '../src/main/service/service.js';
import type { NavetteServiceHost } from '../src/main/service/service.js';
import { wpeApiLine } from '../src/shared/sync-view.js';
import type { IpcResult } from '../src/shared/types.js';
import { isOpRef, passwordRefProblem, userRefProblem, wpeProblem } from '../src/shared/wpe.js';
import { createFixture, createTestService, FakeShell, siteInput, wpeEnv } from './helpers.js';

const FAKE_PASSWORD = 'Sup3r-Secret-Pa55word-xyz';
const FAKE_USER = 'api-user-0f6e2a';
const TOKEN = Buffer.from(`${FAKE_USER}:${FAKE_PASSWORD}`).toString('base64');
const REFS = { user: 'op://Private/WP Engine API/username', password: 'op://Private/WP Engine API/credential', notificationEmail: 'ops@example.com' };

// wpeEnv() puts extra fields on the environment, not its host: add the WP Engine site id here.
const withSiteId = (e: ReturnType<typeof wpeEnv>, siteId: string) => (e.host.type === 'wpengine' ? { ...e, host: { ...e.host, wpeSiteId: siteId } } : e);
/** production linked (acme), staging needs its install (site id known), development needs it (no site id). */
const ENVS = [
  withSiteId(wpeEnv('env_prod', 'production', 'acme', { url: 'https://acme.example' }), 'wpe-site-1'),
  withSiteId(wpeEnv('env_stg', 'staging'), 'wpe-site-1'),
  wpeEnv('env_dev', 'development'),
];

const RAW_INSTALLS = [
  { id: 'i1', name: 'acme', environment: 'production', site: { id: 'wpe-site-1', name: 'Acme' }, primary_domain: 'acme.example' },
  { id: 'i2', name: 'acmedev', environment: 'development', site: { id: 'wpe-site-1', name: 'Acme' }, primary_domain: 'acmedev.wpenginepowered.com' },
  { id: 'i3', name: 'acmestg', environment: 'staging', site: { id: 'wpe-site-1', name: 'Acme' }, cname: 'acmestg.wpengine.com' },
  { id: 'i4', name: 'otherprod', environment: 'production', site: { id: 'wpe-site-9', name: 'Other' }, primary_domain: 'other.example' },
];

type FetchMode = 'ok' | 401 | 'network';

/** Fake WP Engine API: records the Authorization header it receives; a 401 body echoes it (core must redact). */
function fakeFetch(mode: { current: FetchMode }) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fn = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ url, auth });
    if (mode.current === 'network') return Promise.reject(new TypeError(`fetch failed (sent ${auth ?? ''})`));
    if (mode.current === 401) return Promise.resolve(json({ message: `Bad Credentials: ${auth ?? ''} ${FAKE_PASSWORD}` }, 401));
    if (url.includes('/accounts')) return Promise.resolve(json({ results: [{ id: 'a1' }, { id: 'a2' }], count: 2, next: null }));
    if (url.includes('/installs')) return Promise.resolve(json({ results: RAW_INSTALLS, count: RAW_INSTALLS.length, next: null }));
    return Promise.resolve(json({ message: 'not found' }, 404));
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

/** Fake `op read` / Keychain: refs → values, with the documented failures. */
const resolveSecret = vi.fn((ref: string): Promise<string> => {
  if (ref.includes('/Locked/')) {
    return Promise.reject(new SecretError('SECRET_OP_NOT_SIGNED_IN', '1Password CLI is not signed in or 1Password is locked: open 1Password, unlock it, then try again'));
  }
  if (ref.endsWith('/credential') || ref.startsWith('keychain:')) return Promise.resolve(FAKE_PASSWORD);
  if (ref.endsWith('/username')) return Promise.resolve(FAKE_USER);
  return Promise.reject(new SecretError('SECRET_NOT_FOUND', `1Password item or field not found for ${ref}: check the vault, item and field names`));
});

async function realSetup(opts: { keychainSet?: (s: string, a: string, p: string) => Promise<void>; keychainDelete?: (s: string, a: string) => Promise<boolean> } = {}) {
  const mode: { current: FetchMode } = { current: 'ok' };
  const f = fakeFetch(mode);
  const keychainSetPassword = vi.fn(opts.keychainSet ?? (() => Promise.resolve()));
  const keychainDeletePassword = vi.fn(opts.keychainDelete ?? (() => Promise.resolve(true)));
  const clearSecretCache = vi.fn();
  const createClients = { count: 0 };
  const t = await createTestService({
    running: ['site_acme'],
    sites: (fx) => [siteInput(fx, 'acme', ENVS)],
    wpe: () => {
      const backend = createRealWpeBackend({
        fetch: f.fetch,
        baseUrl: 'https://wpe-api.invalid/v1',
        resolveSecret,
        keychainSetPassword,
        keychainDeletePassword,
        clearSecretCache,
      });
      const createClient = backend.createClient.bind(backend);
      return {
        ...backend,
        createClient: (s) => {
          createClients.count++;
          return createClient(s);
        },
      };
    },
  });
  return { ...t, mode, calls: f.calls, keychainSetPassword, keychainDeletePassword, clearSecretCache, createClients };
}

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (err: unknown) => (err as { code?: string }).code,
  );

const fileOf = (t: { fx: { dataDir: string } }) => path.join(t.fx.dataDir, 'wpengine-api.json');

// ---------------------------------------------------------------------------

describe('WP Engine settings: reference validation (IPC + shared hints)', () => {
  it('accepts op:// references or a plain user id; rejects keychain refs, pasted passwords, bad emails and unknown keys', async () => {
    const { service } = await createTestService();
    const ok = (r: IpcResult<unknown>) => expect(r.ok).toBe(true);
    const invalid = (r: IpcResult<unknown>) => {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
      return r;
    };
    ok(await dispatch(service, 'wpengine.saveRefs', [REFS]));
    ok(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, user: 'plain-user-id', notificationEmail: '' }]));
    ok(await dispatch(service, 'wpengine.saveRefs', [{ user: REFS.user, password: 'op://Personal/WP Engine/credential' }]));
    // keychain: references are generated by main only.
    invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, password: 'keychain:navette.wpengine.api/someone' }]));
    invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, user: 'keychain:navette.wpengine.api/someone' }]));
    invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, password: 'op://only/two' }]));
    invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, user: 'has space' }]));
    invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, notificationEmail: 'not-an-email' }]));
    invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, extra: true }]));
    // A password pasted where the reference goes: refused, and never echoed back.
    const pasted = invalid(await dispatch(service, 'wpengine.saveRefs', [{ ...REFS, password: FAKE_PASSWORD }]));
    expect(JSON.stringify(pasted)).not.toContain(FAKE_PASSWORD);
    // Keychain input: a plain id (the Keychain account), a non-empty password.
    invalid(await dispatch(service, 'wpengine.saveKeychain', [{ user: REFS.user, password: 'x' }]));
    invalid(await dispatch(service, 'wpengine.saveKeychain', [{ user: 'api-user', password: '' }]));
    invalid(await dispatch(service, 'wpengine.setEmail', ['nope']));
    invalid(await dispatch(service, 'wpengine.listInstalls', ['site_acme']));
  });

  it('renderer hints mirror the main rules', () => {
    expect(isOpRef('op://Private/WP Engine API/credential')).toBe(true);
    expect(isOpRef('op://v/i/section/field')).toBe(true);
    expect(isOpRef('op://v/i')).toBe(false);
    expect(passwordRefProblem(FAKE_PASSWORD)).toMatch(/not the password/);
    expect(passwordRefProblem('op://Private/WP Engine API/credential')).toBeUndefined();
    expect(userRefProblem('plain-id')).toBeUndefined();
    expect(userRefProblem('op://x')).toBeDefined();
    expect(userRefProblem('a b')).toBeDefined();
  });
});

describe('WP Engine settings: status and storage', () => {
  it('returns only non-secret fields and stores only references', async () => {
    const t = await realSetup();
    expect(await t.service.wpengine.status()).toEqual({ configured: false, source: 'none' });
    const status = await t.service.wpengine.saveRefs(REFS);
    expect(status).toEqual({ configured: true, source: 'op', user: REFS.user, passwordRef: REFS.password, email: 'ops@example.com' });
    expect(JSON.parse(await readFile(fileOf(t), 'utf8'))).toEqual({ user: REFS.user, password: REFS.password, notificationEmail: 'ops@example.com' });
    expect(await t.service.wpengine.status()).toEqual(status);
    expect(await t.service.wpengine.setEmail('')).toEqual({ configured: true, source: 'op', user: REFS.user, passwordRef: REFS.password });
  });

  it('has no notification-email default: nothing configured means no email at all', async () => {
    const t = await realSetup();
    const status = await t.service.wpengine.status();
    expect(status).toEqual({ configured: false, source: 'none' });
    expect((status as { email?: string }).email).toBeUndefined();
  });

  it('clears cached secret values when references change (not for an email change) and rebuilds the client', async () => {
    const t = await realSetup();
    await t.service.wpengine.saveRefs(REFS);
    expect(t.clearSecretCache).toHaveBeenCalledTimes(1);
    await t.service.wpengine.test();
    await t.service.wpengine.test();
    expect(t.createClients.count).toBe(1);
    await t.service.wpengine.setEmail('other@example.com');
    expect(t.clearSecretCache).toHaveBeenCalledTimes(1);
    await t.service.wpengine.test();
    expect(t.createClients.count).toBe(2);
    await t.service.wpengine.saveRefs({ ...REFS, user: 'plain-user' });
    expect(t.clearSecretCache).toHaveBeenCalledTimes(2);
  });

  it('treats a corrupt or hand-edited file as not configured; email changes need credentials', async () => {
    const t = await realSetup();
    expect(await codeOf(t.service.wpengine.setEmail('a@example.com'))).toBe('WPE_API_NOT_CONFIGURED');
    await writeFile(fileOf(t), JSON.stringify({ user: 'u', password: 'plain-password-in-file' }));
    expect(await t.service.wpengine.status()).toEqual({ configured: false, source: 'none' });
    await writeFile(fileOf(t), '{nope');
    expect(await t.service.wpengine.status()).toEqual({ configured: false, source: 'none' });
  });
});

describe('Test Connection (core client over a fake fetch)', () => {
  it('resolves the references in main and reports the account count', async () => {
    const t = await realSetup();
    await t.service.wpengine.saveRefs(REFS);
    expect(await t.service.wpengine.test()).toEqual({ accountCount: 2 });
    expect(t.calls).toEqual([{ url: expect.stringContaining('https://wpe-api.invalid/v1/accounts') as unknown, auth: `Basic ${TOKEN}` }]);
    const job = t.service.hub.list().find((j) => j.kind === 'wpe.test');
    expect(job).toMatchObject({ status: 'succeeded', result: { accountCount: 2 } });
  });

  it('maps failures to their codes, with a title and a fix', async () => {
    const t = await realSetup();
    expect(await codeOf(t.service.wpengine.test())).toBe('WPE_API_NOT_CONFIGURED');
    expect(t.service.hub.list()).toHaveLength(0); // "not connected" is not an activity

    await t.service.wpengine.saveRefs(REFS);
    t.mode.current = 401;
    expect(await codeOf(t.service.wpengine.test())).toBe('WPE_API_AUTH');
    t.mode.current = 'network';
    expect(await codeOf(t.service.wpengine.test())).toBe('WPE_API_NETWORK');
    t.mode.current = 'ok';
    await t.service.wpengine.saveRefs({ ...REFS, password: 'op://Locked/WP Engine API/credential' });
    const before = t.calls.length;
    expect(await codeOf(t.service.wpengine.test())).toBe('SECRET_OP_NOT_SIGNED_IN');
    expect(t.calls.length).toBe(before); // no request without the secret
    await t.service.wpengine.saveRefs({ ...REFS, password: 'op://Private/WP Engine API/credentail' });
    expect(await codeOf(t.service.wpengine.test())).toBe('SECRET_NOT_FOUND');

    for (const code of [
      'SECRET_REF_INVALID',
      'SECRET_NOT_FOUND',
      'SECRET_OP_UNAVAILABLE',
      'SECRET_OP_NOT_SIGNED_IN',
      'SECRET_OP_CANCELLED',
      'SECRET_KEYCHAIN_DENIED',
      'WPE_API_AUTH',
      'WPE_API_NOT_FOUND',
      'WPE_API_RATE_LIMITED',
      'WPE_API_HTTP',
      'WPE_API_NETWORK',
      'WPE_API_NOT_CONFIGURED',
    ]) {
      const p = wpeProblem(code);
      expect(p.title).not.toBe('Something went wrong');
      expect(p.fix.length).toBeGreaterThan(10);
    }
    expect(wpeProblem('SECRET_OP_NOT_SIGNED_IN').fix).toMatch(/Integrate with 1Password CLI/);
    expect(wpeProblem('WPE_API_AUTH').settings).toBe(true);
  });
});

describe('Keychain alternative (mocked core Keychain functions)', () => {
  it('writes the typed password to the Keychain once and stores only its reference', async () => {
    const t = await realSetup();
    const status = await t.service.wpengine.saveKeychain({ user: FAKE_USER, password: FAKE_PASSWORD, notificationEmail: 'ops@example.com' });
    expect(t.keychainSetPassword).toHaveBeenCalledWith('navette.wpengine.api', FAKE_USER, FAKE_PASSWORD);
    expect(status).toEqual({ configured: true, source: 'keychain', user: FAKE_USER, email: 'ops@example.com' });
    const stored = await readFile(fileOf(t), 'utf8');
    expect(JSON.parse(stored)).toEqual({ user: FAKE_USER, password: `keychain:navette.wpengine.api/${FAKE_USER}`, notificationEmail: 'ops@example.com' });
    expect(stored).not.toContain(FAKE_PASSWORD);
    // The client reads it back through the keychain: reference.
    expect(await t.service.wpengine.test()).toEqual({ accountCount: 2 });
    expect(resolveSecret).toHaveBeenCalledWith(`keychain:navette.wpengine.api/${FAKE_USER}`, expect.anything());

    // Remove from Keychain deletes the item Navette wrote, then the settings.
    expect(await t.service.wpengine.remove()).toEqual({ configured: false, source: 'none' });
    expect(t.keychainDeletePassword).toHaveBeenCalledWith('navette.wpengine.api', FAKE_USER);
    await expect(readFile(fileOf(t), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never echoes the typed password in an error; a denied delete keeps the settings', async () => {
    const t = await realSetup({
      keychainSet: (_s, _a, p) => Promise.reject(new Error(`security: could not add item (${p})`)),
      keychainDelete: () => Promise.reject(new SecretError('SECRET_KEYCHAIN_DENIED', 'Keychain access denied: allow access when macOS asks')),
    });
    const res = await dispatch(t.service, 'wpengine.saveKeychain', [{ user: FAKE_USER, password: FAKE_PASSWORD }]);
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(FAKE_PASSWORD);
    expect(await t.service.wpengine.status()).toEqual({ configured: false, source: 'none' });

    await writeFile(fileOf(t), JSON.stringify({ user: FAKE_USER, password: `keychain:navette.wpengine.api/${FAKE_USER}` }));
    expect(await codeOf(t.service.wpengine.remove())).toBe('SECRET_KEYCHAIN_DENIED');
    expect((await t.service.wpengine.status()).source).toBe('keychain');
  });

  it('removing 1Password references never touches the Keychain', async () => {
    const t = await realSetup();
    await t.service.wpengine.saveRefs(REFS);
    await t.service.wpengine.remove();
    expect(t.keychainDeletePassword).not.toHaveBeenCalled();
  });
});

describe('Find on WP Engine: wpengine.listInstalls (T60)', () => {
  it('lists every install with its WP Engine site, production first per site, marking linked ones', async () => {
    const t = await realSetup();
    expect(await codeOf(t.service.wpengine.listInstalls())).toBe('WPE_API_NOT_CONFIGURED');
    expect(t.calls.length).toBe(0);
    await t.service.wpengine.saveRefs(REFS);
    const installs = await t.service.wpengine.listInstalls();
    expect(installs.map((i) => i.name)).toEqual(['acme', 'acmestg', 'acmedev', 'otherprod']);
    expect(installs[0]).toEqual({ name: 'acme', environment: 'production', primaryDomain: 'acme.example', siteId: 'wpe-site-1', siteName: 'Acme', usedBy: 'Acme · production' });
    // No primary domain: the cname instead.
    expect(installs[1]).toEqual({ name: 'acmestg', environment: 'staging', primaryDomain: 'acmestg.wpengine.com', siteId: 'wpe-site-1', siteName: 'Acme' });
    // "Linked to" follows the registry on every call; the API's list is reused.
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { host: { type: 'wpengine', wpeSiteId: 'wpe-site-1', install: 'acmestg' } } }] });
    const before = t.calls.length;
    expect((await t.service.wpengine.listInstalls()).find((i) => i.name === 'acmestg')?.usedBy).toBe('Acme · staging');
    expect(t.calls.length).toBe(before);
  });

  it('shares the suggestions’ installs cache: one API call for a few minutes per credentials, failures not kept', async () => {
    const t = await realSetup();
    await t.service.wpengine.saveRefs(REFS);
    t.mode.current = 401;
    expect(await codeOf(t.service.wpengine.listInstalls())).toBe('WPE_API_AUTH');
    t.mode.current = 'ok';
    await t.service.wpengine.listInstalls();
    const once = t.calls.length;
    await t.service.wpengine.primaryDomains('site_acme');
    await t.service.wpengine.listInstalls();
    expect(t.calls.length).toBe(once);
    // Other credentials (the notification email is part of them): asked again.
    await t.service.wpengine.setEmail('other@example.com');
    await t.service.wpengine.listInstalls();
    expect(t.calls.length).toBeGreaterThan(once);
  });
});

describe('wpengine.primaryDomains (T55: install → primary domain for Site URL inference)', () => {
  it('maps only this site’s own installs, falling back to cname, and never calls the API without one', async () => {
    const t = await realSetup();
    // No WP Engine API configured yet, but also nothing to look up for a fresh SSH-only site: no call either way.
    await t.registry.addSites([siteInput(t.fx, 'ssh-only', [{ id: 'e1', name: 'production', host: { type: 'ssh', host: 'h.example', user: 'u', root: '/var/www' } }])]);
    const before = t.calls.length;
    expect(await t.service.wpengine.primaryDomains('site_ssh-only')).toEqual({});
    expect(t.calls.length).toBe(before);
    // site_acme has an install (env_prod → acme): not configured yet, so the lookup fails silently.
    expect(await t.service.wpengine.primaryDomains('site_acme')).toEqual({});

    await t.service.wpengine.saveRefs(REFS);
    // Link env_stg to acmestg (cname only, no primary_domain) so both fallback paths are covered.
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { host: { type: 'wpengine', wpeSiteId: 'wpe-site-1', install: 'acmestg' } } }] });
    // otherprod belongs to a different WP Engine site and must never show up here.
    expect(await t.service.wpengine.primaryDomains('site_acme')).toEqual({ acme: 'acme.example', acmestg: 'acmestg.wpengine.com' });
  });

  it('skips the source silently when the API call fails', async () => {
    const t = await realSetup();
    await t.service.wpengine.saveRefs(REFS);
    t.mode.current = 401;
    expect(await t.service.wpengine.primaryDomains('site_acme')).toEqual({});
  });
});

describe('no secret crosses IPC', () => {
  it('serializes every WP Engine response, error, job event and settings file without the password', async () => {
    const t = await realSetup();
    const out: unknown[] = [];
    const call = async (method: Parameters<typeof dispatch>[1], ...args: unknown[]) => out.push(await dispatch(t.service, method, args));
    await call('wpengine.status');
    await call('wpengine.saveRefs', { ...REFS, password: FAKE_PASSWORD }); // pasted password: refused
    await call('wpengine.saveRefs', REFS);
    await call('wpengine.status');
    await call('wpengine.test');
    await call('wpengine.listInstalls');
    t.mode.current = 401;
    await call('wpengine.test');
    await call('wpengine.setEmail', 'y@example.com'); // other credentials: the cached install list is not reused
    await call('wpengine.listInstalls');
    t.mode.current = 'network';
    await call('wpengine.test');
    t.mode.current = 'ok';
    await call('wpengine.saveRefs', { ...REFS, password: 'op://Locked/WP Engine API/credential' });
    await call('wpengine.test');
    await call('wpengine.saveKeychain', { user: FAKE_USER, password: FAKE_PASSWORD, notificationEmail: 'ops@example.com' });
    await call('wpengine.status');
    await call('wpengine.test');
    await call('wpengine.setEmail', 'x@example.com');
    await call('sync.plan', { siteId: 'site_acme', envId: 'env_prod', direction: 'push', db: { mode: 'full' } });
    await call('wpengine.remove');
    await call('wpengine.status');

    expect(out.filter((r) => (r as IpcResult<unknown>).ok).length).toBeGreaterThan(8);
    expect(out.filter((r) => !(r as IpcResult<unknown>).ok).length).toBeGreaterThan(4);
    const everything = [
      JSON.stringify(out),
      JSON.stringify(t.service.hub.replay()),
      await readFile(path.join(t.fx.dataDir, 'desktop-settings.json'), 'utf8').catch(() => ''),
      await readFile(fileOf(t), 'utf8').catch(() => ''),
    ].join('\n');
    for (const secret of [FAKE_PASSWORD, TOKEN, FAKE_USER === REFS.user ? '' : `${FAKE_USER}:${FAKE_PASSWORD}`]) {
      if (secret) expect(everything).not.toContain(secret);
    }
    // The user resolved from a 1Password reference counts as secret too (core redacts it); only the
    // Keychain path (from index 12) shows it, because the user typed it there as a plain id.
    expect(JSON.stringify(out.slice(0, 12))).not.toContain(FAKE_USER);
  });
});

describe('demo backend (fake accounts and installs, nothing real)', () => {
  it('simulates test connection, its failure paths, the keychain and install lookup', async () => {
    const PROD_D = withSiteId(wpeEnv('env_prod', 'production', undefined, { protected: true }), 'demo-site-7');
    const STG_D = withSiteId(wpeEnv('env_stg', 'staging', 'acmestg'), 'demo-site-7');
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD_D, STG_D])] });
    expect(await t.service.wpengine.status()).toEqual({ configured: false, source: 'none' });
    await t.service.wpengine.saveRefs(REFS);
    expect(await t.service.wpengine.test()).toEqual({ accountCount: 2 });
    await t.service.wpengine.saveRefs({ ...REFS, password: 'op://Private/WP Engine API/credentail' });
    expect(await codeOf(t.service.wpengine.test())).toBe('SECRET_NOT_FOUND');
    await t.service.wpengine.saveKeychain({ user: 'invalid-user', password: 'whatever-typed' });
    expect(await codeOf(t.service.wpengine.test())).toBe('WPE_API_AUTH');
    await t.service.wpengine.saveKeychain({ user: 'demo-user', password: 'whatever-typed' });
    expect(await t.service.wpengine.test()).toEqual({ accountCount: 2 });
    expect(await t.service.wpengine.remove()).toEqual({ configured: false, source: 'none' });

    await t.service.wpengine.saveRefs(REFS);
    const acme = (await t.service.wpengine.listInstalls()).filter((i) => i.siteId === 'demo-site-7');
    expect(acme.map((i) => [i.name, i.environment, i.usedBy ?? null])).toEqual([
      ['acme', 'production', null],
      ['acmestg', 'staging', 'Acme · staging'],
      ['acmedev', 'development', null],
    ]);
  });

  it('derives plausible install names from the registry', () => {
    const site = { ...siteInput({ sitesDir: '/x' } as never, 'harbor-bakery', [withSiteId(wpeEnv('e1', 'production'), 's1')]), slug: 'harbor-bakery' };
    expect(demoInstalls([site as never]).map((i) => [i.name, i.environment, i.primaryDomain])).toEqual([
      ['harborbakery', 'production', 'harborbakery.wpenginepowered.com'],
      ['harborbakerstg', 'staging', 'harborbakerstg.wpenginepowered.com'],
      ['harborbakerdev', 'development', 'harborbakerdev.wpenginepowered.com'],
    ]);
  });

  it('gives a vanity primary domain to a named install (T55 demo showcase: no env.url, so the WP Engine API becomes the source)', () => {
    const site = {
      ...siteInput({ sitesDir: '/x' } as never, 'cafe-du-port', [withSiteId(wpeEnv('e1', 'production', 'cafeduport'), 's1'), withSiteId(wpeEnv('e2', 'staging', 'cafeduportstg'), 's1')]),
      slug: 'cafe-du-port',
    };
    const installs = demoInstalls([site as never]);
    expect(installs.find((i) => i.name === 'cafeduportstg')?.primaryDomain).toBe('staging.cafeduport.com');
    // Other installs still fall back to the usual guess.
    expect(installs.find((i) => i.name === 'cafeduport')?.primaryDomain).toBe('cafeduport.wpenginepowered.com');
  });

  it('plans and runs the WP Engine backup point and cache purge of a push', async () => {
    const t = await createTestService({ running: ['site_acme'], sites: (fx) => [siteInput(fx, 'acme', ENVS)] });
    const push = { siteId: 'site_acme', envId: 'env_prod', direction: 'push' as const, db: { mode: 'full' as const } };

    let plan = await t.service.sync.plan(push);
    expect(plan.wpeApi).toEqual({ backupPoint: false, purgeCache: false, reason: 'no API credentials' });
    expect(wpeApiLine(plan)).toMatchObject({ state: 'off', settings: true });
    await t.service.wpengine.saveRefs({ user: REFS.user, password: REFS.password });
    plan = await t.service.sync.plan(push);
    expect(plan.wpeApi).toMatchObject({ backupPoint: false, purgeCache: true });
    expect(wpeApiLine(plan)).toMatchObject({ state: 'partial', settings: true });
    expect((await t.service.sync.plan({ ...push, direction: 'pull' })).wpeApi).toBeUndefined();

    await t.service.wpengine.setEmail(REFS.notificationEmail);
    plan = await t.service.sync.plan(push);
    expect(plan.wpeApi).toEqual({ backupPoint: true, purgeCache: true });
    expect(wpeApiLine(plan)).toMatchObject({ state: 'on', settings: false });
    const job = await t.service.sync.execute(plan.id, { confirmation: plan.confirmationPhrase! });
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('succeeded');
    const steps = t.service.hub
      .events(job.id)
      .filter((e) => e.type === 'step-start')
      .map((e) => (e as { title: string }).title);
    expect(steps).toEqual(expect.arrayContaining(['Back up destination', 'WP Engine backup point', 'Flush caches', 'Purge WP Engine cache']));
    expect(steps.indexOf('WP Engine backup point')).toBe(steps.indexOf('Back up destination') + 1);
    expect((snap.result as { backups: Array<{ kind: string }> }).backups.map((b) => b.kind)).toContain('wpe-backup-point');
  });

  it('keeps no typed password in its fake keychain', async () => {
    const wpe = new DemoWpe({ listSites: () => Promise.resolve([]), speed: 0 });
    await wpe.keychainSetPassword('navette.wpengine.api', 'u1', FAKE_PASSWORD);
    expect(JSON.stringify(wpe)).not.toContain(FAKE_PASSWORD);
    expect(wpe.keychainItems).toEqual(['navette.wpengine.api/u1']);
    expect(await wpe.keychainDeletePassword('navette.wpengine.api', 'u1')).toBe(true);
  });
});

describe('real sync backend: WP Engine client in the session deps', () => {
  class Session implements SyncSessionLike {
    constructor(readonly deps: SyncDeps) {}
    plan(): Promise<SyncPlan> {
      return Promise.reject(new Error('not used'));
    }
    execute(): Promise<never> {
      return Promise.reject(new Error('not used'));
    }
    sourceTables(_d: unknown, _ctx: JobContext): Promise<DbTableInfo[]> {
      return Promise.resolve([]);
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  }

  it('passes the configured client to WP Engine sessions and opens a new session when the settings change', async () => {
    const fx = await createFixture();
    const registry = new SiteRegistry({ dataDir: fx.dataDir });
    const ssh = { id: 'env_ssh', name: 'qa', host: { type: 'ssh' as const, host: 'qa.example.com', user: 'deploy', root: '/srv/www' } };
    await registry.addSites([siteInput(fx, 'acme', [...ENVS, ssh])]);
    const sessions: Session[] = [];
    const sync = new CoreSyncBackend({
      dataDir: fx.dataDir,
      localTarget: () => ({}) as LocalTarget,
      createSession: (deps) => {
        const s = new Session(deps);
        sessions.push(s);
        return s;
      },
    });
    const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0 });
    const mode: { current: FetchMode } = { current: 'ok' };
    const service: NavetteServiceHost = createNavetteService({
      dataDir: fx.dataDir,
      backends: {
        kind: 'real',
        runtime,
        sync,
        setup: new DemoSetup({ listSites: () => registry.listSites(), runtime, speed: 0, initial: {} }),
        wpe: createRealWpeBackend({ fetch: fakeFetch(mode).fetch, resolveSecret, clearSecretCache: () => undefined }),
      },
      shell: new FakeShell(),
      local: { dataDir: fx.localDir, logsDir: false },
      app: { name: 'Navette', version: '0.0.0-test', electron: '', isDev: true, screenshotMode: false },
      jobLogs: false, // previews are saved logs since T109: none written into the fixture removed after the test
    });
    const tables = (envId: string) => service.sync.tables({ siteId: 'site_acme', envId, direction: 'push' });

    await tables('env_prod');
    expect(sessions[0]!.deps.wpeApi).toBeUndefined();
    await service.wpengine.saveRefs(REFS);
    await tables('env_prod');
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.deps.wpeApi?.notificationEmail).toBe('ops@example.com');
    await tables('env_prod');
    expect(sessions).toHaveLength(2); // same settings: same session
    await service.wpengine.setEmail('');
    await tables('env_prod');
    expect(sessions).toHaveLength(3);
    expect(sessions[2]!.deps.wpeApi?.notificationEmail).toBeUndefined();
    await tables('env_ssh');
    expect(sessions[3]!.deps.wpeApi).toBeUndefined();
    await service.dispose();
  });
});
