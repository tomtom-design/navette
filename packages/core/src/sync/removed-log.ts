/*
 * The record of the backups Navette removed (contract backups-prune, T134): `<backupsDir>/.navette-removed.jsonl`,
 * one `{ id, removedAt, bytes }` line per removal. The inventory reads it so a backup the sync history
 * names reads "removed" (`BackupItem.removedAt`), not merely "missing". The leading dot keeps it out of
 * the inventory's scan.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/** File name of the removal record in a site's backups folder. */
export const REMOVED_LOG_NAME = '.navette-removed.jsonl';

export const RemovedBackupRecordSchema = z.object({
  /** BackupItem.id: the name in the backups folder, or `snapshot:<name>`. */
  id: z.string().min(1),
  /** ISO time of the removal. */
  removedAt: z.string(),
  /** Bytes freed (0 when the size was unknown). */
  bytes: z.number().int().nonnegative(),
});
export type RemovedBackupRecord = z.infer<typeof RemovedBackupRecordSchema>;

/**
 * When each backup of `folder` (a site's backups folder) was removed by Navette: id → removedAt (the
 * latest record wins). Absent or unreadable file: empty; corrupt lines are skipped. Never throws.
 */
export async function readRemovedLog(folder: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let text: string;
  try {
    text = await readFile(path.join(folder, REMOVED_LOG_NAME), 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = RemovedBackupRecordSchema.safeParse(JSON.parse(line));
      if (parsed.success) out.set(parsed.data.id, parsed.data.removedAt);
    } catch {
      // a corrupt line: skipped
    }
  }
  return out;
}

/**
 * T180: the local calendar day (`yyyy-mm-dd`, the machine's time zone) of a removal time, as messages show
 * it ("removed by Navette on <day>"). A value that is not a time: its first ten characters.
 */
export function removalDay(removedAt: string): string {
  const d = new Date(removedAt);
  if (Number.isNaN(d.getTime())) return removedAt.slice(0, 10);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Append one removal to `folder`'s record. */
export async function appendRemovedLog(folder: string, record: RemovedBackupRecord): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await appendFile(path.join(folder, REMOVED_LOG_NAME), JSON.stringify(RemovedBackupRecordSchema.parse(record)) + '\n', { mode: 0o600 });
}
