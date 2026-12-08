import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext } from '../helpers/fake-context.js';
import type { DockerLocalTarget } from '../helpers/docker-local-target.js';
import { localDocroot, localSiteFixture, resetLocalSite } from '../helpers/docker-local-target.js';

describe.skipIf(process.env.NAVETTE_E2E !== '1')('DockerLocalTarget (local-wp)', () => {
  let target: DockerLocalTarget;
  let dir: string;
  const ctx = createTestContext();

  const opt = async (name: string): Promise<string> => (await target.wp(['option', 'get', name], ctx)).stdout.trim();
  const checksum = async (): Promise<string> =>
    (await target.wp(['db', 'query', 'CHECKSUM TABLE wp_options, wp_posts, wp_postmeta', '--skip-column-names'], ctx)).stdout;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'navette-dlt-'));
    const t0 = Date.now();
    target = await resetLocalSite();
    console.log(`resetLocalSite: ${Date.now() - t0} ms`);
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the fresh site over HTTP', async () => {
    const res = await fetch('http://localhost:8083/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Local Only Post');
    expect(target.docroot).toBe(localDocroot);
    expect(localSiteFixture().docroot).toBe(localDocroot);
  }, 60_000);

  it('wp() returns clean stdout and homeUrl works', async () => {
    const r = await target.wp(['option', 'get', 'siteurl'], ctx);
    expect(r.stdout.trim()).toBe('http://localhost:8083');
    expect(await target.homeUrl(ctx)).toBe('http://localhost:8083');
  }, 60_000);

  it('dbExport plain and gzip', async () => {
    const plain = join(dir, 'a.sql');
    const gz = join(dir, 'a.sql.gz');
    const t = Date.now();
    await target.dbExport(plain, ctx);
    console.log(`dbExport: ${Date.now() - t} ms`);
    await target.dbExport(gz, ctx, { gzip: true });
    expect(await readFile(plain, 'utf8')).toContain('CREATE TABLE');
    const unzipped = gunzipSync(await readFile(gz)).toString('utf8');
    expect(unzipped).toContain('CREATE TABLE');
    expect(unzipped).toContain('Local Only Post');
    await target.dbExport(join(dir, 'opts.sql'), ctx, { tables: ['wp_options'] });
    const only = await readFile(join(dir, 'opts.sql'), 'utf8');
    expect(only).toContain('CREATE TABLE `wp_options`');
    expect(only).not.toContain('CREATE TABLE `wp_posts`');
  }, 120_000);

  it('exportWithReplacements changes the export but not the live DB', async () => {
    const before = { home: await opt('home'), sum: await checksum() };
    const out = join(dir, 'repl.sql.gz');
    await target.exportWithReplacements(
      [{ from: 'http://localhost:8083', to: 'https://prod.example.test' }],
      out,
      ctx,
      { gzip: true },
    );
    const sql = gunzipSync(await readFile(out)).toString('utf8');
    expect(sql).toContain('https://prod.example.test');
    expect(sql).not.toContain('http://localhost:8083');
    expect({ home: await opt('home'), sum: await checksum() }).toEqual(before);
    const dbs = await target.wp(['db', 'query', 'SHOW DATABASES', '--skip-column-names'], ctx);
    expect(dbs.stdout).not.toContain('navette_scratch_');
  }, 180_000);

  it('searchReplace applies pairs in order (placeholder)', async () => {
    await target.searchReplace(
      [
        { from: 'http://localhost:8083', to: '__NAVETTE_SR_0__' },
        { from: '__NAVETTE_SR_0__', to: 'http://localhost:8083/sub' },
      ],
      ctx,
    );
    expect(await opt('home')).toBe('http://localhost:8083/sub');
    await target.searchReplace([{ from: 'http://localhost:8083/sub', to: 'http://localhost:8083' }], ctx);
    expect(await opt('home')).toBe('http://localhost:8083');
  }, 120_000);

  it('snapshot, change, restore', async () => {
    const name = await target.snapshot('e2e-snap', ctx);
    await target.wp(['option', 'update', 'blogname', 'Changed'], ctx);
    expect(await opt('blogname')).toBe('Changed');
    const t = Date.now();
    await target.restoreSnapshot(name, ctx);
    console.log(`restoreSnapshot: ${Date.now() - t} ms`);
    expect(await opt('blogname')).toBe('Navette Local');
  }, 120_000);

  it('dbImport of a partial dump leaves other tables alone', async () => {
    const dump = join(dir, 'partial.sql');
    await target.dbExport(dump, ctx, { tables: ['wp_options'] });
    // alter the dumped table's content inside the dump, plus a post that must survive
    const sql = (await readFile(dump, 'utf8')).replaceAll('Navette Local', 'Imported Title');
    await writeFile(dump, sql);
    await target.wp(['post', 'create', '--post_status=publish', '--post_title=Survivor'], ctx);
    const t = Date.now();
    await target.dbImport(dump, ctx);
    console.log(`dbImport: ${Date.now() - t} ms`);
    expect(await opt('blogname')).toBe('Imported Title');
    const posts = await target.wp(['post', 'list', '--field=post_title'], ctx);
    expect(posts.stdout).toContain('Survivor');
    expect(posts.stdout).toContain('Local Only Post');
    // gz import path
    const gz = join(dir, 'partial.sql.gz');
    await target.dbExport(gz, ctx, { gzip: true, tables: ['wp_options'] });
    await target.dbImport(gz, ctx);
    expect(await opt('blogname')).toBe('Imported Title');
  }, 120_000);
});
