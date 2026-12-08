import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withToolPaths } from '../src/main/env.js';
import { restoreWindowState, trackWindowState, WindowStateStore } from '../src/main/window-state.js';
import type { Rect, WindowState } from '../src/main/window-state.js';

const MIN = { width: 920, height: 600 };
/** Built-in 1512×982 display (menu bar 37 px) and a 2560×1440 monitor to its right. */
const LAPTOP: Rect = { x: 0, y: 37, width: 1512, height: 945 };
const MONITOR: Rect = { x: 1512, y: -200, width: 2560, height: 1415 };

describe('restoreWindowState', () => {
  it('keeps bounds that fit on a display', () => {
    const saved = { x: 100, y: 80, width: 1240, height: 800, maximized: false, fullScreen: false };
    expect(restoreWindowState(saved, [LAPTOP], MIN)).toEqual(saved);
  });

  it('keeps the maximized and full-screen flags, defaulting them when absent', () => {
    expect(restoreWindowState({ x: 0, y: 37, width: 1000, height: 700, maximized: true }, [LAPTOP], MIN)).toMatchObject({ maximized: true, fullScreen: false });
    expect(restoreWindowState({ x: 0, y: 37, width: 1000, height: 700, fullScreen: true }, [LAPTOP], MIN)).toMatchObject({ maximized: false, fullScreen: true });
  });

  it('falls back to the default window when nothing valid is saved', () => {
    for (const saved of [undefined, null, 'x', [], {}, { x: 0, y: 0, width: 0, height: 600 }, { x: 0.5, y: 0, width: 900, height: 600 }, { x: 0, y: 0, width: '900', height: 600 }]) {
      expect(restoreWindowState(saved, [LAPTOP], MIN), JSON.stringify(saved)).toBeUndefined();
    }
  });

  it('falls back when the window is off every display (monitor unplugged)', () => {
    const onMonitor = { x: 2400, y: 100, width: 1240, height: 800 };
    expect(restoreWindowState(onMonitor, [LAPTOP, MONITOR], MIN)).toMatchObject(onMonitor);
    expect(restoreWindowState(onMonitor, [LAPTOP], MIN)).toBeUndefined();
    expect(restoreWindowState(onMonitor, [], MIN)).toBeUndefined();
  });

  it('falls back when only a sliver would be visible', () => {
    // 60 px of the window's left edge on the laptop screen: not enough to grab it.
    expect(restoreWindowState({ x: 1452, y: 100, width: 1240, height: 800 }, [LAPTOP], MIN)).toBeUndefined();
    // Title bar above the top of the screen with only 50 px left visible.
    expect(restoreWindowState({ x: 100, y: -713, width: 1240, height: 800 }, [LAPTOP], MIN)).toBeUndefined();
  });

  it('moves a partly visible window fully inside the display it overlaps most', () => {
    expect(restoreWindowState({ x: 900, y: 600, width: 1240, height: 800 }, [LAPTOP], MIN)).toEqual({
      x: 1512 - 1240,
      y: 37 + 945 - 800,
      width: 1240,
      height: 800,
      maximized: false,
      fullScreen: false,
    });
    // Straddling both screens, mostly on the monitor: snapped onto the monitor.
    expect(restoreWindowState({ x: 1300, y: 0, width: 1240, height: 800 }, [LAPTOP, MONITOR], MIN)).toMatchObject({ x: 1512, y: 0 });
  });

  it('shrinks a window larger than the display (resolution changed) but not below the minimum', () => {
    expect(restoreWindowState({ x: 0, y: 0, width: 2400, height: 1400 }, [LAPTOP], MIN)).toMatchObject({ x: 0, y: 37, width: 1512, height: 945 });
    expect(restoreWindowState({ x: 10, y: 50, width: 400, height: 300 }, [LAPTOP], MIN)).toMatchObject({ width: 920, height: 600 });
  });
});

describe('WindowStateStore', () => {
  it('round-trips the state and treats a missing or corrupt file as nothing saved', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-window-'));
    const store = new WindowStateStore(dir);
    expect(store.load()).toBeUndefined();
    const state: WindowState = { x: 10, y: 50, width: 1000, height: 700, maximized: true, fullScreen: false };
    store.save(state);
    expect(JSON.parse(await readFile(path.join(dir, 'window-state.json'), 'utf8'))).toEqual(state);
    expect(restoreWindowState(store.load(), [LAPTOP], MIN)).toEqual(state);
    await writeFile(store.filePath, '{not json');
    expect(store.load()).toBeUndefined();
  });
});

describe('trackWindowState', () => {
  afterEach(() => vi.useRealTimers());

  class FakeWindow extends EventEmitter {
    bounds: Rect = { x: 10, y: 50, width: 1000, height: 700 };
    maximized = false;
    destroyed = false;
    getNormalBounds = () => this.bounds;
    isMaximized = () => this.maximized;
    isFullScreen = () => false;
    isDestroyed = () => this.destroyed;
  }

  it('saves once after a burst of moves, and right away on close', () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const saved: WindowState[] = [];
    trackWindowState(win, (s) => saved.push(s), 400);
    for (let i = 0; i < 5; i++) {
      win.bounds = { ...win.bounds, x: 10 + i * 10.4 };
      win.emit('move');
    }
    vi.advanceTimersByTime(399);
    expect(saved).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(saved).toEqual([{ x: 52, y: 50, width: 1000, height: 700, maximized: false, fullScreen: false }]);

    win.maximized = true;
    win.emit('maximize');
    win.emit('close');
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ maximized: true });
    vi.advanceTimersByTime(1000);
    expect(saved).toHaveLength(2); // the pending save was flushed, not repeated
  });

  it('never reads a destroyed window', () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const save = vi.fn();
    trackWindowState(win, save, 400);
    win.emit('resize');
    win.destroyed = true;
    win.emit('closed');
    vi.advanceTimersByTime(1000);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('withToolPaths', () => {
  it("appends Homebrew's folders to launchd's minimal PATH", () => {
    expect(withToolPaths('/usr/bin:/bin:/usr/sbin:/sbin')).toBe('/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin');
    expect(withToolPaths(undefined)).toBe('/opt/homebrew/bin:/usr/local/bin');
  });

  it('keeps an existing order and adds nothing twice', () => {
    const shellPath = '/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/local/bin';
    expect(withToolPaths(shellPath)).toBe(shellPath);
    expect(withToolPaths('/usr/local/bin::/usr/bin')).toBe('/usr/local/bin:/usr/bin:/opt/homebrew/bin');
  });
});
