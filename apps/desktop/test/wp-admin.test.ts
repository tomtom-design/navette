/*
 * T74: WP Admin logs in directly (CONTRACTS.md#admin-login). Main's decision (the setting, running or stopped, set up
 * or not, a failure falls back to /wp-admin/ with the plain reason), the browser routes (Settings › Open sites in and
 * the one-off "Open in ▸"), Log In As… (main lists the administrators without their emails and accepts only those
 * logins), the IPC boundary (the renderer never sends a URL), the token kept out of records, logs and errors, the
 * setting, and core's real backend on a synthetic project (no DDEV: a token file in its .ddev).
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateFiles, NavetteError } from '@navette/core';
import type { LocalTarget, Site } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { BrowserCatalog } from '../src/main/service/browsers.js';
import type { DetectedBrowser } from '../src/main/service/browsers.js';
import { DEMO_ADMIN_USERS, DemoAdminLogin } from '../src/main/service/demo/admin-login.js';
import { CoreAdminLoginBackend } from '../src/main/service/real/admin-login.js';
import type { AdminLoginBackend } from '../src/main/service/backends.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import { DEFAULT_SETTINGS, SettingsStore } from '../src/main/service/settings.js';
import { fallbackReason, loginTokens, redactLoginToken, resolveWpAdmin, wpAdminPlainUrl } from '../src/main/service/wp-admin.js';
import { urlOpeners } from '../src/main/url-opener.js';
import type { MenuCommand, ServiceEvent } from '../src/shared/types.js';
import { createFixture, createTestService, siteInput } from './helpers.js';

const TOKEN = 'A'.repeat(20) + '-_' + 'b'.repeat(21);
/** A login URL as core makes it: `<site>/?navette_login=<43 base64url chars>`. */
const LOGIN_URL_RE = /^https:\/\/acme\.ddev\.site:8443\/\?navette_login=[A-Za-z0-9_-]{43}$/;
const ADMIN = 'https://acme.ddev.site:8443/wp-admin/';

const SITE = {
  id: 'site_acme',
  slug: 'acme',
  name: 'Acme',
  root: '/scratch/acme',
  docroot: '/scratch/acme/app/public',
  localUrl: 'https://acme.ddev.site:8443',
  runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.4' }, webserver: 'nginx-fpm' },
  environments: [],
} as unknown as Site;
const RUNNING = { state: 'running', url: 'https://acme.ddev.site:8443' } as const;

function fakeBackend(result: () => Promise<{ url: string; expiresAt: string }>): AdminLoginBackend & { calls: Array<string | undefined> } {
  const calls: Array<string | undefined> = [];
  return {
    calls,
    loginUrl: (_site, opts) => {
      calls.push(opts.user);
      return result();
    },
    users: () => Promise.resolve([]),
  };
}
const ok = () => Promise.resolve({ url: `https://acme.ddev.site:8443/?navette_login=${TOKEN}`, expiresAt: '2026-12-09T12:01:00Z' });
const identity = (u: string) => u;

