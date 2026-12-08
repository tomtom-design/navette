import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDumpSink, DumpSanitizer, inspectDumpFile, sanitizeDumpFile } from '../src/index.js';

const SANDBOX = '/*M!999999\\- enable the sandbox mode */ \n';
const BODY = '-- MariaDB dump 10.20\nCREATE TABLE `wp_posts` (id int);\nINSERT INTO `wp_posts` VALUES (1);\n-- Dump completed on 2026-12-07 17:57:05\n';

async function through(chunks: string[]): Promise<{ out: string; complete: boolean }> {
  const s = new DumpSanitizer();
  const parts: Buffer[] = [];
  s.on('data', (c: Buffer) => parts.push(c));
  await pipeline(Readable.from(chunks.map((c) => Buffer.from(c))), s);
  return { out: Buffer.concat(parts).toString(), complete: s.complete };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-dump-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('DumpSanitizer', () => {
  it('drops the MariaDB sandbox first line, even split across chunks', async () => {
    expect(await through([SANDBOX + BODY])).toEqual({ out: BODY, complete: true });
    expect(await through(['/*M!9999', '99\\- enable the sandbox', ' mode */ \n-- Maria', BODY.slice(8)])).toEqual({ out: BODY, complete: true });
  });
  it('keeps everything else, detects truncated dumps', async () => {
    expect(await through([BODY])).toEqual({ out: BODY, complete: true });
    const cut = BODY.split('-- Dump completed')[0]!;
    expect(await through([cut])).toEqual({ out: cut, complete: false });
    expect(await through(['tiny'])).toEqual({ out: 'tiny', complete: false });
    expect(await through(['/* not the sandbox */\n', BODY])).toEqual({ out: '/* not the sandbox */\n' + BODY, complete: true });
  });
});

describe('dump files', () => {
  it('createDumpSink: gzip in → sanitized gzip out', async () => {
    const dest = path.join(dir, 'out.sql.gz');
    const sink = createDumpSink(dest, { inputGzip: true, outputGzip: true });
    await Promise.all([pipeline(Readable.from([gzipSync(SANDBOX + BODY)]), sink.input), sink.done]);
    expect(gunzipSync(await readFile(dest)).toString()).toBe(BODY);
    expect(sink.sanitizer.complete).toBe(true);
  });

  it('sanitizeDumpFile + inspectDumpFile', async () => {
    const src = path.join(dir, 'in.sql');
    await writeFile(src, SANDBOX + BODY);
    const plain = path.join(dir, 'plain.sql');
    expect(await sanitizeDumpFile(src, plain, { outputGzip: false })).toEqual({ complete: true, bytes: BODY.length });
    expect(await readFile(plain, 'utf8')).toBe(BODY);
    const gz = path.join(dir, 'x.sql.gz');
    await sanitizeDumpFile(src, gz, { outputGzip: true });
    expect(await inspectDumpFile(gz)).toEqual({ complete: true, bytes: BODY.length, hasCreateTable: true });
    await writeFile(path.join(dir, 'bad.sql.gz'), 'not gzip');
    await expect(inspectDumpFile(path.join(dir, 'bad.sql.gz'))).rejects.toThrow();
  });
});
