/*
 * Browsers Navette can open site links in (T64): Settings › General › Open sites in, and the
 * "Open in ▸" menu of Open Site / WP Admin / environment URLs. Main detects which of these are
 * installed (by bundle id, read-only) and opens with `open -b <bundleId> <url>`; the renderer only
 * ever sends a bundle id from this list, never a path. No runtime deps (shared with the renderer).
 */

/** Rendering engine family: Gecko browsers keep their own certificate store (mkcert's CA is not in it by default). */
export type BrowserEngine = 'webkit' | 'blink' | 'gecko';

export interface KnownBrowser {
  bundleId: string;
  name: string;
  /** Bundle names looked for in /Applications and ~/Applications (Spotlight finds the others). */
  apps: readonly string[];
  engine: BrowserEngine;
}

/** Every browser Navette offers when installed. The setting accepts only these bundle ids (or `system`). */
export const KNOWN_BROWSERS = [
  { bundleId: 'com.apple.Safari', name: 'Safari', apps: ['Safari.app'], engine: 'webkit' },
  { bundleId: 'com.apple.SafariTechnologyPreview', name: 'Safari Technology Preview', apps: ['Safari Technology Preview.app'], engine: 'webkit' },
  { bundleId: 'com.google.Chrome', name: 'Google Chrome', apps: ['Google Chrome.app'], engine: 'blink' },
  { bundleId: 'com.google.Chrome.beta', name: 'Google Chrome Beta', apps: ['Google Chrome Beta.app'], engine: 'blink' },
  { bundleId: 'com.google.Chrome.dev', name: 'Google Chrome Dev', apps: ['Google Chrome Dev.app'], engine: 'blink' },
  { bundleId: 'com.google.Chrome.canary', name: 'Google Chrome Canary', apps: ['Google Chrome Canary.app'], engine: 'blink' },
  { bundleId: 'org.chromium.Chromium', name: 'Chromium', apps: ['Chromium.app'], engine: 'blink' },
  { bundleId: 'org.mozilla.firefox', name: 'Firefox', apps: ['Firefox.app'], engine: 'gecko' },
  { bundleId: 'org.mozilla.firefoxdeveloperedition', name: 'Firefox Developer Edition', apps: ['Firefox Developer Edition.app'], engine: 'gecko' },
  { bundleId: 'org.mozilla.nightly', name: 'Firefox Nightly', apps: ['Firefox Nightly.app'], engine: 'gecko' },
  { bundleId: 'company.thebrowser.Browser', name: 'Arc', apps: ['Arc.app'], engine: 'blink' },
  { bundleId: 'com.brave.Browser', name: 'Brave Browser', apps: ['Brave Browser.app'], engine: 'blink' },
  { bundleId: 'com.microsoft.edgemac', name: 'Microsoft Edge', apps: ['Microsoft Edge.app'], engine: 'blink' },
  { bundleId: 'com.vivaldi.Vivaldi', name: 'Vivaldi', apps: ['Vivaldi.app'], engine: 'blink' },
  { bundleId: 'com.operasoftware.Opera', name: 'Opera', apps: ['Opera.app'], engine: 'blink' },
  { bundleId: 'com.kagi.kagimacOS', name: 'Orion', apps: ['Orion.app'], engine: 'webkit' },
  { bundleId: 'app.zen-browser.zen', name: 'Zen', apps: ['Zen.app', 'Zen Browser.app'], engine: 'gecko' },
  { bundleId: 'com.duckduckgo.macos.browser', name: 'DuckDuckGo', apps: ['DuckDuckGo.app'], engine: 'webkit' },
] as const satisfies readonly KnownBrowser[];

export type BrowserBundleId = (typeof KNOWN_BROWSERS)[number]['bundleId'];

export const BROWSER_BUNDLE_IDS = KNOWN_BROWSERS.map((b) => b.bundleId) as [BrowserBundleId, ...BrowserBundleId[]];

/** Settings › Open sites in: the system default browser, or one of KNOWN_BROWSERS by bundle id. */
export type SiteBrowserSetting = 'system' | BrowserBundleId;

/** An installed browser as the renderer sees it (main detected it and drew its icon). */
export interface BrowserInfo {
  bundleId: BrowserBundleId;
  name: string;
  /** The app's icon as a data: URL (PNG), when main could read it. */
  icon?: string;
}

/** settings.browsers(): what Settings › Open sites in offers (detected again each time Settings opens). */
export interface BrowserChoices {
  /** The system's default web browser (the https handler), when known. */
  systemDefault?: { name: string; icon?: string };
  /** Installed browsers Navette knows, by name. */
  installed: BrowserInfo[];
}

export function knownBrowser(bundleId: string): KnownBrowser | undefined {
  return KNOWN_BROWSERS.find((b) => b.bundleId === bundleId);
}

export function isKnownBrowser(bundleId: string): bundleId is BrowserBundleId {
  return knownBrowser(bundleId) !== undefined;
}

/** Firefox family and Zen: their own certificate store, so *.ddev.site may warn unless mkcert's CA is installed in it. */
export function isGeckoBrowser(bundleId: string): boolean {
  return knownBrowser(bundleId)?.engine === 'gecko';
}
