import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { frameStatements, splitSql, sqlChunks, SqlSplitter } from '../src/index.js';

const DUMP = `-- MariaDB dump 10.19
/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET NAMES utf8mb4 */;

--
-- Table structure for table \`wp_options\`
--

DROP TABLE IF EXISTS \`wp_options\`;
CREATE TABLE \`wp_options\` (
  \`option_id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT, -- trailing comment; with a semicolon
  \`option_value\` longtext NOT NULL,
  PRIMARY KEY (\`option_id\`)
) ENGINE=InnoDB;
# hash comment; still a comment
INSERT INTO \`wp_options\` VALUES (1,'a;b'),(2,'it''s'),(3,'back\\\\slash\\';x'),(4,"dq;\\"x"),(5,'--not a comment'),(6,'/* nor this */');
/* plain comment only */;
LOCK TABLES \`semi;colon\` WRITE;
DELIMITER ;;
CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END ;;
DELIMITER ;
UNLOCK TABLES;
-- Dump completed on 2026-12-07 10:00:00
`;

const EXPECTED = [
  '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */',
  '/*!40101 SET NAMES utf8mb4 */',
  'DROP TABLE IF EXISTS `wp_options`',
  'CREATE TABLE `wp_options` (\n  `option_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT, \n  `option_value` longtext NOT NULL,\n  PRIMARY KEY (`option_id`)\n) ENGINE=InnoDB',
  "INSERT INTO `wp_options` VALUES (1,'a;b'),(2,'it''s'),(3,'back\\\\slash\\';x'),(4,\"dq;\\\"x\"),(5,'--not a comment'),(6,'/* nor this */')",
  'LOCK TABLES `semi;colon` WRITE',
  'CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END',
  'UNLOCK TABLES',
];

