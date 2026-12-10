/*
 * Where the SFTP/FTP transports keep their files (contract ftp-real-host-followups): one location for the
 * app and the CLI, Navette's data dir. Given (`dataDir`), else the default one (defaultDataDir:
 * `NAVETTE_DATA_DIR`, else `~/Library/Application Support/Navette`, as the app and the CLI resolve it), so
 * the app reads the same bridge records as the CLI even when it passes no data dir. Before T108 the
 * defaults were under `~/.navette/`.
 *
 * Migration: once per data dir, each of these files present under `~/.navette/` and missing from the data
 * dir is copied there (mode 0600). When the data dir already has one (the app kept its pins there before
 * T108), the pins and bridge records are merged entry by entry (T116): a union, the newest entry winning
 * (`addedAt` of a pin, `recordedAt` of a bridge record; a tie keeps the data dir's), written atomically
 * (0600) when anything changed. A pin file either side cannot read is never merged (reported, tried again
 * next time). `ftp_mtimes.json` is never written over. The `~/.navette` originals stay as they are. A marker
 * file in the data dir records that it ran (a file deleted from the data dir later is not copied again).
 * Into the default data dir only when it is the user's own (NAVETTE_DATA_DIR unset, see
 * homeMigrationTarget): a scratch data dir never receives the user's `~/.navette` files.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { z } from 'zod';
import { defaultDataDir, NAVETTE_DATA_DIR_ENV } from '../../registry/paths.js';
import { atomicWriteFile, isNotFound } from '../../util/fs.js';
import { BridgeJournal } from './bridge-journal.js';
import { FtpTlsPinsSchema, SftpKnownHostsSchema, writePinFile } from './pins.js';

/** The transport files (pins, bridge records, FTP modification times). */
export const TRANSPORT_DATA_FILES = ['ftp_tls_pins.json', 'ftp_bridges.json', 'ftp_mtimes.json', 'sftp_bridges.json', 'sftp_known_hosts.json'] as const;
export type TransportDataFileName = (typeof TRANSPORT_DATA_FILES)[number];

/** Written in the data dir once the migration from `~/.navette` ran. */
export const HOME_MIGRATION_MARKER = 'home_navette_migrated.json';

/**
 * The default data dir of the transport files when none is given: defaultDataDir() (`NAVETTE_DATA_DIR`,
 * else `~/Library/Application Support/Navette`). With `home` (tests: a stand-in for the user's home) it is
 * `<home>/Library/Application Support/Navette`, whatever NAVETTE_DATA_DIR says.
 */
export function defaultTransportDataDir(home?: string): string {
  return home === undefined ? defaultDataDir() : defaultDataDir({}, home);
}

/** Where a transport file lives by default: `<dataDir>/<name>`, else under defaultTransportDataDir(home). */
export function transportDataFile(name: TransportDataFileName, opts: { dataDir?: string | undefined; home?: string | undefined } = {}): string {
  return path.join(opts.dataDir || defaultTransportDataDir(opts.home), name);
}

/**
 * The data dir the `~/.navette` files are migrated into (contract ftp-real-host-followups), or undefined:
 * - `migrateFromHome: false`: none;
 * - a given `dataDir`: that one;
 * - none given: the default data dir, only when it is the user's own (NAVETTE_DATA_DIR unset, or a test
 *   `home`) and `usesDefaultFiles` (some transport file is at its default location: a transport whose files
 *   are all explicit never touches the default data dir).
 */
export function homeMigrationTarget(opts: {
  dataDir?: string | undefined;
  home?: string | undefined;
  migrateFromHome?: boolean | undefined;
  usesDefaultFiles: boolean;
}): string | undefined {
  if (opts.migrateFromHome === false) return undefined;
  if (opts.dataDir) return opts.dataDir;
  if (!opts.usesDefaultFiles) return undefined;
  if (opts.home === undefined && process.env[NAVETTE_DATA_DIR_ENV]?.trim()) return undefined;
  return defaultTransportDataDir(opts.home);
}

export interface HomeMigrationResult {
  /** Files copied by this call (none when the migration had already run). */
  copied: TransportDataFileName[];
  /** Files of the data dir that this call merged the `~/.navette` entries into (pins, bridge records). */
  merged: TransportDataFileName[];
  /** Failures (the migration runs again next time). */
  errors: string[];
}

/** A pin record: `{ <pinId>: { ..., addedAt } }`. */
type PinRecord = Record<string, { addedAt: string }>;

/** `addedAt` in ms; an unreadable one counts as the oldest. */
function addedMs(e: { addedAt: string }): number {
  const t = Date.parse(e.addedAt);
  return Number.isFinite(t) ? t : -Infinity;
}

/**
 * Merges the pins of `data` (the `~/.navette` copy) into the pin file `dest`: a union, the newest `addedAt`
 * winning for a pin in both (a tie keeps `dest`'s). Throws when either file is not a valid pin file (never
 * merged: a pin must never be silently dropped). Returns whether `dest` changed (then written atomically,
 * 0600).
 */
