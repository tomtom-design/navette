/*
 * Local record of the DB bridges currently on SFTP and FTP hosts (`sftp_bridges.json` and
 * `ftp_bridges.json` in Navette's data dir by default: data-dir.ts).
 *
 * A bridge is recorded before it is uploaded and forgotten once its deletion is verified, so a bridge
 * left behind by a crash, a lost connection or a killed process is deleted on the next connection to
 * that environment (see BridgedTransport). Nothing secret is stored: the bridge path, the temp name it is
 * uploaded under, the name of its state file (an HMAC of the secret, not the secret) and its expiry.
 *
 * Keyed by bridgeEndpointKey (host + port + user + root, whatever the scheme: contract
 * ftp-real-host-followups, "Leftover DB bridges"). Records written before that key existed carry the old
 * scheme-specific label (`ftpes://user@host[:port]/root`...) as their key: migrateLegacyKeys rewrites them
 * to the new key whenever the file is loaded (merged with anything already there, de-duplicated by path).
 * The writers (`list`, the sweep's read, `add`, `remove`, `mergeFrom`) persist that rewrite (best effort;
 * the in-memory copy is migrated either way); `peek` (pendingBridgeLeftovers, the environment card) never
 * writes: it matches the legacy keys in memory only (T116). The user part runs to the last `@` (cPanel
 * users are `name@domain`) and a bracketed IPv6 host parses too; the old labels wrote IPv6 hosts without
 * brackets (`sftp://u@::1:2222/root`), which no parser can split safely: `list` and `peek` also take the
 * exact old keys of their host (legacyBridgeKeys) and fold them into the new key.
 *
 * `mergeFrom` merges the records of another copy of the file (the `~/.navette` one, data-dir.ts): a union
 * by endpoint and path, the newest `recordedAt` winning for a path recorded in both.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { FtpHost, SftpHost } from '../../types/index.js';
import { atomicWriteFile } from '../../util/fs.js';
import { bridgeEndpointKey } from './remote-checks.js';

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
  /** Keyed by bridgeEndpointKey (host + port + user + root); older files may still have legacy keys on disk
   *  until the next load (migrateLegacyKeys). */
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

/**
 * Old scheme-specific key (`sftp://`, `ftp://`, `ftps://` or `ftpes://` + `user@host[:port]/root`): the
 * user runs to the last `@` before the host (it may hold `@`, never `/`); the host is a name or a
 * bracketed IPv6 address (an unbracketed one never matches: see legacyBridgeKeys).
 */
const LEGACY_KEY_RE = /^(sftp|ftp|ftps|ftpes):\/\/([^/]+)@(\[[^\]/@]+\]|[^@/:[\]]+)(?::(\d+))?(\/.*)$/;

/** The scheme's default port, for a legacy key with no explicit one (ftpEndpointLabel / sftpEndpointLabel). */
function legacyDefaultPort(scheme: string): number {
  if (scheme === 'sftp') return 22;
  if (scheme === 'ftps') return 990; // implicit FTPS; ftp (plain) and ftpes (explicit) both default to 21
  return 21;
}

/** Parses a legacy endpoint label into the parts bridgeEndpointKey needs, or undefined. */
function parseLegacyKey(key: string): { host: string; port: number; user: string; root: string } | undefined {
  const m = LEGACY_KEY_RE.exec(key);
  if (!m) return undefined;
  const [, scheme, user, host, portStr, root] = m;
  return { host: host!, port: portStr ? Number(portStr) : legacyDefaultPort(scheme!), user: user!, root: root! };
}

/**
 * The exact keys the pre-T108 journal (v0.1.4 to v0.1.6) used for `host`: its endpoint labels
 * (`sftpEndpointLabel` / `ftpEndpointLabel` as they were then, a frozen format), under every FTP scheme at
 * the same port (the security may have changed since), the default port omitted as those labels did.
 * Needed for the keys LEGACY_KEY_RE cannot read (an IPv6 host, written without brackets).
 */
export function legacyBridgeKeys(host: SftpHost | FtpHost): string[] {
  const at = `${host.user}@${host.host}`;
  if (host.type === 'sftp') return [`sftp://${at}${host.port && host.port !== 22 ? `:${host.port}` : ''}${host.root}`];
  const port = host.port ?? (host.security === 'ftps-implicit' ? 990 : 21);
  return (
    [
      ['ftp', 21],
      ['ftpes', 21],
      ['ftps', 990],
    ] as const
  ).map(([scheme, defaultPort]) => `${scheme}://${at}${port !== defaultPort ? `:${port}` : ''}${host.root}`);
}

/** Moves the entries of `from` into `to` (de-duplicated by path, `to`'s own entries kept on a clash). */
function mergeKey(j: Journal, from: string, to: string): void {
  const oldList = j.endpoints[from] ?? [];
  delete j.endpoints[from];
  const merged = [...((Object.hasOwn(j.endpoints, to) ? j.endpoints[to] : undefined) ?? [])];
  for (const e of oldList) if (!merged.some((x) => x.path === e.path)) merged.push(e);
  j.endpoints[to] = merged;
}

/**
 * Rewrites any legacy scheme-specific key into its bridgeEndpointKey, merging its entries into whatever is
 * already recorded there (de-duplicated by path, the new key's own entries kept on a clash). Mutates `j`
 * in place; returns whether anything changed.
 */
