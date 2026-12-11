import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteFile, defaultDataDir, defaultLocalDataDir, defaultLocalLogsDir, exec } from '@navette/core';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell } from 'electron';
import type { MessageBoxOptions, NativeImage, OpenDialogOptions, SaveDialogOptions } from 'electron';
import { EVENT_CHANNEL } from '../shared/ipc.js';
import type { MenuCommand, RendererEvent, Settings } from '../shared/types.js';
import { Broadcaster } from './broadcast.js';
import { debugSwitches, packagedDebugGuard } from './debug.js';
import { withToolPaths } from './env.js';
import { registerIpc } from './ipc.js';
import { launchMode, loginShellPlan, migratesTransportFilesFromHome, offersWhatsNew } from './launch-mode.js';
import { describeLoginPath, LoginPathCache, loginPathReader } from './login-path.js';
import { buildAppMenu, contextMenuTemplate } from './menu.js';
import { electronNotificationPort } from './notification-electron.js';
import { FocusTracker, JobNotifier, notificationPort, NOTIFICATIONS_GLOBAL } from './notifier.js';
import { backgroundQuitAnswer, guardedUpdater, QUIT_DIALOG_GLOBAL, QuitGuard, siteLabels } from './quit-guard.js';
import { backgroundPanelAnswer, FILE_PANELS_GLOBAL } from './file-panels.js';
import type { FilePanelRequest, FilePanelScript } from './file-panels.js';
import type { QuitDialogScript, QuitPrompt } from './quit-guard.js';
import { updateMenuKey } from './update-menu.js';
import type { UpdateMenu } from './update-menu.js';
import { createElectronUpdater, hasUpdateFeed } from './updater-electron.js';
import { updateGate } from './service/updater.js';
import type { UpdaterAdapter } from './service/updater.js';
import { assertScreenshotDataDir, stageScreenshotFixture } from './screenshot-fixture.js';
import { runScreenshots, screenshotSummary } from './screenshots.js';
import { makeSenderCheck } from './security.js';
import { backendFromEnv, createBackends } from './service/select.js';
import { createNavetteService } from './service/service.js';
import type { NavetteServiceHost } from './service/service.js';
import { nodeExists } from './service/shell.js';
import { loginTokens } from './service/wp-admin.js';
import { BrowserCatalog, detectBrowsers, fixtureBrowserCatalog, nodeBrowserProbe } from './service/browsers.js';
import { FIXTURE_HOST_TOOLS, HostTools, nodeHostToolsProbe } from './service/host-tools.js';
import { RECORDED_OPENS_GLOBAL, urlOpeners } from './url-opener.js';
import { desktopEffects, RECORDED_EFFECTS_GLOBAL } from './desktop-effects.js';
import { RECORDED_TRASH_GLOBAL, trashAdapter } from './trash.js';
import { nativeIconImage } from './site-icon-image.js';
import { NavetteTray } from './tray.js';
import { restoreWindowState, trackWindowState, WindowStateStore } from './window-state.js';
import { createMainWindow, MIN_WINDOW_SIZE, resolveWindowPaths } from './window.js';

// Opened from Finder or at login, the app inherits launchd's minimal PATH: make Homebrew's tools
// (ddev, docker, mkcert, ssh helpers) reachable for every child process.
process.env.PATH = withToolPaths(process.env.PATH);

const execFileAsync = promisify(execFile);
const mainDir = path.dirname(fileURLToPath(import.meta.url));
/** Bundled assets (inside app.asar once packaged). */
const resource = (name: string) => path.join(mainDir, '../../resources', name);
const isDev = !app.isPackaged;
const launch = launchMode({ isPackaged: app.isPackaged, env: process.env });
/** Dev-only: stage key screens, save PNGs there, quit. */
const screenshotDir = launch.screenshotDir;
/**
 * Agent and test launches (NAVETTE_BACKGROUND=1, implied by screenshot mode): no Dock icon, no
 * tray, never shown, raised or focused, no native dialogs, no window-state or login-item writes.
 */
