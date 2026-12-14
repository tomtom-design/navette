/*
 * Demo backups (T142): a site's inventory as core's listSiteBackups shapes it (CONTRACTS.md#backups-inventory), built
 * from the demo sync's history (T141's past syncs, then the runs of this launch) and the stand-in files it wrote, plus
 * three invented cases so every kind and state shows:
 *  - a leftover archive of an interrupted pull nine days ago, named by no history line (name-only, its environment
 *    read from its file name), written as a stand-in like T141's;
 *  - a snapshot the user took four days ago (Take Snapshot: `navette-<yyyymmddhhmmss>`, core's `userMade`);
 *  - the database copy of a push twenty days ago that cleanup removed ten days ago (`missing` with `removedAt`).
 * T141's push folder of remote files was deleted since: missing. Sizes are invented (the stand-ins are a line of text).
 * T168: only on a scratch data dir. On the user's real data dir (or none: unit tests) nothing is invented, read or
 * written: the list is empty. Never touches DDEV; the snapshots are pretended there.
 *
 * NAVETTE_DEMO_BACKUPS (read on each list):
 *  - `snapshots-unreachable`: the snapshots cannot be listed (core's SITE_ROOT_MISSING): those the history names are
 *    `unknown`, without size; the user's own is not listed; one warning, as core words it.
 *  - `none`: no backups at all (the empty state).
 */
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { BACKUP_ITEM_KINDS, BackupInventorySchema, backupBaseName, backupsDir, defaultDataDir, fileTimestamp, isPathInside } from '@navette/core';
import type { BackupInventory, BackupItem, BackupItemKind, Site, SyncHistoryEntry } from '@navette/core';
import type { BackupsBackend, SyncBackend } from '../backends.js';
import { int, rng } from './fixtures.js';

export const DEMO_BACKUPS_ENV = 'NAVETTE_DEMO_BACKUPS';

export type DemoBackupsScenario = 'snapshots-unreachable' | 'none';

export function demoBackupsScenario(env: NodeJS.ProcessEnv = process.env): DemoBackupsScenario | undefined {
  const v = env[DEMO_BACKUPS_ENV]?.trim();
  return v === 'snapshots-unreachable' || v === 'none' ? v : undefined;
}