describe('wp-admin: the decision (pure)', () => {
  it('setting on, running, set up: the login URL from the backend (checked against the site)', async () => {
    const backend = fakeBackend(ok);
    const checked: string[] = [];
    const r = await resolveWpAdmin({ site: SITE, status: RUNNING, setup: 'set-up', autoLogin: true, backend, checkUrl: (u) => (checked.push(u), u) });
    expect(r).toEqual({ kind: 'login', url: `https://acme.ddev.site:8443/?navette_login=${TOKEN}` });
    expect(backend.calls).toEqual([undefined]);
    expect(checked).toHaveLength(1);
  });

  it('setting off, a stopped site, one not set up or not on DDEV: /wp-admin/ without a word, the backend never asked', async () => {
    const backend = fakeBackend(ok);
    const base = { site: SITE, backend, checkUrl: identity };
    expect(await resolveWpAdmin({ ...base, status: RUNNING, setup: 'set-up', autoLogin: false })).toEqual({ kind: 'plain', url: ADMIN });
    expect(await resolveWpAdmin({ ...base, status: { state: 'stopped', url: SITE.localUrl }, setup: 'set-up', autoLogin: true })).toEqual({ kind: 'plain', url: ADMIN });
    expect(await resolveWpAdmin({ ...base, autoLogin: true, setup: 'set-up' })).toEqual({ kind: 'plain', url: ADMIN });
    for (const setup of ['not-set-up', 'foreign-ddev', undefined] as const) {
      expect(await resolveWpAdmin({ ...base, status: RUNNING, autoLogin: true, ...(setup ? { setup } : {}) })).toEqual({ kind: 'plain', url: ADMIN });
    }
    const notDdev = { ...SITE, runtime: { ...SITE.runtime, provider: 'other' } } as unknown as Site;
    expect(await resolveWpAdmin({ ...base, site: notDdev, status: RUNNING, setup: 'set-up', autoLogin: true })).toEqual({ kind: 'plain', url: ADMIN });
    expect(backend.calls).toEqual([]);
  });

  it('a failure falls back to /wp-admin/ with the plain reason (core prefix dropped, no token)', async () => {
    const fail = fakeBackend(() =>
      Promise.reject(new NavetteError('ADMIN_LOGIN_UNAVAILABLE', 'WP Admin login is not available for acme: its .ddev/navette-prepend.php is missing or was not written by Navette (set the site up again)')),
    );
    expect(await resolveWpAdmin({ site: SITE, status: RUNNING, setup: 'set-up', autoLogin: true, backend: fail, checkUrl: identity })).toEqual({
      kind: 'plain',
      url: ADMIN,
      reason: 'Its .ddev/navette-prepend.php is missing or was not written by Navette (set the site up again).',
    });
    // A login URL that is not one of the site's hosts is never opened.
    const elsewhere = fakeBackend(() => Promise.resolve({ url: `https://evil.example/?navette_login=${TOKEN}`, expiresAt: '' }));
    const refused = await resolveWpAdmin({
      site: SITE,
      status: RUNNING,
      setup: 'set-up',
      autoLogin: true,
      backend: elsewhere,
      checkUrl: () => {
        throw new NavetteError('SHELL_URL_DENIED', 'evil.example is not one of Acme’s hosts');
      },
    });
    expect(refused).toEqual({ kind: 'plain', url: ADMIN, reason: 'Evil.example is not one of Acme’s hosts.' });
    // No backend (an engine without it): /wp-admin/, said so.
    expect(await resolveWpAdmin({ site: SITE, status: RUNNING, setup: 'set-up', autoLogin: true, checkUrl: identity })).toMatchObject({ kind: 'plain', url: ADMIN, reason: expect.any(String) });
  });

  it('Log In As… asks for that user whatever the setting; on a stopped site it says why', async () => {
    const backend = fakeBackend(ok);
    const r = await resolveWpAdmin({ site: SITE, status: RUNNING, setup: 'set-up', autoLogin: false, user: 'camille', backend, checkUrl: identity });
    expect(r.kind).toBe('login');
    expect(backend.calls).toEqual(['camille']);
    expect(await resolveWpAdmin({ site: SITE, status: { state: 'stopped' }, setup: 'set-up', autoLogin: true, user: 'camille', backend, checkUrl: identity })).toEqual({
      kind: 'plain',
      url: ADMIN,
      reason: 'Acme is not running: start it first.',
    });
    expect(backend.calls).toHaveLength(1);
  });

  it('/wp-admin/ of the running URL, else the local URL', () => {
    expect(wpAdminPlainUrl(SITE, { state: 'running', url: 'https://acme-two.ddev.site' })).toBe('https://acme-two.ddev.site/wp-admin/');
    expect(wpAdminPlainUrl(SITE)).toBe(ADMIN);
  });
});

