/*
 * Real Delete Site backend (T72): node:fs for the folder checks and core's DdevRuntime for DDEV. Read-only
 * `ddev list -j` / `ddev describe -j` through core's DdevCli (spawn, never a shell), parsed by core; the
 * export is core's full mysqldump (DdevLocalTarget.dbExportAll: every table, routines, triggers, gzip); the
 * removal is core's `remove` without DDEV's own snapshot (`ddev delete --omit-snapshot --yes`, run in the
 * site folder after the job checked that DDEV resolves that folder to this site's project).
 */
import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isNavetteProject, isNotFound, parseDescribe, parseList } from '@navette/core';
import type { DdevRuntime, JobContext, Site } from '@navette/core';
import type { DeleteSiteBackend } from '../backends.js';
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
}
