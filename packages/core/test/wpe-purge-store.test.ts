/* wpengine/purge-store.ts in isolation: future/invalid timestamps, and no process-wide cache across writes. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordWpePagePurge, secondsSinceWpePagePurge, wpePurgesFile } from '../src/index.js';

let dir: string;
let dataDir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-purge-store-'));
  dataDir = path.join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('wpengine/purge-store', () => {
  it('a normal past time is read back as seconds-ago', async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await writeFile(wpePurgesFile(dataDir), JSON.stringify({ acmestg: { page: now - 60_000 } }));
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now)).toBe(60);
  });

  it('a purge time in the future is treated as no record, not clamped to 0', async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await writeFile(wpePurgesFile(dataDir), JSON.stringify({ acmestg: { page: now + 60_000 } }));
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now)).toBeUndefined();
  });

  it('an invalid (non-finite) purge time is treated as no record', async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await writeFile(wpePurgesFile(dataDir), '{"acmestg": {"page": "not-a-number"}}');
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now)).toBeUndefined();

    await writeFile(wpePurgesFile(dataDir), JSON.stringify({ acmestg: { page: Number.POSITIVE_INFINITY } }));
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now)).toBeUndefined();
  });

  it('a corrupt file is treated as empty, not as a record for any install', async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await writeFile(wpePurgesFile(dataDir), '{ not valid json');
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now)).toBeUndefined();
  });

  it('reads the file fresh on every call: a write made directly to the file (another process) is seen immediately, with no stale in-memory snapshot', async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await recordWpePagePurge(dataDir, 'acmestg', now);
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now + 1000)).toBe(1);

    // Simulate a second process (or a hand edit) overwriting the file directly, bypassing this store's write path.
    await writeFile(wpePurgesFile(dataDir), JSON.stringify({ acmestg: { page: now + 10_000 } }));
    // If a process-wide cache were still in play, this would still read the first (now-1000ms-old) value.
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now + 10_000)).toBe(0); // the new time is exactly "now"
    expect(await secondsSinceWpePagePurge(dataDir, 'acmestg', now + 11_000)).toBe(1);
  });

  it('two installs recorded from "different processes" (a direct file write between two record calls) both survive', async () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    await recordWpePagePurge(dataDir, 'acmestg', now);

    // "Another process" (e.g. the desktop app, or the CLI) writes a different install directly to disk,
    // without going through this store's in-process state.
    const onDiskAfterFirst = JSON.parse(await readFile(wpePurgesFile(dataDir), 'utf8')) as Record<string, { page: number }>;
    onDiskAfterFirst.acmeprod = { page: now + 1000 };
    await writeFile(wpePurgesFile(dataDir), JSON.stringify(onDiskAfterFirst));

    // This store records a third install; it must merge with what's on disk, not overwrite it from a stale snapshot.
    await recordWpePagePurge(dataDir, 'acmedev', now + 2000);

    const final = JSON.parse(await readFile(wpePurgesFile(dataDir), 'utf8')) as Record<string, { page: number }>;
    expect(Object.keys(final).sort()).toEqual(['acmedev', 'acmeprod', 'acmestg']);
    expect(final.acmestg?.page).toBe(now);
    expect(final.acmeprod?.page).toBe(now + 1000);
    expect(final.acmedev?.page).toBe(now + 2000);
  });
});