describe('SqlSplitter', () => {
  it('splits a dump on statement boundaries (quotes, comments, versioned comments, DELIMITER)', () => {
    expect(splitSql(DUMP)).toEqual(EXPECTED);
  });

  it('gives the same result whatever the chunk boundaries', () => {
    const bytes = Buffer.from(DUMP);
    for (const size of [1, 2, 3, 7, 17, 64]) {
      const s = new SqlSplitter();
      const out: Buffer[] = [];
      for (let i = 0; i < bytes.length; i += size) out.push(...s.push(Buffer.from(bytes.subarray(i, i + size))));
      out.push(...s.end());
      expect(out.map((b) => b.toString())).toEqual(EXPECTED);
    }
  });

  it('is binary safe (non-UTF-8 bytes inside strings) and keeps a last statement without delimiter', () => {
    const raw = Buffer.concat([Buffer.from("INSERT INTO t VALUES ('"), Buffer.from([0xff, 0x00, 0x27, 0x27, 0x80]), Buffer.from("');\nSELECT 1")]);
    const out = splitSql(raw);
    expect(out).toHaveLength(2);
    expect(Buffer.from(out[0]!, 'utf8').length).toBeGreaterThan(0);
    const s = new SqlSplitter();
    const stmts = [...s.push(raw), ...s.end()];
    expect(stmts[0]!.subarray(23, 28)).toEqual(Buffer.from([0xff, 0x00, 0x27, 0x27, 0x80]));
    expect(stmts[1]!.toString()).toBe('SELECT 1');
  });

  describe('sqlChunks (one DB connection per chunk)', () => {
    // The shape of a MariaDB 11 `wp db export` (mariadb-dump), session SETs included.
    const table = (n: number): string[] => [
      `DROP TABLE IF EXISTS \`t${n}\`;`,
      '/*!40101 SET @saved_cs_client     = @@character_set_client */;',
      '/*!40101 SET character_set_client = utf8mb4 */;',
      `CREATE TABLE \`t${n}\` (id int);`,
      '/*!40101 SET character_set_client = @saved_cs_client */;',
      `LOCK TABLES \`t${n}\` WRITE;`,
      `/*!40000 ALTER TABLE \`t${n}\` DISABLE KEYS */;`,
      'SET @OLD_AUTOCOMMIT=@@AUTOCOMMIT, @@AUTOCOMMIT=0;',
      ...Array.from({ length: 8 }, (_, i) => `INSERT INTO \`t${n}\` VALUES (${i});`),
      `/*!40000 ALTER TABLE \`t${n}\` ENABLE KEYS */;`,
      'UNLOCK TABLES;',
      'COMMIT;',
      'SET AUTOCOMMIT=@OLD_AUTOCOMMIT;',
    ];
    const DUMP2 = [
      '/*M!999999\\- enable the sandbox mode */',
      '-- MariaDB dump 10.19-11.8.2-MariaDB, for debian-linux-gnu (aarch64)',
      '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;',
      '/*!40101 SET NAMES utf8mb4 */;',
      '/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;',
      "/*!40103 SET TIME_ZONE='+00:00' */;",
      "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;",
      '/*M!100616 SET @OLD_NOTE_VERBOSITY=@@NOTE_VERBOSITY, NOTE_VERBOSITY=0 */;',
      ...table(1),
      ...table(2),
      ...table(3),
      '/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;',
      '/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;',
      '/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;',
      '/*M!100616 SET NOTE_VERBOSITY=@OLD_NOTE_VERBOSITY */;',
      '',
    ].join('\n');
    const FRESH: Record<string, string> = {
      'sess:autocommit': '1',
      'sess:character_set_client': 'latin1',
      'sess:time_zone': 'SYSTEM',
      'sess:sql_mode': 'STRICT_TRANS_TABLES',
      'sess:note_verbosity': '7',
    };
    /** Session after `stmts` on a fresh connection; throws when a SET reads a user variable never set (NULL on a server). */
    const session = (stmts: string[]): Record<string, string> => {
      const vars = { ...FRESH };
      const key = (n: string): string =>
        n.startsWith('@@') ? `sess:${n.slice(2).toLowerCase()}` : n.startsWith('@') ? `user:${n.slice(1).toLowerCase()}` : `sess:${n.toLowerCase()}`;
      for (const s of stmts) {
        const body = /^(?:\s|\/\*M!\d+\\-[^*]*\*\/)*(?:\/\*M?!\d*\s*)?SET\s+([\s\S]*?)\s*(?:\*\/)?$/i.exec(s.replace(/^(?:--[^\n]*\n)+/, ''))?.[1];
        if (!body) continue;
        for (const part of body.split(',')) {
          const [lhs, rhs] = part.split('=').map((x) => x.trim());
          if (rhs === undefined) {
            vars['sess:character_set_client'] = lhs!.split(/\s+/)[1]!; // SET NAMES x
            continue;
          }
          if (rhs.startsWith('@') && !(key(rhs) in vars)) throw new Error(`${rhs} read before it was set: ${s}`);
          vars[key(lhs!)] = rhs.startsWith('@') ? vars[key(rhs)]! : rhs;
        }
      }
      return Object.fromEntries(Object.entries(vars).filter(([k]) => k.startsWith('sess:')));
    };

    it.each([40, 90, 200, 1000])('every chunk starts in the session state of a single-connection import (chunks of %i B)', async (maxBytes) => {
      const b = Buffer.from(DUMP2);
      const pieces: Buffer[] = [];
      for (let i = 0; i < b.length; i += 13) pieces.push(b.subarray(i, i + 13));
      const chunks: Array<{ replay: string[]; own: string[] }> = [];
      for await (const c of sqlChunks(Readable.from(pieces), maxBytes)) {
        const all = c.statements.map(String);
        chunks.push({ replay: all.slice(0, all.length - c.count), own: all.slice(all.length - c.count) });
      }
      // the dump's own statements, in order, exactly once; nothing to replay before the first chunk
      expect(chunks.flatMap((c) => c.own)).toEqual(splitSql(DUMP2));
      expect(chunks[0]!.replay).toEqual([]);
      if (maxBytes < 1000) expect(chunks.length).toBeGreaterThan(3);
      let before: string[] = [];
      for (const c of chunks) {
        expect(session(c.replay)).toEqual(session(before));
        expect(() => session([...c.replay, ...c.own])).not.toThrow(); // e.g. SET AUTOCOMMIT=@OLD_AUTOCOMMIT
        before = [...before, ...c.own];
      }
    });
  });

  it('frames statements as uint32 length + bytes', () => {
    const framed = frameStatements([Buffer.from('SELECT 1'), Buffer.from('')]);
    expect(framed.readUInt32BE(0)).toBe(8);
    expect(framed.subarray(4, 12).toString()).toBe('SELECT 1');
    expect(framed.readUInt32BE(12)).toBe(0);
  });
});
