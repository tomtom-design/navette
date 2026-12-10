/*
 * Delete Site / Remove from Navette (T72): the job bodies, over injected ports (the backend's folder and
 * DDEV access, the runtime's start/stop, main's Trash, the registry), so tests drive them with fakes.
 *
 * Delete, in order, each a job step: check (folder rules + DDEV's project list, no change) → export the
 * database into the site folder (the site started first if it is stopped: the database is only readable
 * while it runs; the DDEV project checked again with `ddev describe`; the file read back: a complete dump
 * with tables, those of the site's prefix among them, T101) → stop → remove the DDEV project (checked once
 * more; afterwards DDEV must no longer list it) → the folder rules again on fresh input, the same realpath
 * and the same folder (device/inode) as at the check (T101), then the folder to the Trash → out of the
 * registry. A failure before the Trash leaves the folder and the registry entry as they are, and its error
 * says what was already done (the export's path, a project already removed).
 *
 * T117: once DDEV no longer lists the project it removed, the job records it (delete-progress.ts). A later failure
 * (the folder checked again, the Trash, the registry) is noted in that record, and the next delete resumes: the
 * same six steps, each checking instead of acting where it already acted (the folder rules on fresh input, the same
 * realpath and device/inode as at the first check; the export read back again, never a new one; DDEV still not
 * listing the project), so the site is never started again and no new DDEV project is created. Remove from Navette
 * is offered too (removeAfterDeleteFlow). A record DDEV contradicts (it lists the project again) is dropped and the
 * delete starts over.
 */
import path from 'node:path';
import { expandHome, NavetteError, projectName, readLocalSites } from '@navette/core';
import type { JobContext, Site } from '@navette/core';
import { DELETE_STEPS, exportFileName, REMOVE_STEPS } from '../../shared/delete-site.js';
import type { DeleteSiteResult, DeleteStepId } from '../../shared/delete-site.js';
import type { DeleteSiteBackend, ExportCheck, RuntimeBackend } from './backends.js';
import { checkDdevProject, checkTrashFolder } from './delete-guard.js';
import type { DdevProjectRef, FolderGuardInput, GuardRefusal } from './delete-guard.js';
import type { DeleteProgress, DeleteProgressStore } from './delete-progress.js';

const title = (id: DeleteStepId): string => DELETE_STEPS.find((s) => s.id === id)!.title;

/** What the folder rules need besides the site: resolved by `folderGuardInput`. */
export interface FolderContext {
  home: string;
  dataDir: string;
  /** Navette's sites folder (expanded). */
  sitesRoot?: string;
  /** Local's app data dir (its sites.json lists Local's site folders). */
  localDataDir?: string;
  /** Every registry site (the site itself is skipped). */
  sites: readonly Site[];
}

/** Local's default sites folder. */
export const LOCAL_DEFAULT_SITES_DIR = 'Local Sites';

/**
 * The folder rules' input for `site`, every path resolved through the backend (realpath; a path that does
 * not exist stays as given). Throws DELETE_REFUSED when the site folder itself cannot be resolved, or when
 * Local's site list exists but cannot be read (a Local folder could then not be told apart).
 */