describe('wp-admin: the token stays secret', () => {
  it('redactLoginToken masks every navette_login value (first or later parameter, in prose); loginTokens finds them', () => {
    const url = `https://acme.ddev.site/?navette_login=${TOKEN}`;
    expect(redactLoginToken(url)).toBe('https://acme.ddev.site/?navette_login=***');
    expect(redactLoginToken(`open -b com.apple.Safari https://a.ddev.site/?x=1&navette_login=${TOKEN}#f failed`)).toBe('open -b com.apple.Safari https://a.ddev.site/?x=1&navette_login=***#f failed');
    expect(redactLoginToken('https://acme.ddev.site/wp-admin/')).toBe('https://acme.ddev.site/wp-admin/');
    expect(loginTokens(`${url} and ${url}`)).toEqual([TOKEN, TOKEN]);
    expect(loginTokens('https://acme.ddev.site/wp-admin/')).toEqual([]);
    expect(fallbackReason(new Error(`Could not open ${url}`))).toBe('Could not open https://acme.ddev.site/?navette_login=***.');
  });

  it('a background launch records and logs the login URL with its token masked', async () => {
    const lines: string[] = [];
    const real = { openExternal: vi.fn(), openInBrowser: vi.fn(), openUri: vi.fn() };
    const opens = urlOpeners({ background: true, real, log: (l) => lines.push(l) });
    await opens.openInBrowser('com.apple.Safari', `https://acme.ddev.site/?navette_login=${TOKEN}`);
    await opens.openExternal(`https://acme.ddev.site/?navette_login=${TOKEN}`);
    await opens.openExternal('https://acme.ddev.site/wp-admin/');
    expect(opens.recorded).toEqual([
      { via: 'browser', bundleId: 'com.apple.Safari', url: 'https://acme.ddev.site/?navette_login=***' },
      { via: 'default', url: 'https://acme.ddev.site/?navette_login=***' },
      { via: 'default', url: 'https://acme.ddev.site/wp-admin/' },
    ]);
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lines[0]).toContain('navette_login=***');
    expect(real.openExternal).not.toHaveBeenCalled();
    expect(real.openInBrowser).not.toHaveBeenCalled();
  });
});

function detected(...pairs: Array<[DetectedBrowser['bundleId'], string]>): DetectedBrowser[] {
  return pairs.map(([bundleId, name]) => ({ bundleId, name, appPath: `/Applications/${name}.app` }));
}

/** Acme (set up, running) and Beta (a Local import not set up), Safari and Firefox installed; menus, events and commands recorded. */
async function wpAdminService(opts: { running?: string[]; env?: NodeJS.ProcessEnv; backend?: (b: DemoAdminLogin) => AdminLoginBackend } = {}) {
  const shown: ContextMenuItem[][] = [];
  const sent: Array<[MenuCommand, string]> = [];
  let demo: DemoAdminLogin | undefined;
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme'), { ...siteInput(fx, 'beta'), importedFrom: { tool: 'local', localSiteId: fx.local.beta, localDomain: 'beta.local' } }],
    running: opts.running ?? ['site_acme', 'site_beta'],
    setup: { site_acme: 'set-up', site_beta: 'not-set-up' },
    browsers: new BrowserCatalog({
      detect: () => Promise.resolve(detected(['com.apple.Safari', 'Safari'], ['org.mozilla.firefox', 'Firefox'])),
      systemDefault: () => Promise.resolve({ name: 'Safari' }),
    }),
    popupMenu: (items) => shown.push(items),
    siteCommand: (c, id) => sent.push([c, id]),
    adminLogin: ({ runtime, setup }) => {
      demo = new DemoAdminLogin({ runtime, setupState: (site) => setup.state(site), speed: 0, env: opts.env ?? {} });
      return opts.backend ? opts.backend(demo) : demo;
    },
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const fallbacks = () => events.filter((e) => e.type === 'wp-admin-fallback');
  const loginCalls = demo ? vi.spyOn(demo, 'loginUrl') : undefined;
  return { ...t, shown, sent, events, fallbacks, loginCalls: loginCalls!, demo: demo! };
}

