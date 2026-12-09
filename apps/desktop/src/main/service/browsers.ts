/*
 * Installed browsers (T64): which of KNOWN_BROWSERS this Mac has, found read-only by bundle id
 * (/Applications and ~/Applications first, then Spotlight), each candidate verified through its
 * Info.plist CFBundleIdentifier. Cached; Settings asks again each time it opens. No Electron import:
 * main passes the icon reader (app.getFileIcon) and the default-browser lookup; tests pass fakes.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exec } from '@navette/core';
import { isKnownBrowser, KNOWN_BROWSERS, knownBrowser } from '../../shared/browsers.js';
import type { BrowserBundleId, BrowserChoices, BrowserInfo } from '../../shared/browsers.js';
import { fixtureBrowserIcon } from '../fixture-icons.js';

export const MDFIND = '/usr/bin/mdfind';
export const PLUTIL = '/usr/bin/plutil';

/** What detection reads (never writes). */
export interface BrowserProbe {
  /** Home folder (~/Applications). */
  home: string;
  /** A file's bytes, or undefined when it is missing or unreadable. */
  readFile(file: string): Promise<Buffer | undefined>;
  /** Run a fixed tool (mdfind, plutil) without a shell: its stdout, or undefined when it failed or timed out. */
  run(cmd: string, args: readonly string[]): Promise<string | undefined>;
  /** The app's icon as a data: URL (main: app.getFileIcon). */
  icon?(appPath: string): Promise<string | undefined>;
}

/** The real probe: node:fs and core's exec (spawn, never a shell; 5 s per call). */
export function nodeBrowserProbe(home: string, icon?: BrowserProbe['icon']): BrowserProbe {
  return {
    home,
    readFile: (file) => readFile(file).catch(() => undefined),
    run: (cmd, args) =>
      exec(cmd, args, { timeoutMs: 5000, maxCaptureBytes: 256 * 1024 }).then(
        (r) => r.stdout,
        () => undefined,
      ),
    ...(icon ? { icon } : {}),
  };
}

const PLIST_ID_RE = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/;

/** CFBundleIdentifier of an app bundle: XML plists read here, binary ones through plutil. */
export async function appBundleId(probe: BrowserProbe, appPath: string): Promise<string | undefined> {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const bytes = await probe.readFile(plist);
  if (!bytes) return undefined;
  if (bytes.subarray(0, 6).toString('latin1') === 'bplist') {
    const out = await probe.run(PLUTIL, ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]);
    return out?.trim() || undefined;
  }
  return PLIST_ID_RE.exec(bytes.toString('utf8'))?.[1];
}

/**
 * A Spotlight hit worth checking: an app bundle of its own (not nested in another app), on this
 * disk, not in the Trash, a cache or a developer folder (simulators, build products).
 */
export function spotlightCandidate(p: string): boolean {
  if (!path.isAbsolute(p) || !p.endsWith('.app')) return false;
  if (p.slice(0, -4).includes('.app/')) return false;
  return !['/Volumes/', '/.Trash/', '/Library/Caches/', '/Library/Developer/', '/private/', '/DerivedData/'].some((part) => p.includes(part));
}

export interface DetectedBrowser extends BrowserInfo {
  appPath: string;
}

