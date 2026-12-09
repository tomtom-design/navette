/*
 * Favorite sites (T47): a desktop preference (site ids in desktop-settings.json, never in core's
 * registry). Settings schema, default and pruning; the sidebar and Quick Open order; the IPC
 * (setFavorite checked against the registry, the context menu fed a site id only); the ⌘D menu item.
 */
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { compareQuickOpenSites, MAX_FAVORITES, pruneFavorites, sidebarSections, siteMatches, withFavorite } from '../src/shared/favorites.js';
import type { QuickOpenRank } from '../src/shared/favorites.js';
import type { MenuCommand, RuntimeSiteStatus, ServiceEvent, Settings, Site } from '../src/shared/types.js';
import { dispatch } from '../src/main/ipc.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import { DEFAULT_SETTINGS, SettingsPatchSchema, SettingsStore } from '../src/main/service/settings.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

function site(id: string, name: string, extra: Partial<Site> = {}): Site {
  const slug = id.replace(/^site_/, '');
  return {
    id,
    slug,
    name,
    root: `/sites/${slug}`,
    docroot: `/sites/${slug}/app/public`,
    localUrl: `https://${slug}.ddev.site:8443`,
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.4' }, webserver: 'nginx-fpm' },
    environments: [],
    ...extra,
  };
}

const running: RuntimeSiteStatus = { state: 'running' };
const stopped: RuntimeSiteStatus = { state: 'stopped' };

// sites.list order (by name, French collation).
const SITES = [
  site('site_atelier', 'Atelier Nord', { environments: [wpeEnv('env_p', 'production', 'ateliernord')] }),
  site('site_cafe', 'Café du Port'),
  site('site_club', 'Club Sportif Laval'),
  site('site_galerie', 'Galerie Boréale'),
  site('site_zenith', 'Zénith'),
];
const STATUSES = { site_atelier: running, site_club: running, site_galerie: stopped, site_zenith: stopped };
const SETUP = { site_cafe: 'not-set-up', site_galerie: 'set-up' } as const;
const names = (sites: Site[]) => sites.map((s) => s.name);

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'navette-favorites-'));
}

describe('favorites: pure helpers', () => {
  it('withFavorite adds last or removes, and returns the same array when nothing changes', () => {
    const ids = ['site_a'];
    expect(withFavorite(ids, 'site_a', true)).toBe(ids);
    expect(withFavorite(ids, 'site_b', false)).toBe(ids);
    expect(withFavorite(ids, 'site_b', true)).toEqual(['site_a', 'site_b']);
    expect(withFavorite(['site_a', 'site_b'], 'site_a', false)).toEqual(['site_b']);
  });

  it('pruneFavorites keeps the order and only the ids of sites still registered', () => {
    const ids = ['site_b', 'site_gone', 'site_a'];
    expect(pruneFavorites(ids, new Set(['site_a', 'site_b']))).toEqual(['site_b', 'site_a']);
    const kept = ['site_a'];
    expect(pruneFavorites(kept, new Set(['site_a', 'site_b']))).toBe(kept);
  });

  it('siteMatches: name, slug or WP Engine install name, case-insensitive, trimmed', () => {
    expect(siteMatches(SITES[0]!, '  ATELIER ')).toBe(true);
    expect(siteMatches(SITES[0]!, 'ateliernord')).toBe(true);
    expect(siteMatches(SITES[0]!, 'club')).toBe(false);
    expect(siteMatches(SITES[0]!, '')).toBe(true);
  });

  it('sidebar: Favorites first and alphabetical, never repeated below; empty without favorites', () => {
    const none = sidebarSections(SITES, { favorites: [], statuses: STATUSES, setup: SETUP, search: '' });
    expect(none.favorites).toEqual([]);
    expect(names(none.running)).toEqual(['Atelier Nord', 'Club Sportif Laval']);
    expect(names(none.rest)).toEqual(['Galerie Boréale', 'Zénith']);
    expect(names(none.notSetUp)).toEqual(['Café du Port']);

    // Pinned in another order, a running one, a stopped one and one not set up (it keeps its row state).
    const s = sidebarSections(SITES, { favorites: ['site_zenith', 'site_club', 'site_cafe'], statuses: STATUSES, setup: SETUP, search: '' });
    expect(names(s.favorites)).toEqual(['Café du Port', 'Club Sportif Laval', 'Zénith']);
    expect(names(s.running)).toEqual(['Atelier Nord']);
    expect(names(s.rest)).toEqual(['Galerie Boréale']);
    expect(s.notSetUp).toEqual([]);
    const all = [...s.favorites, ...s.running, ...s.rest, ...s.notSetUp].map((x) => x.id);
    expect(new Set(all).size).toBe(SITES.length);
  });

  it('sidebar: ids of removed sites are ignored; search keeps the matching favorites first', () => {
    const gone = sidebarSections(SITES, { favorites: ['site_gone'], statuses: STATUSES, setup: SETUP, search: '' });
    expect(gone.favorites).toEqual([]);

    const s = sidebarSections(SITES, { favorites: ['site_galerie', 'site_zenith'], statuses: STATUSES, setup: SETUP, search: 'al' });
    // "al": Galerie Boréale (favorite), Club Sportif Laval (running); Zénith does not match.
    expect(names(s.favorites)).toEqual(['Galerie Boréale']);
    expect(names(s.running)).toEqual(['Club Sportif Laval']);
    expect(s.rest).toEqual([]);
  });

  it('Quick Open: favorites first among matching sites, then match quality, running, name', () => {
    const rank = (title: string, score: number, favorite = false, isRunning = false): QuickOpenRank => ({ title, score, favorite, running: isRunning });
    const items = [rank('Alpha', 3), rank('Beta', 0.5, true), rank('Gamma', 3, false, true), rank('Delta', 2, true), rank('Écho', 3)];
    expect(items.sort(compareQuickOpenSites).map((i) => i.title)).toEqual(['Delta', 'Beta', 'Gamma', 'Alpha', 'Écho']);
  });
});

