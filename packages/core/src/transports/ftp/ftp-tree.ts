/*
 * The FTP side of the file trees (TreeFs over an FtpSession), so walkTree / diffTrees / applyDiff push and
 * pull exactly as over SFTP: rsync quick check on size + whole-second mtime, temp name + rename, deletes
 * last.
 *
 * Keeping the next diff stable (what SFTP does with setstat):
 *   - listings give exact mtimes: MLSD (modify fact), or LIST completed by one MDTM per file;
 *   - pull: the local copy gets the listed mtime (LocalTreeFs), so the next listing compares equal;
 *   - push: after the upload the remote mtime is set to the local one (MFMT, or vsftpd's `MDTM <time>`),
 *     checked once per session by reading it back;
 *   - when the server can neither set an mtime nor list it exactly, the mtime record (FtpMtimeRecord,
 *     `ftp_mtimes.json` in Navette's data dir) keeps, per uploaded file, its size and the mtime the
 *     server lists right after the upload, with the local mtime it stands for. A later listing that still shows that
 *     size and listed mtime is read as the local mtime; any other value means the file changed on the
 *     server, and the record is dropped (the quick check then compares the real values).
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../../errors.js';
import { atomicWriteFile } from '../../util/fs.js';
import type { RemoteTree } from '../shared/bridged-transport.js';
import { remoteAbs } from '../shared/remote-checks.js';
import { errMessage, tempNameFor } from '../shared/tree.js';
import type { EntryKind, ListedEntry, TreeEntry, WriteAttrs } from '../shared/tree.js';
import { renameLeftTargetMissing } from './ftp-client.js';
import type { FtpSession } from './ftp-client.js';

const RecordSchema = z.object({
  version: z.literal(1),
  /** Keyed by endpoint label, then by root-relative path. */
  endpoints: z.record(z.string(), z.record(z.string(), z.object({ size: z.number(), listed: z.number(), mtime: z.number() }))),
});
type RecordFile = z.infer<typeof RecordSchema>;

export interface FtpMtimeEntry {
  size: number;
  /** The mtime the server lists for the file (as uploaded). */
  listed: number;
  /** The mtime it stands for (the source's). */
  mtime: number;
}

/** Per-endpoint record of the mtimes an FTP server could not keep (see the header). */
export class FtpMtimeRecord {
  private entries: Map<string, FtpMtimeEntry> | undefined;
  private loading: Promise<void> | undefined;
  private dirty = false;

  constructor(
    readonly file: string,
    readonly endpoint: string,
  ) {}

  private static async read(file: string): Promise<RecordFile> {
    try {
      return RecordSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      // Missing or damaged: start over (the worst case is one more upload of the files it listed).
      return { version: 1, endpoints: {} };
    }
  }

  load(): Promise<void> {
    this.loading ??= (async () => {
      const all = await FtpMtimeRecord.read(this.file);
      const mine = Object.hasOwn(all.endpoints, this.endpoint) ? all.endpoints[this.endpoint] : undefined;
      this.entries = new Map(Object.entries(mine ?? {}));
    })();
    return this.loading;
  }

  get(rel: string): FtpMtimeEntry | undefined {
    return this.entries?.get(rel);
  }

  set(rel: string, entry: FtpMtimeEntry): void {
    if (!this.entries) return;
    this.entries.set(rel, entry);
    this.dirty = true;
  }

  delete(rel: string): void {
    if (this.entries?.delete(rel)) this.dirty = true;
  }

  /** The (logical) mtime of a listed file: the recorded one when the server still lists what it listed after the upload. */
  resolve(rel: string, size: number, listed: number): number {
    const r = this.get(rel);
    if (!r) return listed;
    if (r.size === size && r.listed === listed) return r.mtime;
    this.delete(rel);
    return listed;
  }

  async save(): Promise<void> {
    if (!this.dirty || !this.entries) return;
    const all = await FtpMtimeRecord.read(this.file);
    const endpoints = { ...all.endpoints };
    if (this.entries.size > 0) endpoints[this.endpoint] = Object.fromEntries(this.entries);
    else delete endpoints[this.endpoint];
    await atomicWriteFile(this.file, JSON.stringify({ version: 1, endpoints }, null, 1) + '\n', { mode: 0o600 });
    this.dirty = false;
  }
}

