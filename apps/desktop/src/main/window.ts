import path from 'node:path';
import { BrowserWindow } from 'electron';
import { makeSenderCheck } from './security.js';
import type { WindowPaths } from './security.js';
import type { Rect } from './window-state.js';

export const DEFAULT_WINDOW_SIZE = { width: 1240, height: 800 };
export const MIN_WINDOW_SIZE = { width: 920, height: 600 };

export function createMainWindow(
  paths: WindowPaths,
  opts: {
    devTools: boolean;
    size?: { width: number; height: number };
    /** Restored position and size (see window-state.ts); centered at the default size otherwise. */
    bounds?: Rect;
    /** Background launches and screenshot mode: keep rendering (timers, animation frames) while hidden. */
    alwaysRender?: boolean;
  },
): BrowserWindow {
  const isTrusted = makeSenderCheck(paths);
  const size = opts.bounds ?? opts.size ?? DEFAULT_WINDOW_SIZE;
  const win = new BrowserWindow({
    ...(opts.bounds ? { x: opts.bounds.x, y: opts.bounds.y } : { center: true }),
    width: size.width,
    height: size.height,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    // Shown on ready-to-show, except in a background launch: it then stays hidden but still paints.
    show: false,
    paintWhenInitiallyHidden: true,
    title: 'Navette',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 19 },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: paths.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: opts.devTools,
      backgroundThrottling: !opts.alwaysRender,
    },
  });

  // No remote content: block navigation away from the app and every new window.
  win.webContents.on('will-navigate', (event, url) => {
    if (!isTrusted(url)) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (!isTrusted(url)) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  if (paths.devServerUrl) void win.loadURL(paths.devServerUrl);
  else void win.loadFile(paths.rendererIndex);
  return win;
}

export function resolveWindowPaths(mainDir: string): WindowPaths {
  return {
    preload: path.join(mainDir, '../preload/index.cjs'),
    rendererIndex: path.join(mainDir, '../renderer/index.html'),
    devServerUrl: process.env.ELECTRON_RENDERER_URL,
  };
}