describe('favorites: desktop settings', () => {
  it('defaults to none, also for a settings file written before favorites existed', async () => {
    expect(DEFAULT_SETTINGS.favoriteSites).toEqual([]);
    const dir = await tempDir();
    await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify({ theme: 'dark', checkForUpdates: false }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', checkForUpdates: false, favoriteSites: [] });
  });

  it('reads a hand-edited list leniently: bad entries and repeats dropped, the rest kept', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'desktop-settings.json');
    await writeFile(file, JSON.stringify({ favoriteSites: ['site_a', 42, '../etc', 'site_b', 'site_a', null] }));
    expect((await new SettingsStore(dir).get()).favoriteSites).toEqual(['site_a', 'site_b']);
    await writeFile(file, JSON.stringify({ theme: 'light', favoriteSites: 'site_a' }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'light', favoriteSites: [] });
  });

  it('setFavorite persists, writes nothing when unchanged and refuses a malformed id', async () => {
    const dir = await tempDir();
    const store = new SettingsStore(dir);
    const file = path.join(dir, 'desktop-settings.json');
    expect((await store.setFavorite('site_a', false)).favoriteSites).toEqual([]);
    await expect(stat(file)).rejects.toThrow(); // nothing to change: no file written
    await store.setFavorite('site_b', true);
    await store.setFavorite('site_a', true);
    expect((JSON.parse(await readFile(file, 'utf8')) as Settings).favoriteSites).toEqual(['site_b', 'site_a']);
    expect((await new SettingsStore(dir).get()).favoriteSites).toEqual(['site_b', 'site_a']);
    await store.setFavorite('site_b', false);
    expect((await new SettingsStore(dir).get()).favoriteSites).toEqual(['site_a']);
    await expect(store.setFavorite('../x', true)).rejects.toThrow();
  });

  it('pruneFavorites drops ids not in the registry and says whether it changed anything', async () => {
    const dir = await tempDir();
    const store = new SettingsStore(dir);
    await store.setFavorite('site_a', true);
    await store.setFavorite('site_gone', true);
    expect(await store.pruneFavorites(() => Promise.resolve(['site_a', 'site_gone']))).toBeUndefined();
    expect((await store.pruneFavorites(() => Promise.resolve(['site_a'])))?.favoriteSites).toEqual(['site_a']);
    expect((await new SettingsStore(dir).get()).favoriteSites).toEqual(['site_a']);
  });

  it('writes run one at a time: concurrent changes all land', async () => {
    const dir = await tempDir();
    const store = new SettingsStore(dir);
    await Promise.all([store.setFavorite('site_a', true), store.update({ theme: 'dark' }), store.setFavorite('site_b', true), store.update({ openAtLogin: true })]);
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', openAtLogin: true, favoriteSites: ['site_a', 'site_b'] });
  });

  it('a renderer patch cannot set favorites (settings.setFavorite only)', () => {
    expect(SettingsPatchSchema.safeParse({ favoriteSites: ['site_a'] }).success).toBe(false);
  });

  it('caps the list', async () => {
    const dir = await tempDir();
    await mkdir(dir, { recursive: true });
    const ids = Array.from({ length: MAX_FAVORITES }, (_, i) => `site_${i}`);
    await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify({ favoriteSites: [...ids, 'site_more'] }));
    const store = new SettingsStore(dir);
    expect((await store.get()).favoriteSites).toHaveLength(MAX_FAVORITES);
    await expect(store.setFavorite('site_more', true)).rejects.toMatchObject({ code: 'FAVORITES_FULL' });
  });
});

