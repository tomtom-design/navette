/*
 * Release build (CONTRACTS.md#release), from any directory:
 *
 *   pnpm --filter desktop release:build:unsigned   # node scripts/release-build.js --unsigned
 *   pnpm --filter desktop release:build            # node scripts/release-build.js --signed
 *
 * Builds the app (install-electron, electron-vite build), then electron-builder (API, publish never)
 * with electron-builder.config.js's 'unsigned' or 'signed' mode, into apps/desktop/release/:
 * Navette-<v>-mac-apple-silicon.dmg/.zip, their .blockmap files, latest-mac.yml and mac-arm64/Navette.app.
 * Exit 0 iff every one of them exists and latest-mac.yml names the zip and the dmg.
 *
 * --unsigned: ad hoc seal, no notarization, no Keychain access (identity null,
 *   CSC_IDENTITY_AUTO_DISCOVERY=false, every signing and notarization variable removed). No network
 *   once electron-builder's dmgbuild bundle is cached (the first DMG build downloads it).
 * --signed: Developer ID Application identity (CSC_NAME, else auto-discovered in the login
 *   Keychain), hardened runtime, notarized with the App Store Connect API key in APPLE_API_KEY (path
 *   to the .p8), APPLE_API_KEY_ID and APPLE_API_ISSUER, stapled. Checked before anything is built:
 *   a missing value stops here, before electron-builder (and the Keychain) is reached. The values
 *   are never printed. Run through `pnpm release` only; agents and tests use --unsigned.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseEnv } from './release-env.js';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_DIR = path.join(APP_DIR, 'release');
const require = createRequire(path.join(APP_DIR, 'package.json'));

function log(message) {
  console.log(`[release:build] ${message}`);
}

function fail(message, code = 1) {
  console.error(`[release:build] ${message}`);
  process.exit(code);
}

function run(script, args) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: APP_DIR, stdio: 'inherit', env: process.env });
  if (r.status !== 0) fail(`${path.basename(script)} ${args.join(' ')} failed (exit ${r.status ?? r.signal})`);
}

/** A package's bin script, resolved from apps/desktop. */
function bin(pkg, name) {
  const manifest = require.resolve(`${pkg}/package.json`);
  const { bin: bins } = JSON.parse(readFileSync(manifest, 'utf8'));
  const rel = typeof bins === 'string' ? bins : bins?.[name];
  if (!rel) fail(`${pkg} has no "${name}" bin`);
  return path.join(path.dirname(manifest), rel);
}

/** Contract artifacts for `version`, relative to release/. */
function releaseArtifacts(version) {
  const stem = `Navette-${version}-mac-apple-silicon`;
  return [`${stem}.dmg`, `${stem}.dmg.blockmap`, `${stem}.zip`, `${stem}.zip.blockmap`, 'latest-mac.yml', path.join('mac-arm64', 'Navette.app')];
}

// ---------------------------------------------------------------------------
// Mode and preflight: nothing is built before these pass.
// ---------------------------------------------------------------------------

const args = process.argv.slice(2).filter((a) => a !== '--');
const mode = args.length === 1 && args[0] === '--signed' ? 'signed' : args.length === 1 && args[0] === '--unsigned' ? 'unsigned' : undefined;
if (!mode) fail('usage: node scripts/release-build.js --unsigned | --signed', 2);
if (process.platform !== 'darwin') fail('macOS only (the app is built for Apple silicon)', 2);

const checked = releaseEnv(mode, process.env);
if ('error' in checked) fail(checked.error, 2);
// From here on, this process and its children (install-electron, electron-vite, electron-builder) see only the checked environment.
for (const k of Object.keys(process.env)) if (!(k in checked.env)) delete process.env[k];
Object.assign(process.env, checked.env);

const { version } = JSON.parse(readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) fail(`apps/desktop/package.json has no usable version: ${String(version)}`);
const artifacts = releaseArtifacts(version);
log(`${mode} build of Navette ${version} (arm64) into ${RELEASE_DIR}`);

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

// This build's outputs only: a leftover from an earlier run can never pass the final check.
for (const a of artifacts) rmSync(path.join(RELEASE_DIR, a), { recursive: true, force: true });

run(bin('electron', 'install-electron'), []);
run(bin('electron-vite', 'electron-vite'), ['build']);

const { buildConfig } = await import('../electron-builder.config.js');
const { build, Platform, Arch } = (await import('electron-builder')).default;
try {
  await build({
    projectDir: APP_DIR,
    targets: Platform.MAC.createTarget(['dmg', 'zip'], Arch.arm64),
    config: buildConfig(mode),
    publish: 'never',
  });
} catch (err) {
  fail(`electron-builder failed: ${err instanceof Error ? err.message : String(err)}`);
}

// ---------------------------------------------------------------------------
// Check: every contract artifact, and latest-mac.yml naming the zip and the dmg.
// ---------------------------------------------------------------------------

const missing = artifacts.filter((a) => !existsSync(path.join(RELEASE_DIR, a)));
for (const a of artifacts) {
  const p = path.join(RELEASE_DIR, a);
  if (!existsSync(p)) continue;
  const st = statSync(p);
  log(`  ${a}${st.isFile() ? `  ${st.size} bytes` : '/'}`);
}
if (missing.length) fail(`missing after the build: ${missing.join(', ')}`);
const latest = readFileSync(path.join(RELEASE_DIR, 'latest-mac.yml'), 'utf8');
const urls = [...latest.matchAll(/^\s*-?\s*url:\s*(\S+)\s*$/gm)].map((m) => m[1]);
const zip = `Navette-${version}-mac-apple-silicon.zip`;
const dmg = `Navette-${version}-mac-apple-silicon.dmg`;
const mainPath = /^path:\s*(\S+)\s*$/m.exec(latest)?.[1];
if (!urls.includes(zip) || !urls.includes(dmg) || mainPath !== zip) {
  fail(`latest-mac.yml does not name ${zip} and ${dmg} (files[].url: ${urls.join(', ') || 'none'}; path: ${mainPath ?? 'none'})`);
}
log(`ok: ${mode} release artifacts of ${version} in ${RELEASE_DIR}`);
