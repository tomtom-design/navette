/*
 * Main window size/position persistence: `<dataDir>/window-state.json`, validated on read and
 * clamped to the displays that exist now. No Electron import: the window is passed in.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const WindowStateSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  maximized: z.boolean().default(false),
  fullScreen: z.boolean().default(false),
});
export type WindowState = z.infer<typeof WindowStateSchema>;

/** A saved window must overlap a display's work area by at least this much (px) in both directions. */
export const MIN_VISIBLE = 100;

function overlap(a: Rect, b: Rect): { width: number; height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Saved state → bounds to open the window with, or `undefined` for the default centered window:
 * when nothing valid is saved, or the saved bounds are (nearly) off every current display (a
 * monitor was unplugged, resolutions changed). Otherwise the window goes on the display it
 * overlaps most, shrunk to fit its work area (never below `min` unless the display is smaller)
 * and moved fully inside it.
 */
export function restoreWindowState(saved: unknown, workAreas: readonly Rect[], min: { width: number; height: number }): WindowState | undefined {
  const parsed = WindowStateSchema.safeParse(saved);
  if (!parsed.success) return undefined;
  const state = parsed.data;
  let best: { area: Rect; size: number } | undefined;
  for (const area of workAreas) {
    const o = overlap(state, area);
    if (o.width < Math.min(MIN_VISIBLE, state.width) || o.height < Math.min(MIN_VISIBLE, state.height)) continue;
    const size = o.width * o.height;
    if (!best || size > best.size) best = { area, size };
  }
  if (!best) return undefined;
  const { area } = best;
  const width = Math.min(Math.max(state.width, min.width), area.width);
  const height = Math.min(Math.max(state.height, min.height), area.height);
  return {
    x: clamp(state.x, area.x, area.x + area.width - width),
    y: clamp(state.y, area.y, area.y + area.height - height),
    width,
    height,
    maximized: state.maximized,
    fullScreen: state.fullScreen,
  };
}

/** `<dataDir>/window-state.json`. Synchronous: the last save happens while the window closes. */
export class WindowStateStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'window-state.json');
  }

  /** Raw JSON (validated by `restoreWindowState`), `undefined` when missing or unreadable. */
  load(): unknown {
    try {
      return JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch {
      return undefined;
    }
  }

  save(state: WindowState): void {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
      renameSync(tmp, this.filePath);
    } catch (err) {
      console.warn('[navette] could not save the window state', err);
    }
  }
}

/** The slice of BrowserWindow the tracker uses. */
export interface TrackedWindow {
  on(event: 'resize' | 'move' | 'maximize' | 'unmaximize' | 'enter-full-screen' | 'leave-full-screen' | 'close' | 'closed', listener: () => void): unknown;
  getNormalBounds(): Rect;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  isDestroyed(): boolean;
}

/** Save the window's normal bounds and maximized/full-screen flags on change (debounced) and on close. */
export function trackWindowState(win: TrackedWindow, save: (state: WindowState) => void, delayMs = 400): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const snapshot = (): WindowState => {
    const b = win.getNormalBounds();
    return {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
      maximized: win.isMaximized(),
      fullScreen: win.isFullScreen(),
    };
  };
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!win.isDestroyed()) save(snapshot());
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
  };
  for (const event of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const) win.on(event, schedule);
  win.on('close', flush);
  win.on('closed', () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  });
}
