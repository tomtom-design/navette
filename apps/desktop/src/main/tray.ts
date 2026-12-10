import { Menu, nativeImage, Tray } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import type { RuntimeSiteStatus, Site } from '@navette/core';
import type { Settings } from '../shared/types.js';
import type { NavetteServiceHost } from './service/service.js';

export interface TrayActions {
  showWindow(): void;
  openSettings(): void;
  /** All Sites › Site Updates… (T78): the window's overview of every site's cached updates report. */
  openSiteUpdates?: () => void;
}

/**
 * Menu bar item: running sites first, every site under All Sites, start/stop and open actions,
 * Stop All, the launch-at-login switch. Rebuilt whenever sites, runtime states or settings change.
 */
export class NavetteTray {
  private readonly tray: Tray;
  private sites: Site[] = [];
  private statuses: Record<string, RuntimeSiteStatus> = {};
  private busy = new Set<string>();
  private settings: Settings | undefined;

  constructor(
    private readonly service: NavetteServiceHost,
    iconPath: string,
    private readonly actions: TrayActions,
  ) {
    const image = nativeImage.createFromPath(iconPath);
    image.setTemplateImage(true);
    this.tray = new Tray(image);
    this.tray.setToolTip('Navette');
    service.onEvent((e) => {
      if (e.type === 'runtime-status') {
        this.statuses[e.siteId] = e.status;
        this.render();
      } else if (e.type === 'runtime-statuses') {
        Object.assign(this.statuses, e.statuses);
        this.render();
      } else if (e.type === 'sites-changed') {
        void this.refresh();
      } else if (e.type === 'settings-changed') {
        this.settings = e.settings;
        this.render();
      } else if (e.type === 'job-added' || e.type === 'job-updated') {
        const siteId = typeof e.job.meta?.siteId === 'string' ? e.job.meta.siteId : undefined;
        if (!siteId || !e.job.kind.startsWith('runtime.')) return;
        const active = e.job.status === 'queued' || e.job.status === 'running';
        if (active) this.busy.add(siteId);
        else this.busy.delete(siteId);
        this.render();
      }
    });
    // About to be opened (pointer over the item, menu shown): states and health again, at most every 30 s (T68).
    this.tray.on('mouse-enter', () => this.opening());
    void this.refresh();
  }

  private opening(): void {
    this.service.runtimeStates.refresh('tray');
  }

  async refresh(): Promise<void> {
    try {
      [this.sites, this.statuses, this.settings] = await Promise.all([
        this.service.sites.list(),
        this.service.runtime.statusAll(),
        this.service.settings.get(),
      ]);
    } catch {
      // keep the previous menu
    }
    this.render();
  }

  destroy(): void {
    this.tray.destroy();
  }

  private isRunning(site: Site): boolean {
    return this.statuses[site.id]?.state === 'running';
  }

  private open(target: Parameters<NavetteServiceHost['shell']['open']>[0]): void {
    void this.service.shell.open(target).catch(() => undefined);
  }

  private siteItem(site: Site): MenuItemConstructorOptions {
    const isRunning = this.isRunning(site);
    const busy = this.busy.has(site.id);
    const url = this.statuses[site.id]?.url ?? site.localUrl;
    return {
      label: site.name,
      sublabel: busy ? 'Working…' : isRunning ? 'Running' : 'Stopped',
      submenu: [
        {
          label: isRunning ? 'Stop' : 'Start',
          enabled: !busy,
          click: () => void (isRunning ? this.service.runtime.stop(site.id) : this.service.runtime.start(site.id)).catch(() => undefined),
        },
        { type: 'separator' },
        { label: 'Open in Browser', enabled: isRunning, click: () => this.open({ kind: 'url', siteId: site.id, url }) },
        {
          label: 'Open WP Admin',
          enabled: isRunning,
          // T74: main builds the URL (a one-time login on a site set up in Navette, else /wp-admin/).
          click: () => this.open({ kind: 'wpAdmin', siteId: site.id }),
        },
        { type: 'separator' },
        // Main resolves the site root and checks it; the menu never passes a path.
        { label: 'Open Site Folder', click: () => this.open({ kind: 'folder', siteId: site.id }) },
        { label: 'Open in Editor', click: () => this.open({ kind: 'editor', siteId: site.id }) },
      ],
    };
  }

  /** Views over every site, after the list (T78: Site Updates…, the cached reports; nothing is checked from here). */
  private allSitesItems(): MenuItemConstructorOptions[] {
    const open = this.actions.openSiteUpdates;
    if (!open) return [];
    return [{ type: 'separator' }, { id: 'site-updates', label: 'Site Updates…', click: () => open() }];
  }

  private stopAll(): void {
    for (const site of this.sites) {
      if (this.isRunning(site) && !this.busy.has(site.id)) void this.service.runtime.stop(site.id).catch(() => undefined);
    }
  }

  private render(): void {
    const running = this.sites.filter((s) => this.isRunning(s));
    const stoppable = running.filter((s) => !this.busy.has(s.id));
    const openAtLogin = this.settings?.openAtLogin ?? false;
    const template: MenuItemConstructorOptions[] = [
      { label: running.length ? `${running.length} Site${running.length > 1 ? 's' : ''} Running` : 'No Sites Running', enabled: false },
      ...running.map((s) => this.siteItem(s)),
      { type: 'separator' },
      {
        label: 'All Sites',
        submenu: this.sites.length ? [...this.sites.map((s) => this.siteItem(s)), ...this.allSitesItems()] : [{ label: 'No Sites Yet', enabled: false }],
      },
      { label: 'Stop All Sites', enabled: stoppable.length > 0, click: () => this.stopAll() },
      { type: 'separator' },
      { label: 'Show Navette', click: () => this.actions.showWindow() },
      { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => this.actions.openSettings() },
      {
        label: 'Launch at Login',
        type: 'checkbox',
        checked: openAtLogin,
        enabled: this.settings !== undefined,
        click: () => void this.service.settings.update({ openAtLogin: !openAtLogin }).catch(() => this.render()),
      },
      { type: 'separator' },
      { role: 'quit', label: 'Quit Navette', accelerator: 'CmdOrCtrl+Q' },
    ];
    const menu = Menu.buildFromTemplate(template);
    menu.on('menu-will-show', () => this.opening());
    this.tray.setContextMenu(menu);
  }
}
