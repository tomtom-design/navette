/*
 * Remembers the last WP Engine page-cache purge per install, so a push does not request a second one
 * within WP Engine's own limit (one page-cache purge per install every 300 s) and draw a 429 for it.
 * Not the registry: a small file in the data dir, atomic, mode 0600, zod-validated. A damaged file is
 * treated as empty rather than thrown: this is a cache (losing it only costs one avoidable purge
 * attempt), never a pin that must not be silently dropped.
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

/** Per-file in-memory cache, so repeated purges in the same process do not re-read the file each time. */
const memory = new Map<string, WpePurgeTimes>();

async function readWpePurgeTimes(file: string): Promise<WpePurgeTimes> {
  const cached = memory.get(file);
  if (cached) return cached;
  let data: WpePurgeTimes = {};
  try {
    const parsed = WpePurgeTimesSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    if (parsed.success) data = parsed.data;
    // Valid JSON but the wrong shape: treated as empty, same as a parse failure below.
  } catch (err) {
    if (!isNotFound(err)) {
      // Unreadable or not JSON: ignored (a cache, not a pin).
    }
  }
  memory.set(file, data);
  return data;
}

/** Seconds since `install`'s last recorded page-cache purge; `undefined` when none is recorded. */
export async function secondsSinceWpePagePurge(dataDir: string, install: string, nowMs: number): Promise<number | undefined> {
  const data = await readWpePurgeTimes(wpePurgesFile(dataDir));
  const last = data[install]?.page;
  return last === undefined ? undefined : Math.max(0, Math.round((nowMs - last) / 1000));
}

/** Record a page-cache purge attempt (success or 429) for `install`, in memory and (best effort) on disk. */
export async function recordWpePagePurge(dataDir: string, install: string, nowMs: number): Promise<void> {
  const file = wpePurgesFile(dataDir);
  const data = await readWpePurgeTimes(file);
  const next: WpePurgeTimes = { ...data, [install]: { ...data[install], page: nowMs } };
  memory.set(file, next);
  await atomicWriteFile(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 }).catch(() => undefined);
}
