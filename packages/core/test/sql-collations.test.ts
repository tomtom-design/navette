import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collationRulesFor,
  collationSwitchNote,
  CollationTranslator,
  dbServerFromVersion,
  dumpNeedsCollationTranslation,
  translateCollationName,
  translateDumpCollations,
  translatedDumpFor,
} from '../src/index.js';
import type { CollationRule, DbServer } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';

const MARIADB_1011: DbServer = { type: 'mariadb', version: '10.11' };
const MYSQL_80: DbServer = { type: 'mysql', version: '8.0' };

/** What mysqldump 8.0 writes (header, table, data, trigger), with collation names in every DDL place. */
const MYSQL8_DUMP = `-- MySQL dump 10.13  Distrib 8.0.40, for Linux (aarch64)
--
-- Host: localhost    Database: local
-- ------------------------------------------------------
-- Server version\t8.0.40

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;

--
-- Table structure for table \`wp_nv_log\`
--

DROP TABLE IF EXISTS \`wp_nv_log\`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE \`wp_nv_log\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`name\` varchar(191) COLLATE utf8mb4_0900_bin NOT NULL,
  \`note\` text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs,
  \`utf8mb4_0900_ai_ci\` int DEFAULT NULL COMMENT 'COLLATE utf8mb4_0900_ai_ci stays',
  PRIMARY KEY (\`id\`)
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table \`wp_nv_log\`
--

LOCK TABLES \`wp_nv_log\` WRITE;
/*!40000 ALTER TABLE \`wp_nv_log\` DISABLE KEYS */;
INSERT INTO \`wp_nv_log\` VALUES (1,'a','SET collation_connection = utf8mb4_0900_ai_ci',NULL),(2,'b','x\\'; CREATE TABLE t (a int) COLLATE=utf8mb4_0900_ai_ci;\\nCOLLATE utf8mb4_0900_ai_ci',NULL);
/*!40000 ALTER TABLE \`wp_nv_log\` ENABLE KEYS */;
UNLOCK TABLES;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_0900_ai_ci */ ;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=\`root\`@\`%\`*/ /*!50003 TRIGGER \`wp_nv_log_bi\` BEFORE INSERT ON \`wp_nv_log\` FOR EACH ROW BEGIN
  -- don't touch comments: COLLATE utf8mb4_0900_ai_ci
  SET NEW.name = CONCAT(NEW.name COLLATE utf8mb4_0900_ai_ci, 'it''s; COLLATE utf8mb4_0900_ai_ci');
  INSERT INTO wp_nv_audit VALUES ('COLLATE utf8mb4_0900_ai_ci');
END */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!50003 SET collation_connection  = @saved_col_connection */ ;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;

-- Dump completed on 2026-12-09 10:00:00
`;

/** MYSQL8_DUMP as it must come out for MariaDB 10.11: these five names, nothing else. */
const MYSQL8_DUMP_FOR_MARIADB = MYSQL8_DUMP.replace('varchar(191) COLLATE utf8mb4_0900_bin', 'varchar(191) COLLATE utf8mb4_bin')
  .replace('COLLATE utf8mb4_0900_as_cs,', 'COLLATE utf8mb4_unicode_520_ci,')
  .replace('COLLATE=utf8mb4_0900_ai_ci;\n/*!40101', 'COLLATE=utf8mb4_unicode_520_ci;\n/*!40101')
  .replace('collation_connection  = utf8mb4_0900_ai_ci', 'collation_connection  = utf8mb4_unicode_520_ci')
  .replace('NEW.name COLLATE utf8mb4_0900_ai_ci', 'NEW.name COLLATE utf8mb4_unicode_520_ci');

/** mariadb-dump 11.x: uca1400 and nopad names. */
const MARIADB_DUMP = `/*!40101 SET NAMES utf8mb4 */;
/*M!100616 SET @OLD_NOTE_VERBOSITY=@@NOTE_VERBOSITY, NOTE_VERBOSITY=0 */;
CREATE TABLE \`wp_nv_terms\` (
  \`slug\` varchar(200) COLLATE utf8mb4_unicode_520_nopad_ci NOT NULL,
  \`raw\` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_nopad_bin DEFAULT NULL,
  \`legacy\` varchar(20) CHARACTER SET utf8mb3 COLLATE utf8mb3_uca1400_ai_ci DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci;
INSERT INTO \`wp_nv_terms\` VALUES ('COLLATE=utf8mb4_uca1400_ai_ci','utf8mb4_nopad_bin',NULL);
`;

