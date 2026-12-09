/*
 * Local table bookkeeping for full DB pulls. LocalTarget.dbImport has "mysql < dump" semantics (no drop
 * of the whole DB, so selective table pulls are safe); a FULL pull must still leave the local DB matching
 * the remote, so local tables with the site prefix that the dump does not contain are dropped afterwards
 * (the pre-pull snapshot is the safety net). Tables with another prefix are never dropped, only reported.
 */
import type { JobContext } from '../jobs/index.js';
import type { LocalTarget } from '../runtime/types.js';

export interface LocalTableDiff {
  /** Local tables with the site prefix that the source does not have: dropped after a full pull. */
  drop: string[];
  /** Local tables with another prefix (or none) that the source does not have: kept, reported. */
  keep: string[];
}

export function diffLocalTables(localTables: readonly string[], sourceTables: Iterable<string>, prefix: string): LocalTableDiff {
  const source = new Set(sourceTables);
  const drop: string[] = [];
  const keep: string[] = [];
  for (const t of [...new Set(localTables)].sort()) {
    if (source.has(t)) continue;
    if (prefix !== '' && t.startsWith(prefix) && t.length > prefix.length) drop.push(t);
    else keep.push(t);
  }
  return { drop, keep };
}

/** `DROP TABLE IF EXISTS` for the given names (backticks escaped). */
export function dropTablesSql(names: readonly string[]): string {
  return `DROP TABLE IF EXISTS ${names.map((n) => `\`${n.replace(/`/g, '``')}\``).join(', ')}`;
}

/** Every table of the local database (any prefix). */
export async function listLocalTables(local: LocalTarget, ctx: JobContext): Promise<string[]> {
  const res = await local.wp(['db', 'tables', '--all-tables'], ctx, { readOnly: true });
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9_$]+$/.test(l));
}

/** Short list for messages: `a, b, c (+12 more)`. */
export function tableList(names: readonly string[], max = 10): string {
  return names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} (+${names.length - max} more)`;
}