const background = launch.background;
if (launch.warning) console.warn(`[navette] ${launch.warning}`);
/**
 * T94: the PATH of host commands that run the user's own tooling (a template's npm, from T76): read once from the
 * login shell now, in parallel with startup (at most 3 s), and kept; after a timeout, its first consumer reads it once
 * more (at most 15 s). Background launches and screenshot mode never start the login shell (the fallback; fixture
 * values on screen). process.env.PATH stays as set above.
 */
const loginPath = new LoginPathCache(loginPathReader(loginShellPlan(launch, process.env)), {
  onRead: (lp, kind) => console.log(`[navette] ${describeLoginPath(lp, kind)}`),
});
void loginPath.start();
if (screenshotDir) {
  // Before anything touches the data dir (Chromium profile included): scratch data only.
  try {
    assertScreenshotDataDir(defaultDataDir());
  } catch (err) {
    console.error(`[screenshots] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
if (background) stayInBackground();
const windowState = new WindowStateStore(defaultDataDir());

/**
 * macOS: the app may never be activated (no Dock icon, no menu bar, never frontmost). Its hidden
 * window still renders, so CDP snapshots, input and screenshots keep working. Applied now and
 * again once NSApp exists (before it finishes launching), since the policy needs NSApp.
 */
function stayInBackground(): void {
  if (process.platform !== 'darwin') return;
  const apply = () => app.setActivationPolicy('prohibited');
  apply();
  app.once('will-finish-launching', apply);
}

app.setName('Navette');
// Chromium's profile (caches, localStorage, the single-instance lock) lives in a subfolder of the
// Navette data dir, not next to the site registry. Must be set before the app is ready.
app.setPath('userData', path.join(defaultDataDir(), 'Electron'));
// Dev-only CDP port for agents (NAVETTE_DEBUG_PORT, see debug.ts); never in a packaged build.
const debug = debugSwitches({ isPackaged: app.isPackaged, env: process.env });
for (const [name, value] of debug.switches) app.commandLine.appendSwitch(name, value);
if (debug.warning) console.warn(`[navette] ${debug.warning}`);
refuseDebuggingWhenPackaged();

/**
 * A packaged build never opens a debugging endpoint: --remote-debugging-port/-pipe are removed here,
 * before `ready` (when Chromium would start the DevTools handler); --inspect* is already ignored by
 * Electron (fuse EnableNodeCliInspectArguments off). Quits if a switch cannot be removed.
 */
function refuseDebuggingWhenPackaged(): void {
  const guard = packagedDebugGuard({ isPackaged: app.isPackaged, argv: process.argv, hasSwitch: (s) => app.commandLine.hasSwitch(s) });
  for (const s of guard.remove) app.commandLine.removeSwitch(s);
  const refused = [...guard.remove, ...guard.inspect].map((s) => (s.startsWith('--') ? s : `--${s}`));
  if (refused.length) console.warn(`[navette] packaged build: debugging refused, ignoring ${refused.join(', ')}`);
  const left = guard.remove.filter((s) => app.commandLine.hasSwitch(s));
  if (left.length) {
    console.error(`[navette] packaged build: could not remove ${left.map((s) => `--${s}`).join(', ')}; quitting`);
    process.exit(1);
  }
}

if (!screenshotDir && !app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow: BrowserWindow | undefined;
let service: NavetteServiceHost | undefined;
let tray: NavetteTray | undefined;
let broadcaster: Broadcaster | undefined;
/** T67: asks before a quit (or an update install) would interrupt a job; see quit-guard.ts. */
let quitGuard: QuitGuard | undefined;
/** Background launches: the quit dialog's scripted stub (globalThis.__navetteQuitDialog, e2e). */
const quitScript: QuitDialogScript = { answers: [], asked: [] };
if (background) (globalThis as Record<string, unknown>)[QUIT_DIALOG_GLOBAL] = quitScript;
/** Background launches: the database panels' scripted answers (globalThis.__navetteFilePanels, e2e and screenshot mode; T147). */
const panelScript: FilePanelScript = { answers: [], asked: [] };
if (background) (globalThis as Record<string, unknown>)[FILE_PANELS_GLOBAL] = panelScript;
/** Screenshot mode: back to the demo launch states before each theme pass. */
let resetDemo: (() => Promise<void>) | undefined;
/** Screenshot mode: the fixture's stand-in home (the files the database panels answer with, T147). */
let shotHome: string | undefined;

/**
 * Installed browsers (T64). Screenshot mode and background launches get a fixture list with generic icons (no
 * real detection, no real app icon); other launches detect them read-only, with icons from LaunchServices.
 */
function browserCatalog(): BrowserCatalog {
  if (background) return fixtureBrowserCatalog();
  const icon = async (appPath: string): Promise<string | undefined> => {
    const img = await app.getFileIcon(appPath, { size: 'normal' });
    return img.isEmpty() ? undefined : img.toDataURL();
  };
  return new BrowserCatalog({
    detect: () => detectBrowsers(nodeBrowserProbe(homedir(), icon)),
    systemDefault: async () => {
      const info = await app.getApplicationInfoForProtocol('https://');
      const name = info.name.replace(/\.app$/, '');
      if (!name) return undefined;
      return info.icon.isEmpty() ? { name } : { name, icon: info.icon.resize({ width: 32, height: 32, quality: 'best' }).toDataURL() };
    },
  });
}

/** A menu item's icon (a data: URL from the service): 16 pt, sharp on Retina. */
function menuIcon(dataUrl: string): NativeImage | undefined {
  const img = nativeImage.createFromDataURL(dataUrl);
  if (img.isEmpty()) return undefined;
  return nativeImage.createFromBuffer(img.resize({ width: 32, height: 32, quality: 'best' }).toPNG(), { scaleFactor: 2 });
}

function applyTheme(settings: Settings): void {
  if (!screenshotDir) nativeTheme.themeSource = settings.theme;
}

/**
 * Login item: only the packaged app registers itself (never the dev Electron binary); in dev the
 * setting is just stored.
 */
function applyLoginItem(settings: Settings): void {
  if (!app.isPackaged || process.platform !== 'darwin' || background) return;
  if (app.getLoginItemSettings().openAtLogin === settings.openAtLogin) return;
  try {
    app.setLoginItemSettings({ openAtLogin: settings.openAtLogin });
  } catch (err) {
    console.warn('[navette] could not update the login item', err);
  }
}

/**
 * The user may have removed (or approved) the login item in System Settings since the last run:
 * System Settings wins, except while it still waits for the user's approval.
 */
async function syncLoginItemSetting(svc: NavetteServiceHost): Promise<void> {
  if (!app.isPackaged || process.platform !== 'darwin' || background) return;
  const os = app.getLoginItemSettings();
  if (os.status === 'requires-approval') return;
  if ((await svc.settings.get()).openAtLogin !== os.openAtLogin) await svc.settings.update({ openAtLogin: os.openAtLogin });
}

function send(event: RendererEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(EVENT_CHANNEL, event);
  }
}

function sendCommand(command: MenuCommand, target: { siteId?: string; logJobId?: string } = {}): void {
  const win = showWindow();
  const post = () => broadcaster?.send({ type: 'menu', command, ...target });
  // A window opened just now (tray → Settings… with no window) has no listener yet: wait for the
  // page, plus a beat for the renderer to subscribe.
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(post, 300));
  else post();
}

function showWindow(): BrowserWindow {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = openWindow();
    return mainWindow;
  }
  // A background launch only makes sure the (hidden) window exists: never shows, raises or focuses it.
  if (background) return mainWindow;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  return mainWindow;
}

function openWindow(): BrowserWindow {
  const paths = resolveWindowPaths(mainDir);
  // Screenshot mode and background launches never touch the saved state (scratch or the user's).
  const restored = background
    ? undefined
    : restoreWindowState(
        windowState.load(),
        screen.getAllDisplays().map((d) => d.workArea),
        MIN_WINDOW_SIZE,
      );
  const win = createMainWindow(paths, {
    devTools: isDev,
    ...(screenshotDir ? { size: { width: 1280, height: 800 } } : {}),
    ...(background ? { alwaysRender: true } : {}),
    ...(restored ? { bounds: restored } : {}),
  });
  if (!background) trackWindowState(win, (state) => windowState.save(state));
  // Readiness signal of background launches that cannot use CDP (e2e/packaged.spec.ts: a packaged
  // build refuses debugging): the renderer has loaded and run its scripts.
  if (background) win.webContents.once('did-finish-load', () => console.log(`[navette] background launch ready: window loaded (${app.isPackaged ? 'packaged' : 'unpackaged'})`));
  win.once('ready-to-show', () => {
    if (screenshotDir) void captureAndQuit(win, screenshotDir);
    if (background) return;
    if (restored?.maximized) win.maximize();
    win.show();
    if (restored?.fullScreen) win.setFullScreen(true);
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = undefined;
  });
  return win;
}

/** Background launch: a native open panel would pop up on screen, so it is skipped (as if cancelled). */
function noDialog(title: string): Promise<undefined> {
  console.warn(`[navette] background launch: "${title}" file dialog skipped (treated as cancelled)`);
  return Promise.resolve(undefined);
}

/**
 * The quit guard's question (T67): a sheet on the main window, shown (and the app brought forward) first
 * when the quit came from the menu-bar item or a logout. A sheet keeps the main process running while it
 * is open (a parentless macOS message box would block it, and the jobs with it). Background launches get
 * the scripted stub, never a dialog.
 */
async function askQuit(prompt: QuitPrompt): Promise<number> {
  if (background) return backgroundQuitAnswer(quitScript, prompt, (line) => console.warn(`[navette] ${line}`));
  const win = showWindow();
  app.focus({ steal: true });
  if (!win.isVisible()) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      win.once('show', done);
      setTimeout(done, 3000);
    });
  }
  const options: MessageBoxOptions = {
    type: 'warning',
    message: prompt.message,
    detail: prompt.detail,
    buttons: [...prompt.buttons],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const res = win.isDestroyed() ? await dialog.showMessageBox(options) : await dialog.showMessageBox(win, options);
  return res.response;
}

async function captureAndQuit(win: BrowserWindow, dir: string): Promise<void> {
  const log = (m: string) => console.log(`[screenshots] ${m}`);
  let code = 0;
  try {
    // Let the renderer load sites and statuses first.
    await new Promise((r) => setTimeout(r, 1500));
    const run = await runScreenshots(win, dir, log, {
      beforePass: resetDemo,
      removeSite: (slug) => service?.registry.removeSite(slug) ?? Promise.resolve(),
      // T147: Import Database…'s scenes choose the fixture's dump; every other scene's panel is cancelled.
      scriptPanels: (files) => {
        panelScript.answers.length = 0;
        const home = shotHome;
        if (home) panelScript.answers.push(...files.map((f) => path.join(home, f)));
      },
      // T148: a scene's NAVETTE_DEMO_HEALTH set or restored: health is asked again, not reused.
      onSceneEnv: () => service?.runtimeStates.invalidate(),
    });
    log(`done: ${run.files.length} PNG(s) in ${dir}`);
    // The line e2e/screenshots.spec.ts checks; a scene that did not report ready fails the run.
    log(screenshotSummary(run));
    if (run.notReady.length) code = 1;
  } catch (err) {
    console.error('[screenshots] failed', err);
    code = 1;
  } finally {
    // app.quit() always exits 0: keep its cleanup (before-quit), then exit with the run's code.
    if (code) {
      app.once('will-quit', (e) => {
        e.preventDefault();
        app.exit(code);
      });
    }
    app.quit();
  }
}

/** Deny permission requests and any non-app network origin for the default session. */
function hardenSession(isTrusted: (url: string) => boolean, devServerUrl: string | undefined): void {
  const ses = session.defaultSession;
  // Only clipboard writes (Copy Log / Copy URL) are allowed.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    const allowed =
      url.startsWith('file://') ||
      url.startsWith('devtools://') ||
      url.startsWith('data:') ||
      (devServerUrl !== undefined && (url.startsWith(devServerUrl) || url.startsWith(devServerUrl.replace(/^http/, 'ws')))) ||
      isTrusted(url);
    callback({ cancel: !allowed });
  });
}

async function main(): Promise<void> {
  await app.whenReady();
  const paths = resolveWindowPaths(mainDir);
  const isTrusted = makeSenderCheck(paths);
  hardenSession((u) => isTrusted(u), paths.devServerUrl);

  const dataDir = defaultDataDir();
  // Screenshot mode drives start/pull/push on its own: always on the demo engines, on its own
  // synthetic sites (added to the scratch registry; the real data dir is refused).
  const backend = screenshotDir ? { kind: 'demo' as const } : backendFromEnv();
  if (backend.warning) console.warn(`[navette] ${backend.warning}`);
  const fixture = screenshotDir ? await stageScreenshotFixture({ dataDir, localDirSet: !!process.env.NAVETTE_LOCAL_DIR?.trim() }) : undefined;
  shotHome = fixture?.home;
  // The runtime lists sites lazily through the service's registry (called after init).
  const created = createBackends(backend.kind, {
    listSites: () => svc.registry.listSites(),
    dataDir,
    // T109: core copies ~/.navette's transport files into the data dir only for a launch a person made on the default data dir.
    migrateFromHome: migratesTransportFilesFromHome(launch, process.env),
    ...(fixture ? { demoInitial: fixture.demo } : {}),
  });
  const { backends, warning } = created;
  if (warning) console.warn(`[navette] ${warning}`);
  const demoReset = created.resetDemo;
  if (screenshotDir && demoReset) {
    resetDemo = async () => {
      await demoReset();
      // The demo engines changed behind the service: its shared runtime answer goes too (T68).
      svc.runtimeStates.invalidate();
    };
  }

  // Auto-update: only a release build a person launched (never unpackaged, demo, screenshot or
  // background launches). A disabled launch never loads electron-updater, so it never reaches the network.
  const updateLog = (line: string) => console.log(`[navette] ${line}`);
  const updateReasons = updateGate({
    isPackaged: app.isPackaged,
    backend: backend.kind,
    screenshot: !!screenshotDir,
    background,
    hasFeed: app.isPackaged && hasUpdateFeed(),
  });
  let updateAdapter: UpdaterAdapter | undefined;
  /** electron-updater itself; the service gets it behind the quit guard (Restart to Update asks it first). */
  let realUpdater: UpdaterAdapter | undefined;
  if (updateReasons.length === 0) {
    try {
      realUpdater = await createElectronUpdater(updateLog);
      updateAdapter = guardedUpdater(realUpdater, () => quitGuard?.request('update') ?? true);
    } catch (err) {
      console.warn('[navette] updater unavailable', err);
      updateReasons.push('no-feed');
    }
  }

  // URLs: a background launch records them (globalThis.__navetteOpens, read by the e2e suite) and never opens one.
  const opens = urlOpeners({
    background,
    real: {
      openExternal: (url) => shell.openExternal(url),
      // T64: a site link in the chosen browser, through core's exec (spawn, never a shell); main checked the URL.
      openInBrowser: async (bundleId, url) => {
        // T74: exec's `redact` masks a WP Admin login URL's token in its logged command line and its errors only. The
        // token itself is still in /usr/bin/open's argv while open runs, briefly visible to other local processes (ps),
        // like the CLI's `open <url>`: accepted (T117), as it is single use, valid 60 s and only taken on the project's
        // local DDEV hosts (CONTRACTS.md#admin-login).
        await exec('/usr/bin/open', ['-b', bundleId, url], { timeoutMs: 15_000, redact: loginTokens(url) });
      },
      openUri: async (uri) => {
        await execFileAsync('/usr/bin/open', [uri]);
      },
    },
    log: (line) => console.warn(`[navette] ${line}`),
  });
  if (background) (globalThis as Record<string, unknown>)[RECORDED_OPENS_GLOBAL] = opens.recorded;
  // Finder reveals and clipboard writes (T70): recorded (globalThis.__navetteEffects), never done, by a background launch.
  const effects = desktopEffects({
    background,
    real: { revealInFinder: (p) => shell.showItemInFolder(p), writeClipboard: (text) => clipboard.writeText(text) },
    log: (line) => console.warn(`[navette] ${line}`),
  });
  if (background) (globalThis as Record<string, unknown>)[RECORDED_EFFECTS_GLOBAL] = effects.recorded;
  // Delete Site (T72): the macOS Trash; a background launch records the call (globalThis.__navetteTrash) and moves
  // the (already checked) folder into <dataDir>/trash instead.
  const trash = trashAdapter({ background, real: (folder) => shell.trashItem(folder), dataDir, log: (line) => console.warn(`[navette] ${line}`) });
  if (background) (globalThis as Record<string, unknown>)[RECORDED_TRASH_GLOBAL] = trash.recorded;

  const svc: NavetteServiceHost = createNavetteService({
    dataDir,
    backends,
    // Screenshot mode without NAVETTE_LOCAL_DIR: its synthetic Local install, never the user's.
    local: { dataDir: fixture?.localDir ?? defaultLocalDataDir(), logsDir: fixture?.localLogsDir ?? defaultLocalLogsDir() },
    app: {
      name: 'Navette',
      version: app.getVersion(),
      electron: process.versions.electron ?? '',
      isDev,
      screenshotMode: !!screenshotDir,
    },
    shell: {
      openExternal: opens.openExternal,
      openInBrowser: opens.openInBrowser,
      openFolder: async (dir) => {
        const err = await shell.openPath(dir);
        if (err) throw new Error(err);
      },
      revealInFinder: effects.revealInFinder,
      openWithApp: async (appPath, target) => {
        await execFileAsync('/usr/bin/open', ['-a', appPath, target]);
      },
      exists: nodeExists,
      writeFile: async (file, content) => {
        await mkdir(path.dirname(file), { recursive: true });
        await atomicWriteFile(file, content);
      },
      openUri: opens.openUri,
    },
    browsers: browserCatalog(),
    // T94: host command PATH and Settings › Runtime › Node and npm (fixture values in screenshot mode).
    hostTools: new HostTools({ path: loginPath, probe: nodeHostToolsProbe(), home: homedir(), ...(screenshotDir ? { fixture: FIXTURE_HOST_TOOLS } : {}) }),
    // Saved job logs' Copy (T70): main writes the log (or the selection the renderer sent).
    clipboard: { writeText: effects.writeClipboard },
    // Delete Site (T72): the checked site folder to the Trash; its context menu item opens the sheet in the window.
    trashItem: trash.trashItem,
    siteCommand: (command, siteId) => sendCommand(command, { siteId }),
    // What's New after an update, a welcome line after a fresh install (T88): launches a person made only.
    whatsNew: offersWhatsNew(launch, process.env),
    onSettings: (s) => {
      applyTheme(s);
      applyLoginItem(s);
    },
    updates: { ...(updateAdapter ? { adapter: updateAdapter } : {}), disabledReasons: updateReasons, log: updateLog },
    // Site icons (T58): PNG / JPEG icons re-encoded as PNG of at most 256 px.
    siteIconImage: nativeIconImage,
    // Settings > Sites folder: the picker runs here, so the renderer never sends a path.
    chooseFolder: async ({ title, defaultPath }) => {
      if (background) return noDialog(title);
      const options: OpenDialogOptions = {
        title,
        message: 'Set Up in Navette copies Local sites into this folder.',
        buttonLabel: 'Choose',
        properties: ['openDirectory', 'createDirectory'],
        ...(defaultPath ? { defaultPath } : {}),
      };
      const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
      const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return res.canceled ? undefined : res.filePaths[0];
    },
    // Settings > Connections: Navette's SSH public key. The filter is a hint; the service re-validates the file.
    chooseFile: async ({ title, message, defaultPath, extensions }) => {
      if (background) return noDialog(title);
      const options: OpenDialogOptions = {
        title,
        ...(message ? { message } : {}),
        buttonLabel: 'Choose',
        // ~/.navette is a hidden folder.
        properties: ['openFile', 'showHiddenFiles'],
        filters: [{ name: 'SSH Public Key', extensions }],
        ...(defaultPath ? { defaultPath } : {}),
      };
      const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
      const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return res.canceled ? undefined : res.filePaths[0];
    },
    // T147: Export Database…'s save panel, Import Database…'s open panel; the service checks the name and the file again.
    chooseDatabaseFile: async (request: FilePanelRequest) => {
      if (background) return backgroundPanelAnswer(panelScript, request, (line) => console.warn(`[navette] ${line}`));
      const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
      const filters = [{ name: 'SQL Dump', extensions: ['sql', 'gz'] }];
      const common = {
        title: request.title,
        ...(request.message ? { message: request.message } : {}),
        ...(request.buttonLabel ? { buttonLabel: request.buttonLabel } : {}),
        ...(request.defaultPath ? { defaultPath: request.defaultPath } : {}),
        filters,
      };
      if (request.kind === 'save') {
        const options: SaveDialogOptions = { ...common, properties: ['createDirectory'] };
        const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        return res.canceled || !res.filePath ? undefined : res.filePath;
      }
      const options: OpenDialogOptions = { ...common, properties: ['openFile'] };
      const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return res.canceled ? undefined : res.filePaths[0];
    },
    // Sidebar row context menu: the service's fixed items, shown at the pointer.
    popupMenu: (items) => {
      const menu = Menu.buildFromTemplate(contextMenuTemplate(items, { icon: menuIcon }));
      // A native menu would pop up on screen: a background launch skips it (as if dismissed).
      if (background) {
        console.warn(`[navette] background launch: context menu skipped (${items.map((i) => ('label' in i ? i.label : '—')).join(', ')})`);
        return;
      }
      const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
      menu.popup(win ? { window: win } : {});
    },
  });
  service = svc;
  applyTheme(await svc.settings.get());
  await syncLoginItemSetting(svc).catch((err: unknown) => console.warn('[navette] could not read the login item', err));

  broadcaster = new Broadcaster(send);
  svc.onEvent((e) => broadcaster?.send(e));
  registerIpc(ipcMain, svc, { isTrustedSender: (u) => isTrusted(u) });

  // Job notifications (T71), only while no Navette window has focus. A background launch never shows one: it
  // records them (globalThis.__navetteNotifications), with a scripted focus and click for the e2e suite.
  const focus = new FocusTracker({ focused: false });
  if (!background) {
    app.on('browser-window-focus', () => focus.focus());
    app.on('browser-window-blur', () => focus.blur());
  }
  const notifications = notificationPort({
    background,
    real: electronNotificationPort((line) => console.warn(`[navette] ${line}`)),
    focus,
    log: (line) => console.warn(`[navette] ${line}`),
  });
  if (notifications.script) (globalThis as Record<string, unknown>)[NOTIFICATIONS_GLOBAL] = notifications.script;
  const notifier = new JobNotifier({
    enabled: async () => (await svc.settings.get()).notifyBackgroundJobs,
    site: (id) => svc.registry.getSite(id),
    // A missed blur: no window has focus now, so it has been unfocused since at least now.
    unfocusedSince: () => (background ? focus.unfocusedSince() : BrowserWindow.getFocusedWindow() ? undefined : (focus.unfocusedSince() ?? Date.now())),
    port: notifications,
    // Click: show and focus Navette on the site (and the job's saved log), through the renderer's command path.
    open: (n) => sendCommand('job.show', { ...(n.siteId ? { siteId: n.siteId } : {}), ...(n.openLog ? { logJobId: n.jobId } : {}) }),
    home: homedir(),
    log: (line) => console.warn(`[navette] ${line}`),
  });
  svc.onEvent((e) => notifier.onEvent(e));

  quitGuard = new QuitGuard({
    jobs: () => svc.hub.list(),
    cancel: (id) => void svc.hub.cancel(id),
    sites: async () => siteLabels(await svc.sites.list()),
    ask: askQuit,
    quit: (reason) => (reason === 'update' && realUpdater ? realUpdater.quitAndInstall() : app.quit()),
    log: (line) => console.log(`[navette] ${line}`),
  });

  // Navette › Check for Updates… shows Settings › General (its progress and result), then checks.
  const updateMenu = (): UpdateMenu => ({
    status: svc.updater.status(),
    check: () => {
      sendCommand('updates.show');
      void svc.updater.check().catch((err: unknown) => console.warn('[navette] update check refused', err));
    },
    // What's New in vX.Y.Z…: the downloaded update's release notes, in the window (T88).
    notes: () => sendCommand('update-notes.open'),
    restart: () => {
      try {
        svc.updater.restart();
      } catch (err) {
        // A job started since the menu was built: the item is disabled again with its reason.
        console.warn(`[navette] restart to update refused: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });
  const setAppMenu = () => Menu.setApplicationMenu(buildAppMenu(sendCommand, { isDev, updates: updateMenu() }));
  setAppMenu();
  let updateKey = updateMenuKey(svc.updater.status());
  svc.onEvent((e) => {
    if (e.type !== 'update-status') return;
    const key = updateMenuKey(e.status);
    if (key === updateKey) return;
    updateKey = key;
    setAppMenu();
  });
  // The packaged app gets its Dock icon from icon.icns; the dev Electron binary would show Electron's.
  if (isDev && !background) app.dock?.setIcon(resource('icon.png'));
  if (!background) {
    tray = new NavetteTray(svc, resource('trayTemplate.png'), {
      showWindow,
      openSettings: () => sendCommand('settings.open'),
      openSiteUpdates: () => sendCommand('site-updates.overview'),
    });
  }
  // Opened at login: stay in the menu bar until the user asks for the window.
  const openedAtLogin = app.isPackaged && process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin;
  if (background || !openedAtLogin) mainWindow = openWindow();
  // First automatic check ~30 s from now, then every 6 h (when the setting is on).
  svc.updater.start((await svc.settings.get()).checkForUpdates);

  app.on('activate', () => {
    showWindow();
  });
  app.on('second-instance', () => {
    showWindow();
  });
  // Back in the window: runtime states and health again, at most every 30 s (a Docker started or a site
  // stopped in a terminal meanwhile); changes reach the renderer as events (T68).
  app.on('browser-window-focus', () => {
    svc.runtimeStates.refresh('focus');
  });
}

app.on('window-all-closed', () => {
  // Stay in the menu bar on macOS; quit elsewhere. A background launch has no menu-bar item to come back from.
  if (process.platform !== 'darwin' || background) app.quit();
});

app.on('before-quit', (event) => {
  // ⌘Q, Quit Navette (app menu, menu-bar item), app.quit(), logout / shut down: a running job is asked
  // about first (T67); the guard quits again itself once the user chose to and the jobs settled.
  if (quitGuard && !quitGuard.request('quit')) {
    event.preventDefault();
    return;
  }
  broadcaster?.dispose();
  tray?.destroy();
  // Still running here: jobs the user let go (Quit Now), or safe ones that outlived their wait. They end with the process.
  for (const job of service?.hub.list() ?? []) if (job.status === 'running' || job.status === 'queued') service?.hub.cancel(job.id);
  void service?.dispose(); // close SSH sessions kept for previews
});

main().catch((err: unknown) => {
  console.error(err);
  if (!background) dialog.showErrorBox('Navette could not start', err instanceof Error ? err.message : String(err));
  app.exit(1);
});