/** Run `input` through a CollationTranslator in the given chunks. */
async function through(rules: readonly CollationRule[], chunks: Buffer[]): Promise<{ out: Buffer; t: CollationTranslator }> {
  const t = new CollationTranslator(rules);
  const parts: Buffer[] = [];
  t.on('data', (c: Buffer) => parts.push(c));
  await pipeline(Readable.from(chunks), t);
  return { out: Buffer.concat(parts), t };
}

const chunked = (buf: Buffer, size: number): Buffer[] => {
  const out: Buffer[] = [];
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, i + size));
  return out;
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-collations-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('collation rules per target server', () => {
  const tr = (name: string, target: DbServer): string | undefined => translateCollationName(name, collationRulesFor(target))?.to;

  it('MariaDB before 11.4 and MySQL 5.x: utf8mb4_0900_bin → utf8mb4_bin, other utf8mb4_0900_* → utf8mb4_unicode_520_ci', () => {
    for (const target of [MARIADB_1011, { type: 'mariadb', version: '10.6' }, { type: 'mysql', version: '5.7' }] as DbServer[]) {
      expect(tr('utf8mb4_0900_ai_ci', target)).toBe('utf8mb4_unicode_520_ci');
      expect(tr('utf8mb4_0900_as_ci', target)).toBe('utf8mb4_unicode_520_ci');
      expect(tr('utf8mb4_0900_as_cs', target)).toBe('utf8mb4_unicode_520_ci');
      expect(tr('UTF8MB4_0900_AI_CI', target)).toBe('utf8mb4_unicode_520_ci');
      expect(tr('utf8mb4_de_pb_0900_ai_ci', target)).toBe('utf8mb4_unicode_520_ci');
      expect(tr('utf8mb4_0900_bin', target)).toBe('utf8mb4_bin');
      expect(tr('utf8mb4_unicode_520_ci', target)).toBeUndefined();
      expect(tr('utf8mb4_general_ci', target)).toBeUndefined();
      expect(tr('utf8mb4_bin', target)).toBeUndefined();
    }
  });

  it('MySQL 8+ keeps MySQL 8 names and gets MariaDB-only ones translated', () => {
    for (const version of ['8.0', '8.4', '9.7']) {
      const target: DbServer = { type: 'mysql', version };
      expect(tr('utf8mb4_0900_ai_ci', target)).toBeUndefined();
      expect(tr('utf8mb4_0900_bin', target)).toBeUndefined();
      expect(tr('utf8mb4_uca1400_ai_ci', target)).toBe('utf8mb4_0900_ai_ci');
      expect(tr('utf8mb4_uca1400_as_cs', target)).toBe('utf8mb4_0900_ai_ci');
      expect(tr('utf8mb4_uca1400_swedish_nopad_ai_ci', target)).toBe('utf8mb4_0900_ai_ci');
      expect(tr('utf8mb3_uca1400_ai_ci', target)).toBe('utf8mb3_unicode_520_ci');
      expect(tr('utf8mb4_unicode_520_nopad_ci', target)).toBe('utf8mb4_unicode_520_ci');
      expect(tr('utf8mb4_general_nopad_ci', target)).toBe('utf8mb4_general_ci');
      expect(tr('utf8mb4_nopad_bin', target)).toBe('utf8mb4_bin');
      expect(tr('utf8mb4_unicode_520_ci', target)).toBeUndefined();
    }
    expect(tr('utf8mb4_uca1400_ai_ci', { type: 'mysql', version: '5.7' })).toBe('utf8mb4_unicode_520_ci');
  });

  it('MariaDB 11.4+ knows utf8mb4_0900_* (11.4.5+), MariaDB 10.10+ uca1400, 10.2+ nopad', () => {
    for (const version of ['11.4', '11.8', '12.3']) {
      const target: DbServer = { type: 'mariadb', version };
      expect(collationRulesFor(target)).toEqual([]);
      expect(tr('utf8mb4_0900_ai_ci', target)).toBeUndefined();
    }
    expect(tr('utf8mb4_uca1400_ai_ci', MARIADB_1011)).toBeUndefined();
    expect(tr('utf8mb4_uca1400_ai_ci', { type: 'mariadb', version: '10.6' })).toBe('utf8mb4_unicode_520_ci');
    expect(tr('utf8mb4_nopad_bin', { type: 'mariadb', version: '10.6' })).toBeUndefined();
    expect(tr('utf8mb4_nopad_bin', { type: 'mariadb', version: '10.1' })).toBe('utf8mb4_bin');
  });

  it('T89: an exact MariaDB release (a remote reports one) before 11.4.5, 11.5 / 11.6, 11.7 before 11.7.2: utf8mb4_0900_* translated', () => {
    for (const version of ['11.4.0', '11.4.4', '11.5.2', '11.6.2', '11.7.1', '11.3.2', '10.11.6']) {
      expect(tr('utf8mb4_0900_ai_ci', { type: 'mariadb', version })).toBe('utf8mb4_unicode_520_ci');
    }
    for (const version of ['11.4.5', '11.4.8', '11.7.2', '11.8.2', '12.0.1']) {
      expect(collationRulesFor({ type: 'mariadb', version })).toEqual([]);
    }
    expect(tr('utf8mb4_uca1400_ai_ci', { type: 'mysql', version: '8.0.36' })).toBe('utf8mb4_0900_ai_ci');
  });

  it('collationSwitchNote says what the import translates, nothing when the new server knows it all', () => {
    expect(collationSwitchNote(MYSQL_80, MARIADB_1011)).toBe(
      'MySQL 8 collations that MariaDB 10.11 does not know are translated during the import (utf8mb4_0900_bin → utf8mb4_bin, utf8mb4_0900_* → utf8mb4_unicode_520_ci)',
    );
    expect(collationSwitchNote(MYSQL_80, { type: 'mariadb', version: '11.8' })).toBeUndefined();
    expect(collationSwitchNote({ type: 'mysql', version: '5.7' }, MARIADB_1011)).toBeUndefined();
    expect(collationSwitchNote({ type: 'mariadb', version: '11.8' }, { type: 'mysql', version: '8.4' })).toMatch(
      /^MariaDB-only collations that MySQL 8\.4 does not know are translated during the import \(utf8mb4_uca1400_\* → utf8mb4_0900_ai_ci, .*\*_nopad_bin → \*_bin\)$/,
    );
  });
});