/** Mark errors raised while writing the destination, so a missing parent is not taken for a vanished source. */
function destError(err: unknown): unknown {
  if (err && typeof err === 'object') (err as { side?: string }).side = 'dest';
  return err;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new NavetteError('CANCELLED', 'Cancelled');
}

export interface FtpTreeOptions {
  mtimes: FtpMtimeRecord;
  /** A live session for cleanups once the transfer's session was lost. */
  cleanupSession: () => Promise<FtpSession>;
  /** Once-per-transport notes. */
  notes: { chmodRefused: boolean };
}

/** The remote tree (FTP) rooted at `root`. */
export class FtpTreeFs implements RemoteTree {
  readonly label: string;
  /**
   * Set once a listing came from a plain LIST (no MLSD, `LIST -a` refused), which may leave dot-files out:
   * this tree then says nothing about dot-files.
   */
  dotFilesUnknown = false;
  /** Directories (root-relative, `''` = root) whose listing came back empty during this tree's walk. */
  readonly emptyListings: string[] = [];

  constructor(
    private readonly session: () => FtpSession,
    readonly root: string,
    label: string,
    private readonly opts: FtpTreeOptions,
  ) {
    this.label = label;
  }

  abs(rel: string): string {
    return remoteAbs(this.root, rel);
  }

  async list(rel: string): Promise<ListedEntry[]> {
    const s = this.session();
    await this.opts.mtimes.load();
    const entries = await s.list(this.abs(rel));
    if (s.listingMayHideDotFiles) this.dotFilesUnknown = true;
    if (entries.length === 0) this.emptyListings.push(rel);
    return entries.map((e) => {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      // A symlink whose target the listing does not show cannot be compared or recreated: skipped like a device.
      const kind: EntryKind = e.kind === 'symlink' && e.target === undefined ? 'other' : e.kind;
      const mtime = kind === 'file' ? this.opts.mtimes.resolve(childRel, e.size, e.mtime) : e.mtime;
      return {
        name: e.name,
        kind,
        size: kind === 'file' ? e.size : 0,
        mtime,
        mode: e.mode ?? (kind === 'dir' ? 0o755 : 0o644),
        ...(kind === 'symlink' && e.target !== undefined ? { target: e.target } : {}),
      };
    });
  }

  /** Confirm every empty listing of the walk by other means (FtpSession.confirmEmpty): FTP_LIST_FAILED otherwise. */
  async confirmEmptyListings(): Promise<void> {
    for (const rel of this.emptyListings) await this.session().confirmEmpty(this.abs(rel));
  }

  /**
   * A path the listings may not show (dot-files hidden by a plain LIST), asked for directly: its entry,
   * undefined when it does not exist, null when the server cannot tell.
   */
  async probe(rel: string): Promise<TreeEntry | null | undefined> {
    await this.opts.mtimes.load();
    const e = await this.session().probe(this.abs(rel));
    if (!e) return e;
    // Without an exact time (no MDTM) a file never compares equal: it is sent again, backed up first.
    const mtime = e.kind === 'file' && e.precise && e.size >= 0 ? this.opts.mtimes.resolve(rel, e.size, e.mtime) : e.mtime;
    return { kind: e.kind === 'symlink' && e.target === undefined ? 'other' : e.kind, size: e.kind === 'file' ? e.size : 0, mtime, mode: e.mode ?? (e.kind === 'dir' ? 0o755 : 0o644) };
  }

  readlink(rel: string): Promise<string> {
    return this.session().readlink(this.abs(rel));
  }

  async *read(rel: string, signal: AbortSignal): AsyncIterable<Buffer> {
    yield* this.session().download(this.abs(rel), signal);
  }

