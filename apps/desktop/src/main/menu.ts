import { app, Menu } from 'electron';
import type { MenuItemConstructorOptions, NativeImage } from 'electron';
import type { MenuCommand } from '../shared/types.js';
import type { ContextMenuItem } from './service/service.js';
import { updateMenuItems } from './update-menu.js';
import type { UpdateMenu } from './update-menu.js';

/**
 * Application menu. Site commands are forwarded to the renderer, which knows the selected site;
 * accelerators live here so they work wherever focus is.
 */
export function buildAppMenu(send: (command: MenuCommand) => void, opts: { isDev: boolean; updates?: UpdateMenu }): Menu {
  const cmd = (label: string, command: MenuCommand, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    ...(accelerator ? { accelerator } : {}),
    click: () => send(command),
  });

  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        // Navette's own About sheet (version, license, tom & tom link) instead of the default panel.
        { id: 'about', ...cmd('About Navette', 'about.open') },
        ...(opts.updates ? updateMenuItems(opts.updates) : []),
        { type: 'separator' },
        cmd('Settings…', 'settings.open', 'CmdOrCtrl+,'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        cmd('New Site…', 'site.new', 'CmdOrCtrl+N'),
        { type: 'separator' },
        { id: 'quick-open', ...cmd('Quick Open…', 'quick-open', 'CmdOrCtrl+K') },
        cmd('Import from Local…', 'import.local', 'CmdOrCtrl+Shift+I'),
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Site',
      submenu: [
        cmd('Start / Stop', 'site.toggle', 'CmdOrCtrl+R'),
        cmd('Restart', 'site.restart', 'Alt+CmdOrCtrl+R'),
        { type: 'separator' },
        cmd('Pull…', 'site.pull', 'CmdOrCtrl+Shift+P'),
        cmd('Push…', 'site.push', 'CmdOrCtrl+Shift+U'),
        { type: 'separator' },
        // T147: the local database (a save / open panel follows the first two; the renderer checks the site first).
        { id: 'site-db-export', ...cmd('Export Database…', 'site.db-export') },
        { id: 'site-db-import', ...cmd('Import Database…', 'site.db-import') },
        { id: 'site-db-snapshot', ...cmd('Take Snapshot', 'site.db-snapshot') },
        { type: 'separator' },
        cmd('Open in Browser', 'site.open', 'CmdOrCtrl+O'),
        cmd('Open WP Admin', 'site.admin', 'CmdOrCtrl+Shift+A'),
        cmd('Show in Finder', 'site.reveal', 'CmdOrCtrl+Shift+F'),
        cmd('Open in Editor', 'site.editor', 'CmdOrCtrl+Shift+E'),
        { type: 'separator' },
        // ⌘D: Safari's "Add Bookmark"; free here (no Edit or Window menu item uses it).
        { id: 'site-favorite', ...cmd('Toggle Favorite', 'site.favorite', 'CmdOrCtrl+D') },
        { type: 'separator' },
        // T72: no shortcut (a destructive command); a site not set up gets its Remove from Navette sheet instead.
        { id: 'site-delete', ...cmd('Delete Site…', 'site.delete') },
      ],
    },
    {
      label: 'View',
      submenu: [
        cmd('Toggle Sidebar', 'sidebar.toggle', 'Ctrl+CmdOrCtrl+S'),
        cmd('Activity', 'activity.toggle', 'CmdOrCtrl+J'),
        { type: 'separator' },
        ...(opts.isDev
          ? ([
              { role: 'reload', accelerator: 'CmdOrCtrl+Shift+R' },
              { role: 'toggleDevTools' },
              { type: 'separator' },
            ] satisfies MenuItemConstructorOptions[])
          : []),
        { role: 'togglefullscreen' },
      ],
    },
    {
      // The default Window menu (Minimize, Zoom, Bring All to Front; macOS adds the window list) plus Navette's
      // all-sites views (T78: every site's cached updates report).
      role: 'windowMenu',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { id: 'site-updates', ...cmd('Site Updates', 'site-updates.overview') },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
    {
      // macOS adds its menu search field to the Help menu.
      role: 'help',
      label: 'Help',
      submenu: [{ id: 'release-notes', ...cmd('Release Notes', 'release-notes.open') }],
    },
  ];
  return Menu.buildFromTemplate(template);
}

/**
 * Template of a native context menu (sidebar rows, site links' "Open in ▸"): the service's fixed items, their
 * clicks run in main. `icon` turns an item's data: URL into the image shown before its label (main: nativeImage).
 */
export function contextMenuTemplate(
  items: readonly ContextMenuItem[],
  opts: { icon?: (dataUrl: string) => NativeImage | undefined } = {},
): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    if ('type' in item) return { type: 'separator' };
    if ('submenu' in item) return { id: item.id, label: item.label, submenu: contextMenuTemplate(item.submenu, opts) };
    const icon = item.icon ? opts.icon?.(item.icon) : undefined;
    return { id: item.id, label: item.label, enabled: item.enabled ?? true, ...(icon ? { icon } : {}), click: item.click };
  });
}