async function service(popupMenu?: (items: ContextMenuItem[]) => void) {
  const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')], ...(popupMenu ? { popupMenu } : {}) });
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  return { ...t, events };
}

const settingsEvents = (events: ServiceEvent[]) => events.filter((e): e is Extract<ServiceEvent, { type: 'settings-changed' }> => e.type === 'settings-changed');

describe('favorites: service', () => {
  it('setFavorite takes registered sites only (stored by id) and pushes settings-changed', async () => {
    const t = await service();
    await expect(t.service.settings.setFavorite('site_nope', true)).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    // A slug names the same site: its id is what is stored.
    expect((await t.service.settings.setFavorite('beta', true)).favoriteSites).toEqual(['site_beta']);
    expect(settingsEvents(t.events).at(-1)?.settings.favoriteSites).toEqual(['site_beta']);
    // Removing an id that is not (or no longer) a site is allowed: it is only cleanup.
    expect((await t.service.settings.setFavorite('site_nope', false)).favoriteSites).toEqual(['site_beta']);
    expect((await t.service.settings.setFavorite('site_beta', false)).favoriteSites).toEqual([]);
  });

  it('prunes ids of removed sites at the first settings read', async () => {
    const t = await service();
    await writeFile(path.join(t.fx.dataDir, 'desktop-settings.json'), JSON.stringify({ favoriteSites: ['site_gone', 'site_acme'] }));
    expect((await t.service.settings.get()).favoriteSites).toEqual(['site_acme']);
    const file = JSON.parse(await readFile(path.join(t.fx.dataDir, 'desktop-settings.json'), 'utf8')) as Settings;
    expect(file.favoriteSites).toEqual(['site_acme']);
  });

  it('prunes a removed site once the site list changes', async () => {
    const t = await service();
    await t.service.settings.setFavorite('site_acme', true);
    await t.service.settings.setFavorite('site_beta', true);
    await t.registry.removeSite('site_beta');
    await t.service.sites.update('site_acme', { name: 'Acme Renamed' }); // emits sites-changed
    await vi.waitFor(() => expect(settingsEvents(t.events).at(-1)?.settings.favoriteSites).toEqual(['site_acme']));
    expect((await t.service.settings.get()).favoriteSites).toEqual(['site_acme']);
  });

  it('showMenu: fixed items for the site, which act in main; unknown sites and no menu support are refused', async () => {
    const shown: ContextMenuItem[][] = [];
    const t = await service((items) => shown.push(items));
    const favoriteItem = () => shown.at(-1)?.find((i) => i.id.startsWith('favorite-'));
    await expect(t.service.sites.showMenu('site_nope')).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    await t.service.sites.showMenu('site_acme');
    // Start / Stop first (T57: sidebar-runtime.test.ts), then the favorite item, then Refresh Site Icon (T58: site-icon.test.ts).
    expect(favoriteItem()).toMatchObject({ id: 'favorite-add', label: 'Add to Favorites' });
    expect(shown.at(-1)?.map((i) => i.id).slice(-3)).toEqual(['favorite-add', 'separator', 'site-icon-refresh']);
    (favoriteItem() as Extract<ContextMenuItem, { click: () => void }>).click();
    await vi.waitFor(async () => expect((await t.service.settings.get()).favoriteSites).toEqual(['site_acme']));
    await t.service.sites.showMenu('site_acme');
    expect(favoriteItem()).toMatchObject({ id: 'favorite-remove', label: 'Remove from Favorites' });
    (favoriteItem() as Extract<ContextMenuItem, { click: () => void }>).click();
    await vi.waitFor(async () => expect((await t.service.settings.get()).favoriteSites).toEqual([]));

    const bare = await service();
    await expect(bare.service.sites.showMenu('site_acme')).rejects.toMatchObject({ code: 'MENU_UNAVAILABLE' });
  });
});

