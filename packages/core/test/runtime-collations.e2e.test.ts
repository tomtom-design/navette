/*
 * T86 end to end against real DDEV + Docker (NAVETTE_E2E=1): a throwaway site on MySQL 8.0 (no
 * WordPress needed) with a utf8mb4_0900_ai_ci table, rows and a trigger, switched to MariaDB 10.11
 * through the runtime-change API. Without the collation translation the import fails with
 * `ERROR 1273 Unknown collation 'utf8mb4_0900_ai_ci'`. The DDEV project is deleted at the end.
 *
 *   NAVETTE_E2E=1 pnpm --filter @navette/core exec vitest run test/runtime-collations.e2e.test.ts
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRuntimeChange, DdevRuntime, Job, planRuntimeChange, RUNTIME_JOB_KIND, SiteRegistry } from '../src/index.js';
import type { RuntimeChangeResult, Site } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';

const E2E = process.env.NAVETTE_E2E === '1';
const MIN = 60_000;
const ctx = testCtx({ echo: process.env.NAVETTE_E2E_VERBOSE === '1' });

const ROWS = [
  ['Ébène', 'AbC', 'COLLATE utf8mb4_0900_ai_ci'],
  ['naïve ☃', 'x-1', 'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;'],
  ["it's", 'utf8mb4_0900_bin', "SET collation_connection = 'utf8mb4_0900_ai_ci'"],
];
const sqlString = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

describe.skipIf(!E2E)('MySQL 8.0 -> MariaDB 10.11 with MySQL 8 collations (throwaway site)', () => {
  let scratch: string;
  let registry: SiteRegistry;
  let runtime: DdevRuntime;
  let site: Site;

  /** mysql in the db container (MySQL's or MariaDB's client), tab-separated rows. */
  const sql = async (query: string): Promise<string> => {
    const r = await runtime.cli.ddev(
      ['exec', '-s', 'db', '--raw', '--', 'env', 'MYSQL_PWD=root', 'mysql', '-uroot', '--default-character-set=utf8mb4', '-N', '-B', '-e', query],
      { cwd: site.root, timeoutMs: 2 * MIN },
    );
    return r.stdout.trim();
  };

  beforeAll(async () => {
    const dir = process.env.NAVETTE_E2E_DIR ?? (await realpath(tmpdir()));
    scratch = path.join(dir, `navette-e2e-coll-${randomBytes(3).toString('hex')}`);
    const slug = `e2e-coll-${randomBytes(3).toString('hex')}`;
    const root = path.join(scratch, slug);
    const docroot = path.join(root, 'app', 'public');
    await mkdir(docroot, { recursive: true });
    // Local-style wp-config (database "local"); WordPress itself is not needed here.
    await writeFile(
      path.join(docroot, 'wp-config.php'),
      `<?php
define( 'DB_NAME', 'local' );
define( 'DB_USER', 'root' );
define( 'DB_PASSWORD', 'root' );
define( 'DB_HOST', 'localhost' );
$table_prefix = 'wp_';
`,
    );
    registry = new SiteRegistry({ dataDir: path.join(scratch, 'data') });
    site = await registry.addSite({
      slug,
      name: slug,
      root,
      docroot,
      localUrl: `https://${slug}.ddev.site:8443`,
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    });
    runtime = new DdevRuntime({ listSites: () => registry.listSites() });
  }, 5 * MIN);

  afterAll(async () => {
    if (runtime && site) {
      await runtime.remove(site, testCtx(), { keepDatabase: false }).catch(() => undefined);
      await runtime.cli.ddev(['delete', '-O', '-y'], { cwd: site.root, timeoutMs: 5 * MIN }).catch(() => undefined);
    }
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }, 10 * MIN);

  it('MySQL 8.0: a utf8mb4_0900_ai_ci table with rows and a trigger', { timeout: 20 * MIN }, async () => {
    await runtime.ensureProject(site, ctx);
    expect((await runtime.start(site, ctx)).state).toBe('running');
    const values = ROWS.map((r) => `(${r.map(sqlString).join(', ')})`).join(', ');
    await sql(
      [
        'CREATE DATABASE `local`',
        'CREATE TABLE `local`.`wp_nv_t86` (`id` int NOT NULL AUTO_INCREMENT PRIMARY KEY, `name` varchar(100) NOT NULL, ' +
          '`code` varchar(20) COLLATE utf8mb4_0900_bin NOT NULL, `note` text) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci',
        `INSERT INTO \`local\`.\`wp_nv_t86\` (\`name\`, \`code\`, \`note\`) VALUES ${values}`,
        'CREATE TRIGGER `local`.`wp_nv_t86_bi` BEFORE INSERT ON `local`.`wp_nv_t86` FOR EACH ROW SET NEW.`name` = TRIM(NEW.`name`)',
      ].join('; '),
    );
    expect(await sql("SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA='local' AND TABLE_NAME='wp_nv_t86'")).toBe(
      'utf8mb4_0900_ai_ci',
    );
  });

  it('switches to MariaDB 10.11: translated collations, data and trigger intact', { timeout: 30 * MIN }, async () => {
    const plan = await planRuntimeChange(await registry.requireSite(site.id), { kind: 'database', type: 'mariadb', version: '10.11' }, { runtime });
    expect(plan.blockers).toEqual([]);
    expect(plan.method).toBe('export-import');
    expect(plan.warnings.join('\n')).toMatch(/MySQL 8 collations that MariaDB 10\.11 does not know are translated during the import/);

    const job = new Job<RuntimeChangeResult>({ kind: RUNTIME_JOB_KIND });
    const logs: string[] = [];
    job.subscribe((e) => {
      if (e.type === 'log') logs.push(`[${e.level}] ${e.message}`);
      if (process.env.NAVETTE_E2E_VERBOSE === '1' && e.type === 'log') console.log(`[${e.level}] ${e.message}`);
    });
    const snap = await job.run((jc) => applyRuntimeChange(plan, jc, { runtime, registry, verifyTimeoutMs: 1000 }));
    if (snap.status !== 'succeeded') throw new Error(`${snap.error?.code} ${snap.error?.message}\n${logs.slice(-30).join('\n')}`);
    console.log('collation log line:', logs.filter((l) => l.includes('Translated')));
    expect(logs.filter((l) => /^\[info\] Translated \d+ MySQL 8 collations for MariaDB 10\.11 \(/.test(l))).toHaveLength(1);
    expect(job.result!.site.runtime.database).toEqual({ type: 'mariadb', version: '10.11' });

    expect(await sql('SELECT VERSION()')).toMatch(/^10\.11\..*MariaDB/);
    expect(await sql("SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA='local' AND TABLE_NAME='wp_nv_t86'")).toBe(
      'utf8mb4_unicode_520_ci',
    );
    expect(await sql("SELECT COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='local' AND TABLE_NAME='wp_nv_t86' AND COLUMN_NAME='code'")).toBe(
      'utf8mb4_bin',
    );
    // Row data byte for byte, including the values that look like collation clauses.
    const hex = await sql('SELECT HEX(`name`), HEX(`code`), HEX(`note`) FROM `local`.`wp_nv_t86` ORDER BY `id`');
    expect(hex.split('\n').map((l) => l.split('\t'))).toEqual(ROWS.map((r) => r.map((v) => Buffer.from(v, 'utf8').toString('hex').toUpperCase())));
    // The trigger came across (its SET collation_connection was translated too) and still runs.
    await sql("INSERT INTO `local`.`wp_nv_t86` (`name`, `code`) VALUES ('  padded  ', 'p')");
    expect(await sql("SELECT `name` FROM `local`.`wp_nv_t86` WHERE `code` = 'p'")).toBe('padded');
    expect(await readdir(path.join(site.root, '.ddev', 'navette-tmp')).catch(() => [])).toEqual([]);
  });
});
