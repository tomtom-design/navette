/*
 * Real Delete Site backend (T72): node:fs for the folder checks and core's DdevRuntime for DDEV. Read-only
 * `ddev list -j` / `ddev describe -j` through core's DdevCli (spawn, never a shell), parsed by core; the
 * export is core's full mysqldump (DdevLocalTarget.dbExportAll: every table, routines, triggers, gzip); the
 * removal is core's `remove` without DDEV's own snapshot (`ddev delete --omit-snapshot --yes`, run in the
 * site folder after the job checked that DDEV resolves that folder to this site's project). T101: the export
 * is read back with core's dump inspection, the folder's device/inode identifies it, and the setup state is
 * only trusted when the folder can be read.
 */
import { constants } from 'node:fs';
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { dumpTableNames, inspectDumpFile, isNavetteProject, isNotFound, parseDescribe, parseList, readWpConfig } from '@navette/core';
import type { DdevRuntime, JobContext, Site } from '@navette/core';
import type { DeleteSiteBackend, ExportCheck } from '../backends.js';
import type { DdevProjectRef } from '../delete-guard.js';

const LIST_TIMEOUT_MS = 60_000;

/** A project as the guard compares it: its approot's realpath (DDEV may report /tmp/… for /private/tmp/…); a missing folder stays as reported. */
const ref = async (p: { name: string; approot: string; status?: string | undefined }): Promise<DdevProjectRef> => ({
  name: p.name,
  approot: await realpath(p.approot).catch(() => path.resolve(p.approot)),
  ...(typeof p.status === 'string' ? { status: p.status } : {}),
});

export class CoreDeleteSiteBackend implements DeleteSiteBackend {
  constructor(
    private readonly runtime: DdevRuntime,
    private readonly home: string = homedir(),
  ) {}

  realpath(p: string): Promise<string> {
    return realpath(p);
  }

  async isSymlink(p: string): Promise<boolean> {
    return (await lstat(p)).isSymbolicLink();
  }

  async fileSize(p: string): Promise<number | undefined> {
    try {
      const st = await stat(p);
      return st.isFile() ? st.size : undefined;
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  isNavetteProject(root: string): Promise<boolean> {
    return isNavetteProject(root);
  }

  async projects(): Promise<DdevProjectRef[]> {
    const r = await this.runtime.cli.ddev(['list', '-j'], { cwd: this.home, timeoutMs: LIST_TIMEOUT_MS, logCommand: false });
    return Promise.all(parseList(r.stdout).map(ref));
  }

  async describe(site: Site): Promise<DdevProjectRef | undefined> {
    const r = await this.runtime.cli.ddev(['describe', '-j'], { cwd: site.root, timeoutMs: LIST_TIMEOUT_MS, logCommand: false, capture: true });
    const info = parseDescribe(r.stdout);
    return info ? await ref(info) : undefined;
  }

  exportDatabase(site: Site, file: string, ctx: JobContext): Promise<void> {
    return this.runtime.localTarget(site).dbExportAll(file, ctx);
  }

  remove(site: Site, ctx: JobContext): Promise<void> {
    return this.runtime.remove(site, ctx, { keepDatabase: false });
  }

  async folderIdentity(p: string): Promise<string> {
    const st = await lstat(p);
    return `${st.dev}:${st.ino}`;
  }

  async inspectExport(file: string): Promise<ExportCheck> {
    const check = await inspectDumpFile(file); // throws on a corrupt gzip
    const tables = check.hasCreateTable ? [...(await dumpTableNames(file))] : [];
    return { complete: check.complete, bytes: check.bytes, tables };
  }

  async tablePrefix(site: Site): Promise<string | undefined> {
    return (await readWpConfig(site.docroot).catch(() => undefined))?.tablePrefix;
  }

  unreadableReason(root: string): Promise<string | undefined> {
    return setupStateUnreadable(root);
  }
}

const IS_GONE = new Set(['ENOENT', 'ENOTDIR']);
const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;
const cause = (err: unknown): string => {
  const code = codeOf(err);
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  return code ?? (err instanceof Error ? err.message : String(err));
};

/**
 * Why core's setup state (which reads any error as "not set up") cannot be trusted for `root`, or undefined
 * when it can (T101): the folder is a readable folder whose `.ddev` markers are absent or readable, or it is
 * gone from a folder that is still there (deleted, not on a disk that is not connected).
 */
export async function setupStateUnreadable(root: string): Promise<string | undefined> {
  try {
    if (!(await stat(root)).isDirectory()) return `The site folder ${root} is not a folder.`;
    await access(root, constants.R_OK | constants.X_OK);
  } catch (err) {
    if (!isNotFound(err)) return `The site folder ${root} cannot be read (${cause(err)}).`;
    const parent = path.dirname(root);
    const parentThere = await stat(parent).then(
      (st) => st.isDirectory(),
      () => false,
    );
    return parentThere ? undefined : `The site folder ${root} cannot be found, nor ${parent} that holds it (a disk that is not connected?).`;
  }
  for (const name of ['navette.json', 'config.yaml']) {
    const file = path.join(root, '.ddev', name);
    try {
      const text = await readFile(file, 'utf8');
      if (name === 'navette.json') {
        const meta: unknown = JSON.parse(text);
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('not a JSON object');
      }
    } catch (err) {
      if (IS_GONE.has(codeOf(err) ?? '')) continue;
      return `${file} cannot be read (${cause(err)}).`;
    }
  }
  return undefined;
}