export async function folderGuardInput(site: Site, c: FolderContext, backend: Pick<DeleteSiteBackend, 'realpath' | 'isSymlink'>): Promise<FolderGuardInput> {
  const real = (p: string) => backend.realpath(p).catch(() => path.resolve(p));
  let realRoot: string;
  let rootIsSymlink: boolean;
  try {
    realRoot = await backend.realpath(site.root);
    rootIsSymlink = await backend.isSymlink(site.root);
  } catch (err) {
    throw new NavetteError('DELETE_REFUSED', `The site folder ${site.root} cannot be read (${errorText(err)}). Nothing was deleted.`, { cause: err });
  }
  const localSites: string[] = [path.join(c.home, LOCAL_DEFAULT_SITES_DIR)];
  if (c.localDataDir) {
    try {
      for (const s of (await readLocalSites(c.localDataDir)).sites) localSites.push(expandHome(s.path, c.home));
    } catch (err) {
      if (!(err instanceof NavetteError && err.code === 'LOCAL_NOT_FOUND')) {
        throw new NavetteError('DELETE_REFUSED', `Local’s site list cannot be read (${errorText(err)}), so Navette cannot make sure the folder is not one of Local’s. Nothing was deleted.`, {
          cause: err,
        });
      }
    }
  }
  const others = c.sites.filter((s) => s.id !== site.id);
  return {
    root: site.root,
    realRoot,
    rootIsSymlink,
    home: await real(c.home),
    dataDir: await real(c.dataDir),
    ...(c.sitesRoot ? { sitesRoot: await real(c.sitesRoot) } : {}),
    ...(c.localDataDir ? { localDataDir: await real(c.localDataDir) } : {}),
    localSites: await Promise.all(localSites.map(real)),
    ...(site.importedFrom?.localRoot ? { copiedFrom: await real(site.importedFrom.localRoot) } : {}),
    otherSites: await Promise.all(
      others.map(async (s) => ({ name: s.name, root: await real(s.root), ...(s.importedFrom?.localRoot ? { copiedFrom: await real(s.importedFrom.localRoot) } : {}) })),
    ),
  };
}