function migrateLegacyKeys(j: Journal): boolean {
  let changed = false;
  for (const oldKey of Object.keys(j.endpoints)) {
    const parsed = parseLegacyKey(oldKey);
    if (!parsed) continue;
    const newKey = bridgeEndpointKey(parsed);
    if (newKey === oldKey) continue;
    mergeKey(j, oldKey, newKey);
    changed = true;
  }
  return changed;
}

/** A journal from its text; undefined when damaged. */
function parseJournal(text: string): Journal | undefined {
  try {
    return JournalSchema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * The file's records, legacy keys migrated in memory (`migrated`: whether there were any). Never writes: the
 * writers persist the migration. A missing or damaged file is an empty record (a damaged record must not
 * block database operations: it only lists leftovers).
 */
async function load(file: string): Promise<{ j: Journal; migrated: boolean }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { j: { version: 1, endpoints: {} }, migrated: false };
  }
  const j = parseJournal(text);
  if (!j) return { j: { version: 1, endpoints: {} }, migrated: false };
  return { j, migrated: migrateLegacyKeys(j) };
}

/** Folds the exact old keys of `endpoint` (legacyBridgeKeys) into it, in memory: whether any was there. */
function foldLegacyKeys(j: Journal, endpoint: string, legacyKeys: readonly string[]): boolean {
  const found = legacyKeys.filter((k) => k !== endpoint && Object.hasOwn(j.endpoints, k));
  for (const k of found) mergeKey(j, k, endpoint);
  return found.length > 0;
}

function entriesOf(j: Journal, endpoint: string): BridgeJournalEntry[] {
  return Object.hasOwn(j.endpoints, endpoint) ? [...(j.endpoints[endpoint] ?? [])] : [];
}

/** `recordedAt` in ms; an unreadable one counts as the oldest. */
function recordedMs(e: BridgeJournalEntry): number {
  const t = Date.parse(e.recordedAt);
  return Number.isFinite(t) ? t : -Infinity;
}

async function save(file: string, j: Journal): Promise<void> {
  const endpoints = Object.fromEntries(Object.entries(j.endpoints).filter(([, list]) => list.length > 0));
  await atomicWriteFile(file, JSON.stringify({ version: 1, endpoints }, null, 2) + '\n', { mode: 0o600 });
}

export class BridgeJournal {
  constructor(readonly file: string) {}

  /**
   * The entries of `endpoint`, for the sweep that deletes them. Entries still under one of `legacyKeys`
   * (legacyBridgeKeys: the exact old keys of that endpoint) are first folded into it, and any migration is
   * persisted (best effort).
   */
  list(endpoint: string, legacyKeys: readonly string[] = []): Promise<BridgeJournalEntry[]> {
    return serialized(this.file, async () => {
      const { j, migrated } = await load(this.file);
      if (foldLegacyKeys(j, endpoint, legacyKeys) || migrated) await save(this.file, j).catch(() => undefined);
      return entriesOf(j, endpoint);
    });
  }

  /**
   * The entries of `endpoint`, read-only (pendingBridgeLeftovers): legacy keys, its own exact old ones
   * included, are matched in memory only; the file is never written.
   */
  async peek(endpoint: string, legacyKeys: readonly string[] = []): Promise<BridgeJournalEntry[]> {
    const { j } = await load(this.file);
    foldLegacyKeys(j, endpoint, legacyKeys);
    return entriesOf(j, endpoint);
  }

  add(endpoint: string, entry: BridgeJournalEntry): Promise<void> {
    return serialized(this.file, async () => {
      const { j } = await load(this.file);
      const list = (Object.hasOwn(j.endpoints, endpoint) ? j.endpoints[endpoint] : undefined) ?? [];
      j.endpoints[endpoint] = [...list.filter((e) => e.path !== entry.path), entry];
      await save(this.file, j);
    });
  }

  remove(endpoint: string, remotePath: string): Promise<void> {
    return serialized(this.file, async () => {
      const { j, migrated } = await load(this.file);
      const list = Object.hasOwn(j.endpoints, endpoint) ? j.endpoints[endpoint] : undefined;
      if (!list?.some((e) => e.path === remotePath)) {
        if (migrated) await save(this.file, j).catch(() => undefined);
        return;
      }
      j.endpoints[endpoint] = list.filter((e) => e.path !== remotePath);
      await save(this.file, j);
    });
  }

  /**
   * Merges the records of another copy of this file (`text`: the `~/.navette` one, data-dir.ts) into this
   * one: a union by endpoint and path, legacy keys migrated; for a path recorded in both, the newest
   * `recordedAt` wins (a tie keeps this file's). Written atomically (0600) when anything changed; returns
   * whether it did. A damaged `text` merges nothing (as a damaged record lists nothing).
   */
  mergeFrom(text: string): Promise<boolean> {
    return serialized(this.file, async () => {
      const incoming = parseJournal(text);
      if (!incoming) return false;
      migrateLegacyKeys(incoming);
      const { j, migrated } = await load(this.file);
      let changed = migrated;
      for (const [endpoint, list] of Object.entries(incoming.endpoints)) {
        const own = entriesOf(j, endpoint);
        for (const e of list) {
          const i = own.findIndex((x) => x.path === e.path);
          if (i < 0) own.push(e);
          else if (recordedMs(e) > recordedMs(own[i]!)) own[i] = e;
          else continue;
          changed = true;
        }
        if (own.length > 0) j.endpoints[endpoint] = own;
      }
      if (changed) await save(this.file, j);
      return changed;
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