  async writeAtomic(rel: string, data: AsyncIterable<Buffer>, attrs: WriteAttrs, signal: AbortSignal, onBytes: (n: number) => void): Promise<string[]> {
    const s = this.session();
    const target = this.abs(rel);
    const tmp = this.abs(tempNameFor(rel));
    const warnings: string[] = [];
    let sourceError: unknown;
    const source = (async function* (): AsyncGenerator<Buffer> {
      try {
        yield* data;
      } catch (err) {
        sourceError = err;
        throw err;
      }
    })();
    let renamed = false;
    try {
      try {
        await s.upload(tmp, source, signal, onBytes);
      } catch (err) {
        throw err === sourceError || signal.aborted ? err : destError(err);
      }
      if (signal.aborted) throw abortError(signal);
      if (!(await s.chmod(tmp, attrs.mode & 0o7777 || 0o644)) && !this.opts.notes.chmodRefused) {
        this.opts.notes.chmodRefused = true;
        warnings.push(`${this.label}: the server refused to set file permissions (SITE CHMOD): new files keep the server's default permissions`);
      }
      const timeSet = await s.setMtime(tmp, attrs.mtime);
      let leftover: string | undefined;
      try {
        leftover = await s.renameOver(tmp, target);
      } catch (err) {
        // The aside copy (`missing.previous`) is never deleted here: at worst it is the only previous version.
        const missing = renameLeftTargetMissing(err);
        if (!missing) throw destError(err);
        const outcome = s.alive ? 'unknown' : await this.putBack(missing.previous, target);
        if (outcome === 'unknown') {
          renamed = true; // both versions stay where the error says
          throw destError(err);
        }
        if (outcome === 'restored') {
          throw destError(
            new NavetteError('FTP_DISCONNECTED', `${this.label}: could not replace ${rel} (${errMessage(err)}); its previous version was put back over a new connection`, {
              cause: err,
              details: { target, temp: tmp },
            }),
          );
        }
        // `target` is there (the new version renamed into place, or never moved aside): nothing to put back.
        throw destError(
          new NavetteError(
            'FTP_DISCONNECTED',
            `${this.label}: the connection was lost while ${rel} was being replaced (${errMessage(err)}); ${rel} is on the server, and its previous version may remain as ${path.posix.basename(missing.previous)} (hidden file: check it, then delete it)`,
            { cause: err, details: { target, temp: tmp, previous: missing.previous } },
          ),
        );
      }
      renamed = true;
      if (leftover) {
        warnings.push(`${this.label}: the previous version of ${rel} could not be deleted after the update: it stays on the server as ${path.posix.basename(leftover)} (hidden file, delete it manually)`);
      }
      if (timeSet && s.preciseListing) {
        this.opts.mtimes.delete(rel);
      } else {
        const e = await s.entry(target);
        if (e?.kind === 'file') this.opts.mtimes.set(rel, { size: e.size, listed: e.mtime, mtime: attrs.mtime });
      }
    } finally {
      if (!renamed) await this.removeTemp(s, tmp);
    }
    return warnings;
  }

  /**
   * After a lost connection that may have left `target` moved aside: over a fresh session, rename the
   * aside copy back only when `target` is confirmed absent ('restored'); 'present' when `target` is there
   * (nothing is put over it); 'unknown' when that cannot be done or told. Never throws.
   */
  private async putBack(previous: string, target: string): Promise<'restored' | 'present' | 'unknown'> {
    try {
      const live = await this.opts.cleanupSession();
      if (!(await live.absent(target))) return (await live.entry(target)) ? 'present' : 'unknown';
      await live.rename(previous, target);
      return 'restored';
    } catch {
      return 'unknown';
    }
  }

  /** Never throws: on a lost session, a fresh one removes the temp file. */
  private async removeTemp(s: FtpSession, tmp: string): Promise<void> {
    try {
      const live = s.alive ? s : await this.opts.cleanupSession();
      await live.unlinkMaybe(tmp);
    } catch {
      // best effort: a hidden `.…navette-….tmp` file may stay (never executed by the web server)
    }
  }

  async mkdir(rel: string, mode: number): Promise<void> {
    const s = this.session();
    const p = this.abs(rel);
    await s.mkdir(p);
    await s.chmod(p, mode & 0o7777 || 0o755);
  }

  symlink(rel: string): Promise<void> {
    return Promise.reject(new Error(`${rel}: FTP cannot create symlinks`));
  }

  async remove(rel: string, kind: EntryKind): Promise<void> {
    const s = this.session();
    if (kind === 'dir') await s.rmdirMaybe(this.abs(rel));
    else await s.unlinkMaybe(this.abs(rel));
    this.opts.mtimes.delete(rel);
  }
}