const lastUrl = (calls: Array<[string, ...string[]]>) => calls.at(-1)?.at(-1);

describe('wp-admin: the service (demo engine)', () => {
  it('a running site set up in Navette, setting on (the default): a one-time login URL in the default browser, no note', async () => {
    const t = await wpAdminService();
    expect((await t.service.settings.get()).wpAdminAutoLogin).toBe(true);
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.shell.calls).toEqual([['openExternal', expect.stringMatching(LOGIN_URL_RE)]]);
    expect(t.loginCalls).toHaveBeenCalledTimes(1);
    expect(t.fallbacks()).toEqual([]);
    // Each click mints a new token.
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.shell.calls[1]![1]).not.toBe(t.shell.calls[0]![1]);
  });

  it('setting off: /wp-admin/, no login URL asked for', async () => {
    const t = await wpAdminService();
    await t.service.settings.update({ wpAdminAutoLogin: false });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.shell.calls).toEqual([['openExternal', ADMIN]]);
    expect(t.loginCalls).not.toHaveBeenCalled();
    expect(t.fallbacks()).toEqual([]);
  });

  it('stopped, or not set up in Navette: /wp-admin/ as before, without a note', async () => {
    const t = await wpAdminService({ running: ['site_beta'] });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_beta' });
    expect(t.shell.calls).toEqual([
      ['openExternal', ADMIN],
      ['openExternal', 'https://beta.ddev.site:8443/wp-admin/'],
    ]);
    expect(t.loginCalls).not.toHaveBeenCalled();
    expect(t.fallbacks()).toEqual([]);
  });

  it('the login fails: /wp-admin/ opens anyway, and a wp-admin-fallback event carries the plain reason', async () => {
    const t = await wpAdminService({ env: { NAVETTE_DEMO_ADMIN_LOGIN: 'fail' } });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.shell.calls).toEqual([['openExternal', ADMIN]]);
    expect(t.fallbacks()).toEqual([
      {
        type: 'wp-admin-fallback',
        siteId: 'site_acme',
        siteName: 'Acme',
        reason: 'Its .ddev/navette-prepend.php is missing or was not written by Navette (set the site up again).',
      },
    ]);
  });

  it('the browser of Settings › Open sites in; "Open in ▸" mints the URL only once a browser is picked', async () => {
    const t = await wpAdminService();
    await t.service.settings.update({ siteBrowser: 'org.mozilla.firefox' });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.shell.calls).toEqual([['openInBrowser', 'org.mozilla.firefox', expect.stringMatching(LOGIN_URL_RE)]]);

    await t.service.shell.showOpenInMenu({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.loginCalls).toHaveBeenCalledTimes(1); // nothing minted for the menu itself
    const open = t.shown.at(-1)![0] as Extract<ContextMenuItem, { submenu: ContextMenuItem[] }>;
    expect(open.submenu.map((i) => ('label' in i ? i.label : '—'))).toEqual(['System Default', '—', 'Firefox', 'Safari']);
    const item = (label: string) => open.submenu.find((i): i is Extract<ContextMenuItem, { click: () => void }> => 'click' in i && i.label === label)!;
    item('Safari').click();
    await vi.waitFor(() => expect(t.shell.calls.at(-1)).toEqual(['openInBrowser', 'com.apple.Safari', expect.stringMatching(LOGIN_URL_RE)]));
    item('System Default').click();
    await vi.waitFor(() => expect(t.shell.calls.at(-1)).toEqual(['openExternal', expect.stringMatching(LOGIN_URL_RE)]));
    expect((await t.service.settings.get()).siteBrowser).toBe('org.mozilla.firefox');
  });

  it('an opener error never carries the URL', async () => {
    const t = await wpAdminService();
    t.shell.openExternal = (url: string) => Promise.reject(new Error(`LSOpenURLsWithRole() failed for ${url}`));
    const err = await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'WP_ADMIN_OPEN_FAILED' });
    expect((err as Error).message).toContain('navette_login=***');
    expect((err as Error).message).not.toMatch(/navette_login=[A-Za-z0-9_-]{43}/);
  });

  it('unknown site: refused before anything opens', async () => {
    const t = await wpAdminService();
    await expect(t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_nope' })).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(t.shell.calls).toEqual([]);
  });
});

