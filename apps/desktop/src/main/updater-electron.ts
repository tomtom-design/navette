/*
 * The real UpdaterAdapter: electron-updater's autoUpdater (MacUpdater, then Squirrel.Mac installs).
 * Loaded only when the update gate allows it (src/main/service/updater.ts): disabled launches never
 * import electron-updater, so they never reach the network.
 *
 * The feed is the one electron-builder bakes into release builds (Contents/Resources/app-update.yml,
 * from electron-builder.config.js `publish`: GitHub Releases, public, no token). Never overridden here.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { UpdaterAdapter, UpdaterEvent } from './service/updater.js';

/** Where electron-builder writes the feed of a release build (absent from `package` dev builds). */
export function updateFeedFile(resourcesPath: string = process.resourcesPath): string {
  return path.join(resourcesPath, 'app-update.yml');
}

export function hasUpdateFeed(resourcesPath: string = process.resourcesPath): boolean {
  return existsSync(updateFeedFile(resourcesPath));
}

export async function createElectronUpdater(log: (line: string) => void): Promise<UpdaterAdapter> {
  const { autoUpdater } = await import('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  // Release notes of every release after the running one (T88: What's New before Restart to Update), read
  // from the same releases feed the check already fetches: an array of { version, note } instead of one body.
  autoUpdater.fullChangelog = true;
  // Its own lines (feed URLs, versions) go to the console only; the controller logs the outcome.
  autoUpdater.logger = {
    info: (m?: unknown) => log(`electron-updater: ${String(m)}`),
    warn: (m?: unknown) => log(`electron-updater warning: ${String(m)}`),
    error: (m?: unknown) => log(`electron-updater error: ${String(m)}`),
  };
  return {
    checkForUpdates: () => autoUpdater.checkForUpdates(),
    quitAndInstall: () => autoUpdater.quitAndInstall(),
    onEvent(listener: (e: UpdaterEvent) => void) {
      const handlers = {
        'checking-for-update': () => listener({ type: 'checking' }),
        'update-available': (info: { version: string }) => listener({ type: 'available', version: info.version }),
        'update-not-available': () => listener({ type: 'not-available' }),
        'download-progress': (p: { percent: number }) => listener({ type: 'progress', percent: p.percent }),
        'update-downloaded': (info: { version: string; releaseNotes?: unknown; releaseDate?: unknown }) =>
          listener({ type: 'downloaded', version: info.version, releaseNotes: info.releaseNotes, releaseDate: info.releaseDate }),
        error: (error: Error) => listener({ type: 'error', error }),
      };
      for (const [name, fn] of Object.entries(handlers)) autoUpdater.on(name as 'error', fn as () => void);
      return () => {
        for (const [name, fn] of Object.entries(handlers)) autoUpdater.off(name as 'error', fn as () => void);
      };
    },
  };
}
