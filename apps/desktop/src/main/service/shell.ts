import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isPathInside, NavetteError } from '@navette/core';
import type { RuntimeSiteStatus, Site } from '@navette/core';
import { isKnownBrowser } from '../../shared/browsers.js';
import { githubRunUrl } from '../../shared/deploy.js';
import type { EditorId, EditorInfo, ShellTarget, TerminalId, TerminalInfo, ThemeLaunch, ThemeOpenTarget, ToolDownload } from '../../shared/types.js';
import { warpTabConfig, warpTabConfigPath, warpTabUri } from './theme.js';

/** OS side effects, injected so the allowlist logic is testable without Electron. */
export interface ShellAdapter {
  /** The system default browser. */
  openExternal(url: string): Promise<void>;
  /** `open -b <bundleId> <url>` (T64): a site link in the chosen browser. Rejects when the app cannot be found. */
  openInBrowser(bundleId: string, url: string): Promise<void>;
  /** Open a folder in Finder. */
  openFolder(dir: string): Promise<void>;
  revealInFinder(p: string): void;
  /** `open -a <app> <target>` */
  openWithApp(appPath: string, target: string): Promise<void>;
  exists(p: string): boolean;
  /** Write a small config file (creating its folder). Only used for terminal tab configs. */
  writeFile(file: string, content: string): Promise<void>;
  /** `open <uri>`: hands a custom-scheme URI (warp://…) to the app registered for it. */
  openUri(uri: string): Promise<void>;
}

const EDITORS: Record<EditorId, { name: string; bundle: string }> = {
  vscode: { name: 'Visual Studio Code', bundle: 'Visual Studio Code.app' },
  cursor: { name: 'Cursor', bundle: 'Cursor.app' },
};

const TERMINALS: Record<TerminalId, { name: string; bundle: string }> = {
  warp: { name: 'Warp', bundle: 'Warp.app' },
};

const DB_CLIENTS = [
  { name: 'TablePlus', bundle: 'TablePlus.app' },
  { name: 'Sequel Ace', bundle: 'Sequel Ace.app' },
];

/** The only page the `vendorSite` target opens (About Navette's "Made by" link): fixed here, never sent by the renderer. */
export const VENDOR_SITE_URL = 'https://tomtom.design';

/** T148: where to get a tool this Mac lacks (the `toolDownload` target): fixed here, never sent by the renderer. */
export const TOOL_DOWNLOAD_URLS: Record<ToolDownload, string> = {
  'docker-desktop': 'https://www.docker.com/products/docker-desktop/',
  homebrew: 'https://brew.sh/',
};

/** Navette's releases (T88: the `releasePage` target): the repository is fixed here, never sent by the renderer. */
export const RELEASES_URL = 'https://github.com/tomtom-design/navette/releases';

/** A version the `releasePage` target accepts (`1.2.3`, `1.2.3-beta.1`): the tag is `v<version>`. */
export const RELEASE_TAG_VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+){0,4})?$/;

/** The page of `version`'s release, or the list of releases. Throws for anything but a plain version. */
export function releasePageUrl(version?: string): string {
  if (version === undefined) return RELEASES_URL;
  if (!RELEASE_TAG_VERSION_RE.test(version)) throw new ShellError('SHELL_BAD_VERSION', `Not a Navette version: ${version.slice(0, 64)}`);
  return `${RELEASES_URL}/tag/v${version}`;
}

export class ShellError extends NavetteError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'ShellError';
  }
}

/**
 * Where a site link opens (T64): the system default, or a browser by bundle id (Settings › Open sites in,
 * or a one-off "Open in ▸" choice). `installed`: the detection found it.
 */
export type BrowserRoute = { kind: 'system' } | { kind: 'browser'; bundleId: string; name: string; installed: boolean };

export interface ShellContext {
  site?: Site;
  status?: RuntimeSiteStatus;
  /** Extra hosts the UI may open for this site (e.g. Local's URL hints). */
  extraUrls?: string[];
  editorPreference: EditorId | 'auto';
  dataDir: string;
  /** `localOriginal`: the Local folder the site was copied from (from the site, computed in main). */
  localRoot?: string;
  /** `deployRun` / `actionsRun`: the run URL read in main (deploy job, history entry or listed run), and its repository. */
  deployRun?: { url: string; repo: string };
  /** `url`: the browser site links open in (default: the system default). */
  browser?: BrowserRoute;
  /** `url`: the chosen browser was missing, so the link opened in the system default (main shows a notice). */
  onBrowserFallback?: (name: string) => void;
}

export class ShellService {
  constructor(
    private readonly adapter: ShellAdapter,
    private readonly home: string = homedir(),
  ) {}

