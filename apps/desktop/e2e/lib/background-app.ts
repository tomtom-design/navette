/*
 * Agent launches run a copy of the app bundle whose Info.plist says LSUIElement=YES, so macOS
 * registers the process as a UI element from its first instant: no Dock icon, not even the brief
 * one an unmodified bundle shows before the app's own NAVETTE_BACKGROUND=1 code switches its
 * activation policy (about 100 ms after launch, measured). The copy is an APFS clone (`cp -c`:
 * instant, no disk used until the original changes), cached per bundle build in
 * apps/desktop/node_modules/.cache (not the OS temp dir: under /var/folders the sandbox that agent
 * shells run in refuses Chromium's sandbox extension for the bundle).
 * The dev Electron's Info.plist is not bound to its (linker) signature, so the edit keeps it valid;
 * a bundle that binds it (the packaged app, sealed ad hoc by scripts/after-pack.js) is re-sealed
 * ad hoc. Anything else (another OS, a failed clone) falls back to the original executable:
 * NAVETTE_BACKGROUND=1 still hides everything but that first flash.
 *
 * Plain-node compatible: erasable TypeScript only.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the clones live: `apps/desktop/node_modules/.cache/navette-background-apps/<Bundle>-<build key>/<Bundle>.app`. */
export const BACKGROUND_APPS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '.cache', 'navette-background-apps');
const READY = '.navette-ready';
/**
 * Clones of another build of the same bundle are removed once this old: a rebuilt bundle no longer
 * shares blocks with its old clone (~250 MB), and a running agent may still use a recent one.
 */
const STALE_MS = 60 * 60 * 1000;

/** `/x/Foo.app/Contents/MacOS/Foo` → `{ bundle: '/x/Foo.app', rel: 'Contents/MacOS/Foo' }`. */
export function splitBundle(executable: string): { bundle: string; rel: string } | undefined {
  const m = /^(.*?\.app)\/(Contents\/MacOS\/[^/]+)$/.exec(executable);
  return m ? { bundle: m[1]!, rel: m[2]! } : undefined;
}

/** Changes whenever the bundle is rebuilt or reinstalled (path, Info.plist and executable stats). */
function buildKey(bundle: string, rel: string): string {
  const parts = [bundle];
  for (const f of ['Contents/Info.plist', rel]) {
    const st = statSync(path.join(bundle, f));
    parts.push(`${st.size}:${st.mtimeMs}`);
  }
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 12);
}

/** Whether the bundle's signature covers its Info.plist (`codesign -dv` reports "Info.plist=not bound" otherwise). */
function infoPlistBound(bundle: string): boolean {
  const r = spawnSync('/usr/bin/codesign', ['-dv', bundle], { encoding: 'utf8' });
  // Non-zero: unsigned, nothing to keep valid.
  return r.status === 0 && !/Info\.plist=not bound/.test(r.stderr);
}

function removeStaleClones(cacheDir: string, name: string, keep: string): void {
  for (const entry of readdirSync(cacheDir)) {
    const dir = path.join(cacheDir, entry);
    if (dir === keep || !entry.startsWith(`${name}-`)) continue;
    try {
      if (Date.now() - statSync(dir).mtimeMs > STALE_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      // another agent removed it
    }
  }
}

/**
 * The executable inside a cached LSUIElement clone of `executable`'s app bundle, or `executable`
 * itself when that is not possible (warning on stderr).
 */
export function backgroundExecutable(executable: string, cacheDir: string = BACKGROUND_APPS_DIR): string {
  const split = process.platform === 'darwin' ? splitBundle(executable) : undefined;
  if (!split) return executable;
  const { bundle, rel } = split;
  const name = path.basename(bundle, '.app');
  try {
    mkdirSync(cacheDir, { recursive: true });
    const dir = path.join(cacheDir, `${name}-${buildKey(bundle, rel)}`);
    const clone = path.join(dir, `${name}.app`);
    if (!existsSync(path.join(dir, READY))) {
      // Built aside then renamed into place: parallel agents never see a half-made clone.
      const tmp = mkdtempSync(path.join(cacheDir, `.${name}-`));
      try {
        const copy = path.join(tmp, `${name}.app`);
        execFileSync('/bin/cp', ['-cR', bundle, copy], { stdio: 'ignore' });
        execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'YES', path.join(copy, 'Contents', 'Info.plist')], { stdio: 'ignore' });
        if (infoPlistBound(bundle)) {
          execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements,flags,runtime', copy], { stdio: 'ignore' });
        }
        writeFileSync(path.join(tmp, READY), `${bundle}\n`);
        try {
          renameSync(tmp, dir);
        } catch {
          if (!existsSync(path.join(dir, READY))) throw new Error(`could not move the clone into ${dir}`);
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      removeStaleClones(cacheDir, name, dir);
    }
    return path.join(clone, rel);
  } catch (err) {
    console.warn(`[navette] no LSUIElement copy of ${bundle} (${err instanceof Error ? err.message : String(err)}): using it as is`);
    return executable;
  }
}
