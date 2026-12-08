/*
 * Regression test for T59: scanAppTree's Promise.all(entries.map(...)) walk races concurrent
 * `count += await walk(p)` / `scan.bytes += (await lstat(p)).size` updates (read the left side
 * before the await resolves, so parallel writers clobber each other's totals). Repeated scans of
 * a large, nested tree must report exact, deterministic bytes/files/filesUnder every time.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanAppTree } from '../src/index.js';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-scan-app-tree-'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** Writes `count` files of distinct, known sizes under `dir`; returns their total bytes. */
async function makeFiles(dir: string, count: number, startIndex: number): Promise<number> {
  await mkdir(dir, { recursive: true });
  let total = 0;
  for (let i = 0; i < count; i++) {
    const size = 1024 + startIndex + i; // every file a different, known size
    await writeFile(path.join(dir, `file-${i}.bin`), Buffer.alloc(size, 'x'));
    total += size;
  }
  return total;
}

describe('scanAppTree: concurrent walk reports exact totals', () => {
  it('bytes, files and filesUnder are exact and deterministic across repeated scans (150 files, 6 folders)', async () => {
    const root = path.join(base, 'app');
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const c = path.join(root, 'c');
    const d = path.join(c, 'd');
    const e = path.join(d, 'e');
    const f = path.join(root, 'f');

    const aBytes = await makeFiles(a, 25, 0);
    const bBytes = await makeFiles(b, 25, 25);
    const eBytes = await makeFiles(e, 25, 50); // c/d/e: leaf
    const dBytes = await makeFiles(d, 25, 75); // c/d: own 25 + e's 25 under it
    const cBytes = await makeFiles(c, 25, 100); // c: own 25 + d's 50 under it
    const fBytes = await makeFiles(f, 25, 125);
    const bytes = aBytes + bBytes + eBytes + dBytes + cBytes + fBytes;

    const expectedFilesUnder = new Map<string, number>([
      [a, 25],
      [b, 25],
      [e, 25],
      [d, 50],
      [c, 75],
      [f, 25],
      [root, 150],
    ]);

    for (let attempt = 0; attempt < 5; attempt++) {
      const scan = await scanAppTree(root);
      expect(scan.bytes).toBe(bytes);
      expect(scan.files).toBe(150);
      for (const [dir, count] of expectedFilesUnder) {
        expect(scan.filesUnder.get(dir)).toBe(count);
      }
    }
  });
});