  editors(): EditorInfo[] {
    return (Object.keys(EDITORS) as EditorId[]).map((id) => ({
      id,
      name: EDITORS[id].name,
      installed: this.findApp(EDITORS[id].bundle) !== undefined,
    }));
  }

  terminals(): TerminalInfo[] {
    return (Object.keys(TERMINALS) as TerminalId[]).map((id) => ({
      id,
      name: TERMINALS[id].name,
      installed: this.findApp(TERMINALS[id].bundle) !== undefined,
    }));
  }

  /**
   * Open a site's active theme folder: in Finder, or in a new terminal tab that runs `launch.command`.
   * The theme folder must resolve inside the docroot, the tab's folder inside the site root.
   */
  async openTheme(
    target: ThemeOpenTarget,
    ctx: { site: Site; theme: { path: string; launch: ThemeLaunch }; terminal: TerminalId },
  ): Promise<void> {
    const { site, theme } = ctx;
    const themePath = this.checkPath(theme.path, site, site.docroot);
    if (target === 'finder') {
      await this.adapter.openFolder(themePath);
      return;
    }
    const cwd = this.checkPath(theme.launch.cwd, site);
    const term = TERMINALS[ctx.terminal];
    if (!this.findApp(term.bundle)) {
      throw new ShellError('SHELL_NO_TERMINAL', `${term.name} is not installed (looked for ${term.bundle} in /Applications).`);
    }
    // Warp: a tab config rewritten on every launch, opened in the active window by URI.
    await this.adapter.writeFile(
      warpTabConfigPath(this.home, site.slug),
      warpTabConfig({ name: `Navette · ${site.name}`, title: `${site.name} · ${theme.launch.label}`, directory: cwd, command: theme.launch.command }),
    );
    await this.adapter.openUri(warpTabUri(site.slug));
  }

  /** WP Admin (T74) is the service's: it builds that URL (src/main/service/wp-admin.ts), then calls openWebUrl. */
  async open(target: Exclude<ShellTarget, { kind: 'wpAdmin' }>, ctx: ShellContext): Promise<void> {
    if (target.kind === 'dataDir') {
      await this.adapter.openFolder(ctx.dataDir);
      return;
    }
    if (target.kind === 'vendorSite') {
      await this.adapter.openExternal(VENDOR_SITE_URL);
      return;
    }
    if (target.kind === 'releasePage') {
      await this.adapter.openExternal(releasePageUrl(target.version));
      return;
    }
    if (target.kind === 'toolDownload') {
      await this.adapter.openExternal(TOOL_DOWNLOAD_URLS[target.tool]);
      return;
    }
    const site = ctx.site;
    if (!site) throw new ShellError('SHELL_NO_SITE', 'Unknown site');
    switch (target.kind) {
      case 'url': {
        // A site link (Open Site, WP Admin, Mailpit, environment URLs): the chosen browser. Every other link keeps the default.
        const url = this.checkUrl(target.url, site, ctx);
        await this.openWebUrl(url, ctx.browser, ctx.onBrowserFallback);
        return;
      }
      case 'folder':
        await this.adapter.openFolder(this.checkPath(target.path ?? site.root, site));
        return;
      case 'reveal':
        this.adapter.revealInFinder(this.checkPath(target.path ?? site.docroot, site));
        return;
      case 'localOriginal': {
        if (!ctx.localRoot) throw new ShellError('SHELL_NO_ORIGINAL', `${site.name} was not copied from Local.`);
        this.adapter.revealInFinder(this.checkPath(ctx.localRoot, site, ctx.localRoot));
        return;
      }
      case 'deployRun':
      case 'actionsRun': {
        // Only https://github.com/<the deploy's repo>/actions/runs/<id>.
        const url = ctx.deployRun ? githubRunUrl(ctx.deployRun.url, ctx.deployRun.repo) : undefined;
        if (!url) throw new ShellError('SHELL_URL_DENIED', 'Not a GitHub Actions run of this deploy');
        await this.adapter.openExternal(url);
        return;
      }
      case 'editor': {
        const id = target.editor ?? this.pickEditor(ctx.editorPreference);
        if (!id) throw new ShellError('SHELL_NO_EDITOR', 'No supported editor found (Visual Studio Code or Cursor).');
        const app = this.findApp(EDITORS[id].bundle);
        if (!app) throw new ShellError('SHELL_NO_EDITOR', `${EDITORS[id].name} is not installed.`);
        await this.adapter.openWithApp(app, this.checkPath(site.root, site));
        return;
      }
      case 'dbClient': {
        const port = ctx.status?.state === 'running' ? ctx.status.dbHostPort : undefined;
        if (!port) throw new ShellError('SHELL_SITE_STOPPED', 'Start the site to open its database.');
        const client = DB_CLIENTS.map((c) => ({ ...c, app: this.findApp(c.bundle) })).find((c) => c.app);
        if (!client?.app) throw new ShellError('SHELL_NO_DB_CLIENT', 'Install TablePlus or Sequel Ace to browse the database.');
        await this.adapter.openWithApp(client.app, `mysql://root:root@127.0.0.1:${port}/local`);
        return;
      }
    }
  }

