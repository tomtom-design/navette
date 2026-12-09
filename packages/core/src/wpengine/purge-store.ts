/*
 * Remembers the last WP Engine page-cache purge per install, so a push does not request a second one
 * within WP Engine's own limit (one page-cache purge per install every 300 s) and draw a 429 for it.
 * Not the registry: a small file in the data dir, atomic, mode 0600, zod-validated. A damaged file is
 * treated as empty rather than thrown: this is a cache (losing it only costs one avoidable purge
 * attempt), never a pin that must not be silently dropped.
 *
 * No process-wide cache: the file is read fresh on every call, and a write re-reads it immediately
 * before merging, so the desktop app and the CLI (or two installs recorded a few seconds apart) never
 * overwrite each other's entries.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteFile, isNotFound } from '../util/fs.js';

const WpePurgeTimesSchema = z.record(z.string(), z.object({ page: z.number().optional() }));
export type WpePurgeTimes = z.infer<typeof WpePurgeTimesSchema>;

/** `<dataDir>/wpe-purges.json`. */
export function wpePurgesFile(dataDir: string): string {
  return path.join(dataDir, 'wpe-purges.json');
}

async function readWpePurgeTimes(file: string): Promise<WpePurgeTimes> {
  try {
    const parsed = WpePurgeTimesSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    if (parsed.success) return parsed.data;
    // Valid JSON but the wrong shape: treated as empty, same as a parse failure below.
    return {};
  } catch (err) {
    if (!isNotFound(err)) {
      // Unreadable or not JSON: ignored (a cache, not a pin).
    }
    return {};
  }
}

/**
 * Seconds since `install`'s last recorded page-cache purge; `undefined` when none is recorded, or the
 * stored time is not a finite number or is in the future (a clock that ran ahead when it was recorded,
 * or a hand-edited/corrupt value) — treated as no record rather than suppressing purges indefinitely.
 */
export async function secondsSinceWpePagePurge(dataDir: string, install: string, nowMs: number): Promise<number | undefined> {
  const data = await readWpePurgeTimes(wpePurgesFile(dataDir));
  const last = data[install]?.page;
  if (last === undefined || !Number.isFinite(last) || last > nowMs) return undefined;
  return Math.round((nowMs - last) / 1000);
}

/** Record a page-cache purge attempt (success or 429) for `install`, on disk (best effort), merged with whatever is there now. */
export async function recordWpePagePurge(dataDir: string, install: string, nowMs: number): Promise<void> {
  const file = wpePurgesFile(dataDir);
  const data = await readWpePurgeTimes(file);
  const next: WpePurgeTimes = { ...data, [install]: { ...data[install], page: nowMs } };
  await atomicWriteFile(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 }).catch(() => undefined);
}