describe('dbServerFromVersion (T89: what a remote reports)', () => {
  it('reads MySQL and MariaDB version strings', () => {
    expect(dbServerFromVersion('8.0.36')).toEqual({ type: 'mysql', version: '8.0.36' });
    expect(dbServerFromVersion('8.0.36-0ubuntu0.22.04.1')).toEqual({ type: 'mysql', version: '8.0.36' });
    expect(dbServerFromVersion('8.4.3-log')).toEqual({ type: 'mysql', version: '8.4.3' });
    expect(dbServerFromVersion('5.7.44')).toEqual({ type: 'mysql', version: '5.7.44' });
    expect(dbServerFromVersion('10.11.6-MariaDB-1:10.11.6+maria~ubu2204')).toEqual({ type: 'mariadb', version: '10.11.6' });
    expect(dbServerFromVersion('10.11.6-MariaDB-0+deb12u1-log')).toEqual({ type: 'mariadb', version: '10.11.6' });
    expect(dbServerFromVersion('11.8.2-MariaDB-ubu2404')).toEqual({ type: 'mariadb', version: '11.8.2' });
    expect(dbServerFromVersion('11.8.2-MariaDB')).toEqual({ type: 'mariadb', version: '11.8.2' });
    expect(dbServerFromVersion(' 11.4.5-mariadb ')).toEqual({ type: 'mariadb', version: '11.4.5' });
  });

  it('drops the 5.5.5- prefix MariaDB sends to clients (mysqli server_info), only for MariaDB', () => {
    expect(dbServerFromVersion('5.5.5-10.11.6-MariaDB-1:10.11.6+maria~ubu2204')).toEqual({ type: 'mariadb', version: '10.11.6' });
    expect(dbServerFromVersion('5.5.5-10.6.18-MariaDB-log')).toEqual({ type: 'mariadb', version: '10.6.18' });
    expect(dbServerFromVersion('5.5.5')).toEqual({ type: 'mysql', version: '5.5.5' });
  });

  it('nothing it can read: undefined', () => {
    for (const raw of [undefined, null, '', 'MariaDB', 'unknown', '  ']) expect(dbServerFromVersion(raw)).toBeUndefined();
  });
});

