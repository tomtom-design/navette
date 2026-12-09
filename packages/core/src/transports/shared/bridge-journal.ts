/*
 * Local record of the DB bridges currently on SFTP and FTP hosts (`~/.navette/sftp_bridges.json` and
 * `~/.navette/ftp_bridges.json` by default).
 *
 * A bridge is recorded before it is uploaded and forgotten once its deletion is verified, so a bridge
 * left behind by a crash, a lost connection or a killed process is deleted on the next connection to
 * that environment (see BridgedTransport). Nothing secret is stored: the bridge path, the temp name it is
 * uploaded under, the name of its state file (an HMAC of the secret, not the secret) and its expiry.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { atomicWriteFile } from '../../util/fs.js';

const EntrySchema = z.object({
  /** Absolute remote path of the bridge (`<root>/<32 chars>.php`). */
  path: z.string(),
  /** Its state file in the same directory (`.nvb-<hex>`). */
  stateFile: z.string(),
  /**
   * The temp name it is uploaded under in the same directory (`.<name>_php.navette-<hex>.tmp`), recorded
   * before the upload starts: a dropped upload's leftover is deleted with the rest. Absent in older records.
   */
  tempFile: z.string().optional(),
  /** Unix seconds (server clock). */
  expires: z.number(),
  /** Process that uploaded it (a live other process may still be using it). */
  pid: z.number().int(),
  recordedAt: z.string(),
});
export type BridgeJournalEntry = z.infer<typeof EntrySchema>;

const JournalSchema = z.object({
  version: z.literal(1),
  /** Keyed by endpoint label (`sftp://user@host[:port]/root`, `ftpes://user@host[:port]/root`...). */
  endpoints: z.record(z.string(), z.array(EntrySchema)),
});
type Journal = z.infer<typeof JournalSchema>;

/** Read-modify-write calls on one file run one at a time within this process. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(file) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  queues.set(file, tail);
  void tail.then(() => {
    if (queues.get(file) === tail) queues.delete(file);
  });
  return run;
}

async function load(file: string): Promise<Journal> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { version: 1, endpoints: {} };
  }
  try {
    return JournalSchema.parse(JSON.parse(text));
  } catch {
    // A damaged record must not block database operations: start over (it only lists leftovers).
    return { version: 1, endpoints: {} };
  }
}

async function save(file: string, j: Journal): Promise<void> {
  const endpoints = Object.fromEntries(Object.entries(j.endpoints).filter(([, list]) => list.length > 0));
  await atomicWriteFile(file, JSON.stringify({ version: 1, endpoints }, null, 2) + '\n', { mode: 0o600 });
}

export class BridgeJournal {
  constructor(readonly file: string) {}

  list(endpoint: string): Promise<BridgeJournalEntry[]> {
    return serialized(this.file, async () => {
      const j = await load(this.file);
      return Object.hasOwn(j.endpoints, endpoint) ? [...(j.endpoints[endpoint] ?? [])] : [];
    });
  }

  add(endpoint: string, entry: BridgeJournalEntry): Promise<void> {
    return serialized(this.file, async () => {
      const j = await load(this.file);
      const list = (Object.hasOwn(j.endpoints, endpoint) ? j.endpoints[endpoint] : undefined) ?? [];
      j.endpoints[endpoint] = [...list.filter((e) => e.path !== entry.path), entry];
      await save(this.file, j);
    });
  }

  remove(endpoint: string, remotePath: string): Promise<void> {
    return serialized(this.file, async () => {
      const j = await load(this.file);
      const list = Object.hasOwn(j.endpoints, endpoint) ? j.endpoints[endpoint] : undefined;
      if (!list?.some((e) => e.path === remotePath)) return;
      j.endpoints[endpoint] = list.filter((e) => e.path !== remotePath);
      await save(this.file, j);
    });
  }
}

/** True when a process with that pid exists (EPERM: it exists but belongs to another user). */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}
