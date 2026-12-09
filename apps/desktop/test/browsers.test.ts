/*
 * T64: the browser site links open in. Detection (read-only, by bundle id, verified in Info.plist), the
 * cached catalog, the fallback to the system default, routing per link kind (site links → the chosen browser,
 * every other link → the default), http/https only, the "Open in ▸" menu (one-off), IPC validation, and the
 * background launches' recorder (nothing ever opens for real).
 */
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { appBundleId, BrowserCatalog, detectBrowsers, fixtureBrowserCatalog, MDFIND, PLUTIL, spotlightCandidate } from '../src/main/service/browsers.js';
import type { BrowserProbe, DetectedBrowser } from '../src/main/service/browsers.js';
import { SettingsStore } from '../src/main/service/settings.js';
import { ShellService } from '../src/main/service/shell.js';
import type { BrowserRoute } from '../src/main/service/shell.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import { RECORDED_OPENS_GLOBAL, urlOpeners } from '../src/main/url-opener.js';
import { BROWSER_BUNDLE_IDS, isGeckoBrowser, KNOWN_BROWSERS } from '../src/shared/browsers.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { createFixture, createTestService, FakeShell, siteInput } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const HOME = '/Users/someone';
const xmlPlist = (id: string) =>
  Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleName</key>\n\t<string>X</string>\n\t<key>CFBundleIdentifier</key>\n\t<string>${id}</string>\n</dict>\n</plist>\n`,
  );
const binaryPlist = () => Buffer.concat([Buffer.from('bplist00'), Buffer.alloc(32)]);
const plistOf = (app: string) => path.join(app, 'Contents', 'Info.plist');

/** A probe over an in-memory set of Info.plist files; `plutil` answers from `binary`, `mdfind` with `spotlight`. */
function fakeProbe(opts: { files: Record<string, Buffer>; binary?: Record<string, string>; spotlight?: string[] | undefined }) {
  const runs: Array<[string, readonly string[]]> = [];
  const probe: BrowserProbe = {
    home: HOME,
    readFile: (file) => Promise.resolve(opts.files[file]),
    run: (cmd, args) => {
      runs.push([cmd, args]);
      if (cmd === PLUTIL) return Promise.resolve(opts.binary?.[args.at(-1)!]);
      if (cmd === MDFIND) return Promise.resolve(opts.spotlight === undefined ? undefined : opts.spotlight.join('\n') + '\n');
      return Promise.resolve(undefined);
    },
    icon: (appPath) => Promise.resolve(`data:image/png;base64,${Buffer.from(appPath).toString('base64')}`),
  };
  return { probe, runs };
}

describe('browsers: detection (read-only, by bundle id)', () => {
  it('finds browsers in /Applications, ~/Applications and through Spotlight, each verified by its Info.plist', async () => {
    const { probe, runs } = fakeProbe({
      files: {
        [plistOf('/Applications/Safari.app')]: xmlPlist('com.apple.Safari'),
        [plistOf('/Applications/Firefox.app')]: binaryPlist(),
        [plistOf(`${HOME}/Applications/Arc.app`)]: xmlPlist('company.thebrowser.Browser'),
        // Named like Chrome, says otherwise: not Chrome.
        [plistOf('/Applications/Google Chrome.app')]: xmlPlist('com.example.notchrome'),
        [plistOf('/Applications/Tools/Brave Browser.app')]: xmlPlist('com.brave.Browser'),
        [plistOf('/Applications/Web App.app')]: xmlPlist('com.apple.Safari.WebApp.1234'),
        [plistOf('/Volumes/Backup/Applications/Vivaldi.app')]: xmlPlist('com.vivaldi.Vivaldi'),
      },
      binary: { [plistOf('/Applications/Firefox.app')]: 'org.mozilla.firefox\n' },
      spotlight: [
        '/Applications/Tools/Brave Browser.app',
        '/Applications/Web App.app',
        '/Volumes/Backup/Applications/Vivaldi.app',
        '/Applications/Host.app/Contents/Helpers/Zen.app',
        `${HOME}/.Trash/Opera.app`,
        'relative/Orion.app',
      ],
    });
    const found = await detectBrowsers(probe);
    expect(found.map((b) => [b.name, b.bundleId, b.appPath])).toEqual([
      ['Arc', 'company.thebrowser.Browser', `${HOME}/Applications/Arc.app`],
      ['Brave Browser', 'com.brave.Browser', '/Applications/Tools/Brave Browser.app'],
      ['Firefox', 'org.mozilla.firefox', '/Applications/Firefox.app'],
      ['Safari', 'com.apple.Safari', '/Applications/Safari.app'],
    ]);
    expect(found.every((b) => b.icon?.startsWith('data:image/png;base64,'))).toBe(true);
    // Only the two read-only tools, never a shell; Spotlight is asked once, for the browsers not found already.
    expect(new Set(runs.map(([cmd]) => cmd))).toEqual(new Set([PLUTIL, MDFIND]));
    const queries = runs.filter(([cmd]) => cmd === MDFIND).map(([, args]) => args);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toHaveLength(1);
    expect(queries[0]![0]).toContain('kMDItemCFBundleIdentifier == "com.google.Chrome"');
    for (const id of ['com.apple.Safari', 'org.mozilla.firefox', 'company.thebrowser.Browser']) expect(queries[0]![0]).not.toContain(`"${id}"`);
  });

  it('Spotlight unavailable: the usual folders only; nothing found: an empty list', async () => {
    const { probe } = fakeProbe({ files: { [plistOf('/Applications/Safari.app')]: xmlPlist('com.apple.Safari') }, spotlight: undefined });
    expect((await detectBrowsers(probe)).map((b) => b.bundleId)).toEqual(['com.apple.Safari']);
    expect(await detectBrowsers(fakeProbe({ files: {}, spotlight: [] }).probe)).toEqual([]);
  });

  it('reads CFBundleIdentifier from XML plists, binary ones through plutil', async () => {
    const { probe, runs } = fakeProbe({
      files: { [plistOf('/A/x.app')]: Buffer.from('<key>CFBundleIdentifier</key>\n  <string> org.mozilla.firefox </string>'), [plistOf('/A/b.app')]: binaryPlist() },
      binary: { [plistOf('/A/b.app')]: 'com.apple.Safari\n' },
    });
    expect(await appBundleId(probe, '/A/x.app')).toBe('org.mozilla.firefox');
    expect(await appBundleId(probe, '/A/b.app')).toBe('com.apple.Safari');
    expect(await appBundleId(probe, '/A/missing.app')).toBeUndefined();
    expect(runs).toEqual([[PLUTIL, ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistOf('/A/b.app')]]]);
  });

  it('Spotlight hits: own app bundles on this disk only', () => {
    expect(spotlightCandidate('/Applications/Utilities/Firefox.app')).toBe(true);
    expect(spotlightCandidate(`${HOME}/Apps/Zen.app`)).toBe(true);
    for (const p of ['Firefox.app', '/Applications/Firefox', '/Volumes/X/Firefox.app', '/Applications/A.app/Contents/B.app', `${HOME}/.Trash/Arc.app`, `${HOME}/Library/Caches/x/Arc.app`, `${HOME}/Library/Developer/Xcode/DerivedData/x/Safari.app`]) {
      expect(spotlightCandidate(p), p).toBe(false);
    }
  });

  it('knows the Gecko family (own certificate store) and only well-formed bundle ids', () => {
    expect(BROWSER_BUNDLE_IDS).toHaveLength(KNOWN_BROWSERS.length);
    expect(new Set(BROWSER_BUNDLE_IDS).size).toBe(BROWSER_BUNDLE_IDS.length);
    for (const id of BROWSER_BUNDLE_IDS) expect(id).toMatch(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/);
    expect(['org.mozilla.firefox', 'org.mozilla.firefoxdeveloperedition', 'org.mozilla.nightly', 'app.zen-browser.zen'].every(isGeckoBrowser)).toBe(true);
    expect(['com.apple.Safari', 'com.google.Chrome', 'company.thebrowser.Browser', 'com.example.x'].some(isGeckoBrowser)).toBe(false);
  });
});

const detected = (...ids: Array<[DetectedBrowser['bundleId'], string]>): DetectedBrowser[] =>
  ids.map(([bundleId, name]) => ({ bundleId, name, appPath: `/Applications/${name}.app`, icon: `data:image/png;base64,${name}` }));

describe('browsers: catalog (cached, refreshed when Settings opens)', () => {
  it('detects once, again on refresh; a browser missing from the cache is looked for once more', async () => {
    let installed = detected(['com.apple.Safari', 'Safari']);
    const detect = vi.fn(() => Promise.resolve(installed));
    const catalog = new BrowserCatalog({ detect, systemDefault: () => Promise.resolve({ name: 'Safari' }) });
    await catalog.list();
    await catalog.list();
    expect(detect).toHaveBeenCalledTimes(1);
    expect(await catalog.find('com.apple.Safari')).toMatchObject({ name: 'Safari' });
    expect(detect).toHaveBeenCalledTimes(1);
    // Installed since the last detection.
    installed = detected(['com.apple.Safari', 'Safari'], ['org.mozilla.firefox', 'Firefox']);
    expect(await catalog.find('org.mozilla.firefox')).toMatchObject({ name: 'Firefox' });
    expect(detect).toHaveBeenCalledTimes(2);
    expect(await catalog.find('app.zen-browser.zen')).toBeUndefined();
    expect(detect).toHaveBeenCalledTimes(3);
    // Settings: detected again, names and icons only (no path reaches the renderer).
    const choices = await catalog.choices();
    expect(detect).toHaveBeenCalledTimes(4);
    expect(choices).toEqual({
      systemDefault: { name: 'Safari' },
      installed: [
        { bundleId: 'org.mozilla.firefox', name: 'Firefox', icon: 'data:image/png;base64,Firefox' },
        { bundleId: 'com.apple.Safari', name: 'Safari', icon: 'data:image/png;base64,Safari' },
      ],
    });
    expect(JSON.stringify(choices)).not.toContain('/Applications');
  });

  it('a failing detection or default lookup means none found', async () => {
    const catalog = new BrowserCatalog({ detect: () => Promise.reject(new Error('boom')), systemDefault: () => Promise.reject(new Error('no')) });
    expect(await catalog.choices()).toEqual({ installed: [] });
  });

  it('screenshot / background launches: a fixture list with generic drawn icons, never a detection', async () => {
    const choices = await fixtureBrowserCatalog().choices();
    expect(choices.installed.map((b) => b.name)).toEqual(['Arc', 'Firefox', 'Google Chrome', 'Safari']);
    expect(choices.systemDefault?.name).toBe('Safari');
    for (const b of choices.installed) expect(b.icon).toMatch(/^data:image\/png;base64,iVBOR/);
  });
});

describe('browsers: opening a site link (fallback, http/https only)', () => {
  const URL_ = 'https://acme.ddev.site:8443/wp-admin/';
  const firefox: BrowserRoute = { kind: 'browser', bundleId: 'org.mozilla.firefox', name: 'Firefox', installed: true };

  it('system default → openExternal; a browser → open -b; missing or gone → the default, with a notice', async () => {
    const adapter = new FakeShell();
    const shell = new ShellService(adapter, HOME);
    const fallbacks: string[] = [];
    const onFallback = (name: string) => fallbacks.push(name);
    await shell.openWebUrl(URL_, { kind: 'system' }, onFallback);
    await shell.openWebUrl(URL_, firefox, onFallback);
    await shell.openWebUrl(URL_, { ...firefox, installed: false }, onFallback);
    adapter.missingApps.add('org.mozilla.firefox');
    await shell.openWebUrl(URL_, firefox, onFallback);
    expect(adapter.calls).toEqual([
      ['openExternal', URL_],
      ['openInBrowser', 'org.mozilla.firefox', URL_],
      ['openExternal', URL_],
      ['openExternal', URL_],
    ]);
    expect(fallbacks).toEqual(['Firefox', 'Firefox']);
  });

  it('refuses anything but http(s) without credentials, and browsers Navette does not know', async () => {
    const adapter = new FakeShell();
    const shell = new ShellService(adapter, HOME);
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://acme.ddev.site/', 'warp://action/new_tab', 'https://u:p@acme.ddev.site/', 'not a url']) {
      for (const route of [{ kind: 'system' } as const, firefox]) {
        await expect(shell.openWebUrl(url, route), url).rejects.toMatchObject({ code: 'SHELL_URL_DENIED' });
      }
    }
    await expect(shell.openWebUrl(URL_, { kind: 'browser', bundleId: 'com.example.evil', name: 'Evil', installed: true })).rejects.toMatchObject({ code: 'SHELL_BROWSER_DENIED' });
    expect(adapter.calls).toEqual([]);
  });
});

/** Acme (running) with Safari and Firefox installed, the menus and events recorded. */
async function browserService(opts: { installed?: DetectedBrowser[]; menu?: boolean } = {}) {
  const shown: ContextMenuItem[][] = [];
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme')],
    running: ['site_acme'],
    browsers: new BrowserCatalog({
      detect: () => Promise.resolve(opts.installed ?? detected(['com.apple.Safari', 'Safari'], ['org.mozilla.firefox', 'Firefox'])),
      systemDefault: () => Promise.resolve({ name: 'Safari', icon: 'data:image/png;base64,Safari' }),
    }),
    ...(opts.menu === false ? {} : { popupMenu: (items: ContextMenuItem[]) => shown.push(items) }),
  });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  const site = await t.service.sites.get('site_acme');
  const url = (p = '/') => new URL(p, site.localUrl).toString();
  return { ...t, shown, events, url };
}

describe('browsers: routing per link kind', () => {
  it('site links go to the chosen browser; About’s link and folders keep the system default / Finder', async () => {
    const t = await browserService();
    await t.service.settings.update({ siteBrowser: 'org.mozilla.firefox' });
    await t.service.shell.open({ kind: 'url', siteId: 'site_acme', url: t.url('/wp-admin/') });
    await t.service.shell.open({ kind: 'vendorSite' });
    await t.service.shell.open({ kind: 'folder', siteId: 'site_acme' });
    expect(t.shell.calls).toEqual([
      ['openInBrowser', 'org.mozilla.firefox', t.url('/wp-admin/')],
      ['openExternal', 'https://tomtom.design'],
      ['openFolder', expect.stringContaining('acme')],
    ]);
    // Back to the default browser.
    await t.service.settings.update({ siteBrowser: 'system' });
    await t.service.shell.open({ kind: 'url', siteId: 'site_acme', url: t.url() });
    expect(t.shell.calls.at(-1)).toEqual(['openExternal', t.url()]);
    // Still checked against the site's hosts.
    await expect(t.service.shell.open({ kind: 'url', siteId: 'site_acme', url: 'https://evil.example/' })).rejects.toMatchObject({ code: 'SHELL_URL_DENIED' });
    expect(t.events.filter((e) => e.type === 'browser-fallback')).toEqual([]);
  });

  it('a chosen browser that is not installed: the system default, and a browser-fallback event for the notice', async () => {
    const t = await browserService({ installed: detected(['com.apple.Safari', 'Safari']) });
    await t.service.settings.update({ siteBrowser: 'app.zen-browser.zen' });
    await t.service.shell.open({ kind: 'url', siteId: 'site_acme', url: t.url() });
    expect(t.shell.calls).toEqual([['openExternal', t.url()]]);
    expect(t.events.filter((e) => e.type === 'browser-fallback')).toEqual([{ type: 'browser-fallback', browser: 'Zen' }]);
  });

  it('settings.browsers: names and icons of the installed ones, plus the system default; no path', async () => {
    const t = await browserService();
    const choices = await t.service.settings.browsers();
    expect(choices.systemDefault).toEqual({ name: 'Safari', icon: 'data:image/png;base64,Safari' });
    expect(choices.installed.map((b) => b.bundleId)).toEqual(['org.mozilla.firefox', 'com.apple.Safari']);
    expect(JSON.stringify(choices)).not.toContain('/Applications');
  });
});

describe('browsers: the "Open in ▸" menu (one-off choice)', () => {
  it('lists System Default and the installed browsers; a click opens there once, the setting unchanged', async () => {
    const t = await browserService();
    await t.service.settings.update({ siteBrowser: 'org.mozilla.firefox' });
    await t.service.shell.showOpenInMenu({ kind: 'url', siteId: 'site_acme', url: t.url('/wp-admin/') });
    const menu = t.shown.at(-1)!;
    expect(menu.map((i) => i.id)).toEqual(['open-in']);
    const open = menu[0] as Extract<ContextMenuItem, { submenu: ContextMenuItem[] }>;
    expect(open.label).toBe('Open in');
    expect(open.submenu.map((i) => ('label' in i ? i.label : '—'))).toEqual(['System Default', '—', 'Firefox', 'Safari']);
    expect(open.submenu.map((i) => ('icon' in i ? i.icon : undefined))).toEqual(['data:image/png;base64,Safari', undefined, 'data:image/png;base64,Firefox', 'data:image/png;base64,Safari']);
    const item = (label: string) => open.submenu.find((i): i is Extract<ContextMenuItem, { click: () => void }> => 'click' in i && i.label === label)!;
    item('Safari').click();
    await vi.waitFor(() => expect(t.shell.calls).toEqual([['openInBrowser', 'com.apple.Safari', t.url('/wp-admin/')]]));
    item('System Default').click();
    await vi.waitFor(() => expect(t.shell.calls.at(-1)).toEqual(['openExternal', t.url('/wp-admin/')]));
    expect((await t.service.settings.get()).siteBrowser).toBe('org.mozilla.firefox');
  });

  it('no browser detected: System Default only; a URL off the site or no menu support: refused before any menu', async () => {
    const t = await browserService({ installed: [] });
    await t.service.shell.showOpenInMenu({ kind: 'url', siteId: 'site_acme', url: t.url() });
    const open = t.shown.at(-1)![0] as Extract<ContextMenuItem, { submenu: ContextMenuItem[] }>;
    expect(open.submenu.map((i) => i.id)).toEqual(['open-in-system']);
    await expect(t.service.shell.showOpenInMenu({ kind: 'url', siteId: 'site_acme', url: 'https://evil.example/' })).rejects.toMatchObject({ code: 'SHELL_URL_DENIED' });
    await expect(t.service.shell.showOpenInMenu({ kind: 'url', siteId: 'site_acme', url: 'file:///etc/passwd' })).rejects.toMatchObject({ code: 'SHELL_URL_DENIED' });
    await expect(t.service.shell.showOpenInMenu({ kind: 'url', siteId: 'site_nope', url: t.url() })).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(t.shown).toHaveLength(1);
    const noMenu = await browserService({ menu: false });
    await expect(noMenu.service.shell.showOpenInMenu({ kind: 'url', siteId: 'site_acme', url: noMenu.url() })).rejects.toMatchObject({ code: 'MENU_UNAVAILABLE' });
  });

  it('native template: the submenu, and icons turned into images by main', async () => {
    const { contextMenuTemplate } = await import('../src/main/menu.js');
    const click = vi.fn();
    const icon = vi.fn((url: string) => ({ image: url }) as unknown as Electron.NativeImage);
    const template = contextMenuTemplate(
      [
        {
          id: 'open-in',
          label: 'Open in',
          submenu: [
            { id: 'open-in-system', label: 'System Default', click },
            { id: 'separator', type: 'separator' },
            { id: 'open-in:org.mozilla.firefox', label: 'Firefox', icon: 'data:image/png;base64,x', click },
          ],
        },
      ],
      { icon },
    );
    expect(template).toEqual([
      {
        id: 'open-in',
        label: 'Open in',
        submenu: [
          { id: 'open-in-system', label: 'System Default', enabled: true, click },
          { type: 'separator' },
          { id: 'open-in:org.mozilla.firefox', label: 'Firefox', enabled: true, icon: { image: 'data:image/png;base64,x' }, click },
        ],
      },
    ]);
    expect(icon).toHaveBeenCalledTimes(1);
  });
});

describe('browsers: IPC and the stored setting', () => {
  it('settings.update takes `system` or a known bundle id only; never a path or another app', async () => {
    const t = await browserService();
    for (const siteBrowser of ['system', 'org.mozilla.firefox', 'app.zen-browser.zen']) {
      expect(await dispatch(t.service, 'settings.update', [{ siteBrowser }]), siteBrowser).toMatchObject({ ok: true, value: { siteBrowser } });
    }
    for (const siteBrowser of ['/Applications/Firefox.app', 'Firefox', 'com.example.browser', 'org.mozilla.firefox; rm -rf ~', '', 42, null]) {
      expect(await dispatch(t.service, 'settings.update', [{ siteBrowser }]), String(siteBrowser)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect((await t.service.settings.get()).siteBrowser).toBe('app.zen-browser.zen');
  });

  it('shell.showOpenInMenu takes a site link only (no browser, path or other target); settings.browsers no argument', async () => {
    const t = await browserService();
    expect(await dispatch(t.service, 'shell.showOpenInMenu', [{ kind: 'url', siteId: 'site_acme', url: t.url() }])).toEqual({ ok: true, value: undefined });
    for (const target of [
      { kind: 'url', siteId: 'site_acme', url: t.url(), bundleId: 'com.apple.Safari' },
      { kind: 'url', siteId: 'site_acme', url: t.url(), app: '/Applications/Safari.app' },
      { kind: 'folder', siteId: 'site_acme' },
      { kind: 'vendorSite' },
      { kind: 'url', siteId: 'site_acme', url: '' },
      { kind: 'url', siteId: 'site_acme', url: `https://acme.ddev.site/${'x'.repeat(2100)}` },
    ]) {
      expect(await dispatch(t.service, 'shell.showOpenInMenu', [target]), JSON.stringify(target).slice(0, 80)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(t.shown).toHaveLength(1);
    expect(await dispatch(t.service, 'settings.browsers', [])).toMatchObject({ ok: true });
    expect(await dispatch(t.service, 'settings.browsers', ['/Applications'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('a stored browser Navette does not know (hand-edited, or dropped) reads as the system default', async () => {
    const fx = await createFixture();
    await mkdir(fx.dataDir, { recursive: true });
    const file = path.join(fx.dataDir, 'desktop-settings.json');
    await writeFile(file, JSON.stringify({ theme: 'dark', siteBrowser: '/Applications/Evil.app' }));
    expect(await new SettingsStore(fx.dataDir).get()).toMatchObject({ theme: 'dark', siteBrowser: 'system' });
    await writeFile(file, JSON.stringify({ siteBrowser: 'com.brave.Browser' }));
    expect((await new SettingsStore(fx.dataDir).get()).siteBrowser).toBe('com.brave.Browser');
    await writeFile(file, JSON.stringify({}));
    expect((await new SettingsStore(fx.dataDir).get()).siteBrowser).toBe('system');
  });
});

describe('browsers: background launches record, never open', () => {
  it('records every URL a background launch would open and never calls the real openers', async () => {
    const real = { openExternal: vi.fn(() => Promise.resolve()), openInBrowser: vi.fn(() => Promise.resolve()), openUri: vi.fn(() => Promise.resolve()) };
    const log = vi.fn();
    const opens = urlOpeners({ background: true, real, log });
    await opens.openExternal('https://tomtom.design');
    await opens.openInBrowser('org.mozilla.firefox', 'https://acme.ddev.site:8443/');
    await opens.openUri('warp://action/new_tab?path=x');
    expect(opens.recorded).toEqual([
      { via: 'default', url: 'https://tomtom.design' },
      { via: 'browser', bundleId: 'org.mozilla.firefox', url: 'https://acme.ddev.site:8443/' },
      { via: 'uri', url: 'warp://action/new_tab?path=x' },
    ]);
    expect(real.openExternal).not.toHaveBeenCalled();
    expect(real.openInBrowser).not.toHaveBeenCalled();
    expect(real.openUri).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(3);
    expect(RECORDED_OPENS_GLOBAL).toBe('__navetteOpens');
  });

  it('a launch a person made opens for real', async () => {
    const real = { openExternal: vi.fn(() => Promise.resolve()), openInBrowser: vi.fn(() => Promise.resolve()), openUri: vi.fn(() => Promise.resolve()) };
    const opens = urlOpeners({ background: false, real });
    await opens.openInBrowser('com.apple.Safari', 'https://acme.ddev.site/');
    expect(real.openInBrowser).toHaveBeenCalledWith('com.apple.Safari', 'https://acme.ddev.site/');
    expect(opens.recorded).toEqual([]);
  });
});
