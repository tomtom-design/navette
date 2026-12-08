/*
 * About Navette (T36): the app menu item replaces the default About panel and sends a menu command;
 * the renderer opens its sheet without discarding another one; the "Made by" link is the
 * `vendorSite` shell target, which carries no URL and makes main open exactly its fixed constant.
 */
import { describe, expect, it, vi } from 'vitest';
import { dispatch, ShellTargetSchema } from '../src/main/ipc.js';
import { ShellService, VENDOR_SITE_URL } from '../src/main/service/shell.js';
import { aboutSheet } from '../src/renderer/src/lib/store.js';
import type { MenuCommand } from '../src/shared/types.js';
import { createTestService, FakeShell } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

interface TemplateItem {
  id?: string;
  label?: string;
  role?: string;
  accelerator?: string;
  click?: () => void;
  submenu?: TemplateItem[];
}

describe('about: app menu', () => {
  it('Navette › About Navette sends about.open instead of the default About panel', async () => {
    const { buildAppMenu } = await import('../src/main/menu.js');
    const sent: MenuCommand[] = [];
    const template = buildAppMenu((c) => sent.push(c), { isDev: false }) as unknown as TemplateItem[];
    const appMenu = template[0]?.submenu ?? [];
    expect(appMenu.some((i) => i.role === 'about')).toBe(false);
    const item = appMenu[0];
    expect(item).toMatchObject({ id: 'about', label: 'About Navette' });
    item?.click?.();
    expect(sent).toEqual(['about.open']);
  });
});

describe('about: vendorSite shell target', () => {
  it('the schema accepts the bare target only: no URL, site or any other key', () => {
    expect(ShellTargetSchema.safeParse({ kind: 'vendorSite' }).success).toBe(true);
    for (const target of [
      { kind: 'vendorSite', url: 'https://evil.example/' },
      { kind: 'vendorSite', siteId: 'site_acme' },
      { kind: 'vendorSite', href: VENDOR_SITE_URL },
      { kind: 'vendorsite' },
    ]) {
      expect(ShellTargetSchema.safeParse(target).success, JSON.stringify(target)).toBe(false);
    }
  });

  it('ShellService opens exactly the fixed URL, without a site', async () => {
    expect(VENDOR_SITE_URL).toBe('https://tomtom.design');
    const adapter = new FakeShell();
    await new ShellService(adapter).open({ kind: 'vendorSite' }, { editorPreference: 'auto', dataDir: '/unused' });
    expect(adapter.calls).toEqual([['openExternal', 'https://tomtom.design']]);
  });

  it('over IPC: shell.open opens the constant; a URL smuggled in is refused before main opens anything', async () => {
    const { service, shell } = await createTestService();
    const refused = await dispatch(service, 'shell.open', [{ kind: 'vendorSite', url: 'https://evil.example/' }]);
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(shell.calls).toEqual([]);
    expect(await dispatch(service, 'shell.open', [{ kind: 'vendorSite' }])).toEqual({ ok: true, value: undefined });
    expect(shell.calls).toEqual([['openExternal', 'https://tomtom.design']]);
  });
});

describe('about: renderer sheet', () => {
  it('opens over the window', () => {
    expect(aboutSheet(undefined)).toEqual({ kind: 'about' });
  });

  it('over Settings, closing About goes back to Settings on its tab', () => {
    // The menu command: the tab Settings was opened on.
    expect(aboutSheet({ kind: 'settings', tab: 'hosting' })).toEqual({ kind: 'about', back: { kind: 'settings', tab: 'hosting' } });
    // Settings › About Navette passes the tab it shows now.
    expect(aboutSheet({ kind: 'settings' }, 'connections')).toEqual({ kind: 'about', back: { kind: 'settings', tab: 'connections' } });
    expect(aboutSheet({ kind: 'settings' })).toEqual({ kind: 'about', back: { kind: 'settings' } });
  });

  it('never replaces another sheet (a form or a running job), nor itself', () => {
    expect(aboutSheet({ kind: 'sync', siteId: 'site_acme', direction: 'push' })).toBeUndefined();
    expect(aboutSheet({ kind: 'new-site' })).toBeUndefined();
    expect(aboutSheet({ kind: 'about' })).toBeUndefined();
  });
});