async function mergePinFile(dest: string, data: Buffer, schema: z.ZodType<object>, field: 'hosts' | 'pins'): Promise<boolean> {
  const parse = (text: string, what: string): Record<string, unknown> => {
    try {
      return schema.parse(JSON.parse(text)) as Record<string, unknown>;
    } catch (err) {
      const issue = (err as { issues?: Array<{ path?: PropertyKey[]; message?: string }> }).issues?.[0];
      const why = issue ? `${(issue.path ?? []).map(String).join('.') || 'top level'}: ${issue.message ?? 'invalid'}` : (err as Error).message;
      throw new Error(`${what} is not a valid pin file (${why})`, { cause: err });
    }
  };
  const incoming = parse(data.toString('utf8'), 'the ~/.navette copy');
  let text: string;
  try {
    text = await readFile(dest, 'utf8');
  } catch (err) {
    if (!isNotFound(err)) throw err;
    text = JSON.stringify({ version: 1, [field]: {} });
  }
  const own = parse(text, dest);
  const merged: PinRecord = { ...(own[field] as PinRecord) };
  let changed = false;
  for (const [id, pin] of Object.entries(incoming[field] as PinRecord)) {
    const mine = Object.hasOwn(merged, id) ? merged[id] : undefined;
    if (mine && addedMs(pin) <= addedMs(mine)) continue;
    merged[id] = pin;
    changed = true;
  }
  if (changed) await writePinFile(dest, { ...own, [field]: merged });
  return changed;
}

/** How a file the data dir already has takes the `~/.navette` entries (none: never written over). */
const MERGES: Partial<Record<TransportDataFileName, (dest: string, data: Buffer) => Promise<boolean>>> = {
  'sftp_known_hosts.json': (dest, data) => mergePinFile(dest, data, SftpKnownHostsSchema, 'hosts'),
  'ftp_tls_pins.json': (dest, data) => mergePinFile(dest, data, FtpTlsPinsSchema, 'pins'),
  'ftp_bridges.json': (dest, data) => new BridgeJournal(dest).mergeFrom(data.toString('utf8')),
  'sftp_bridges.json': (dest, data) => new BridgeJournal(dest).mergeFrom(data.toString('utf8')),
};

/** One migration at a time per data dir within this process. */
const running = new Map<string, Promise<HomeMigrationResult>>();

/**
 * Copy, once, the transport files of `<home>/.navette/` that `dataDir` does not have (0600; the originals are
 * kept), and merge the pins and bridge records into the ones it has (see the header). Never throws: problems
 * are returned in `errors`, and the marker is then not written, so the next call tries again.
 */
export function migrateTransportFilesFromHome(dataDir: string, opts: { home?: string | undefined } = {}): Promise<HomeMigrationResult> {
  const key = path.resolve(dataDir);
  const pending = running.get(key);
  if (pending) return pending.then(() => ({ copied: [], merged: [], errors: [] }));
  const run = migrate(key, opts.home ?? homedir()).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}

async function migrate(dataDir: string, home: string): Promise<HomeMigrationResult> {
  const result: HomeMigrationResult = { copied: [], merged: [], errors: [] };
  const marker = path.join(dataDir, HOME_MIGRATION_MARKER);
  try {
    await readFile(marker);
    return result; // already done
  } catch (err) {
    if (!isNotFound(err)) {
      result.errors.push(`cannot read ${marker}: ${(err as Error).message}`);
      return result;
    }
  }
  const from = path.join(home, '.navette');
  if (path.resolve(from) === dataDir) return result;
  for (const name of TRANSPORT_DATA_FILES) {
    let data: Buffer;
    try {
      data = await readFile(path.join(from, name));
    } catch (err) {
      if (!isNotFound(err)) result.errors.push(`cannot read ${path.join(from, name)}: ${(err as Error).message}`);
      continue;
    }
    const dest = path.join(dataDir, name);
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeFile(dest, data, { mode: 0o600, flag: 'wx' }); // `wx`: never over an existing file
      await chmod(dest, 0o600);
      result.copied.push(name);
      continue;
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EEXIST') {
        result.errors.push(`cannot copy ${name} to ${dataDir}: ${(err as Error).message}`);
        continue;
      }
    }
    // The data dir has its own: merged entry by entry, or (FTP modification times) kept as it is.
    const merge = MERGES[name];
    if (!merge) continue;
    try {
      if (await merge(dest, data)) result.merged.push(name);
    } catch (err) {
      result.errors.push(`cannot merge ${path.join(from, name)} into ${dest}: ${(err as Error).message}`);
    }
  }
  if (result.errors.length === 0) {
    try {
      await atomicWriteFile(marker, JSON.stringify({ version: 1, from, migratedAt: new Date().toISOString(), copied: result.copied, merged: result.merged }, null, 2) + '\n', { mode: 0o600 });
    } catch (err) {
      result.errors.push(`cannot write ${marker}: ${(err as Error).message}`);
    }
  }
  return result;
}
