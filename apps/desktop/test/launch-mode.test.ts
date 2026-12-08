import { describe, expect, it } from 'vitest';
import { launchMode } from '../src/main/launch-mode.js';
import { splitBundle } from '../e2e/lib/background-app.ts';
import { findings } from '../e2e/lib/visibility.ts';
import type { Sample } from '../e2e/lib/visibility.ts';

describe('launchMode (NAVETTE_BACKGROUND, screenshot mode)', () => {
  it('is a normal, visible launch by default', () => {
    for (const isPackaged of [false, true]) {
      expect(launchMode({ isPackaged, env: {} })).toEqual({ background: false });
      expect(launchMode({ isPackaged, env: { NAVETTE_BACKGROUND: '' } })).toEqual({ background: false });
      expect(launchMode({ isPackaged, env: { NAVETTE_BACKGROUND: ' 0 ' } })).toEqual({ background: false });
      expect(launchMode({ isPackaged, env: { NAVETTE_BACKGROUND: 'false' } })).toEqual({ background: false });
    }
  });

  it('runs in the background with NAVETTE_BACKGROUND=1, packaged or not (it only hides)', () => {
    for (const isPackaged of [false, true]) {
      for (const on of ['1', 'true', 'YES', ' on ']) {
        expect(launchMode({ isPackaged, env: { NAVETTE_BACKGROUND: on } })).toEqual({ background: true });
      }
    }
  });

  it('ignores other values with a warning (stays visible)', () => {
    const r = launchMode({ isPackaged: false, env: { NAVETTE_BACKGROUND: 'hidden' } });
    expect(r.background).toBe(false);
    expect(r.warning).toMatch(/NAVETTE_BACKGROUND=hidden ignored/);
  });

  it('screenshot mode is dev-only and always runs in the background', () => {
    expect(launchMode({ isPackaged: false, env: { NAVETTE_SCREENSHOT_DIR: ' /tmp/shots ' } })).toEqual({ background: true, screenshotDir: '/tmp/shots' });
    expect(launchMode({ isPackaged: false, env: { NAVETTE_SCREENSHOT_DIR: '/tmp/shots', NAVETTE_BACKGROUND: '0' } })).toEqual({
      background: true,
      screenshotDir: '/tmp/shots',
    });
    expect(launchMode({ isPackaged: false, env: { NAVETTE_SCREENSHOT_DIR: '  ' } })).toEqual({ background: false });
    expect(launchMode({ isPackaged: true, env: { NAVETTE_SCREENSHOT_DIR: '/tmp/shots' } })).toEqual({ background: false });
  });
});

describe('agent launch helpers (e2e/lib)', () => {
  it('splitBundle finds the .app bundle of a macOS executable', () => {
    expect(splitBundle('/a b/Electron.app/Contents/MacOS/Electron')).toEqual({ bundle: '/a b/Electron.app', rel: 'Contents/MacOS/Electron' });
    expect(splitBundle('/x/release/mac-arm64/Navette.app/Contents/MacOS/Navette')).toEqual({
      bundle: '/x/release/mac-arm64/Navette.app',
      rel: 'Contents/MacOS/Navette',
    });
    expect(splitBundle('/usr/local/bin/electron')).toBeUndefined();
  });

  it('findings flags an on-screen window, a Dock icon and the frontmost app, for the watched pids only', () => {
    const base: Sample = {
      at: 1,
      front: { name: 'Brave Browser', pid: 10 },
      apps: [
        { name: 'Brave Browser', pid: 10, type: 'Foreground', front: true },
        { name: 'Electron', pid: 20, type: 'BackgroundOnly', front: false },
      ],
      windows: [{ pid: 10, owner: 'Brave Browser', layer: 0, bounds: { X: 0, Y: 0, Width: 800, Height: 600 } }],
    };
    expect(findings(base, [20])).toEqual([]);
    const visible: Sample = {
      ...base,
      front: { name: 'Electron', pid: 20 },
      apps: [{ name: 'Electron', pid: 20, type: 'Foreground', front: true }],
      windows: [{ pid: 20, owner: 'Electron', layer: 0, bounds: { X: 10, Y: 20, Width: 1240, Height: 800 } }],
    };
    expect(findings(visible, [20]).map((f) => f.what)).toEqual(['on-screen window', 'dock icon', 'frontmost']);
    expect(findings(visible, [99])).toEqual([]);
  });
});