  /**
   * A checked site link in `route`'s browser (`open -b`), else in the system default. A browser that is not
   * installed (or that `open` cannot find any more) falls back to the system default and `onFallback` says so.
   */
  async openWebUrl(raw: string, route: BrowserRoute = { kind: 'system' }, onFallback?: (name: string) => void): Promise<void> {
    const url = webUrl(raw);
    if (route.kind === 'system') {
      await this.adapter.openExternal(url);
      return;
    }
    if (!isKnownBrowser(route.bundleId)) throw new ShellError('SHELL_BROWSER_DENIED', 'Not a browser Navette knows');
    if (route.installed) {
      try {
        await this.adapter.openInBrowser(route.bundleId, url);
        return;
      } catch {
        // Removed since it was detected: the system default instead.
      }
    }
    await this.adapter.openExternal(url);
    onFallback?.(route.name);
  }

  /** Only http(s) URLs pointing at one of the site's own hosts. */
  checkUrl(raw: string, site: Site, ctx: Pick<ShellContext, 'status' | 'extraUrls'>): string {
    const url = new URL(webUrl(raw));
    if (!allowedHosts(site, ctx).has(url.hostname.toLowerCase())) {
      throw new ShellError('SHELL_URL_DENIED', `${url.hostname} is not one of ${site.name}'s hosts`);
    }
    return url.toString();
  }

  /** Existing absolute path inside `base` (default: the site root), symlinks resolved. */
  checkPath(p: string, site: Site, base: string = site.root): string {
    if (!path.isAbsolute(p)) throw new ShellError('SHELL_PATH_DENIED', 'Path must be absolute');
    const resolved = path.resolve(p);
    if (!isPathInside(resolved, base)) {
      throw new ShellError('SHELL_PATH_DENIED', `${resolved} is outside ${base}`);
    }
    if (this.adapter.exists(resolved)) {
      try {
        const real = realpathSync(resolved);
        const realBase = realpathSync(base);
        if (!isPathInside(real, realBase)) throw new ShellError('SHELL_PATH_DENIED', `${resolved} resolves outside ${base}`);
      } catch (err) {
        if (err instanceof ShellError) throw err;
      }
    } else {
      throw new ShellError('SHELL_PATH_MISSING', `${resolved} does not exist`);
    }
    return resolved;
  }

  private pickEditor(pref: EditorId | 'auto'): EditorId | undefined {
    if (pref !== 'auto') return pref;
    return (Object.keys(EDITORS) as EditorId[]).find((id) => this.findApp(EDITORS[id].bundle));
  }

  private findApp(bundle: string): string | undefined {
    return [path.join('/Applications', bundle), path.join(this.home, 'Applications', bundle)].find((p) =>
      this.adapter.exists(p),
    );
  }
}

export function allowedHosts(site: Site, ctx: Pick<ShellContext, 'status' | 'extraUrls'>): Set<string> {
  const hosts = new Set<string>();
  const add = (u: string | undefined) => {
    if (!u) return;
    try {
      hosts.add(new URL(u).hostname.toLowerCase());
    } catch {
      // ignore
    }
  };
  add(site.localUrl);
  add(ctx.status?.url);
  add(ctx.status?.mailpitUrl);
  for (const u of ctx.status?.urls ?? []) add(u);
  for (const u of ctx.extraUrls ?? []) add(u);
  for (const env of site.environments) {
    add(env.url);
    if (env.host.type === 'wpengine' && env.host.install) {
      hosts.add(`${env.host.install}.wpengine.com`);
      hosts.add(`${env.host.install}.wpenginepowered.com`);
    }
    if (env.host.type === 'sftp' || env.host.type === 'ftp') add(env.host.publicUrl);
  }
  return hosts;
}

/** An http(s) URL without credentials, normalised; anything else is refused. */
export function webUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ShellError('SHELL_URL_DENIED', 'Not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ShellError('SHELL_URL_DENIED', `Refusing to open ${url.protocol} URLs`);
  if (url.username || url.password) throw new ShellError('SHELL_URL_DENIED', 'URLs with credentials are not allowed');
  return url.toString();
}

/** Real adapter for macOS (Electron's shell + `open -a`). Kept here so tests never load Electron. */
export function nodeExists(p: string): boolean {
  return existsSync(p);
}
