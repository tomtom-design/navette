/*
 * Environment of the release build (scripts/release-build.js), checked before anything is built.
 * Pure (no side effects): `releaseEnv(mode, env)` returns the environment electron-builder gets, or
 * the reason the build must stop. Never includes a variable's value in a message.
 */
import { statSync } from 'node:fs';

/** electron-builder's notarytool API-key variables (CONTRACTS.md#release). */
export const NOTARY_ENV = Object.freeze(['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']);
/** Other notarization credentials electron-builder would prefer or combine: never used here. */
const OTHER_NOTARY_ENV = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE'];
/** Certificate files electron-builder would import into a temporary keychain instead of using the login Keychain. */
const CERT_FILE_ENV = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_INSTALLER_LINK', 'CSC_INSTALLER_KEY_PASSWORD', 'CSC_KEYCHAIN'];
/** The build never publishes (the release script uploads): no token reaches electron-builder. */
const PUBLISH_ENV = ['GH_TOKEN', 'GITHUB_TOKEN'];

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * - 'unsigned': every signing and notarization variable removed, CSC_IDENTITY_AUTO_DISCOVERY=false
 *   (with `mac.identity: null`, electron-builder never looks at the Keychain).
 * - 'signed': APPLE_API_KEY (path to an existing .p8 file), APPLE_API_KEY_ID and APPLE_API_ISSUER
 *   required; CSC_NAME kept (optional identity), identity auto-discovery on; other notarization
 *   credentials and certificate files removed so only the API key and the login Keychain are used.
 * @param {'signed' | 'unsigned'} mode
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ env: NodeJS.ProcessEnv } | { error: string }}
 */
export function releaseEnv(mode, env) {
  const out = { ...env };
  for (const k of [...OTHER_NOTARY_ENV, ...CERT_FILE_ENV, ...PUBLISH_ENV]) delete out[k];
  if (mode === 'unsigned') {
    for (const k of [...NOTARY_ENV, 'CSC_NAME']) delete out[k];
    out.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    return { env: out };
  }
  if (mode !== 'signed') return { error: `unknown mode ${String(mode)}` };
  const missing = NOTARY_ENV.filter((k) => !out[k]?.trim());
  if (missing.length) {
    return {
      error:
        `the signed build needs ${NOTARY_ENV.join(', ')} (App Store Connect API key for notarization); missing: ${missing.join(', ')}. ` +
        'It runs through `pnpm release`. For a local or test build: pnpm --filter desktop release:build:unsigned',
    };
  }
  if (!isFile(out.APPLE_API_KEY)) return { error: 'APPLE_API_KEY must be the path to the .p8 key file: no such file' };
  delete out.CSC_IDENTITY_AUTO_DISCOVERY;
  return { env: out };
}
