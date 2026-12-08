/**
 * Desktop build (contract: .teams/shared/CONTRACTS.md#release) and artifact verification.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import type { BuildMode, Ctx } from './context.ts';
import { displayCommand } from './exec.ts';

export const RELEASE_DIR = 'apps/desktop/release';
export const APP_REL = 'mac-arm64/Navette.app';

/** Base name (no extension) shared by the dmg/zip artifacts for a given version. */
export function artifactBase(v: string): string {
  return `Navette-${v}-mac-apple-silicon`;
}

/** The 5 files uploaded to the GitHub Release, under these exact names. */
export function uploadNames(v: string): string[] {
  const base = artifactBase(v);
  const dmg = `${base}.dmg`;
  const zip = `${base}.zip`;
  return [dmg, `${dmg}.blockmap`, zip, `${zip}.blockmap`, 'latest-mac.yml'];
}

/**
 * Child env for the desktop build: process env minus CSC_LINK, CSC_KEY_PASSWORD and any APPLE_*.
 * Signed: + CSC_NAME (from NAVETTE_MAC_IDENTITY, if set) and the APPLE_API_* notary values.
 * Unsigned: + CSC_IDENTITY_AUTO_DISCOVERY=false, and no CSC_NAME.
 */
export function buildEnv(
  base: NodeJS.ProcessEnv,
  mode: BuildMode,
  notary?: { keyPath: string; keyId: string; issuer: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k === 'CSC_LINK' || k === 'CSC_KEY_PASSWORD' || k.startsWith('APPLE_')) continue;
    if (mode === 'unsigned' && k === 'CSC_NAME') continue;
    env[k] = v;
  }
  if (mode === 'unsigned') {
    env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    return env;
  }
  if (!notary) throw new Error('signed build without notary values');
  const identity = base.NAVETTE_MAC_IDENTITY?.trim();
  if (identity) env.CSC_NAME = identity;
  env.APPLE_API_KEY = notary.keyPath;
  env.APPLE_API_KEY_ID = notary.keyId;
  env.APPLE_API_ISSUER = notary.issuer;
  return env;
}