describe('wp-admin: Log In As…', () => {
  it('adminUsers: logins and display names only (no email ever reaches the renderer)', async () => {
    const t = await wpAdminService();
    const users = await t.service.sites.adminUsers('site_acme');
    expect(users).toEqual(DEMO_ADMIN_USERS.map(({ login, displayName }) => ({ login, displayName })));
    expect(JSON.stringify(users)).not.toContain('@');
  });

  it('opens WP Admin as a listed user (whatever the setting); a login main did not list is refused, nothing opened', async () => {
    const t = await wpAdminService();
    await expect(t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme', user: 'camille' })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_USER_UNKNOWN' });
    await expect(t.service.shell.showOpenInMenu({ kind: 'wpAdmin', siteId: 'site_acme', user: 'camille' })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_USER_UNKNOWN' });
    expect(t.shell.calls).toEqual([]);
    expect(t.shown).toEqual([]);
    await t.service.sites.adminUsers('site_acme');
    await t.service.settings.update({ wpAdminAutoLogin: false });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme', user: 'camille' });
    expect(t.loginCalls).toHaveBeenCalledWith(expect.objectContaining({ id: 'site_acme' }), { user: 'camille' });
    expect(lastUrl(t.shell.calls)).toMatch(LOGIN_URL_RE);
    await expect(t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme', user: 'root' })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_USER_UNKNOWN' });
    // Listed for Acme only.
    await expect(t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_beta', user: 'camille' })).rejects.toMatchObject({ code: 'ADMIN_LOGIN_USER_UNKNOWN' });
  });

  it('a stopped site or one not set up: the list is unavailable; empty and failing lists as WordPress gives them', async () => {
    const t = await wpAdminService({ running: [] });
    await expect(t.service.sites.adminUsers('site_acme')).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE', message: expect.stringContaining('not running') });
    await expect(t.service.sites.adminUsers('site_beta')).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    expect(await (await wpAdminService({ env: { NAVETTE_DEMO_ADMIN_LOGIN: 'no-users' } })).service.sites.adminUsers('site_acme')).toEqual([]);
    await expect((await wpAdminService({ env: { NAVETTE_DEMO_ADMIN_LOGIN: 'users-fail' } })).service.sites.adminUsers('site_acme')).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
    const none = await createTestService({ sites: (fx) => [siteInput(fx, 'acme')], running: ['site_acme'], adminLogin: null });
    await expect(none.service.sites.adminUsers('site_acme')).rejects.toMatchObject({ code: 'ADMIN_LOGIN_UNAVAILABLE' });
  });

  it('the site menu: Log In As… on a site set up in Navette (greyed out while stopped), none otherwise; a click sends site.login-as', async () => {
    const t = await wpAdminService({ running: ['site_beta'] });
    await t.service.sites.showMenu('site_acme');
    const stopped = t.shown.at(-1)!.find((i) => i.id === 'site-login-as');
    expect(stopped).toMatchObject({ label: 'Log In As…', enabled: false });
    const running = await wpAdminService();
    await running.service.sites.showMenu('site_acme');
    const items = running.shown.at(-1)!;
    expect(items.map((i) => ('label' in i ? i.label : '—'))).toEqual(['Stop', '—', 'Log In As…', '—', 'Add to Favorites', '—', 'Refresh Site Icon', '—', 'Delete Site…']);
    const login = items.find((i): i is Extract<ContextMenuItem, { click: () => void }> => i.id === 'site-login-as')!;
    expect(login.enabled).toBe(true);
    login.click();
    expect(running.sent).toEqual([['site.login-as', 'site_acme']]);
    // A Local import not set up: no Log In As… (its WP Admin is Local's).
    await running.service.sites.showMenu('site_beta');
    expect(running.shown.at(-1)!.some((i) => i.id === 'site-login-as')).toBe(false);
  });
});

