/*
 * Agent and test launches of a packaged Navette never reach the login Keychain (T38 #7): they all go
 * through e2e/lib/packaged-app.ts, which adds --use-mock-keychain (the cookie-encryption fuse would
 * otherwise read or create "Navette Safe Storage" there) and runs the LSUIElement clone.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_PACKAGED_SWITCHES, packagedLaunch } from '../e2e/lib/packaged-app.ts';

const APP_DIR = path.resolve(import.meta.dirname, '..');
const HELPER = path.join('e2e', 'lib', 'packaged-app.ts');

async function sources(dir: string, ext: RegExp): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(APP_DIR, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(rel, ext)));
    else if (ext.test(entry.name)) out.push(rel);
  }
  return out;
}

/** Code without comments (the switch and the bundle layout may be explained anywhere). */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('packaged launches by agents and tests', () => {
  it('always carry --use-mock-keychain first and run the LSUIElement clone', () => {
    const seen: string[] = [];
    const launch = packagedLaunch(['--remote-debugging-pipe', '--use-mock-keychain'], {
      binary: '/x/Navette.app/Contents/MacOS/Navette',
      toBackground: (exe) => {
        seen.push(exe);
        return `/clone/${path.basename(exe)}`;
      },
    });
    expect(AGENT_PACKAGED_SWITCHES).toEqual(['--use-mock-keychain']);
    expect(launch).toEqual({ executable: '/clone/Navette', args: ['--use-mock-keychain', '--remote-debugging-pipe'] });
    expect(seen).toEqual(['/x/Navette.app/Contents/MacOS/Navette']);
    expect(packagedLaunch([], { toBackground: (exe) => exe }).args).toEqual(['--use-mock-keychain']);
  });

  it('only go through e2e/lib/packaged-app.ts (no other file in e2e/ or scripts/ names the executable or the switch)', async () => {
    const files = [...(await sources('e2e', /\.ts$/)), ...(await sources('scripts', /\.(?:js|mjs|ts)$/))];
    expect(files).toContain(HELPER);
    expect(files).toContain(path.join('e2e', 'packaged.spec.ts'));
    const offenders: string[] = [];
    for (const rel of files) {
      if (rel === HELPER) continue;
      const text = code(await readFile(path.join(APP_DIR, rel), 'utf8'));
      // The executable inside a bundle ('Contents', 'MacOS', 'Navette' or Contents/MacOS/Navette), the switch,
      // or `open` (Launch Services would start the bundle without it).
      if (/['"`]MacOS['"`]|Contents\/MacOS\/Navette|use-mock-keychain|\/usr\/bin\/open\b/.test(text)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
    const spec = await readFile(path.join(APP_DIR, 'e2e', 'packaged.spec.ts'), 'utf8');
    expect(spec).toMatch(/from '\.\/lib\/packaged-app\.ts'/);
    expect(spec).toMatch(/packagedLaunch\(/);
  });
});