export interface DeleteFlowDeps {
  backend: DeleteSiteBackend;
  runtime: Pick<RuntimeBackend, 'status' | 'start' | 'stop'>;
  /** The folder rules' input, resolved now; undefined: no folder rules (simulated backend: nothing on disk is touched). */
  guardInput: (site: Site) => Promise<FolderGuardInput | undefined>;
  /** Move a folder to the Trash (main: shell.trashItem, or the background launch's scratch trash). */
  trash: (folder: string) => Promise<void>;
  /** Remove the site from Navette (registry.removeSite; the demo hides it). */
  forget: (siteId: string) => Promise<void>;
  /** T117: the record that lets a delete that got past `ddev delete` resume, or offer Remove from Navette. */
  progress: DeleteProgressStore;
  now: () => Date;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function refused(code: 'DELETE_REFUSED' | 'DELETE_DDEV_MISMATCH', r: GuardRefusal, extra = ''): NavetteError {
  return new NavetteError(code, `${r.message} Nothing was deleted.${extra}`, { details: { rule: r.rule } });
}

/** DDEV's approots resolved like the site folder, so the comparison is on real paths. */
async function resolveRefs(backend: DeleteSiteBackend, refs: readonly DdevProjectRef[]): Promise<DdevProjectRef[]> {
  return Promise.all(refs.map(async (p) => ({ ...p, approot: await backend.realpath(p.approot).catch(() => path.resolve(p.approot)) })));
}

/** A project DDEV lists by the site's project name or at the site folder: the one an earlier delete removed is back (T117). */
const listedAgain = (listed: readonly DdevProjectRef[], name: string, roots: readonly string[]): DdevProjectRef | undefined =>
  listed.find((p) => p.name === name || roots.includes(p.approot));

/** What stays after the project was removed and the folder was not trashed (T101 / T117). */
const staysText = (realRoot: string, exportFile: string): string =>
  `The DDEV project and its database volume were removed, but the folder was not moved to the Trash: ${realRoot} is still there with the database export ${exportFile}, and the site stays in Navette.`;

const NOTHING_DELETED = /\s*Nothing was deleted\.$/;

/**
 * The export read back (T101): a gzip that reads, a complete dump, tables, the site's prefix among them. Throws
 * `unusable(why)` otherwise.
 */
async function readBack(backend: DeleteSiteBackend, site: Site, file: string, unusable: (why: string, cause?: unknown) => Error): Promise<ExportCheck> {
  let check: ExportCheck;
  try {
    check = await backend.inspectExport(file);
  } catch (err) {
    throw unusable(`cannot be read back (${errorText(err)}).`, err);
  }
  if (!check.complete) throw unusable('was cut short: it does not end with mysqldump’s “-- Dump completed” line.');
  if (check.tables.length === 0) throw unusable('holds no table: the database Navette read is empty, or is not the site’s.');
  const prefix = await backend.tablePrefix(site).catch(() => undefined);
  if (prefix && !check.tables.some((t) => t.startsWith(prefix))) {
    throw unusable(`holds no table with the prefix “${prefix}” that wp-config.php sets (${check.tables.length} other table${check.tables.length === 1 ? '' : 's'}): it is not the site’s database.`);
  }
  return check;
}

async function listedProjects(backend: DeleteSiteBackend): Promise<DdevProjectRef[]> {
  let refs: DdevProjectRef[];
  try {
    refs = await backend.projects();
  } catch (err) {
    throw new NavetteError('DELETE_DDEV_MISMATCH', `DDEV did not list its projects (${errorText(err)}), so Navette cannot make sure which project it would remove. Nothing was deleted.`, {
      cause: err,
    });
  }
  return resolveRefs(backend, refs);
}

/**
 * The Delete Site job body (site set up in Navette). Resolves once the site is out of the registry; any
 * failure before the Trash step leaves the folder and the registry entry in place. T117: resumes a delete
 * that got past `ddev delete` (see the header).
 */
export async function deleteSiteFlow(site: Site, ctx: JobContext, deps: DeleteFlowDeps): Promise<DeleteSiteResult> {
  const { backend, progress } = deps;
  const expectedName = projectName(site.slug);
  const sim = backend.simulated;
  const iso = () => deps.now().toISOString();
  /** T117: an earlier delete of this site that got past `ddev delete` (its record; DDEV is asked at the check). */
  const earlier = await progress.get(site.id).catch(() => undefined);

  /** Once the DDEV project is gone (this attempt or an earlier one): what was done, saved; a later failure is noted in it. */
  let record: DeleteProgress | undefined;
  const save = async (next: DeleteProgress): Promise<void> => {
    record = next;
    try {
      await progress.set(next);
    } catch (err) {
      ctx.warn(`the progress of this delete could not be saved (${errorText(err)}): a later attempt would not know the DDEV project is already removed`);
    }
  };
  /**
   * A step's body, its failure noted in the record once the project is gone; an error from a check written for
   * "before any change" then says what was already done instead of "Nothing was deleted".
   */
  const guarded =
    <T>(step: DeleteStepId, body: () => Promise<T>) =>
    async (): Promise<T> => {
      try {
        return await body();
      } catch (err) {
        if (!record) throw err;
        let e: unknown = err;
        if (err instanceof NavetteError && NOTHING_DELETED.test(err.message)) {
          const reason = err.message.replace(NOTHING_DELETED, '');
          e = new NavetteError(err.code, `${reason} ${staysText(record.realRoot, record.exportFile)}`, {
            cause: err,
            details: { ...err.details, exportFile: record.exportFile, projectRemoved: true, reason },
          });
        }
        const details = e instanceof NavetteError ? e.details : undefined;
        const reason = typeof details?.reason === 'string' ? details.reason : errorText(e);
        await save({ ...record, failure: { step, code: e instanceof NavetteError ? e.code : 'DELETE_FAILED', reason, at: iso() } });
        throw e;
      }
    };

  // 1. Check: folder rules and DDEV's project list. Nothing changes. The folder's identity is kept for the Trash step.
  const { realRoot, identity, resume } = await ctx.step(
    title('check'),
    guarded('check', async () => {
      if (earlier) {
        // T117: resumed while DDEV lists no project at the folder the earlier attempt removed the project of (a
        // project of that name elsewhere is refused by the DDEV rules below, the record kept).
        const listed = await listedProjects(backend);
        const back = listed.find((p) => p.approot === earlier.realRoot);
        if (!back) {
          record = earlier;
          return resumeCheck(earlier, listed);
        }
        ctx.info(`DDEV lists project ${back.name} at ${back.approot} again: the record of the earlier delete no longer holds, so this one starts over`);
        await progress.clear(site.id);
      }
      const input = await deps.guardInput(site);
      const root = input ? input.realRoot : path.resolve(site.root);
      let id: string | undefined;
      if (input) {
        const refusal = checkTrashFolder(input);
        if (refusal) throw refused('DELETE_REFUSED', refusal);
        try {
          id = await backend.folderIdentity(root);
        } catch (err) {
          throw new NavetteError('DELETE_REFUSED', `The site folder ${root} cannot be read (${errorText(err)}). Nothing was deleted.`, { cause: err, details: { rule: 'unreadable' } });
        }
        ctx.info(`site folder: ${root}`);
      } else {
        ctx.info(`demo: ${root} is not checked nor touched`);
      }
      const listed = await listedProjects(backend);
      const ddev = checkDdevProject({ realRoot: root, expectedName, navetteProject: await backend.isNavetteProject(root), listed, requireDescribed: false });
      if (ddev) throw refused('DELETE_DDEV_MISMATCH', ddev);
      ctx.info(`DDEV project: ${expectedName}${listed.some((p) => p.name === expectedName) ? '' : ' (not listed by DDEV yet: the start creates it)'}`);
      return { realRoot: root, identity: id, resume: undefined };
    }),
  );

  /** T117: the check of a resumed delete: the folder rules on fresh input, the same folder as the earlier attempt's. */
  async function resumeCheck(r: DeleteProgress, listed: DdevProjectRef[]): Promise<{ realRoot: string; identity: string | undefined; resume: DeleteProgress }> {
    const refuse = (rule: string, why: string, cause?: unknown, code: 'DELETE_REFUSED' | 'DELETE_DDEV_MISMATCH' = 'DELETE_REFUSED') =>
      new NavetteError(code, `${why} ${staysText(r.realRoot, r.exportFile)}`, {
        ...(cause ? { cause } : {}),
        details: { rule, exportFile: r.exportFile, projectRemoved: true, reason: why },
      });
    let input: FolderGuardInput | undefined;
    try {
      input = await deps.guardInput(site);
    } catch (err) {
      throw refuse('unreadable', errorText(err).replace(NOTHING_DELETED, ''), err);
    }
    const root = input ? input.realRoot : path.resolve(site.root);
    if (input) {
      const refusal = checkTrashFolder(input);
      if (refusal) throw refuse(refusal.rule, refusal.message);
    }
    if (root !== r.realRoot) throw refuse('root-changed', `${site.root} now leads to ${root}, not to ${r.realRoot} as when the delete started.`);
    if (input) {
      const now = await backend.folderIdentity(root).catch(() => undefined);
      if (now === undefined || now !== r.folderIdentity) throw refuse('root-changed', `${root} is no longer the folder checked when the delete started (moved or replaced meanwhile).`);
    }
    const ddev = checkDdevProject({ realRoot: root, expectedName, navetteProject: await backend.isNavetteProject(root), listed, requireDescribed: false });
    if (ddev) throw refuse(ddev.rule, ddev.message, undefined, 'DELETE_DDEV_MISMATCH');
    ctx.info(input ? `site folder: ${root} (the folder the earlier attempt checked)` : `demo: ${root} is not checked nor touched`);
    ctx.info(`resuming the delete that removed DDEV project ${expectedName} on ${r.projectRemovedAt}: its database export is used again, the site is not started again`);
    return { realRoot: root, identity: r.folderIdentity, resume: r };
  }

  // 2. Export (the site runs first: the database lives in DDEV's volume, readable through the db container only).
  // Resumed (T117): the earlier attempt's export, read back again; nothing is started.
  const exportFile = resume ? resume.exportFile : path.join(realRoot, exportFileName(deps.now()));
  const exportBytes = await ctx.step(
    title('export'),
    guarded('export', async () => {
      if (resume) {
        const name = path.basename(exportFile);
        const unusable = (why: string, cause?: unknown) =>
          new NavetteError('DELETE_EXPORT_FAILED', `The database export ${exportFile} ${why} The DDEV project and its database volume were removed earlier; the folder was not moved to the Trash and the site stays in Navette.`, {
            ...(cause ? { cause } : {}),
            details: { exportFile, projectRemoved: true, reason: `${name} ${why.replace(/[.\s]+$/, '')}` },
          });
        const bytes = await backend.fileSize(exportFile).catch(() => undefined);
        if (bytes === undefined) throw unusable('is no longer there.');
        if (bytes !== resume.exportBytes) throw unusable(`changed since it was read back (${resume.exportBytes} bytes then, ${bytes} now).`);
        const check = await readBack(backend, site, exportFile, unusable);
        ctx.info(`database export of the earlier attempt read back again: ${exportFile} (${bytes} bytes; ${check.tables.length} tables, ${check.bytes} bytes of SQL)`);
        return bytes;
      }
      const state = (await deps.runtime.status(site).catch(() => undefined))?.state;
      if (state !== 'running') {
        ctx.info('the site is not running: starting it to read its database');
        try {
          await deps.runtime.start(site, ctx);
        } catch (err) {
          throw new NavetteError('DELETE_EXPORT_FAILED', `The site did not start, so its database could not be exported (${errorText(err)}). Nothing was deleted.`, { cause: err });
        }
      }
      // The project every `ddev` command run in the folder acts on (export, stop, delete): this site's own.
      const [listed, described] = await Promise.all([listedProjects(backend), backend.describe(site).catch(() => undefined)]);
      const ddev = checkDdevProject({
        realRoot,
        expectedName,
        navetteProject: await backend.isNavetteProject(realRoot),
        listed,
        ...(described ? { described: (await resolveRefs(backend, [described]))[0]! } : {}),
        requireDescribed: true,
      });
      if (ddev) throw refused('DELETE_DDEV_MISMATCH', ddev);
      if ((await backend.fileSize(exportFile)) !== undefined) {
        throw new NavetteError('DELETE_EXPORT_FAILED', `${exportFile} already exists. Nothing was deleted.`);
      }
      try {
        await backend.exportDatabase(site, exportFile, ctx);
      } catch (err) {
        throw new NavetteError('DELETE_EXPORT_FAILED', `The database export failed (${errorText(err)}). Nothing was deleted.`, { cause: err });
      }
      const bytes = await backend.fileSize(exportFile).catch(() => undefined);
      if (!bytes) {
        throw new NavetteError('DELETE_EXPORT_FAILED', `The database export ${exportFile} is ${bytes === 0 ? 'empty' : 'missing'}. Nothing was deleted.`, {
          details: { exportFile },
        });
      }
      // Read back before anything is removed (T101): a gzip that reads, a complete dump, tables, the site's prefix among them.
      const unusable = (why: string, cause?: unknown) =>
        new NavetteError('DELETE_EXPORT_FAILED', `The database export ${exportFile} ${why} Nothing was deleted; the file stays in the site folder.`, {
          ...(cause ? { cause } : {}),
          details: { exportFile },
        });
      const check = await readBack(backend, site, exportFile, unusable);
      ctx.info(`database exported: ${exportFile} (${bytes} bytes; ${check.tables.length} tables, ${check.bytes} bytes of SQL)`);
      return bytes;
    }),
  );
  const kept = ` The site stays in Navette, its folder untouched, with the database export ${exportFile}.`;

  // 3. Stop. Resumed (T117): nothing runs, the project is gone.
  await ctx.step(
    title('stop'),
    guarded('stop', async () => {
      if (resume) {
        ctx.info(`nothing to stop: DDEV project ${expectedName} was removed by the earlier attempt`);
        return;
      }
      try {
        await deps.runtime.stop(site, ctx);
      } catch (err) {
        throw new NavetteError('DELETE_STOP_FAILED', `The site did not stop (${errorText(err)}). Nothing was deleted.${kept}`, { cause: err, details: { exportFile } });
      }
    }),
  );

  /** What this attempt did, once DDEV no longer lists the project (T117). */
  const removedRecord = (): DeleteProgress => ({
    version: 1,
    siteId: site.id,
    project: expectedName,
    realRoot,
    ...(identity ? { folderIdentity: identity } : {}),
    exportFile,
    exportBytes,
    projectRemovedAt: iso(),
    stage: 'project-removed',
  });

  // 4. Remove the DDEV project (containers, database volume), checked once more; DDEV must not list it afterwards.
  // Resumed (T117): DDEV must still not list it.
  await ctx.step(
    title('remove-ddev'),
    guarded('remove-ddev', async () => {
      if (resume) {
        const back = listedAgain(await listedProjects(backend), expectedName, [realRoot]);
        if (back) {
          const why = `DDEV lists project “${back.name}” at ${back.approot} again.`;
          throw new NavetteError('DELETE_DDEV_MISMATCH', `${why} The folder was not moved to the Trash and the site stays in Navette.`, {
            details: { rule: 'ddev-listed', exportFile, projectRemoved: true, reason: why },
          });
        }
        ctx.info(`DDEV still does not list ${expectedName}: its containers and database volume were removed on ${resume.projectRemovedAt}`);
        return;
      }
      const listed = await listedProjects(backend);
      const ddev = checkDdevProject({ realRoot, expectedName, navetteProject: await backend.isNavetteProject(realRoot), listed, requireDescribed: false });
      if (ddev) throw refused('DELETE_DDEV_MISMATCH', ddev, kept);
      const stillListed = async (): Promise<boolean | undefined> => {
        const after = await listedProjects(backend).catch(() => undefined);
        return after?.some((p) => p.name === expectedName || p.approot === realRoot);
      };
      try {
        await backend.remove(site, ctx);
      } catch (err) {
        const gone = (await stillListed()) === false;
        // T117: gone all the same: recorded, so the next delete resumes instead of starting the site again.
        if (gone) await save(removedRecord());
        const what = gone
          ? `DDEV removed the project (its containers and database volume) before the error, so the site no longer runs. Its database is in ${exportFile}: start the site to create the project again, then import that file.`
          : 'The DDEV project is still there.';
        throw new NavetteError('DELETE_REMOVE_FAILED', `Removing the DDEV project failed (${errorText(err)}). ${what} The folder was not moved to the Trash and the site stays in Navette.`, {
          cause: err,
          details: { exportFile, projectRemoved: gone, ...(gone ? { reason: `DDEV reported an error while removing it (${errorText(err)})` } : {}) },
        });
      }
      if ((await stillListed()) !== false) {
        throw new NavetteError('DELETE_REMOVE_FAILED', `DDEV still lists project “${expectedName}” after removing it, or did not answer. The folder was not moved to the Trash.${kept}`, {
          details: { exportFile },
        });
      }
      await save(removedRecord());
      ctx.info(`DDEV no longer lists ${expectedName}: its containers and database volume are gone`);
    }),
  );

  /** The Trash step's own check (T101): the folder rules on fresh input, the same realpath and the same folder. */
  const recheckFolder = async (): Promise<void> => {
    const stays = staysText(realRoot, exportFile);
    const refuse = (rule: string, why: string, cause?: unknown) =>
      new NavetteError('DELETE_REFUSED', `${why} ${stays}`, { ...(cause ? { cause } : {}), details: { rule, exportFile, projectRemoved: true, reason: why } });
    let again: FolderGuardInput | undefined;
    try {
      again = await deps.guardInput(site);
    } catch (err) {
      throw refuse('unreadable', errorText(err).replace(NOTHING_DELETED, ''), err);
    }
    if (!again) return;
    const refusal = checkTrashFolder(again);
    if (refusal) throw refuse(refusal.rule, refusal.message);
    if (again.realRoot !== realRoot) throw refuse('root-changed', `${site.root} now leads to ${again.realRoot}, not to ${realRoot} as when the delete started.`);
    const now = await backend.folderIdentity(realRoot).catch(() => undefined);
    if (now === undefined || now !== identity) throw refuse('root-changed', `${realRoot} is no longer the folder checked when the delete started (moved or replaced meanwhile).`);
    ctx.info(`site folder checked again: ${realRoot}`);
  };

  // 5. The folder (with the export inside) to the Trash, once the folder rules pass again on fresh input (T101):
  // the same realpath, the same folder (device/inode) as at the check.
  await ctx.step(
    title('trash'),
    guarded('trash', async () => {
      if (!sim) await recheckFolder();
      try {
        if (sim) await sim.trash(realRoot, ctx);
        else await deps.trash(realRoot);
      } catch (err) {
        throw new NavetteError(
          'DELETE_TRASH_FAILED',
          `The DDEV project and its database volume were removed, but moving ${realRoot} to the Trash failed (${errorText(err)}). The folder is still there with the database export ${exportFile}, and the site stays in Navette.`,
          { cause: err, details: { exportFile, projectRemoved: true, reason: errorText(err) } },
        );
      }
      if (!sim) ctx.info(`moved to the Trash: ${realRoot}`);
      if (record) {
        const { failure: _failure, ...done } = record;
        await save({ ...done, stage: 'trashed' });
      }
    }),
  );

  // 6. Out of the registry (backups and sync history stay in the data folder).
  await ctx.step(
    title('forget'),
    guarded('forget', async () => {
      try {
        await deps.forget(site.id);
      } catch (err) {
        throw new NavetteError('DELETE_REGISTRY_FAILED', `The folder is in the Trash, but Navette could not remove the site from its list (${errorText(err)}). Use Remove from Navette.`, {
          cause: err,
          details: { exportFile, projectRemoved: true, reason: errorText(err) },
        });
      }
      await progress.clear(site.id).catch((err: unknown) => ctx.warn(`the record of this delete could not be removed (${errorText(err)})`));
      ctx.info('removed from Navette; its backups and sync history stay in Navette’s data folder');
    }),
  );

  return { mode: 'delete', siteName: site.name, root: realRoot, exportFile, exportBytes, ...(resume ? { resumed: true } : {}), ...(sim ? { demo: true } : {}) };
}

/**
 * Remove from Navette after a delete that got past `ddev delete` (T117): the registry entry only, nothing on disk
 * (the folder stays, with its export), once its record is there and DDEV lists neither the project nor the folder:
 * otherwise the site would leave Navette with a DDEV project behind, unmanaged (Delete Site exports it first).
 */
export async function removeAfterDeleteFlow(site: Site, ctx: JobContext, deps: Pick<DeleteFlowDeps, 'backend' | 'forget' | 'progress'>): Promise<DeleteSiteResult> {
  const expectedName = projectName(site.slug);
  const earlier = await ctx.step(REMOVE_STEPS[0]!.title, async () => {
    const r = await deps.progress.get(site.id);
    if (!r) {
      throw new NavetteError('DELETE_REFUSED', `Navette has no record of an earlier delete of ${site.name} that removed its DDEV project: use Delete Site. Nothing was changed.`, {
        details: { rule: 'no-progress' },
      });
    }
    const back = listedAgain(await listedProjects(deps.backend), expectedName, [r.realRoot, path.resolve(site.root)]);
    if (back) {
      throw new NavetteError(
        'DELETE_REFUSED',
        `DDEV lists project “${back.name}” at ${back.approot} again, so ${site.name} would leave Navette with a DDEV project behind: use Delete Site, which exports its database first. Nothing was changed.`,
        { details: { rule: 'ddev-listed' } },
      );
    }
    ctx.info(`nothing is deleted on disk: ${r.realRoot} stays as it is, with the database export ${r.exportFile}`);
    await deps.forget(site.id);
    await deps.progress.clear(site.id).catch((err: unknown) => ctx.warn(`the record of the earlier delete could not be removed (${errorText(err)})`));
    return r;
  });
  return {
    mode: 'remove',
    siteName: site.name,
    root: earlier.realRoot,
    exportFile: earlier.exportFile,
    exportBytes: earlier.exportBytes,
    ...(deps.backend.simulated ? { demo: true } : {}),
  };
}

/** The Remove from Navette job body: the registry entry only, nothing on disk. */
export async function removeFromNavetteFlow(site: Site, ctx: JobContext, deps: Pick<DeleteFlowDeps, 'forget'> & { simulated?: boolean }): Promise<DeleteSiteResult> {
  await ctx.step(REMOVE_STEPS[0]!.title, async () => {
    ctx.info(`nothing is deleted on disk: ${site.root} stays as it is`);
    await deps.forget(site.id);
  });
  return { mode: 'remove', siteName: site.name, root: site.root, ...(deps.simulated ? { demo: true } : {}) };
}

