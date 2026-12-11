/*
 * An in-memory remote for remote-restore tests (T136): files and folders with size and mtime, and a database
 * held as its SQL dump text. planFiles compares a local folder with it under the spec's rsync filters (the
 * real filter engine), transferFiles applies exactly `allowed`, downloadFiles keeps the remote mtimes, and
 * dbImport makes the imported dump the database (DROP statements included). Nothing touches a real host.
 */
import { lstat, mkdir, readdir, readFile, readlink, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { selectPaths, summarizeChanges } from '../../src/index.js';
import type {
  DbTableInfo,
  FileChange,
  FileChangeSet,
  FileTransferOptions,
  FileTransferResult,
  FileTransferSpec,
  JobContext,
  RemoteSiteInfo,
  SkippedFileChange,
  Transport,
} from '../../src/index.js';

export interface MemFile {
  data: string;
  mtimeMs: number;
  link?: boolean;
}

/** A mysqldump-like dump: every table (DROP + CREATE), the options rows (siteurl, home, blogname), the trailer. */
export function memDump(home: string, tables: readonly string[], title: string): string {
  const out = ['-- MySQL dump 10.13', '/*!40101 SET NAMES utf8mb4 */;', ''];
  for (const t of tables) {
    out.push(`DROP TABLE IF EXISTS \`${t}\`;`, `CREATE TABLE \`${t}\` (\n  \`id\` int\n);`);
    if (t === 'wp_options') {
      out.push(`INSERT INTO \`wp_options\` VALUES (1,'siteurl','${home}','yes'),(2,'home','${home}','yes'),(3,'blogname','${title}','yes');`);
    }
  }
  out.push('', '-- Dump completed on 2026-12-07 12:00:00', '');
  return out.join('\n');
}

interface LocalEntry {
  kind: 'file' | 'dir' | 'symlink';
  size: number;
  mtimeMs: number;
}

async function listLocal(root: string): Promise<Map<string, LocalEntry>> {
  const out = new Map<string, LocalEntry>();
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const st = await lstat(path.join(root, r));
      if (st.isSymbolicLink()) out.set(r, { kind: 'symlink', size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
      else if (st.isDirectory()) {
        out.set(r, { kind: 'dir', size: 0, mtimeMs: 0 });
        await walk(r);
      } else out.set(r, { kind: 'file', size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
    }
  };
  await walk('');
  return out;
}

const parentsOf = (p: string): string[] => {
  const parts = p.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
};

export class MemRemote implements Transport {
  kind: 'ssh' | 'sftp' | 'ftp' = 'ssh';
  label = 'acmestg@acmestg.ssh.wpengine.net:/sites/acmestg';
  files = new Map<string, MemFile>();
  dirs = new Set<string>();
  /** The database: its tables and the options a restore must bring back. */
  tableSet = new Set<string>(['wp_options', 'wp_posts']);
  homeUrl: string | undefined;
  blogname: string | undefined;
  prefix = 'wp_';
  calls: string[] = [];
  /** dbImport throws this (after taking the dump: the import "started"). */
  failImport: Error | undefined;
  /** transferFiles throws this before writing anything. */
  failTransfer: Error | undefined;
  /** Text of the last dbImport. */
  imported = '';
  /** Specs of planFiles calls, in order. */
  planSpecs: FileTransferSpec[] = [];
  /** Options of the last transferFiles call. */
  transferOptions: FileTransferOptions | undefined;
  closed = 0;

  constructor(home = 'https://acme.com', title = 'Remote title') {
    this.homeUrl = home;
    this.blogname = title;
  }

  /** Adds a file (and its folders). */
  put(rel: string, data: string, mtimeMs = Date.parse('2026-01-01T00:00:00Z')): void {
    for (const d of parentsOf(rel)) this.dirs.add(d);
    this.files.set(rel, { data, mtimeMs });
  }

  home(): string | undefined {
    return this.homeUrl;
  }

  title(): string | undefined {
    return this.blogname;
  }

  tables(): string[] {
    return [...this.tableSet].sort();
  }

  /** The database as a dump (what dbExport writes). */
  dump(): string {
    return memDump(this.homeUrl ?? '', this.tables(), this.blogname ?? '');
  }

  /** Everything a restore must bring back: files (content), folders, tables, home, title. */
  state(): { files: string[]; dirs: string[]; tables: string[]; home: string | undefined; title: string | undefined } {
    return {
      files: [...this.files].map(([p, f]) => `${p}=${f.data}`).sort(),
      dirs: [...this.dirs].sort(),
      tables: this.tables(),
      home: this.home(),
      title: this.title(),
    };
  }

  setBridgeUrl(): void {}

  connect(): Promise<void> {
    this.calls.push('connect');
    return Promise.resolve();
  }

  probe(_ctx: JobContext, opts?: { refresh?: boolean }): Promise<RemoteSiteInfo> {
    this.calls.push(opts?.refresh ? 'probe:refresh' : 'probe');
    const home = this.home() ?? '';
    return Promise.resolve({ home, siteUrl: home, absPath: '/nas/content/live/acmestg', root: '/sites/acmestg', tablePrefix: this.prefix, multisite: false });
  }

  private remoteEntries(): Map<string, LocalEntry> {
    const out = new Map<string, LocalEntry>();
    for (const d of this.dirs) out.set(d, { kind: 'dir', size: 0, mtimeMs: 0 });
    for (const [p, f] of this.files) out.set(p, { kind: f.link ? 'symlink' : 'file', size: Buffer.byteLength(f.data), mtimeMs: f.mtimeMs });
    return out;
  }

  async planFiles(spec: FileTransferSpec): Promise<FileChangeSet> {
    this.calls.push(`planFiles:${spec.direction}:${spec.delete}`);
    this.planSpecs.push(spec);
    const local = await listLocal(spec.localRoot);
    const remote = this.remoteEntries();
    const [src, dst] = spec.direction === 'push' ? [local, remote] : [remote, local];
    const select = (m: Map<string, LocalEntry>): string[] =>
      selectPaths(spec.filters, [...m.keys()], new Set([...m].filter(([, e]) => e.kind === 'dir').map(([p]) => p)));
    const changes: FileChange[] = [];
    for (const p of select(src)) {
      const s = src.get(p)!;
      const d = dst.get(p);
      if (s.kind === 'dir') {
        if (!d) changes.push({ path: `${p}/`, action: 'add', kind: 'dir', bytes: 0 });
        continue;
      }
      if (!d) changes.push({ path: p, action: 'add', kind: s.kind, bytes: s.size });
      else if (d.size !== s.size || d.mtimeMs !== s.mtimeMs) changes.push({ path: p, action: 'update', kind: s.kind, bytes: s.size });
    }
    if (spec.delete) {
      for (const p of select(dst)) {
        if (src.has(p)) continue;
        const d = dst.get(p)!;
        changes.push(d.kind === 'dir' ? { path: `${p}/`, action: 'delete', kind: 'dir', bytes: 0 } : { path: p, action: 'delete', kind: d.kind, bytes: 0 });
      }
    }
    return summarizeChanges(changes);
  }

  async transferFiles(spec: FileTransferSpec, _ctx?: JobContext, opts: FileTransferOptions = {}): Promise<FileTransferResult> {
    this.calls.push(`transferFiles:${spec.direction}`);
    this.transferOptions = opts;
    if (this.failTransfer) throw this.failTransfer;
    if (spec.direction !== 'push') throw new Error('MemRemote: pushes only');
    const allowed = opts.allowed ?? { add: new Set<string>(), update: new Set<string>(), delete: new Set<string>() };
    const counts = { add: 0, update: 0, delete: 0, dirsAdded: 0, dirsDeleted: 0 };
    const skipped: SkippedFileChange[] = [];
    let bytes = 0;
    for (const action of ['add', 'update'] as const) {
      for (const p of [...allowed[action]].sort()) {
        const rel = p.replace(/\/$/, '');
        const full = path.join(spec.localRoot, rel);
        const st = await lstat(full).catch(() => undefined);
        if (!st) {
          skipped.push({ path: p, action, kind: 'file', reason: 'gone' });
          continue;
        }
        if (st.isDirectory()) {
          for (const d of [...parentsOf(rel), rel]) {
            if (!this.dirs.has(d)) counts.dirsAdded++;
            this.dirs.add(d);
          }
          continue;
        }
        const exists = this.files.has(rel);
        if (action === 'add' && exists) {
          skipped.push({ path: p, action, kind: 'file', reason: 'exists' });
          continue;
        }
        const data = st.isSymbolicLink() ? await readlink(full) : await readFile(full, 'utf8');
        this.put(rel, data, Math.floor(st.mtimeMs));
        if (st.isSymbolicLink()) this.files.get(rel)!.link = true;
        counts[exists ? 'update' : 'add']++;
        bytes += st.size;
      }
    }
    const deepestFirst = [...allowed.delete].sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? 1 : -1));
    for (const p of deepestFirst) {
      const rel = p.replace(/\/$/, '');
      if (this.files.delete(rel)) {
        counts.delete++;
        continue;
      }
      if (!this.dirs.has(rel)) {
        skipped.push({ path: p, action: 'delete', kind: p.endsWith('/') ? 'dir' : 'file', reason: 'gone' });
        continue;
      }
      const busy = [...this.files.keys(), ...this.dirs].some((q) => q.startsWith(`${rel}/`));
      if (busy) {
        skipped.push({ path: p, action: 'delete', kind: 'dir', reason: 'exists' });
        continue;
      }
      this.dirs.delete(rel);
      counts.dirsDeleted++;
    }
    return { counts, bytes, warnings: [], skipped };
  }

  async downloadFiles(paths: string[], destDir: string): Promise<{ warnings: string[]; missing: string[] }> {
    this.calls.push(`downloadFiles:${[...paths].sort().join(',')}:${path.basename(destDir)}`);
    const missing: string[] = [];
    for (const p of paths) {
      const f = this.files.get(p);
      if (!f) {
        missing.push(p);
        continue;
      }
      const dest = path.join(destDir, p);
      await mkdir(path.dirname(dest), { recursive: true });
      if (f.link) await symlink(f.data, dest);
      else {
        await writeFile(dest, f.data);
        await utimes(dest, f.mtimeMs / 1000, f.mtimeMs / 1000);
      }
    }
    return { warnings: [], missing };
  }

  dbTables(): Promise<DbTableInfo[]> {
    this.calls.push('dbTables');
    return Promise.resolve(this.tables().map((name) => ({ name, bytes: 10 })));
  }

  async dbExport(destFile: string): Promise<void> {
    this.calls.push(`dbExport:${path.basename(destFile)}`);
    await writeFile(destFile, gzipSync(this.dump()));
  }

  async dbImport(srcFile: string): Promise<void> {
    this.calls.push('dbImport');
    this.imported = await readFile(srcFile, 'utf8');
    if (this.failImport) throw this.failImport;
    // In order: DROP and CREATE statements change the tables, the options rows set home and title.
    for (const m of this.imported.matchAll(/DROP TABLE IF EXISTS `([^`]+)`|CREATE TABLE `([^`]+)`|\(\d+,'(home|blogname)','([^']*)'/g)) {
      if (m[1] !== undefined) this.tableSet.delete(m[1]);
      else if (m[2] !== undefined) this.tableSet.add(m[2]);
      else if (m[3] === 'home') this.homeUrl = m[4];
      else this.blogname = m[4];
    }
  }

  flushCaches(): Promise<string[]> {
    this.calls.push('flushCaches');
    return Promise.resolve([]);
  }

  close(): Promise<void> {
    this.closed++;
    this.calls.push('close');
    return Promise.resolve();
  }
}