/** latest-mac.yml line scan: `version: <v>` and references to the zip and the dmg. */
export function checkLatestYml(text: string, v: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const unq = (s: string) => s.replace(/^(['"])(.*)\1$/, '$2');
  const value = (l: string, key: string) => (l.startsWith(`${key}:`) ? unq(l.slice(key.length + 1).trim()) : null);
  const refs = lines.map((l) => value(l.replace(/^-\s+/, ''), 'url') ?? value(l, 'path')).filter((x): x is string => x !== null);
  const problems: string[] = [];
  if (!lines.some((l) => value(l, 'version') === v)) problems.push(`latest-mac.yml: no "version: ${v}" line`);
  const base = artifactBase(v);
  for (const name of [`${base}.zip`, `${base}.dmg`]) {
    if (!refs.includes(name)) problems.push(`latest-mac.yml: does not reference ${name}`);
  }
  return problems;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export interface BuildOutput {
  appPath: string;
  dmgPath: string;
  /** Absolute paths of the 5 uploaded files. */
  files: string[];
  /** `<sha256>  <name>` lines. */
  checksums: string[];
}

/** Delete apps/desktop/release and run the desktop build. Throws if it fails. */
export async function runDesktopBuild(ctx: Ctx, mode: BuildMode, env: NodeJS.ProcessEnv): Promise<void> {
  rmSync(path.join(ctx.deps.repoRoot, RELEASE_DIR), { recursive: true, force: true });
  const build = ctx.deps.desktop.build(mode);
  const label = build.label ?? displayCommand(build.cmd, build.args);
  ctx.out(`  → ${label}`);
  const r = await ctx.run(build.cmd, build.args, { relay: true, env });
  if (r.code !== 0) throw new Error(`desktop build failed (exit ${r.code}): ${label}`);
  ctx.ok('desktop build');
}

/**
 * Check the artifacts and latest-mac.yml, read the fuses back, verify signature and notarization
 * (signed mode only) and hash the 5 uploads. Throws on the first problem.
 *
 * The dmg itself is unsigned by design (only the app is signed, notarized and stapled), so signed
 * mode checks codesign/spctl/stapler on the built app, then extracts the zip with `ditto` and
 * checks codesign/stapler on the app inside it too. No signature check runs on the dmg.
 */
export async function verifyArtifacts(ctx: Ctx, version: string, mode: BuildMode): Promise<BuildOutput> {
  const releaseDir = path.join(ctx.deps.repoRoot, RELEASE_DIR);
  const names = uploadNames(version);
  const files = names.map((n) => path.join(releaseDir, n));
  const appPath = path.join(releaseDir, APP_REL);
  const missing = [...names, APP_REL].filter((n) => !existsSync(path.join(releaseDir, n)));
  if (missing.length > 0) throw new Error(`missing artifacts in ${RELEASE_DIR}: ${missing.join(', ')}`);
  if (!statSync(appPath).isDirectory()) throw new Error(`${RELEASE_DIR}/${APP_REL} is not an app bundle`);
  const ymlProblems = checkLatestYml(readFileSync(path.join(releaseDir, 'latest-mac.yml'), 'utf8'), version);
  if (ymlProblems.length > 0) throw new Error(ymlProblems.join('; '));
  ctx.ok('artifacts present, latest-mac.yml consistent');

  const fuses = ctx.deps.desktop.fusesCheck(appPath);
  const fr = await ctx.run(fuses.cmd, fuses.args, { relay: true });
  if (fr.code !== 0) throw new Error(`fuses check failed (exit ${fr.code})`);
  ctx.ok('fuses read back');

  const dmgPath = files[0]!;
  const zipPath = files[2]!;
  if (mode === 'signed') {
    const checks: Array<[string, string[]]> = [
      ['codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]],
      ['spctl', ['--assess', '--type', 'execute', '--verbose', appPath]],
      ['xcrun', ['stapler', 'validate', appPath]],
    ];
    for (const [cmd, args] of checks) {
      const short = `${cmd} ${args.slice(0, -1).join(' ')} ${path.basename(args[args.length - 1]!)}`;
      const c = await ctx.run(cmd, args, { relay: true });
      if (c.code !== 0) throw new Error(`${short} failed (exit ${c.code})`);
      ctx.ok(short);
    }

    const extractDir = mkdtempSync(path.join(ctx.deps.tmpDir, 'navette-zip-'));
    try {
      const ditto = await ctx.run('ditto', ['-x', '-k', zipPath, extractDir], { relay: true });
      if (ditto.code !== 0) throw new Error(`ditto -x -k ${path.basename(zipPath)} failed (exit ${ditto.code})`);
      const zipAppPath = path.join(extractDir, 'Navette.app');
      if (!existsSync(zipAppPath) || !statSync(zipAppPath).isDirectory()) throw new Error('zip does not contain Navette.app');

      const zipChecks: Array<[string, string[]]> = [
        ['codesign', ['--verify', '--deep', '--strict', '--verbose=2', zipAppPath]],
        ['xcrun', ['stapler', 'validate', zipAppPath]],
      ];
      for (const [cmd, args] of zipChecks) {
        const short = `${cmd} ${args.slice(0, -1).join(' ')} ${path.basename(args[args.length - 1]!)} (zip)`;
        const c = await ctx.run(cmd, args, { relay: true });
        if (c.code !== 0) throw new Error(`${short} failed (exit ${c.code})`);
        ctx.ok(short);
      }
    } finally {
      rmSync(extractDir, { recursive: true, force: true });
    }
  }

  const checksums: string[] = [];
  for (const f of files) checksums.push(`${await sha256File(f)}  ${path.basename(f)}`);
  return { appPath, dmgPath, files, checksums };
}
