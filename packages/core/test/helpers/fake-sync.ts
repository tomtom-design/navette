/* Fakes for sync engine / CLI tests: an in-memory Transport and LocalTarget that record calls. */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { summarizeChanges } from '../../src/index.js';
import type {
  DbSnapshotInfo,
  DbTableInfo,
  ExecResult,
  FileChange,
  FileChangeSet,
  FileTransferOptions,
  FileTransferResult,
  FileTransferSpec,
  JobContext,
  LocalTarget,
  RemoteSiteInfo,
  Site,
  SkippedFileChange,
  Transport,
} from '../../src/index.js';

export const DUMP =
  '-- MariaDB dump\nCREATE TABLE `wp_options` (id int);\nINSERT INTO wp_options VALUES (1);\n' +
  'CREATE TABLE `wp_posts` (id int);\n-- Dump completed on 2026-12-07\n';

export class FakeTransport implements Transport {
  readonly kind = 'ssh' as const;
  readonly label = 'u@fake:/sites/acme';
  calls: string[] = [];
  info: RemoteSiteInfo = {
    home: 'https://acme.com',
    siteUrl: 'https://acme.com',
    absPath: '/nas/content/live/acme',
    root: '/sites/acme',
    tablePrefix: 'wp_',
    multisite: false,
  };
  changes: FileChange[] = [
    { path: 'wp-content/themes/acme/style.css', action: 'update', kind: 'file', bytes: 10 },
    { path: 'wp-content/themes/acme/new.php', action: 'add', kind: 'file', bytes: 20 },
    { path: 'wp-content/themes/acme/old.php', action: 'delete', kind: 'file', bytes: 0 },
  ];
  tables: DbTableInfo[] = [
    { name: 'wp_options', bytes: 100 },
    { name: 'wp_posts', bytes: 200 },
  ];
  failImport = false;
  /** URL the DB bridge is reached through (setBridgeUrl; undefined = the public URL). */
  bridgeUrl: string | undefined;
  /** DB-bridge operations with the bridge URL each one used. */
  bridgeCalls: Array<[string, string | undefined]> = [];
  setBridgeUrl(url: string | undefined): void {
    this.bridgeUrl = url;
  }
  connect(): Promise<void> {
    this.calls.push('connect');
    return Promise.resolve();
  }
  probe(_ctx: JobContext, opts?: { refresh?: boolean }): Promise<RemoteSiteInfo> {
    this.calls.push(opts?.refresh ? 'probe:refresh' : 'probe');
    this.bridgeCalls.push([opts?.refresh ? 'probe:refresh' : 'probe', this.bridgeUrl]);
    return Promise.resolve({ ...this.info });
  }
  /** Extra fields of every planFiles result (T122: `nameCollisions`, `skipped`). */
  planExtra: Partial<FileChangeSet> = {};
  /** The spec of each planFiles call, in order. */
  planSpecs: FileTransferSpec[] = [];
  planFiles(spec: FileTransferSpec): Promise<FileChangeSet> {
    this.calls.push(`planFiles:${spec.direction}:${spec.delete}`);
    this.planSpecs.push(spec);
    return Promise.resolve({ ...summarizeChanges(this.changes), ...this.planExtra });
  }
  /** Options of the last transferFiles call. */
  transferOptions: FileTransferOptions | undefined;
  /** Act like a transport that applies only `allowed` (returns `skipped`, empty unless `transferSkipped` is set). */
  restrictsToPlan = false;
  /** Changes the transport itself reports as skipped (contract sync-skipped-structured), e.g. found at apply time. */
  transferSkipped: SkippedFileChange[] = [];
  transferFiles(spec: FileTransferSpec, _ctx?: JobContext, opts?: FileTransferOptions): Promise<FileTransferResult> {
    this.calls.push(`transferFiles:${spec.direction}`);
    this.transferOptions = opts;
    const s = summarizeChanges(this.changes);
    return Promise.resolve({
      counts: s.counts,
      bytes: s.bytes,
      warnings: [],
      ...(this.restrictsToPlan || this.transferSkipped.length > 0 ? { skipped: [...this.transferSkipped] } : {}),
    });
  }
  downloadFiles(paths: string[], destDir: string): Promise<{ warnings: string[] }> {
    this.calls.push(`downloadFiles:${paths.join(',')}:${path.basename(destDir)}`);
    return Promise.resolve({ warnings: [] });
  }
  dbTables(): Promise<DbTableInfo[]> {
    this.calls.push('dbTables');
    this.bridgeCalls.push(['dbTables', this.bridgeUrl]);
    return Promise.resolve(this.tables);
  }
  /** Replace the dump content written by dbExport. */
  dumpOverride: string | undefined;
  async dbExport(destFile: string): Promise<void> {
    this.calls.push(`dbExport:${path.basename(destFile)}`);
    this.bridgeCalls.push(['dbExport', this.bridgeUrl]);
    await writeFile(destFile, gzipSync(this.dumpOverride ?? DUMP));
  }
  async dbImport(srcFile: string): Promise<void> {
    this.calls.push('dbImport');
    this.bridgeCalls.push(['dbImport', this.bridgeUrl]);
    this.imported = await readFile(srcFile, 'utf8');
    if (this.failImport) throw new Error('import failed');
  }
  imported = '';
  flushCaches(): Promise<string[]> {
    this.calls.push('flushCaches');
    this.bridgeCalls.push(['flushCaches', this.bridgeUrl]);
    return Promise.resolve([]);
  }
  close(): Promise<void> {
    this.calls.push('close');
    return Promise.resolve();
  }
}