describe('CollationTranslator (streaming)', () => {
  const forMariadb = collationRulesFor(MARIADB_1011);

  it('MySQL 8 dump → MariaDB 10.11: only DDL collation names change (table, columns, SET, trigger code)', async () => {
    const { out, t } = await through(forMariadb, [Buffer.from(MYSQL8_DUMP)]);
    expect(out.toString()).toBe(MYSQL8_DUMP_FOR_MARIADB);
    expect(t.total).toBe(5);
    expect(t.counts).toEqual([
      { from: 'utf8mb4_0900_bin', to: 'utf8mb4_bin', family: 'mysql8', count: 1 },
      { from: 'utf8mb4_0900_as_cs', to: 'utf8mb4_unicode_520_ci', family: 'mysql8', count: 1 },
      { from: 'utf8mb4_0900_ai_ci', to: 'utf8mb4_unicode_520_ci', family: 'mysql8', count: 3 },
    ]);
  });

  it('row data stays byte for byte: INSERT values naming utf8mb4_0900_ai_ci, multi-line INSERTs, REPLACE', async () => {
    const data = [
      "INSERT INTO `wp_options` VALUES (1,'nv_note','utf8mb4_0900_ai_ci','yes'),(2,'nv_sql','ALTER TABLE x COLLATE utf8mb4_0900_ai_ci','no');",
      "INSERT INTO `wp_options` (`option_id`, `option_value`) VALUES",
      "(3, 'COLLATE utf8mb4_0900_ai_ci'),",
      "(4, 'SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin');",
      "REPLACE INTO `wp_options` VALUES (5,'x','DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci','yes');",
      '',
    ].join('\n');
    const input = Buffer.from(`${data}CREATE TABLE t (a int) COLLATE utf8mb4_0900_ai_ci;\n`);
    for (const size of [1, 7, input.length]) {
      const { out, t } = await through(forMariadb, chunked(input, size));
      expect(out.toString()).toBe(`${data}CREATE TABLE t (a int) COLLATE utf8mb4_unicode_520_ci;\n`);
      expect(t.total).toBe(1);
    }
  });

  it('the same output whatever the chunk boundaries (every split point, small chunk sizes)', async () => {
    const input = Buffer.from(MYSQL8_DUMP);
    for (const size of [1, 2, 3, 5, 13, 64, 4096]) {
      expect((await through(forMariadb, chunked(input, size))).out.toString(), `chunks of ${size}`).toBe(MYSQL8_DUMP_FOR_MARIADB);
    }
    for (let at = 1; at < input.length; at++) {
      const { out } = await through(forMariadb, [input.subarray(0, at), input.subarray(at)]);
      if (out.toString() !== MYSQL8_DUMP_FOR_MARIADB) expect.fail(`split at ${at}`);
    }
  });

  it('long data lines stream through unchanged (non-UTF-8 bytes included); the DDL after them is still translated', async () => {
    const blob = Buffer.alloc(300_000);
    for (let i = 0; i < blob.length; i++) blob[i] = (i * 37) % 256 === 10 ? 11 : (i * 37) % 256; // every byte but LF
    const line = Buffer.concat([
      Buffer.from("INSERT INTO `wp_nv_bin` VALUES (1,'COLLATE utf8mb4_0900_ai_ci','"),
      blob,
      Buffer.from("');\n"),
    ]);
    const ddl = Buffer.from('/*!40101 SET collation_connection = utf8mb4_0900_ai_ci */;\n');
    const input = Buffer.concat([line, line, ddl]);
    const { out, t } = await through(forMariadb, chunked(input, 1000));
    expect(out.subarray(0, line.length * 2).equals(Buffer.concat([line, line]))).toBe(true);
    expect(out.subarray(line.length * 2).toString()).toBe('/*!40101 SET collation_connection = utf8mb4_unicode_520_ci */;\n');
    expect(t.total).toBe(1);
  });

  it('a streamed data line ending in many blanks (in their own chunk) still ends its statement', async () => {
    const data = Buffer.from(`INSERT INTO t VALUES ('${'x'.repeat(10_000)}');`);
    const ddl = 'CREATE TABLE u (a int) COLLATE utf8mb4_0900_ai_ci;\n';
    const { out, t } = await through(forMariadb, [data, Buffer.from(`${' '.repeat(40)}\r\n`), Buffer.from(ddl)]);
    expect(out.toString()).toBe(`${data.toString()}${' '.repeat(40)}\r\nCREATE TABLE u (a int) COLLATE utf8mb4_unicode_520_ci;\n`);
    expect(t.total).toBe(1);
  });

  it('non-ASCII bytes on a rewritten DDL line, CRLF endings, quoted names, SET NAMES ... COLLATE, CREATE DATABASE', async () => {
    const input = Buffer.from(
      [
        "CREATE TABLE `wp_nv_é` (`a` varchar(5) COLLATE utf8mb4_0900_ai_ci COMMENT 'naïve ☃') DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;",
        "SET NAMES 'utf8mb4' COLLATE 'utf8mb4_0900_ai_ci';",
        'SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin;',
        'CREATE DATABASE /*!32312 IF NOT EXISTS*/ `local` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci */ /*!80016 DEFAULT ENCRYPTION=\'N\' */;',
        'ALTER DATABASE `local` CHARACTER SET utf8mb4 COLLATE\r\n  utf8mb4_0900_ai_ci ;',
        '',
      ].join('\r\n'),
    );
    const { out, t } = await through(forMariadb, chunked(input, 3));
    expect(out.toString()).toBe(input.toString().replace(/'?utf8mb4_0900_ai_ci'?/g, (m) => m.replace('utf8mb4_0900_ai_ci', 'utf8mb4_unicode_520_ci')).replace('utf8mb4_0900_bin', 'utf8mb4_bin'));
    expect(t.total).toBe(6);
  });

  it('MariaDB dump → MySQL 8.0: uca1400 and nopad names translated; untouched for MariaDB 11.8', async () => {
    const { out, t } = await through(collationRulesFor(MYSQL_80), [Buffer.from(MARIADB_DUMP)]);
    expect(out.toString()).toBe(
      MARIADB_DUMP.replace('COLLATE utf8mb4_unicode_520_nopad_ci', 'COLLATE utf8mb4_unicode_520_ci')
        .replace('COLLATE utf8mb4_nopad_bin', 'COLLATE utf8mb4_bin')
        .replace('COLLATE utf8mb3_uca1400_ai_ci', 'COLLATE utf8mb3_unicode_520_ci')
        .replace('COLLATE=utf8mb4_uca1400_ai_ci;\nINSERT', 'COLLATE=utf8mb4_0900_ai_ci;\nINSERT'),
    );
    expect(t.total).toBe(4);
    const same = await through(collationRulesFor({ type: 'mariadb', version: '11.8' }), [Buffer.from(MARIADB_DUMP)]);
    expect(same.out.toString()).toBe(MARIADB_DUMP);
    expect(same.t.total).toBe(0);
  });
});

