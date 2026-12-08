/*
 * electron-builder configuration of every packaged build (one module, three modes):
 *
 * - 'dev' (default export): `pnpm --filter desktop package` → release/mac-arm64/Navette.app only.
 *   Unsigned: sealed ad hoc, no Keychain lookup, no notarization.
 * - 'unsigned': `pnpm --filter desktop release:build:unsigned` (agents, tests, `pnpm release --dry-run`).
 *   The release targets and file names (CONTRACTS.md#release), sealed ad hoc like 'dev'.
 * - 'signed': `pnpm --filter desktop release:build`, only through `pnpm release` with a maintainer at
 *   the Mac. Developer ID Application identity from the login Keychain (CSC_NAME, or electron-builder's
 *   auto-discovery), hardened runtime, notarized with an App Store Connect API key (APPLE_API_KEY,
 *   APPLE_API_KEY_ID, APPLE_API_ISSUER; checked by scripts/release-build.js before electron-builder
 *   starts), stapled.
 *
 * Every mode flips the same fuses (scripts/fuses.js) in the afterPack hook (scripts/after-pack.js).
 * electron-vite bundles main (with @navette/core and zod), preload and renderer into dist/, so the
 * app ships no node_modules at all: every dependency is a devDependency.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import afterPack from './scripts/after-pack.js';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
/** Hardened-runtime entitlements of the app and its helpers (absolute: electron-builder passes it on as is). */
const ENTITLEMENTS = path.join(APP_DIR, 'resources', 'entitlements.mac.plist');

export const BUILD_MODES = /** @type {const} */ (['dev', 'unsigned', 'signed']);

/** Where electron-updater (T38) looks for releases; the build itself never publishes (`--publish never`). */
export const PUBLISH = Object.freeze({ provider: 'github', owner: 'tomtom-design', repo: 'navette' });

/** `Navette-<version>-mac-apple-silicon.dmg` / `.zip` (CONTRACTS.md#release). */
export const ARTIFACT_NAME = '${productName}-${version}-mac-apple-silicon.${ext}';

/** @param {'dev' | 'unsigned' | 'signed'} mode */
export function buildConfig(mode = 'dev') {
  if (!BUILD_MODES.includes(mode)) throw new Error(`unknown build mode ${mode}: expected ${BUILD_MODES.join(', ')}`);
  const base = {
    appId: 'app.navette.desktop',
    productName: 'Navette',
    copyright: 'Copyright © 2026 tom & tom',
    directories: { output: 'release', buildResources: 'resources' },
    files: ['package.json', 'dist/**', '!dist/**/*.map', 'resources/trayTemplate*.png', 'resources/icon.png'],
    // Use the Electron binary pnpm already installed (no download).
    electronDist: path.join(APP_DIR, 'node_modules', 'electron', 'dist'),
    asar: true,
    npmRebuild: false,
    nodeGypRebuild: false,
    buildDependenciesFromSource: false,
    afterPack,
  };
  const mac = {
    icon: 'resources/icon.icns',
    category: 'public.app-category.developer-tools',
    darkModeSupport: true,
    minimumSystemVersion: '12.0',
    gatekeeperAssess: false,
  };
  // Unsigned: null skips the Developer ID lookup entirely (never "-" here: electron-builder then still
  // searches the Keychain before falling back to ad hoc). The afterPack hook seals the bundle ad hoc.
  const unsigned = { identity: null, hardenedRuntime: false, notarize: false };
  if (mode === 'dev') {
    return { ...base, mac: { ...mac, ...unsigned, target: [{ target: 'dir', arch: ['arm64'] }] } };
  }
  const release = {
    ...base,
    publish: PUBLISH,
    // electron-builder's default: the DMG itself stays unsigned (the app inside is signed, notarized
    // and stapled). A signed DMG would have to be notarized as well, or Gatekeeper rejects it.
    dmg: { sign: false },
  };
  const releaseMac = {
    ...mac,
    target: [
      { target: 'dmg', arch: ['arm64'] },
      { target: 'zip', arch: ['arm64'] },
    ],
    artifactName: ARTIFACT_NAME,
  };
  if (mode === 'unsigned') return { ...release, mac: { ...releaseMac, ...unsigned } };
  return {
    ...release,
    // No silently unsigned "signed" build: fail when no Developer ID Application identity is found.
    forceCodeSigning: true,
    mac: {
      ...releaseMac,
      // identity left unset: CSC_NAME when set, else the Developer ID Application identity in the Keychain.
      type: 'distribution',
      hardenedRuntime: true,
      entitlements: ENTITLEMENTS,
      entitlementsInherit: ENTITLEMENTS,
      // notarytool with APPLE_API_KEY / APPLE_API_KEY_ID / APPLE_API_ISSUER; staples the app.
      notarize: true,
    },
  };
}

export default buildConfig('dev');