export interface DemoBackupsOptions {
  /** The demo sync: its history (in memory; past syncs seeded on a scratch data dir) names the backups. */
  sync: Pick<SyncBackend, 'history'>;
  /** Navette's data dir. Omitted (tests), or the user's real one: an empty list, nothing written. */
  dataDir?: string;
  /** Home of the user whose real data dir is never used (tests: a temp one). Default: this user's. */
  home?: string;
  now?: () => number;
  /** Process env read on each list (NAVETTE_DEMO_BACKUPS). Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How much of the demo history is read (the real inventory reads all of it). */
const HISTORY_READ = 500;

/** Invented sizes per kind, in bytes (min, max). */
const SIZES: Readonly<Record<BackupItemKind, [number, number]>> = {
  'local-db-snapshot': [14_000_000, 62_000_000],
  'local-files': [1_500_000, 38_000_000],
  'remote-db': [4_000_000, 28_000_000],
  'remote-files': [300_000, 6_000_000],
};

const isItemKind = (k: string): k is BackupItemKind => (BACKUP_ITEM_KINDS as readonly string[]).includes(k);

/** An ISO time to the second, as core parses it back from a file or snapshot name. */
const toSecond = (t: number): Date => new Date(Math.floor(t / 1000) * 1000);

/** What a history entry says of one of its backups (core's HistoryRef). */
interface Ref {
  at: string;
  envName: string;
  envId: string;
  direction?: 'pull' | 'push';
  historyEntryId: string;
  description: string;
}

/** An item, its keys in core's order (core's `item()`): a history ref verifies it and gives its time and environment. */
function item(f: Omit<BackupItem, 'envId' | 'envNameSource' | 'verified' | 'historyEntryId' | 'description'>, ref?: Ref): BackupItem {
  const envName = ref ? ref.envName : f.envName;
  const direction = ref ? ref.direction : f.direction;
  return {
    id: f.id,
    kind: f.kind,
    at: ref?.at ?? f.at,
    ...(envName !== undefined ? { envName, envNameSource: ref ? ('history' as const) : ('file-name' as const) } : {}),
    ...(ref ? { envId: ref.envId } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(f.path !== undefined ? { path: f.path } : {}),
    ...(f.name !== undefined ? { name: f.name } : {}),
    ...(f.sizeBytes !== undefined && f.state === 'present' ? { sizeBytes: f.sizeBytes } : {}),
    state: f.state,
    ...(f.removedAt !== undefined && f.state === 'missing' ? { removedAt: f.removedAt } : {}),
    verified: ref !== undefined,
    ...(f.userMade && !ref ? { userMade: true as const } : {}),
    ...(ref ? { historyEntryId: ref.historyEntryId, description: ref.description } : {}),
  };
}

const exists = (p: string): Promise<boolean> => lstat(p).then(
  () => true,
  () => false,
);

export class DemoBackups implements BackupsBackend {
  private readonly sync: Pick<SyncBackend, 'history'>;
  /** Undefined on the user's real data dir (T168) or without one. */
  private readonly dataDir: string | undefined;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  /** Stand-ins already written (once each; one deleted since stays deleted, as on a real disk). */
  private readonly written = new Set<string>();

  constructor(opts: DemoBackupsOptions) {
    this.sync = opts.sync;
    this.now = opts.now ?? Date.now;
    this.env = opts.env ?? process.env;
    // Same rule as DemoSync's: nothing is invented for, nor written into, the user's real data dir.
    const real = defaultDataDir({}, opts.home);
    this.dataDir = opts.dataDir !== undefined && !isPathInside(opts.dataDir, real) ? opts.dataDir : undefined;
  }

  async list(site: Site): Promise<BackupInventory> {
    const scenario = demoBackupsScenario(this.env);
    const empty: BackupInventory = { siteId: site.id, totalBytes: 0, items: [], snapshots: 'listed' };
    if (this.dataDir === undefined || scenario === 'none') return empty;
    const history = await this.sync.history(site, HISTORY_READ);
    if (history.length === 0) return empty;
    const dir = path.resolve(backupsDir(this.dataDir, site.slug));
    const unreachable = scenario === 'snapshots-unreachable';
    const size = (id: string, kind: BackupItemKind) => int(rng(`${site.id}:${id}:size`), ...SIZES[kind]);
    const items = new Map<string, BackupItem>();

    // What the history names (newest entry first: the first naming a backup wins), as core matches it.
    for (const entry of history) {
      for (const b of entry.backups) {
        if (!isItemKind(b.kind)) continue;
        const ref: Ref = {
          at: entry.startedAt,
          envName: entry.envName,
          envId: entry.envId,
          ...(entry.kind === 'restore' ? {} : { direction: entry.direction }),
          historyEntryId: entry.id,
          description: b.description,
        };
        if (b.kind === 'local-db-snapshot') {
          if (!b.name || items.has(`snapshot:${b.name}`)) continue;
          const id = `snapshot:${b.name}`;
          items.set(id, item({ id, kind: b.kind, at: ref.at, name: b.name, state: unreachable ? 'unknown' : 'present', sizeBytes: size(id, b.kind) }, ref));
          continue;
        }
        // The demo's own short paths (no data dir) and anything outside the site's folder are not core's backups.
        if (!b.path || !path.isAbsolute(b.path) || path.dirname(path.resolve(b.path)) !== dir) continue;
        const id = path.basename(b.path);
        if (items.has(id)) continue;
        const there = await exists(b.path);
        items.set(id, item({ id, kind: b.kind, at: ref.at, path: b.path, state: there ? 'present' : 'missing', sizeBytes: size(id, b.kind) }, ref));
      }
    }
    await this.invented(site, history, dir, unreachable, items, size);

    const list = [...items.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return BackupInventorySchema.parse({
      siteId: site.id,
      totalBytes: list.reduce((n, i) => n + (i.state === 'present' ? (i.sizeBytes ?? 0) : 0), 0),
      items: list,
      snapshots: unreachable ? 'unreachable' : 'listed',
      ...(unreachable
        ? { snapshotsErrorCode: 'SITE_ROOT_MISSING', warnings: [`Local database snapshots could not be listed: The site folder ${site.root} was not found`] }
        : {}),
    });
  }

  /** The three invented cases (see the header), for a site whose history has a pull and a push. */
  private async invented(
    site: Site,
    history: readonly SyncHistoryEntry[],
    dir: string,
    unreachable: boolean,
    items: Map<string, BackupItem>,
    size: (id: string, kind: BackupItemKind) => number,
  ): Promise<void> {
    const now = this.now();
    // The oldest pull and push (T141's past syncs): the same environments whatever this launch ran since.
    const oldest = [...history].reverse();
    const pull = oldest.find((e) => e.direction === 'pull' && e.kind !== 'restore' && e.kind !== 'deploy');
    const push = oldest.find((e) => e.direction === 'push' && e.kind !== 'restore' && e.kind !== 'deploy');

    if (pull) {
      // A pull interrupted nine days ago left its archive; no history line names it.
      const at = toSecond(now - 9 * DAY_MS - int(rng(`${site.id}:leftover`), 1, 9) * HOUR_MS);
      const base = backupBaseName(at, pull.envName, 'pre-pull');
      const file = path.join(dir, `${base}-files.tar.gz`);
      await this.writeStandIn(file);
      if (await exists(file)) {
        const envName = base.slice(fileTimestamp(at).length + 1, -'-pre-pull'.length);
        const id = path.basename(file);
        items.set(id, item({ id, kind: 'local-files', at: at.toISOString(), envName, direction: 'pull', path: file, sizeBytes: size(id, 'local-files'), state: 'present' }));
      }
    }

    if (!unreachable) {
      // Take Snapshot four days ago: the user's own (navette-<yyyymmddhhmmss>, UTC).
      const at = toSecond(now - 4 * DAY_MS - int(rng(`${site.id}:yours`), 1, 9) * HOUR_MS);
      const name = `navette-${fileTimestamp(at).replace(/[TZ]/g, '')}`;
      const id = `snapshot:${name}`;
      items.set(id, item({ id, kind: 'local-db-snapshot', at: at.toISOString(), name, sizeBytes: size(id, 'local-db-snapshot'), state: 'present', userMade: true }));
    }

    if (push) {
      // A push twenty days ago (older than the history kept here): cleanup removed its database copy ten days ago.
      const r = rng(`${site.id}:removed`);
      const at = toSecond(now - 20 * DAY_MS - int(r, 1, 9) * HOUR_MS);
      const file = path.join(dir, `${backupBaseName(at, push.envName, 'pre-push')}.sql.gz`);
      const ref: Ref = {
        at: at.toISOString(),
        envName: push.envName,
        envId: push.envId,
        direction: 'push',
        historyEntryId: `sync_${int(r, 36 ** 7, 36 ** 8 - 1).toString(36)}`,
        description: `${push.envName} database before the push`,
      };
      const removedAt = toSecond(now - 10 * DAY_MS - int(r, 1, 9) * HOUR_MS).toISOString();
      const id = path.basename(file);
      if (!(await exists(file))) items.set(id, item({ id, kind: 'remote-db', at: ref.at, path: file, state: 'missing', removedAt }, ref));
    }
  }

  /** A stand-in (a line of text, gzipped), only in a scratch data dir, written once. */
  private async writeStandIn(file: string): Promise<void> {
    if (this.dataDir === undefined || this.written.has(file)) return;
    this.written.add(file);
    const text = 'Navette demo: a stand-in for a backup. Nothing was copied; nothing here is real.\n';
    try {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, gzipSync(text), { mode: 0o600, flag: 'wx' });
    } catch {
      // Already there (an earlier launch on this scratch data dir), or not writable: listed only if it is there.
    }
  }
}
