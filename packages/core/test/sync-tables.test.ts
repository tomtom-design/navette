import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { diffLocalTables, dropTablesSql, dumpTableNames, tableList } from '../src/index.js';

describe('diffLocalTables (full pull)', () => {
  it('drops same-prefix tables missing from the source, keeps other prefixes', () => {
    const local = ['wp_options', 'wp_posts', 'wp_woocommerce_sessions', 'wp_old_plugin', 'old_wp_posts', 'wp2_posts', 'cache', 'wp_'];
    const source = ['wp_options', 'wp_posts', 'wp_woocommerce_sessions', 'remote_only'];
    expect(diffLocalTables(local, source, 'wp_')).toEqual({
      drop: ['wp_old_plugin'],
      keep: ['cache', 'old_wp_posts', 'wp2_posts', 'wp_'],
    });
  });

  it('nothing to do when local matches the source; empty prefix never drops', () => {
    expect(diffLocalTables(['wp_options'], new Set(['wp_options', 'wp_posts']), 'wp_')).toEqual({ drop: [], keep: [] });
    expect(diffLocalTables(['a', 'b'], [], '')).toEqual({ drop: [], keep: ['a', 'b'] });
  });

  it('custom prefixes', () => {
    expect(diffLocalTables(['acme_options', 'acme_stale', 'wp_options'], ['acme_options'], 'acme_')).toEqual({
      drop: ['acme_stale'],
      keep: ['wp_options'],
    });
  });

  it('builds a quoted DROP statement and short lists', () => {
    expect(dropTablesSql(['wp_a', 'we`ird'])).toBe('DROP TABLE IF EXISTS `wp_a`, `we``ird`');
    expect(tableList(['a', 'b'])).toBe('a, b');
    expect(tableList(['a', 'b', 'c'], 2)).toBe('a, b (+1 more)');
  });
});

describe('dumpTableNames', () => {
  it('lists CREATE TABLE names of plain and gzip dumps, across chunk boundaries', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-tables-'));
    try {
      const padding = `-- ${'x'.repeat(65_530)}\n`; // pushes the next CREATE TABLE across the 64 KiB read boundary
      const sql =
        'CREATE TABLE `wp_options` (id int);\n' +
        padding +
        'CREATE TABLE `wp_woocommerce_sessions` (id int);\n' +
        "INSERT INTO `wp_options` VALUES (1,'CREATE TABLE `not_a_real_table_in_data`');\n" +
        'CREATE TABLE IF NOT EXISTS `other``name` (id int);\n';
      await writeFile(path.join(dir, 'd.sql'), sql);
      await writeFile(path.join(dir, 'd.sql.gz'), gzipSync(sql));
      for (const f of ['d.sql', 'd.sql.gz']) {
        const names = await dumpTableNames(path.join(dir, f));
        expect(names.has('wp_options')).toBe(true);
        expect(names.has('wp_woocommerce_sessions')).toBe(true);
        expect(names.has('other`name')).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