describe('dump files', () => {
  it('translatedDumpFor: gzip dump → translated plain copy next to it, one info line with the count', async () => {
    const src = path.join(dir, 'pull.sql.gz');
    await writeFile(src, gzipSync(MYSQL8_DUMP));
    const ctx = testCtx();
    const copy = await translatedDumpFor(src, MARIADB_1011, ctx);
    expect(copy).toMatch(new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pull\\.collations-[0-9a-f]{8}\\.sql$`));
    expect(await readFile(copy!, 'utf8')).toBe(MYSQL8_DUMP_FOR_MARIADB);
    expect(ctx.lines).toEqual([
      'info: Translated 5 MySQL 8 collations for MariaDB 10.11 (utf8mb4_0900_bin → utf8mb4_bin ×1, utf8mb4_0900_as_cs → utf8mb4_unicode_520_ci ×1, utf8mb4_0900_ai_ci → utf8mb4_unicode_520_ci ×3)',
    ]);
    expect(gzipSync(MYSQL8_DUMP).equals(await readFile(src))).toBe(true); // the original is left alone
  });

  it('nothing applies (MySQL 8 dump into MySQL 8, or MariaDB 11.8): no copy, nothing logged', async () => {
    const src = path.join(dir, 'dump.sql');
    await writeFile(src, MYSQL8_DUMP);
    for (const target of [MYSQL_80, { type: 'mysql', version: '8.4' }, { type: 'mariadb', version: '11.8' }] as DbServer[]) {
      const ctx = testCtx();
      expect(await translatedDumpFor(src, target, ctx)).toBeUndefined();
      expect(ctx.lines).toEqual([]);
    }
    expect(await readdir(dir)).toEqual(['dump.sql']);
    expect(await dumpNeedsCollationTranslation(src, collationRulesFor(MARIADB_1011))).toBe(true);
  });

  it('the pre-scan stops at the first translatable name', async () => {
    // A valid header, then garbage that would fail to decompress if it were read.
    const head = gzipSync('CREATE TABLE t (a int) COLLATE=utf8mb4_0900_ai_ci;\n' + 'INSERT INTO t VALUES (1);\n'.repeat(200_000));
    const src = path.join(dir, 'big.sql.gz');
    await writeFile(src, Buffer.concat([head.subarray(0, head.length - 64), Buffer.alloc(64, 0xff)]));
    expect(await dumpNeedsCollationTranslation(src, collationRulesFor(MARIADB_1011))).toBe(true);
    // A full read hits the corrupt end: the translation fails and leaves no partial copy behind.
    const dest = path.join(dir, 'big.collations.sql');
    await expect(translateDumpCollations(src, dest, collationRulesFor(MARIADB_1011))).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['big.sql.gz']);
  });
});