export class FakeLocal implements LocalTarget {
  calls: string[] = [];
  home = 'https://acme.ddev.site:8443';
  prefix = 'wp_';
  failImport = false;
  /** What `wp db tables --all-tables` returns. */
  tables = ['wp_options', 'wp_posts'];
  /** SQL run through `wp db query`. */
  queries: string[] = [];
  constructor(
    readonly site: Site,
    readonly docroot: string,
  ) {}
  wp(args: string[]): Promise<ExecResult> {
    this.calls.push(`wp ${args[0]} ${args.at(-1)?.slice(0, 10) ?? ''}`);
    let stdout = '';
    if (args.includes('eval')) {
      stdout = `NAVETTE_JSON:${JSON.stringify({ home: this.home, siteurl: this.home, abspath: '/var/www/html', prefix: this.prefix, multisite: false })}\n`;
    } else if (args[0] === 'db' && args[1] === 'size') {
      stdout = JSON.stringify([{ Name: 'wp_options', Size: '50 B' }]);
    } else if (args[0] === 'db' && args[1] === 'tables') {
      stdout = this.tables.join('\n') + '\n';
    } else if (args[0] === 'db' && args[1] === 'query') {
      this.queries.push(args[2] ?? '');
    }
    return Promise.resolve({ command: 'wp', exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });
  }
  homeUrl(): Promise<string> {
    return Promise.resolve(this.home);
  }
  async dbExport(): Promise<void> {}
  dbImport(): Promise<void> {
    this.calls.push('dbImport');
    return this.failImport ? Promise.reject(new Error('local import failed')) : Promise.resolve();
  }
  /** Snapshots taken (what listSnapshots reports, newest first). */
  snapshots: DbSnapshotInfo[] = [];
  snapshot(name: string): Promise<string> {
    this.calls.push(`snapshot:${name}`);
    this.snapshots.unshift({ name, at: new Date().toISOString(), sizeBytes: DUMP.length });
    return Promise.resolve(name);
  }
  restoreSnapshot(name: string, _ctx?: JobContext): Promise<void> {
    this.calls.push(`restore:${name}`);
    return Promise.resolve();
  }
  listSnapshots(): Promise<DbSnapshotInfo[]> {
    return Promise.resolve([...this.snapshots]);
  }
  removeSnapshot(name: string, _ctx?: JobContext): Promise<void> {
    this.calls.push(`removeSnapshot:${name}`);
    this.snapshots = this.snapshots.filter((s) => s.name !== name);
    return Promise.resolve();
  }
  async exportWithReplacements(pairs: { from: string; to: string }[], destFile: string): Promise<void> {
    this.calls.push(`exportWithReplacements:${pairs.length}`);
    await writeFile(destFile, '/*M!999999\\- enable the sandbox mode */\n' + DUMP);
  }
  searchReplace(pairs: { from: string; to: string }[]): Promise<void> {
    this.calls.push(`searchReplace:${pairs.length}`);
    return Promise.resolve();
  }
}
