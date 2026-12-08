/*
 * The app menu's auto-update items (Navette › Check for Updates…, Restart to Update to vX.Y.Z).
 * No Electron runtime import: unit-tested in test/updater.test.ts.
 */
import type { MenuItemConstructorOptions } from 'electron';
import { versionLabel } from '../shared/updates.js';
import type { UpdateStatus } from '../shared/updates.js';

/** The auto-update items: "Check for Updates…" and, once an update is downloaded, "Restart to Update to vX.Y.Z". */
export interface UpdateMenu {
  status: UpdateStatus;
  check(): void;
  restart(): void;
}

/** Ids of the update items (e2e reads them through Menu.getApplicationMenu()). */
export const UPDATE_MENU_IDS = { check: 'check-for-updates', restart: 'restart-to-update' } as const;

export function updateMenuItems(updates: UpdateMenu): MenuItemConstructorOptions[] {
  const { status } = updates;
  const s = status.state;
  const idle = s.kind === 'idle' || s.kind === 'up-to-date' || s.kind === 'error';
  const items: MenuItemConstructorOptions[] = [
    {
      id: UPDATE_MENU_IDS.check,
      label: s.kind === 'checking' ? 'Checking for Updates…' : 'Check for Updates…',
      enabled: status.enabled && idle,
      ...(status.disabled ? { toolTip: status.disabled.message } : {}),
      click: () => updates.check(),
    },
  ];
  if (s.kind === 'ready') {
    items.push({
      id: UPDATE_MENU_IDS.restart,
      label: `Restart to Update to ${versionLabel(s.version)}`,
      enabled: status.restart?.allowed ?? false,
      ...(status.restart?.reason ? { toolTip: status.restart.reason } : {}),
      click: () => updates.restart(),
    });
  }
  return items;
}

/** What changes the update items (download percent does not): main rebuilds the menu only when this does. */
export function updateMenuKey(status: UpdateStatus): string {
  const s = status.state;
  return [status.enabled, s.kind, 'version' in s ? s.version : '', status.restart?.allowed ?? '', status.restart?.reason ?? ''].join('|');
}