/** Find the installed KNOWN_BROWSERS (read-only), by name. */
export async function detectBrowsers(probe: BrowserProbe): Promise<DetectedBrowser[]> {
  const found = new Map<BrowserBundleId, string>();
  const dirs = ['/Applications', path.join(probe.home, 'Applications')];
  // 1. The usual places, by bundle name; the plist must say it is that browser.
  const fixed = KNOWN_BROWSERS.flatMap((b) => dirs.flatMap((dir) => b.apps.map((app) => ({ id: b.bundleId, appPath: path.join(dir, app) }))));
  const ids = await Promise.all(fixed.map((c) => appBundleId(probe, c.appPath)));
  fixed.forEach((c, i) => {
    if (ids[i] === c.id && !found.has(c.id)) found.set(c.id, c.appPath);
  });
  // 2. Spotlight for the others (another folder, a renamed bundle): one query, hits verified the same way.
  const missing = KNOWN_BROWSERS.filter((b) => !found.has(b.bundleId));
  if (missing.length) {
    const query = missing.map((b) => `kMDItemCFBundleIdentifier == "${b.bundleId}"`).join(' || ');
    const out = await probe.run(MDFIND, [query]);
    const hits = (out ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(spotlightCandidate)
      .slice(0, 50);
    for (const appPath of hits) {
      const id = await appBundleId(probe, appPath);
      if (id && isKnownBrowser(id) && !found.has(id)) found.set(id, appPath);
    }
  }
  const list = await Promise.all(
    KNOWN_BROWSERS.filter((b) => found.has(b.bundleId)).map(async (b): Promise<DetectedBrowser> => {
      const appPath = found.get(b.bundleId)!;
      const icon = await probe.icon?.(appPath).catch(() => undefined);
      return { bundleId: b.bundleId, name: b.name, appPath, ...(icon ? { icon } : {}) };
    }),
  );
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

export interface BrowserCatalogOptions {
  /** Detection (real: detectBrowsers over the node probe; screenshot / background launches: a fixture). */
  detect: () => Promise<DetectedBrowser[]>;
  /** The system's default web browser (main: app.getApplicationInfoForProtocol). */
  systemDefault?: () => Promise<BrowserChoices['systemDefault']>;
}

/** Detection results, cached until Settings opens again (or a chosen browser is not in them). */
export class BrowserCatalog {
  private current: Promise<DetectedBrowser[]> | undefined;

  constructor(private readonly opts: BrowserCatalogOptions) {}

  /** Installed browsers by name: the cached detection, or a fresh one (`refresh`, or none yet). */
  list(opts: { refresh?: boolean } = {}): Promise<DetectedBrowser[]> {
    if (opts.refresh || !this.current) {
      this.current = this.opts.detect().then(
        (found) => [...found].sort((a, b) => a.name.localeCompare(b.name)),
        () => [],
      );
    }
    return this.current;
  }

  /** An installed browser by bundle id; not in the cache: detect once more (installed since) before saying no. */
  async find(bundleId: string): Promise<DetectedBrowser | undefined> {
    const cached = (await this.list()).find((b) => b.bundleId === bundleId);
    if (cached) return cached;
    return (await this.list({ refresh: true })).find((b) => b.bundleId === bundleId);
  }

  async systemDefault(): Promise<BrowserChoices['systemDefault']> {
    return (await this.opts.systemDefault?.().catch(() => undefined)) ?? undefined;
  }

  /** Settings › Open sites in: detected again, without paths. */
  async choices(): Promise<BrowserChoices> {
    const [installed, systemDefault] = await Promise.all([this.list({ refresh: true }), this.systemDefault()]);
    return { ...(systemDefault ? { systemDefault } : {}), installed: installed.map(({ bundleId, name, icon }) => ({ bundleId, name, ...(icon ? { icon } : {}) })) };
  }
}

/** Fixture browsers: their bundle ids, and the colour of their generic globe icon. Safari stands in for the system default. */
const FIXTURE: ReadonlyArray<[BrowserBundleId, string]> = [
  ['com.apple.Safari', '#1f7ae0'],
  ['com.google.Chrome', '#2e9a5a'],
  ['org.mozilla.firefox', '#e5622a'],
  ['company.thebrowser.Browser', '#7457e8'],
];

/**
 * Screenshot mode and background launches (agents, e2e, drive): a fixed browser list with generic drawn
 * icons, never a real detection nor a real app's icon. Nothing opens in those launches anyway (see url-opener.ts).
 */
export function fixtureBrowserCatalog(): BrowserCatalog {
  const icons = new Map(FIXTURE.map(([id, hex]) => [id, fixtureBrowserIcon(hex)]));
  const list = FIXTURE.map(([bundleId]) => ({ bundleId, name: knownBrowser(bundleId)!.name, appPath: `/Applications/${knownBrowser(bundleId)!.apps[0]}`, icon: icons.get(bundleId)! }));
  return new BrowserCatalog({
    detect: () => Promise.resolve(list),
    systemDefault: () => Promise.resolve({ name: 'Safari', icon: icons.get('com.apple.Safari')! }),
  });
}
