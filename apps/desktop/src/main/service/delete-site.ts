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
 */
import path from 'node:path';
import { expandHome, NavetteError, projectName, readLocalSites } from '@navette/core';
import type { JobContext, Site } from '@navette/core';
import { DELETE_STEPS, exportFileName, REMOVE_STEPS } from '../../shared/delete-site.js';
import type { DeleteSiteResult, DeleteStepId } from '../../shared/delete-site.js';
import type { DeleteSiteBackend, ExportCheck, RuntimeBackend } from './backends.js';
import { checkDdevProject, checkTrashFolder } from './delete-guard.js';
import type { DdevProjectRef, FolderGuardInput, GuardRefusal } from './delete-guard.js';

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
 * failure before the Trash step leaves the folder and the registry entry in place.
 */
export async function deleteSiteFlow(site: Site, ctx: JobContext, deps: DeleteFlowDeps): Promise<DeleteSiteResult> {
  const { backend } = deps;
  const expectedName = projectName(site.slug);
  const sim = backend.simulated;

  // 1. Check: folder rules and DDEV's project list. Nothing changes. The folder's identity is kept for the Trash step.
  const { realRoot, identity } = await ctx.step(title('check'), async () => {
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
    return { realRoot: root, identity: id };
  });

  // 2. Export (the site runs first: the database lives in DDEV's volume, readable through the db container only).
  const exportFile = path.join(realRoot, exportFileName(deps.now()));
  const exportBytes = await ctx.step(title('export'), async () => {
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
    let check: ExportCheck;
    try {
      check = await backend.inspectExport(exportFile);
    } catch (err) {
      throw unusable(`cannot be read back (${errorText(err)}).`, err);
    }
    if (!check.complete) throw unusable('was cut short: it does not end with mysqldump’s “-- Dump completed” line.');
    if (check.tables.length === 0) throw unusable('holds no table: the database Navette read is empty, or is not the site’s.');
    const prefix = await backend.tablePrefix(site).catch(() => undefined);
    if (prefix && !check.tables.some((t) => t.startsWith(prefix))) {
      throw unusable(`holds no table with the prefix “${prefix}” that wp-config.php sets (${check.tables.length} other table${check.tables.length === 1 ? '' : 's'}): it is not the site’s database.`);
    }
    ctx.info(`database exported: ${exportFile} (${bytes} bytes; ${check.tables.length} tables, ${check.bytes} bytes of SQL)`);
    return bytes;
  });
  const kept = ` The site stays in Navette, its folder untouched, with the database export ${exportFile}.`;

  // 3. Stop.
  await ctx.step(title('stop'), async () => {
    try {
      await deps.runtime.stop(site, ctx);
    } catch (err) {
      throw new NavetteError('DELETE_STOP_FAILED', `The site did not stop (${errorText(err)}). Nothing was deleted.${kept}`, { cause: err, details: { exportFile } });
    }
  });

  // 4. Remove the DDEV project (containers, database volume), checked once more; DDEV must not list it afterwards.
  await ctx.step(title('remove-ddev'), async () => {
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
      const what = gone
        ? `DDEV removed the project (its containers and database volume) before the error, so the site no longer runs. Its database is in ${exportFile}: start the site to create the project again, then import that file.`
        : 'The DDEV project is still there.';
      throw new NavetteError('DELETE_REMOVE_FAILED', `Removing the DDEV project failed (${errorText(err)}). ${what} The folder was not moved to the Trash and the site stays in Navette.`, {
        cause: err,
        details: { exportFile, projectRemoved: gone },
      });
    }
    if ((await stillListed()) !== false) {
      throw new NavetteError('DELETE_REMOVE_FAILED', `DDEV still lists project “${expectedName}” after removing it, or did not answer. The folder was not moved to the Trash.${kept}`, {
        details: { exportFile },
      });
    }
    ctx.info(`DDEV no longer lists ${expectedName}: its containers and database volume are gone`);
  });

  /** The Trash step's own check (T101): the folder rules on fresh input, the same realpath and the same folder. */
  const recheckFolder = async (): Promise<void> => {
    const stays = `The DDEV project and its database volume were removed, but the folder was not moved to the Trash: ${realRoot} is still there with the database export ${exportFile}, and the site stays in Navette.`;
    const refuse = (rule: string, why: string, cause?: unknown) =>
      new NavetteError('DELETE_REFUSED', `${why} ${stays}`, { ...(cause ? { cause } : {}), details: { rule, exportFile, projectRemoved: true } });
    let again: FolderGuardInput | undefined;
    try {
      again = await deps.guardInput(site);
    } catch (err) {
      throw refuse('unreadable', errorText(err).replace(/\s*Nothing was deleted\.$/, ''), err);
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
  await ctx.step(title('trash'), async () => {
    if (!sim) await recheckFolder();
    try {
      if (sim) await sim.trash(realRoot, ctx);
      else await deps.trash(realRoot);
    } catch (err) {
      throw new NavetteError(
        'DELETE_TRASH_FAILED',
        `The DDEV project and its database volume were removed, but moving ${realRoot} to the Trash failed (${errorText(err)}). The folder is still there with the database export ${exportFile}, and the site stays in Navette.`,
        { cause: err, details: { exportFile, projectRemoved: true } },
      );
    }
    if (!sim) ctx.info(`moved to the Trash: ${realRoot}`);
  });

  // 6. Out of the registry (backups and sync history stay in the data folder).
  await ctx.step(title('forget'), async () => {
    try {
      await deps.forget(site.id);
    } catch (err) {
      throw new NavetteError('DELETE_REGISTRY_FAILED', `The folder is in the Trash, but Navette could not remove the site from its list (${errorText(err)}). Use Remove from Navette.`, {
        cause: err,
        details: { exportFile, projectRemoved: true },
      });
    }
    ctx.info('removed from Navette; its backups and sync history stay in Navette’s data folder');
  });

  return { mode: 'delete', siteName: site.name, root: realRoot, exportFile, exportBytes, ...(sim ? { demo: true } : {}) };
}

/** The Remove from Navette job body: the registry entry only, nothing on disk. */
export async function removeFromNavetteFlow(site: Site, ctx: JobContext, deps: Pick<DeleteFlowDeps, 'forget'> & { simulated?: boolean }): Promise<DeleteSiteResult> {
  await ctx.step(REMOVE_STEPS[0]!.title, async () => {
    ctx.info(`nothing is deleted on disk: ${site.root} stays as it is`);
    await deps.forget(site.id);
  });
  return { mode: 'remove', siteName: site.name, root: site.root, ...(deps.simulated ? { demo: true } : {}) };
}