describe('wp-admin: IPC (the renderer never sends a URL, a token or a browser)', () => {
  it('shell.open / showOpenInMenu take a site id and at most a login; sites.adminUsers a site id', async () => {
    const t = await wpAdminService();
    expect(await dispatch(t.service, 'shell.open', [{ kind: 'wpAdmin', siteId: 'site_acme' }])).toEqual({ ok: true, value: undefined });
    for (const bad of [
      { kind: 'wpAdmin', siteId: 'site_acme', url: 'https://evil.example/' },
      { kind: 'wpAdmin', siteId: 'site_acme', url: `https://acme.ddev.site:8443/?navette_login=${TOKEN}` },
      { kind: 'wpAdmin', siteId: 'site_acme', token: TOKEN },
      { kind: 'wpAdmin', siteId: 'site_acme', browser: 'com.apple.Safari' },
      { kind: 'wpAdmin', siteId: 'site_acme', user: '' },
      { kind: 'wpAdmin', siteId: 'site_acme', user: 'admin\nx' },
      { kind: 'wpAdmin', siteId: 'site_acme', user: ' admin' },
      { kind: 'wpAdmin', siteId: 'site_acme', user: 'x'.repeat(256) },
      { kind: 'wpAdmin', siteId: 'site_acme', user: 42 },
      { kind: 'wpAdmin', siteId: '../etc' },
    ]) {
      expect(await dispatch(t.service, 'shell.open', [bad]), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await dispatch(t.service, 'shell.showOpenInMenu', [bad]), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(t.shell.calls).toHaveLength(1);
    expect(await dispatch(t.service, 'shell.showOpenInMenu', [{ kind: 'wpAdmin', siteId: 'site_acme' }])).toEqual({ ok: true, value: undefined });
    // Other shell targets still refuse a stray `user`.
    expect(await dispatch(t.service, 'shell.open', [{ kind: 'url', siteId: 'site_acme', url: ADMIN, user: 'admin' }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(t.service, 'sites.adminUsers', ['site_acme'])).toMatchObject({ ok: true, value: [{ login: 'admin', displayName: 'Site Admin' }, expect.anything(), expect.anything()] });
    expect(await dispatch(t.service, 'sites.adminUsers', ['site_acme', { email: true }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(t.service, 'sites.adminUsers', [{ id: 'site_acme' }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('the setting: a boolean, on by default and for files written before T74', async () => {
    const t = await wpAdminService();
    expect(DEFAULT_SETTINGS.wpAdminAutoLogin).toBe(true);
    expect(await dispatch(t.service, 'settings.update', [{ wpAdminAutoLogin: false }])).toMatchObject({ ok: true, value: { wpAdminAutoLogin: false } });
    for (const v of ['false', 0, null]) expect(await dispatch(t.service, 'settings.update', [{ wpAdminAutoLogin: v }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const fx = await createFixture();
    await mkdir(fx.dataDir, { recursive: true });
    const file = path.join(fx.dataDir, 'desktop-settings.json');
    await writeFile(file, JSON.stringify({ theme: 'dark' }));
    expect(await new SettingsStore(fx.dataDir).get()).toMatchObject({ theme: 'dark', wpAdminAutoLogin: true });
    await writeFile(file, JSON.stringify({ wpAdminAutoLogin: 'nope' }));
    expect((await new SettingsStore(fx.dataDir).get()).wpAdminAutoLogin).toBe(true);
    await writeFile(file, JSON.stringify({ wpAdminAutoLogin: false }));
    expect((await new SettingsStore(fx.dataDir).get()).wpAdminAutoLogin).toBe(false);
  });
});

describe('wp-admin: core’s real backend on a synthetic project (no DDEV)', () => {
  /** Acme with Navette's generated .ddev files (no containers): core's checks pass, its token lands in .ddev/navette-login. */
  async function realService(opts: { prepend?: 'navette' | 'none' } = {}) {
    const wp = vi.fn<LocalTarget['wp']>();
    const t = await createTestService({
      sites: (fx) => [siteInput(fx, 'acme')],
      running: ['site_acme'],
      adminLogin: ({ runtime }) =>
        new CoreAdminLoginBackend(Object.assign(Object.create(runtime) as typeof runtime, { localTarget: () => ({ wp }) as unknown as LocalTarget }), '/unused-data-dir'),
    });
    const site = await t.service.sites.get('site_acme');
    await mkdir(site.docroot, { recursive: true });
    await writeFile(path.join(site.docroot, 'wp-config.php'), "<?php\ndefine('DB_NAME', 'local');\n$table_prefix = 'wp_';\n");
    await mkdir(path.join(site.root, '.ddev'), { recursive: true });
    await writeFile(path.join(site.root, '.ddev', 'navette.json'), '{}\n');
    if (opts.prepend !== 'none') await writeFile(path.join(site.root, '.ddev', 'navette-prepend.php'), (await generateFiles(site)).prependPhp);
    const events: ServiceEvent[] = [];
    t.service.onEvent((e) => events.push(e));
    return { ...t, site, wp, events };
  }

  it('WP Admin: core writes one 0600 token file named by the hash of the token in the URL opened (never the token itself)', async () => {
    const t = await realService();
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    const url = lastUrl(t.shell.calls)!;
    expect(url).toMatch(LOGIN_URL_RE);
    const token = new URL(url).searchParams.get('navette_login')!;
    const dir = path.join(t.site.root, '.ddev', 'navette-login');
    const files = await readdir(dir);
    expect(files).toEqual([`${createHash('sha256').update(token).digest('hex')}.json`]);
    expect((await stat(path.join(dir, files[0]!))).mode & 0o777).toBe(0o600);
    expect(await readFile(path.join(dir, files[0]!), 'utf8')).not.toContain(token);
    expect(t.events.filter((e) => e.type === 'wp-admin-fallback')).toEqual([]);
  });

  it('a prepend that is not Navette’s: /wp-admin/ and the plain reason from core', async () => {
    const t = await realService({ prepend: 'none' });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme' });
    expect(t.shell.calls).toEqual([['openExternal', ADMIN]]);
    expect(t.events.filter((e) => e.type === 'wp-admin-fallback')).toEqual([
      expect.objectContaining({ siteId: 'site_acme', reason: expect.stringMatching(/^Its \.ddev\/navette-prepend\.php is missing or was not written by Navette/) }),
    ]);
  });

  it('Log In As…: `wp user list --role=administrator` (read-only), emails dropped', async () => {
    const t = await realService();
    t.wp.mockResolvedValue({
      stdout: JSON.stringify([
        { user_login: 'admin', display_name: 'Site Admin', user_email: 'admin@example.com' },
        { user_login: 'camille', display_name: 'Camille Bérubé', user_email: 'camille@example.com' },
      ]),
      stderr: '',
      exitCode: 0,
    } as never);
    expect(await t.service.sites.adminUsers('site_acme')).toEqual([
      { login: 'admin', displayName: 'Site Admin' },
      { login: 'camille', displayName: 'Camille Bérubé' },
    ]);
    const [args, , wpOpts] = t.wp.mock.calls[0]!;
    expect(args.slice(0, 3)).toEqual(['user', 'list', '--role=administrator']);
    expect(wpOpts).toMatchObject({ readOnly: true });
    await t.service.shell.open({ kind: 'wpAdmin', siteId: 'site_acme', user: 'camille' });
    const dir = path.join(t.site.root, '.ddev', 'navette-login');
    const [file] = await readdir(dir);
    expect(JSON.parse(await readFile(path.join(dir, file!), 'utf8'))).toMatchObject({ user: 'camille' });
  });
});
