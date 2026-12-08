/*
 * Runtime edits end to end against real DDEV + Docker (NAVETTE_E2E=1), on a throwaway WordPress
 * site in a scratch dir with a random slug; the DDEV project is deleted at the end. Never opens
 * the macOS admin dialog: the hostname change stays under ddev.site (no hosts-file entry).
 *
 *   NAVETTE_E2E=1 pnpm --filter @navette/core exec vitest run test/runtime-edits.e2e.test.ts
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyRuntimeChange,
  DdevRuntime,
  exec,
  Job,
  planRuntimeChange,
  revertRuntimeChange,
  RUNTIME_JOB_KIND,
  SiteRegistry,
} from '../src/index.js';
import type { JobContext, RuntimeChange, RuntimeChangePlan, RuntimeChangeResult, Site } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';

const E2E = process.env.NAVETTE_E2E === '1';
const MIN = 60_000;
const ctx = testCtx({ echo: process.env.NAVETTE_E2E_VERBOSE === '1' });

async function runAsJob<R>(task: (c: JobContext) => Promise<R>): Promise<{ result: R; steps: string[] }> {
  const job = new Job<R>({ kind: RUNTIME_JOB_KIND });
  const steps: string[] = [];
  const log: string[] = [];
  job.subscribe((e) => {
    if (e.type === 'step-start') steps.push(e.title);
    if (e.type === 'log') log.push(`[${e.level}] ${e.message}`);
    if (process.env.NAVETTE_E2E_VERBOSE === '1' && e.type === 'log') console.log(`[${e.level}] ${e.message}`);
  });
  const snap = await job.run(task);
  if (snap.status !== 'succeeded') {
    throw new Error(`job ${snap.status}: ${snap.error?.code} ${snap.error?.message}\n${log.slice(-40).join('\n')}`);
  }
  return { result: job.result as R, steps };
}

describe.skipIf(!E2E)('runtime edits e2e (throwaway WordPress site)', () => {
  let scratch: string;
  let registry: SiteRegistry;
  let runtime: DdevRuntime;
  let site: Site;
  let oldUrl: string;
  let postCount: string;
  const snapshots: string[] = [];
  let urlPlan: RuntimeChangePlan;
  let urlSnapshot: string;
  const timings: Record<string, number> = {};
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Math.round((Date.now() - t) / 100) / 10;
    }
  };

  const current = (): Promise<Site> => registry.requireSite(site.id);
  const wp = async (args: string[]): Promise<string> => (await runtime.localTarget(await current()).wp(args, ctx)).stdout.trim();
  const ser = { list: ['a', 'b', { deep: 'value' }], n: 42 } as Record<string, unknown>;

  const change = async (c: RuntimeChange): Promise<{ plan: RuntimeChangePlan; result: RuntimeChangeResult; steps: string[] }> => {
    const plan = await planRuntimeChange(await current(), c, { runtime });
    expect(plan.blockers).toEqual([]);
    const { result, steps } = await runAsJob((jc) => applyRuntimeChange(plan, jc, { runtime, registry }));
    expect(steps).toEqual(plan.steps.map((s) => s.title));
    snapshots.push(result.snapshot);
    return { plan, result, steps };
  };

  beforeAll(async () => {
    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette-e2e-rt-${randomBytes(3).toString('hex')}`);
    const slug = `e2e-rt-${randomBytes(3).toString('hex')}`;
    const root = path.join(scratch, slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    // Local-style wp-config: DB_HOST=localhost, root/root, database "local" (so not DDEV's "db").
    await writeFile(
      path.join(docroot, 'wp-config.php'),
      `<?php
define( 'DB_NAME', 'local' );
define( 'DB_USER', 'root' );
define( 'DB_PASSWORD', 'root' );
define( 'DB_HOST', 'localhost' );
define( 'DB_CHARSET', 'utf8' );
define( 'DB_COLLATE', '' );
$table_prefix = 'wp_';
define( 'WP_DEBUG', false );
if ( ! defined( 'ABSPATH' ) ) { define( 'ABSPATH', __DIR__ . '/' ); }
require_once ABSPATH . 'wp-settings.php';
`,
    );
    registry = new SiteRegistry({ dataDir: path.join(scratch, 'data') });
    site = await registry.addSite({
      slug,
      name: slug,
      root,
      docroot,
      localUrl: `https://${slug}.ddev.site:8443`,
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    });
    runtime = new DdevRuntime({ listSites: () => registry.listSites() });
  }, 5 * MIN);

  afterAll(async () => {
    console.log('runtime-edits e2e timings (s):', JSON.stringify(timings));
    if (runtime && site) {
      await runtime.remove(site, testCtx(), { keepDatabase: false }).catch(() => undefined);
      await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
    }
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }, 10 * MIN);

  it('sets up a WordPress site on PHP 8.2 / MySQL 8.0 with content', { timeout: 20 * MIN }, async () => {
    await runtime.ensureProject(site, ctx);
    const st = await timed('start', () => runtime.start(site, ctx));
    expect(st.state).toBe('running');
    oldUrl = st.url!;
    expect(oldUrl).toBe(site.localUrl);
    const t = runtime.localTarget(site);
    await t.wp(['core', 'download'], ctx, { timeoutMs: 10 * MIN });
    await t.wp(['db', 'create'], ctx);
    await t.wp(
      ['core', 'install', `--url=${oldUrl}`, '--title=RT', '--admin_user=admin', '--admin_password=admin-pw-e2e', '--admin_email=a@example.com', '--skip-email'],
      ctx,
      { timeoutMs: 5 * MIN },
    );
    await t.wp(['post', 'generate', '--count=7'], ctx);
    ser.url = `${oldUrl}/wp-content/uploads/x.jpg`;
    await t.wp(['option', 'update', 'nv_rt_ser', JSON.stringify(ser), '--format=json'], ctx);
    postCount = await wp(['db', 'query', 'SELECT COUNT(*) FROM wp_posts', '--skip-column-names']);
    expect(Number(postCount)).toBeGreaterThanOrEqual(8);
  });

  it('PHP 8.2 -> 8.3 (php -v in the container)', { timeout: 20 * MIN }, async () => {
    const { result } = await timed('php', () => change({ kind: 'php', php: '8.3' }));
    expect(result.site.runtime.php).toBe('8.3');
    const v = await runtime.cli.ddev(['exec', '--raw', '--', 'php', '-v'], { cwd: site.root, timeoutMs: MIN });
    expect(v.stdout).toMatch(/^PHP 8\.3\./m);
    expect((await current()).runtime.php).toBe('8.3');
    expect(await readFile(path.join(site.root, '.ddev', 'config.yaml'), 'utf8')).toContain('php_version: "8.3"');
  });

  it('MySQL 8.0 -> 8.4 with the data intact (post count, serialized option)', { timeout: 30 * MIN }, async () => {
    const { plan, result } = await timed('database', () => change({ kind: 'database', type: 'mysql', version: '8.4' }));
    expect(plan.method).toBe('export-import');
    expect(result.site.runtime.database).toEqual({ type: 'mysql', version: '8.4' });
    expect(await wp(['db', 'query', 'SELECT VERSION()', '--skip-column-names'])).toMatch(/^8\.4\./);
    expect((await runtime.status(await current())).database).toEqual({ type: 'mysql', version: '8.4' });
    expect(await wp(['db', 'query', 'SELECT COUNT(*) FROM wp_posts', '--skip-column-names'])).toBe(postCount);
    expect(JSON.parse(await wp(['option', 'get', 'nv_rt_ser', '--format=json']))).toEqual(ser);
    // the export is removed after success
    expect(await readdir(path.join(site.root, '.ddev', 'navette-tmp')).catch(() => [])).toEqual([]);
  });

  it('local URL -> another *.ddev.site: home page 200 on the new URL, old URL gone from the DB', { timeout: 20 * MIN }, async () => {
    const newHost = `${site.slug}-alt.ddev.site`;
    const newUrl = `https://${newHost}:8443`;
    const oldHost = new URL(oldUrl).hostname;
    const { plan, result } = await timed('localUrl', () => change({ kind: 'localUrl', hostname: newHost }));
    urlPlan = plan;
    urlSnapshot = result.snapshot;
    expect(plan.requiresAdmin).toBe(false);
    expect(result.url).toBe(newUrl);
    expect((await current()).localUrl).toBe(newUrl);
    expect((await runtime.status(await current())).url).toBe(newUrl);
    expect(await wp(['option', 'get', 'home'])).toBe(newUrl);
    expect(JSON.parse(await wp(['option', 'get', 'nv_rt_ser', '--format=json']))).toEqual({ ...ser, url: `${newUrl}/wp-content/uploads/x.jpg` });

    const code = await exec(
      'curl',
      ['-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '60', '--resolve', `${newHost}:8443:127.0.0.1`, `${newUrl}/`],
      { logCommand: false },
    );
    expect(code.stdout.trim()).toBe('200');

    // The old host survives only in post GUIDs (never rewritten, WordPress convention).
    const dump = path.join(scratch, 'after-url.sql');
    await runtime.localTarget(await current()).dbExport(dump, ctx);
    const occurrences = (await readFile(dump, 'utf8')).split(oldHost).length - 1;
    const guids = await wp(['db', 'query', `SELECT COUNT(*) FROM wp_posts WHERE guid LIKE '%${oldHost}%'`, '--skip-column-names']);
    expect(occurrences).toBe(Number(guids));
    expect(await wp(['db', 'query', `SELECT COUNT(*) FROM wp_options WHERE option_value LIKE '%${oldHost}%'`, '--skip-column-names'])).toBe('0');
  });

  it('revert puts the previous local URL back from the snapshot', { timeout: 20 * MIN }, async () => {
    const { result, steps } = await timed('revert', () => runAsJob((jc) => revertRuntimeChange(urlPlan, urlSnapshot, jc, { runtime, registry })));
    expect(steps).toEqual(['Write the previous DDEV configuration', 'Restart the site', 'Restore the snapshot']);
    expect(result.site.localUrl).toBe(oldUrl);
    expect(await wp(['option', 'get', 'home'])).toBe(oldUrl);
    expect((await runtime.status(await current())).url).toBe(oldUrl);
    expect(await readFile(path.join(site.root, '.ddev', 'config.yaml'), 'utf8')).not.toContain('additional_hostnames');
  });

  it('every pre-change snapshot exists', async () => {
    expect(snapshots).toHaveLength(3);
    const files = await readdir(path.join(site.root, '.ddev', 'db_snapshots'));
    for (const s of snapshots) expect(files.some((f) => f.startsWith(s)), `${s} in ${files.join(', ')}`).toBe(true);
  });
});