describe('favorites: IPC', () => {
  const expectInvalid = (r: { ok: boolean; error?: { code?: string } }) => expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });

  it('settings.setFavorite: a site id and a boolean, nothing else; checked against the registry in main', async () => {
    const t = await service();
    expectInvalid(await dispatch(t.service, 'settings.setFavorite', ['site_acme']));
    expectInvalid(await dispatch(t.service, 'settings.setFavorite', ['site_acme', 'yes']));
    expectInvalid(await dispatch(t.service, 'settings.setFavorite', ['../sites.json', true]));
    expectInvalid(await dispatch(t.service, 'settings.setFavorite', [{ id: 'site_acme' }, true]));
    expectInvalid(await dispatch(t.service, 'settings.setFavorite', ['site_acme', true, 'extra']));
    expect(await dispatch(t.service, 'settings.setFavorite', ['site_nope', true])).toMatchObject({ ok: false, error: { code: 'SITE_NOT_FOUND' } });
    expect(await dispatch(t.service, 'settings.setFavorite', ['site_acme', true])).toMatchObject({ ok: true, value: { favoriteSites: ['site_acme'] } });
    // Never through a settings patch.
    expectInvalid(await dispatch(t.service, 'settings.update', [{ favoriteSites: ['site_beta'] }]));
    expect((await t.service.settings.get()).favoriteSites).toEqual(['site_acme']);
  });

  it('sites.showMenu: the site id only (no items, labels or coordinates from the renderer)', async () => {
    const shown: ContextMenuItem[][] = [];
    const t = await service((items) => shown.push(items));
    expectInvalid(await dispatch(t.service, 'sites.showMenu', []));
    expectInvalid(await dispatch(t.service, 'sites.showMenu', ['site_acme', { x: 10, y: 20 }]));
    expectInvalid(await dispatch(t.service, 'sites.showMenu', [{ label: 'Delete Site' }]));
    expect(shown).toHaveLength(0);
    expect(await dispatch(t.service, 'sites.showMenu', ['site_acme'])).toEqual({ ok: true, value: undefined });
    expect(shown).toHaveLength(1);
  });
});

describe('favorites: menu', () => {
  interface TemplateItem {
    id?: string;
    label?: string;
    accelerator?: string;
    click?: () => void;
    submenu?: TemplateItem[];
  }

  it('Site › Toggle Favorite sends site.favorite with ⌘D, a shortcut no other item uses', async () => {
    const { buildAppMenu } = await import('../src/main/menu.js');
    const sent: MenuCommand[] = [];
    const template = buildAppMenu((c) => sent.push(c), { isDev: true }) as unknown as TemplateItem[];
    const item = template.find((m) => m.label === 'Site')?.submenu?.find((i) => i.id === 'site-favorite');
    expect(item).toMatchObject({ label: 'Toggle Favorite', accelerator: 'CmdOrCtrl+D' });
    item?.click?.();
    expect(sent).toEqual(['site.favorite']);
    const all = (items: TemplateItem[]): TemplateItem[] => items.flatMap((i) => [i, ...all(i.submenu ?? [])]);
    expect(all(template).filter((i) => i.accelerator?.toLowerCase() === 'cmdorctrl+d')).toHaveLength(1);
  });
});
