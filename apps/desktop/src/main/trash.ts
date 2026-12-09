/*
 * Moving a site folder to the macOS Trash (T72: Delete Site), from main. A launch a person made uses
 * Electron's shell.trashItem. A background launch (agents, e2e, drive, screenshot mode) never touches the
 * real Trash: each call is recorded (main exposes the record as `globalThis.__navetteTrash`, like
 * desktop-effects.ts and url-opener.ts) and the folder is moved into `<dataDir>/trash/` instead, so the e2e
 * suite can look inside it. The service has checked the folder (delete-guard.ts) before calling. No
 * Electron import.
 */
import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';

/** One folder a background launch moved into its scratch trash instead of the Trash. */
export interface RecordedTrash {
  path: string;
  movedTo: string;
}

/** Main's name for the record (e2e: `navette.app.evaluate(() => globalThis.__navetteTrash)`). */
export const RECORDED_TRASH_GLOBAL = '__navetteTrash';

/** The scratch trash of a background launch: `<dataDir>/trash`. */
export function scratchTrashDir(dataDir: string): string {
  return path.join(dataDir, 'trash');
}

/**
 * `real` (shell.trashItem) for a launch a person made; for a background launch, a mover into
 * `<dataDir>/trash/<folder name>-<n>` whose `real` is never called. A move across disks fails instead
 * of copying (never a copy-then-delete).
 */
export function trashAdapter(opts: {
  background: boolean;
  real: (folder: string) => Promise<void>;
  dataDir: string;
  log?: (line: string) => void;
  now?: () => number;
}): { trashItem: (folder: string) => Promise<void>; recorded: RecordedTrash[] } {
  const recorded: RecordedTrash[] = [];
  if (!opts.background) return { trashItem: opts.real, recorded };
  const now = opts.now ?? Date.now;
  return {
    recorded,
    trashItem: async (folder) => {
      const dir = scratchTrashDir(opts.dataDir);
      await mkdir(dir, { recursive: true });
      const movedTo = path.join(dir, `${path.basename(folder)}-${now()}`);
      await rename(folder, movedTo);
      recorded.push({ path: folder, movedTo });
      if (recorded.length > 200) recorded.splice(0, recorded.length - 200);
      opts.log?.(`background launch: moved ${path.basename(folder)} into the scratch trash, not the Trash (recorded)`);
    },
  };
}
