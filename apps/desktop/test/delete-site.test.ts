/*
 * Delete Site / Remove from Navette (T72): the job body over a fake runtime and backend (step order, the
 * export before anything is removed, a failure at each step and what it leaves), the service (mode, typed
 * name, the site's lock, registry, menu items, demo hiding, plan refusals), IPC payloads and main's Trash
 * adapter. Temp folders only.
 */
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { dumpTableNames, inspectDumpFile, JobManager, NavetteError, siteJobKey } from '@navette/core';
import type { DdevRuntime, Environment, JobContext, JobSnapshot, SftpHost, Site, SiteInput } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { DELETE_SITE_JOB_KIND, DELETE_STEPS, deleteNameConfirmed, EXPORT_FILE_RE, exportFileName } from '../src/shared/delete-site.js';
import type { DeleteSiteResult } from '../src/shared/delete-site.js';
import type { MenuCommand } from '../src/shared/types.js';
import { dispatch } from '../src/main/ipc.js';
import type { DeleteSiteBackend } from '../src/main/service/backends.js';
import { checkTrashFolder } from '../src/main/service/delete-guard.js';
import type { DdevProjectRef, FolderGuardInput } from '../src/main/service/delete-guard.js';
import { deleteSiteFlow, folderGuardInput, removeFromNavetteFlow } from '../src/main/service/delete-site.js';
import type { DeleteFlowDeps } from '../src/main/service/delete-site.js';
import { DemoDeleteSite } from '../src/main/service/demo/delete-site.js';
import { DemoSetup } from '../src/main/service/demo/setup.js';
import { Emitter } from '../src/main/service/emitter.js';
import { JobHub } from '../src/main/service/jobs.js';
import { CoreDeleteSiteBackend } from '../src/main/service/real/delete-site.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { scratchTrashDir, trashAdapter } from '../src/main/trash.js';
import { createTestService, siteInput } from './helpers.js';
import type { Fixture } from './helpers.js';

// ---------------------------------------------------------------------------
// The job body over fakes
// ---------------------------------------------------------------------------

const ROOT = '/scratch/sites/acme';
const SITE = {
  id: 'site_acme',
  slug: 'acme',
  name: 'Acme',
  root: ROOT,
  docroot: `${ROOT}/app/public`,
  localUrl: 'https://acme.ddev.site:8443',
  runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  environments: [],
} as unknown as Site;

type FailAt = 'list' | 'start' | 'describe' | 'export' | 'export-empty' | 'stop' | 'remove' | 'remove-after-delete' | 'remove-still-listed' | 'trash' | 'forget';

interface DumpCheck {
  complete?: boolean;
  tables?: string[];
  /** Not a readable gzip: the inspection throws. */
  corrupt?: boolean;
}

function world(
  opts: {
    running?: boolean;
    fail?: FailAt;
    listed?: DdevProjectRef[];
    described?: DdevProjectRef;
    guard?: Partial<FolderGuardInput>;
    /** T101: the folder rules' input when asked again (the Trash step); 'throw': the folder cannot be read by then. */
    guardAtTrash?: Partial<FolderGuardInput> | 'throw';
    /** T101: the folder's device/inode, one per call (the last one repeats). */
    identities?: string[];
    /** T101: what the export's inspection finds (default: complete, two wp_ tables). */
    dump?: DumpCheck;
    /** T101: the site's table prefix (default wp_; null: unknown). */
    tablePrefix?: string | null;
  } = {},
) {
  const calls: string[] = [];
  let guardCalls = 0;
  let identityCalls = 0;
  let running = opts.running ?? true;
  let listed: DdevProjectRef[] = opts.listed ?? [{ name: 'acme', approot: ROOT }];
  const files = new Map<string, number>();
  const fail = (at: FailAt) => {
    if (opts.fail === at) throw new Error(`${at} broke`);
  };
  const backend: DeleteSiteBackend = {
    realpath: (p) => Promise.resolve(p),
    isSymlink: () => Promise.resolve(false),
    fileSize: (p) => Promise.resolve(files.get(p)),
    isNavetteProject: () => Promise.resolve(true),
    projects: () => {
      calls.push('list');
      fail('list');
      return Promise.resolve(listed);
    },
    describe: () => {
      calls.push('describe');
      fail('describe');
      return Promise.resolve(opts.described ?? { name: 'acme', approot: ROOT, status: 'running' });
    },
    exportDatabase: (_site, file) => {
      calls.push(`export ${path.basename(file)}`);
      fail('export');
      if (!running) throw new Error('project is not running');
      files.set(file, opts.fail === 'export-empty' ? 0 : 1234);
      return Promise.resolve();
    },
    remove: () => {
      calls.push('remove');
      if (opts.fail === 'remove-after-delete') listed = [];
      fail('remove');
      fail('remove-after-delete');
      if (opts.fail !== 'remove-still-listed') listed = [];
      return Promise.resolve();
    },
    folderIdentity: () => {
      const ids = opts.identities ?? ['1:100'];
      return Promise.resolve(ids[Math.min(identityCalls++, ids.length - 1)]!);
    },
    inspectExport: () => {
      const d = opts.dump ?? {};
      if (d.corrupt) return Promise.reject(new Error('incorrect header check'));
      return Promise.resolve({ complete: d.complete ?? true, bytes: 98_765, tables: d.tables ?? ['wp_options', 'wp_posts'] });
    },
    tablePrefix: () => Promise.resolve(opts.tablePrefix === null ? undefined : (opts.tablePrefix ?? 'wp_')),
    unreadableReason: () => Promise.resolve(undefined),
  };
  const deps: DeleteFlowDeps = {
    backend,
    runtime: {
      status: () => Promise.resolve({ state: running ? 'running' : 'stopped' }),
      start: () => {
        calls.push('start');
        fail('start');
        running = true;
        return Promise.resolve({ state: 'running' });
      },
      stop: () => {
        calls.push('stop');
        fail('stop');
        running = false;
        return Promise.resolve();
      },
    },
    guardInput: () => {
      const later = guardCalls++ > 0 ? opts.guardAtTrash : undefined;
      if (later === 'throw') return Promise.reject(new NavetteError('DELETE_REFUSED', `The site folder ${ROOT} cannot be read (EIO). Nothing was deleted.`));
      return Promise.resolve({
        root: ROOT,
        realRoot: ROOT,
        rootIsSymlink: false,
        home: '/Users/demo',
        dataDir: '/scratch/data',
        localSites: ['/Users/demo/Local Sites'],
        otherSites: [],
        ...opts.guard,
        ...later,
      });
    },
    trash: (folder) => {
      calls.push(`trash ${folder}`);
      fail('trash');
      return Promise.resolve();
    },
    forget: (id) => {
      calls.push(`forget ${id}`);
      fail('forget');
      return Promise.resolve();
    },
    now: () => new Date(2026, 11, 9, 14, 3, 7),
  };
  const run = async (): Promise<{ snap: JobSnapshot; steps: string[]; failedStep?: string }> => {
    const manager = new JobManager();
    const job = manager.enqueue('site.delete', (ctx: JobContext) => deleteSiteFlow(SITE, ctx, deps));
    const snap = await job.done;
    const titles = new Map<string, string>();
    const steps: string[] = [];
    let failedStep: string | undefined;
    for (const e of job.getEvents()) {
      if (e.type === 'step-start' && !e.parentStepId) {
        titles.set(e.stepId, e.title);
        steps.push(e.title);
      }
      if (e.type === 'step-end' && e.status === 'failed' && titles.has(e.stepId)) failedStep = titles.get(e.stepId);
    }
    return { snap, steps, ...(failedStep ? { failedStep } : {}) };
  };
  return { calls, run, files };
}

const EXPORT = 'navette-final-20261209-140307.sql.gz';
const removing = (calls: string[]) => calls.filter((c) => c === 'remove' || c.startsWith('trash') || c.startsWith('forget'));

describe('delete job: order and the export first', () => {
  it('a running site: check, export, stop, remove the DDEV project, Trash, registry; the export file is inside the folder', async () => {
    const w = world();
    const { snap, steps } = await w.run();
    expect(snap.status).toBe('succeeded');
    expect(steps).toEqual(DELETE_STEPS.map((s) => s.title));
    expect(w.calls).toEqual(['list', 'list', 'describe', `export ${EXPORT}`, 'stop', 'list', 'remove', 'list', `trash ${ROOT}`, 'forget site_acme']);
    const result = snap.result as DeleteSiteResult;
    expect(result).toMatchObject({ mode: 'delete', siteName: 'Acme', root: ROOT, exportFile: `${ROOT}/${EXPORT}`, exportBytes: 1234 });
    expect(path.basename(result.exportFile!)).toMatch(EXPORT_FILE_RE);
  });

  it('a stopped site starts first (its database is only readable while it runs), then everything as above', async () => {
    const w = world({ running: false });
    const { snap } = await w.run();
    expect(snap.status).toBe('succeeded');
    expect(w.calls.indexOf('start')).toBeGreaterThan(-1);
    expect(w.calls.indexOf('start')).toBeLessThan(w.calls.indexOf(`export ${EXPORT}`));
    expect(w.calls.indexOf(`export ${EXPORT}`)).toBeLessThan(w.calls.indexOf('remove'));
  });

  it('exportFileName is local time, sortable', () => {
    expect(exportFileName(new Date(2026, 0, 2, 3, 4, 5))).toBe('navette-final-20260102-030405.sql.gz');
  });
});

describe('delete job: a failure at each step', () => {
  const cases: Array<{ fail: FailAt; code: string; step: string; ran: string[]; message?: RegExp }> = [
    { fail: 'list', code: 'DELETE_DDEV_MISMATCH', step: 'Check the site folder and its DDEV project', ran: [] },
    { fail: 'start', code: 'DELETE_EXPORT_FAILED', step: 'Export the database', ran: [] },
    { fail: 'export', code: 'DELETE_EXPORT_FAILED', step: 'Export the database', ran: [], message: /Nothing was deleted/ },
    { fail: 'export-empty', code: 'DELETE_EXPORT_FAILED', step: 'Export the database', ran: [], message: /is empty/ },
    { fail: 'stop', code: 'DELETE_STOP_FAILED', step: 'Stop the site', ran: [], message: new RegExp(`with the database export ${ROOT}/${EXPORT}`) },
    { fail: 'remove', code: 'DELETE_REMOVE_FAILED', step: 'Remove the DDEV project', ran: ['remove'], message: /The DDEV project is still there/ },
    { fail: 'remove-after-delete', code: 'DELETE_REMOVE_FAILED', step: 'Remove the DDEV project', ran: ['remove'], message: /DDEV removed the project .* before the error/ },
    { fail: 'remove-still-listed', code: 'DELETE_REMOVE_FAILED', step: 'Remove the DDEV project', ran: ['remove'], message: /still lists/ },
    { fail: 'trash', code: 'DELETE_TRASH_FAILED', step: 'Move the site folder to the Trash', ran: ['remove', `trash ${ROOT}`], message: /were removed, but moving .* failed/ },
    { fail: 'forget', code: 'DELETE_REGISTRY_FAILED', step: 'Remove from Navette', ran: ['remove', `trash ${ROOT}`, 'forget site_acme'], message: /Use Remove from Navette/ },
  ];
  for (const c of cases) {
    it(`${c.fail}: ${c.code}; done before it: ${c.ran.join(', ') || 'nothing removed'}`, async () => {
      const w = world({ running: c.fail !== 'start', fail: c.fail });
      const { snap, failedStep } = await w.run();
      expect(snap.status).toBe('failed');
      expect(snap.error?.code).toBe(c.code);
      expect(failedStep).toBe(c.step);
      expect(removing(w.calls)).toEqual(c.ran);
      if (c.message) expect(snap.error?.message).toMatch(c.message);
    });
  }

  it('a project removed before the error says so plainly, with the export path', async () => {
    const w = world({ fail: 'remove-after-delete' });
    const { snap } = await w.run();
    expect(snap.error?.details).toMatchObject({ exportFile: `${ROOT}/${EXPORT}`, projectRemoved: true });
    expect(snap.error?.message).toContain(`Its database is in ${ROOT}/${EXPORT}`);
    expect(snap.error?.message).toContain('the site stays in Navette');
  });

  it('a folder rule refuses before anything runs (no start, no export, no DDEV call that changes something)', async () => {
    const w = world({ guard: { otherSites: [{ name: 'Parent', root: '/scratch/sites' }] } });
    const { snap } = await w.run();
    expect(snap.error).toMatchObject({ code: 'DELETE_REFUSED', details: { rule: 'other-site' } });
    expect(w.calls).toEqual([]);
  });

  it('DDEV resolving the folder to another project refuses before the export', async () => {
    const w = world({ described: { name: 'parent', approot: '/scratch/sites' } });
    const { snap } = await w.run();
    expect(snap.error).toMatchObject({ code: 'DELETE_DDEV_MISMATCH', details: { rule: 'ddev-describe-mismatch' } });
    expect(w.calls.some((c) => c.startsWith('export') || c === 'stop' || c === 'remove')).toBe(false);
  });

  it('a project of that name at another folder refuses at the check', async () => {
    const w = world({ listed: [{ name: 'acme', approot: '/Users/demo/Local Sites/acme' }] });
    const { snap } = await w.run();
    expect(snap.error).toMatchObject({ code: 'DELETE_DDEV_MISMATCH', details: { rule: 'ddev-name-elsewhere' } });
    expect(w.calls).toEqual(['list']);
  });

  it('another DDEV project inside the site folder refuses at the check: nothing exported, removed or trashed (T101)', async () => {
    const w = world({ listed: [{ name: 'acme', approot: ROOT }, { name: 'styleguide', approot: `${ROOT}/tools/styleguide` }] });
    const { snap, failedStep } = await w.run();
    expect(snap.error).toMatchObject({ code: 'DELETE_DDEV_MISMATCH', details: { rule: 'ddev-nested-project' } });
    expect(failedStep).toBe('Check the site folder and its DDEV project');
    expect(w.calls).toEqual(['list']);
  });
});

describe('delete job: the folder checked again right before the Trash (T101)', () => {
  const TRASH_STEP = 'Move the site folder to the Trash';

  it('a folder rule that refuses by then (another site now inside the folder): the folder stays, the error says the project is already gone', async () => {
    const w = world({ guardAtTrash: { otherSites: [{ name: 'Newcomer', root: `${ROOT}/newcomer` }] } });
    const { snap, failedStep } = await w.run();
    expect(snap.status).toBe('failed');
    expect(failedStep).toBe(TRASH_STEP);
    expect(snap.error).toMatchObject({ code: 'DELETE_REFUSED', details: { rule: 'other-site', exportFile: `${ROOT}/${EXPORT}`, projectRemoved: true } });
    expect(snap.error?.message).toContain('Newcomer');
    expect(snap.error?.message).toContain(`${ROOT}/${EXPORT}`);
    expect(snap.error?.message).not.toContain('Nothing was deleted');
    expect(removing(w.calls)).toEqual(['remove']);
  });

  it('the root now resolving to another folder refuses (root-changed)', async () => {
    const w = world({ guardAtTrash: { realRoot: '/scratch/elsewhere/acme' } });
    const { snap, failedStep } = await w.run();
    expect(failedStep).toBe(TRASH_STEP);
    expect(snap.error).toMatchObject({ code: 'DELETE_REFUSED', details: { rule: 'root-changed', projectRemoved: true } });
    expect(removing(w.calls)).toEqual(['remove']);
  });

  it('the same path now being another folder (device / inode changed) refuses (root-changed)', async () => {
    const w = world({ identities: ['1:100', '1:200'] });
    const { snap, failedStep } = await w.run();
    expect(failedStep).toBe(TRASH_STEP);
    expect(snap.error).toMatchObject({ code: 'DELETE_REFUSED', details: { rule: 'root-changed', projectRemoved: true } });
    expect(removing(w.calls)).toEqual(['remove']);
  });

  it('a folder that can no longer be read refuses, without claiming nothing was deleted', async () => {
    const w = world({ guardAtTrash: 'throw' });
    const { snap, failedStep } = await w.run();
    expect(failedStep).toBe(TRASH_STEP);
    expect(snap.error).toMatchObject({ code: 'DELETE_REFUSED', details: { projectRemoved: true } });
    expect(snap.error?.message).not.toContain('Nothing was deleted');
    expect(removing(w.calls)).toEqual(['remove']);
  });
});

describe('delete job: the export is inspected before anything is removed (T101)', () => {
  const cases: Array<{ name: string; dump: DumpCheck; tablePrefix?: string | null; message: RegExp }> = [
    { name: 'cut short (no “-- Dump completed” line)', dump: { complete: false }, message: /cut short/ },
    { name: 'header only (no table)', dump: { tables: [] }, message: /holds no table/ },
    { name: 'not a readable gzip', dump: { corrupt: true }, message: /cannot be read back \(incorrect header check\)/ },
    { name: 'no table with the site’s prefix', dump: { tables: ['other_options'] }, message: /no table with the prefix “wp_”/ },
  ];
  for (const c of cases) {
    it(`${c.name}: DELETE_EXPORT_FAILED at the export, nothing stopped, removed or trashed`, async () => {
      const w = world({ dump: c.dump, ...(c.tablePrefix !== undefined ? { tablePrefix: c.tablePrefix } : {}) });
      const { snap, failedStep } = await w.run();
      expect(snap.status).toBe('failed');
      expect(snap.error?.code).toBe('DELETE_EXPORT_FAILED');
      expect(snap.error?.details).toMatchObject({ exportFile: `${ROOT}/${EXPORT}` });
      expect(failedStep).toBe('Export the database');
      expect(snap.error?.message).toMatch(c.message);
      expect(snap.error?.message).toContain('Nothing was deleted');
      expect(w.calls.filter((x) => x === 'stop' || x === 'remove' || x.startsWith('trash') || x.startsWith('forget'))).toEqual([]);
    });
  }

  it('a prefix Navette cannot read (no wp-config literal): any table will do', async () => {
    const w = world({ dump: { tables: ['navette_e2e_marker'] }, tablePrefix: null });
    const { snap } = await w.run();
    expect(snap.status).toBe('succeeded');
  });
});

describe('remove from Navette job', () => {
  it('forgets the site only', async () => {
    const forget = vi.fn(() => Promise.resolve());
    const manager = new JobManager();
    const job = manager.enqueue('site.delete', (ctx: JobContext) => removeFromNavetteFlow(SITE, ctx, { forget }));
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(forget).toHaveBeenCalledWith('site_acme');
    expect(snap.result).toEqual({ mode: 'remove', siteName: 'Acme', root: ROOT });
  });
});

// ---------------------------------------------------------------------------
// The service, over temp folders
// ---------------------------------------------------------------------------

/** A set-up site in its own temp folder (outside the fixture's Local sites and data dir). */
function ownSite(fx: Fixture, slug: string, name = slug[0]!.toUpperCase() + slug.slice(1)): SiteInput & { id: string } {
  const root = path.join(fx.base, 'navette-sites', slug);
  return { ...siteInput(fx, slug), name, root, docroot: path.join(root, 'app', 'public') };
}

/** Fake DDEV over real folders: projects listed by folder, a real gzip export, `ddev delete` forgets the project. */
function fsBackend(opts: { failExport?: boolean; holdExport?: Promise<void>; unreadable?: Record<string, string> } = {}) {
  const removed = new Set<string>();
  const calls: string[] = [];
  const backend: DeleteSiteBackend = {
    realpath: (p) => realpath(p),
    isSymlink: async (p) => (await lstat(p)).isSymbolicLink(),
    fileSize: async (p) => {
      try {
        const st = await stat(p);
        return st.isFile() ? st.size : undefined;
      } catch {
        return undefined;
      }
    },
    isNavetteProject: () => Promise.resolve(true),
    projects: () => Promise.resolve([]),
    describe: async (site) => (removed.has(site.id) ? undefined : { name: site.slug, approot: await realpath(site.root) }),
    exportDatabase: async (_site, file) => {
      calls.push('export');
      if (opts.holdExport) await opts.holdExport;
      if (opts.failExport) throw new Error('mysqldump: Got error: 2002');
      await writeFile(file, gzipSync('-- MySQL dump\nCREATE TABLE `wp_options` (option_id int);\n-- Dump completed on 2026-12-09 14:03:07\n'));
    },
    remove: (site) => {
      calls.push('remove');
      removed.add(site.id);
      return Promise.resolve();
    },
    folderIdentity: async (p) => {
      const st = await lstat(p);
      return `${st.dev}:${st.ino}`;
    },
    inspectExport: async (file) => {
      const check = await inspectDumpFile(file);
      return { complete: check.complete, bytes: check.bytes, tables: [...(await dumpTableNames(file))] };
    },
    tablePrefix: () => Promise.resolve('wp_'),
    unreadableReason: (root) => Promise.resolve(Object.entries(opts.unreadable ?? {}).find(([r]) => root.endsWith(`/${r}`))?.[1]),
  };
  return { backend, calls };
}

async function deleteService(
  opts: {
    failExport?: boolean;
    holdExport?: Promise<void>;
    /** T101: folder name → why the fake backend cannot read that site folder. */
    unreadable?: Record<string, string>;
    trash?: boolean;
    siteCommand?: (c: MenuCommand, id: string) => void;
    demo?: boolean;
    setup?: Record<string, 'set-up' | 'not-set-up' | 'foreign-ddev'>;
  } = {},
) {
  const fake = fsBackend(opts);
  const trashDir = await mkdtemp(path.join(tmpdir(), 'navette-delete-trash-'));
  const trashed: string[] = [];
  const shown: ContextMenuItem[][] = [];
  const t = await createTestService({
    sites: (fx) => [ownSite(fx, 'gamma', 'Gamma Studio'), siteInput(fx, 'acme'), { ...siteInput(fx, 'beta'), importedFrom: { tool: 'local', localSiteId: fx.local.beta, localDomain: 'beta.local' } }],
    // Gamma set up (Navette's DDEV project in its own folder); Beta a Local import not set up.
    setup: { site_gamma: 'set-up', site_beta: 'not-set-up', site_acme: 'set-up', ...opts.setup },
    deleteSite: opts.demo ? (registry) => new DemoDeleteSite({ listSites: () => registry.listSites(), speed: 0 }) : () => fake.backend,
    ...(opts.trash === false
      ? {}
      : {
          trashItem: async (folder: string) => {
            trashed.push(folder);
            await rename(folder, path.join(trashDir, path.basename(folder)));
          },
        }),
    ...(opts.siteCommand ? { siteCommand: opts.siteCommand } : {}),
    popupMenu: (items) => shown.push(items),
  });
  const gammaRoot = path.join(t.fx.base, 'navette-sites', 'gamma');
  await mkdir(path.join(gammaRoot, 'app', 'public'), { recursive: true });
  await writeFile(path.join(gammaRoot, 'app', 'public', 'index.php'), '<?php // synthetic\n');
  const wait = (snap: JobSnapshot) => vi.waitFor(() => expect(t.service.hub.list().find((j) => j.id === snap.id)?.status).toMatch(/succeeded|failed|cancelled/), { timeout: 5000 });
  const job = (id: string) => t.service.hub.list().find((j) => j.id === id)!;
  return { ...t, fake, trashDir, trashed, shown, gammaRoot, wait, job };
}

describe('service: Delete Site', () => {
  it('plan: a set-up site is deleted (steps, real folder, no refusal); a Local import not set up is only removed', async () => {
    const t = await deleteService();
    const plan = await t.service.sites.deletePlan('site_gamma');
    expect(plan).toMatchObject({ mode: 'delete', siteName: 'Gamma Studio', root: await realpath(t.gammaRoot) });
    expect(plan.steps.map((s) => s.id)).toEqual(['check', 'export', 'stop', 'remove-ddev', 'trash', 'forget']);
    expect(plan.refusal).toBeUndefined();
    const remove = await t.service.sites.deletePlan('site_beta');
    expect(remove).toMatchObject({ mode: 'remove', removeReason: 'local', steps: [{ id: 'forget' }] });
    expect(remove.refusal).toBeUndefined();
  });

  it('plan: a set-up site whose folder is one of Local’s sites is refused (rule local-site)', async () => {
    const t = await deleteService();
    // Acme's folder is the fixture's Local site folder for acme (sites.json lists it).
    const plan = await t.service.sites.deletePlan('site_acme');
    expect(plan.mode).toBe('delete');
    expect(plan.refusal?.rule).toBe('local-site');
    await expect(t.service.sites.delete('site_acme', { confirmName: 'Acme' }).then((s) => t.wait(s).then(() => t.job(s.id)))).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'DELETE_REFUSED' },
    });
    expect(t.fake.calls).toEqual([]);
    expect(await t.registry.getSite('site_acme')).toBeDefined();
  });

  it('the typed name must be the site’s name; nothing runs otherwise', async () => {
    const t = await deleteService();
    await expect(t.service.sites.delete('site_gamma', { confirmName: 'gamma studio' })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    await expect(t.service.sites.delete('site_gamma', { confirmName: '' })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    expect(t.service.hub.list().filter((j) => j.kind === 'site.delete')).toHaveLength(0);
    expect(deleteNameConfirmed('Gamma Studio', '  Gamma Studio ')).toBe(true);
  });

  it('refused while another job holds the site (the plan says which)', async () => {
    const t = await deleteService();
    let release!: () => void;
    const held = t.service.hub.run({ kind: 'sync.push', title: 'Push files to production', meta: { siteId: 'site_gamma', action: 'push' }, exclusiveKey: siteJobKey('site_gamma') }, () => new Promise<void>((r) => (release = r)));
    expect((await t.service.sites.deletePlan('site_gamma')).busy).toBe('Push files to production');
    await expect(t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' })).rejects.toMatchObject({ code: 'SITE_BUSY' });
    release();
    await held.done;
  });

  it('deletes: export written inside the folder, project removed, folder in the Trash, site out of the registry', async () => {
    const t = await deleteService();
    const real = await realpath(t.gammaRoot);
    const snap = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' });
    expect(snap).toMatchObject({ kind: 'site.delete', title: 'Delete Gamma Studio', meta: { siteId: 'site_gamma', action: 'delete', siteName: 'Gamma Studio', siteSlug: 'gamma' } });
    await t.wait(snap);
    const done = t.job(snap.id);
    expect(done.status).toBe('succeeded');
    expect(t.fake.calls).toEqual(['export', 'remove']);
    expect(t.trashed).toEqual([real]);
    const inTrash = await readdir(path.join(t.trashDir, 'gamma'));
    expect(inTrash.filter((f) => EXPORT_FILE_RE.test(f))).toHaveLength(1);
    expect(await t.registry.getSite('site_gamma')).toBeUndefined();
    expect((await t.service.sites.list()).map((s) => s.id)).not.toContain('site_gamma');
    // Local's folders and the other sites are untouched.
    await expect(stat(path.join(t.fx.sitesDir, 'beta'))).resolves.toBeTruthy();
  });

  it('a failed export leaves the folder and the registry entry; nothing removed', async () => {
    const t = await deleteService({ failExport: true });
    const snap = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' });
    await t.wait(snap);
    expect(t.job(snap.id)).toMatchObject({ status: 'failed', error: { code: 'DELETE_EXPORT_FAILED' } });
    expect(t.fake.calls).toEqual(['export']);
    expect(t.trashed).toEqual([]);
    await expect(stat(t.gammaRoot)).resolves.toBeTruthy();
    expect(await t.registry.getSite('site_gamma')).toBeDefined();
  });

  it('without main’s Trash the real engines cannot delete (plan refusal, DELETE_UNAVAILABLE); Remove from Navette still works', async () => {
    const t = await deleteService({ trash: false });
    expect((await t.service.sites.deletePlan('site_gamma')).refusal?.rule).toBe('unavailable');
    await expect(t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' })).rejects.toMatchObject({ code: 'DELETE_UNAVAILABLE' });
    const snap = await t.service.sites.delete('site_beta', { confirmName: 'Beta' });
    await t.wait(snap);
    expect(t.job(snap.id).status).toBe('succeeded');
  });

  it('Remove from Navette: a Local import not set up leaves the list; nothing on disk changes', async () => {
    const t = await deleteService();
    const before = await readdir(path.join(t.fx.sitesDir, 'beta'));
    const snap = await t.service.sites.delete('site_beta', { confirmName: 'Beta' });
    expect(snap).toMatchObject({ title: 'Remove Beta from Navette', meta: { action: 'remove' } });
    await t.wait(snap);
    expect(t.job(snap.id)).toMatchObject({ status: 'succeeded', result: { mode: 'remove' } });
    expect(await t.registry.getSite('site_beta')).toBeUndefined();
    expect(await readdir(path.join(t.fx.sitesDir, 'beta'))).toEqual(before);
    expect(t.fake.calls).toEqual([]);
    expect(t.trashed).toEqual([]);
  });

  it('context menu: Delete Site… (set up) or Remove from Navette… (not set up), last; the click sends site.delete with the site id', async () => {
    const sent: Array<[MenuCommand, string]> = [];
    const t = await deleteService({ siteCommand: (c, id) => sent.push([c, id]) });
    await t.service.sites.showMenu('site_gamma');
    const gamma = t.shown.at(-1)!;
    expect(gamma.slice(-2).map((i) => ('label' in i ? i.label : '—'))).toEqual(['—', 'Delete Site…']);
    const item = gamma.at(-1) as Extract<ContextMenuItem, { click: () => void }>;
    expect(item.id).toBe('site-delete');
    item.click();
    expect(sent).toEqual([['site.delete', 'site_gamma']]);
    await t.service.sites.showMenu('site_beta');
    expect(t.shown.at(-1)!.at(-1)).toMatchObject({ id: 'site-remove', label: 'Remove from Navette…' });
  });

  it('context menu without a way to open the sheet (no siteCommand): no delete item', async () => {
    const t = await deleteService();
    await t.service.sites.showMenu('site_gamma');
    expect(t.shown.at(-1)!.some((i) => i.id === 'site-delete' || i.id === 'site-remove')).toBe(false);
  });

  it('demo: the delete is simulated and only hides the site (registry and folder untouched)', async () => {
    const t = await deleteService({ demo: true, trash: false });
    const plan = await t.service.sites.deletePlan('site_gamma');
    expect(plan).toMatchObject({ mode: 'delete', demo: true });
    expect(plan.refusal).toBeUndefined();
    const snap = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' });
    await t.wait(snap);
    expect(t.job(snap.id)).toMatchObject({ status: 'succeeded', result: { mode: 'delete', demo: true } });
    expect((await t.service.sites.list()).map((s) => s.id)).not.toContain('site_gamma');
    await expect(t.service.sites.get('site_gamma')).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
    expect(await t.registry.getSite('site_gamma')).toBeDefined();
    await expect(stat(t.gammaRoot)).resolves.toBeTruthy();
  });
});

describe('service: a site being deleted takes no new job (T101)', () => {
  it('while the delete runs, Start, Stop, Restart and another delete of that site are refused with SITE_BUSY; another site is not', async () => {
    let release!: () => void;
    const t = await deleteService({ holdExport: new Promise<void>((r) => (release = r)) });
    const snap = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' });
    await vi.waitFor(() => expect(t.fake.calls).toContain('export'));
    for (const call of [() => t.service.runtime.start('site_gamma'), () => t.service.runtime.stop('site_gamma'), () => t.service.runtime.restart('site_gamma')]) {
      const err = await call().then(
        () => undefined,
        (e: unknown) => e as NavetteError,
      );
      expect(err).toMatchObject({ code: 'SITE_BUSY' });
      expect(err?.message).toContain('Delete Gamma Studio');
    }
    await expect(t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' })).rejects.toMatchObject({ code: 'SITE_BUSY' });
    expect(t.service.hub.list().filter((j) => j.meta?.siteId === 'site_gamma').map((j) => j.kind)).toEqual(['site.delete']);
    const other = await t.service.runtime.start('site_acme');
    expect(other.kind).toBe('runtime.start');
    release();
    await t.wait(snap);
    expect(t.job(snap.id).status).toBe('succeeded');
  });

  it('JobHub: a queued delete holds the site too, for background jobs as well; the site takes jobs again once it ends', async () => {
    const hub = new JobHub(new Emitter<ServiceEvent>());
    let release!: () => void;
    const push = hub.run({ kind: 'sync.push', title: 'Push A', meta: { siteId: 'a', action: 'push' }, exclusiveKey: siteJobKey('a') }, () => new Promise<void>((r) => (release = r)));
    const del = hub.run({ kind: DELETE_SITE_JOB_KIND, title: 'Delete A', meta: { siteId: 'a', action: 'delete' }, exclusiveKey: siteJobKey('a') }, () => Promise.resolve());
    expect(del.snapshot().status).toBe('queued');
    const start = () => hub.run({ kind: 'runtime.start', title: 'Start A', meta: { siteId: 'a', action: 'start' }, exclusiveKey: siteJobKey('a') }, () => Promise.resolve());
    expect(start).toThrow(expect.objectContaining({ code: 'SITE_BUSY' }) as Error);
    expect(() => hub.run({ kind: 'sync.plan', title: 'Preview A', meta: { siteId: 'a', action: 'plan' } }, () => Promise.resolve())).toThrow(
      expect.objectContaining({ code: 'SITE_BUSY' }) as Error,
    );
    await hub.run({ kind: 'runtime.start', title: 'Start B', meta: { siteId: 'b', action: 'start' }, exclusiveKey: siteJobKey('b') }, () => Promise.resolve()).done;
    release();
    await push.done;
    await del.done;
    expect((await start().done).status).toBe('succeeded');
  });
});

const KC_HOST = 'files.harbor.example';
const KC_PASSWORD = 'Tr0ub4dor-&-3-harbor';
const kcHost = (port: number, secretRef: string): SftpHost => ({ type: 'sftp', host: KC_HOST, user: 'harbor', port, root: '/var/www/harbor', secretRef, publicUrl: 'https://harbor.example' });

describe('service: forgetting a site cleans its Navette Keychain items, like sites.update (T101)', () => {
  it('Remove from Navette and Delete Site delete the items no other site uses; one another site shares stays', async () => {
    const t = await deleteService();
    const save = async (port: number) => (await t.service.environments.saveSftpPassword({ user: 'harbor', host: KC_HOST, port, password: KC_PASSWORD })).secretRef;
    const [own, shared, betaOwn] = [await save(2201), await save(2202), await save(2203)];
    const env = (name: string, port: number, ref: string): Omit<Environment, 'id'> => ({ name, url: 'https://harbor.example', host: kcHost(port, ref) });
    await t.service.sites.update('site_gamma', { addEnvironments: [env('staging', 2201, own), env('preprod', 2202, shared)] });
    await t.service.sites.update('site_acme', { addEnvironments: [env('staging', 2202, shared)] });
    await t.service.sites.update('site_beta', { addEnvironments: [env('staging', 2203, betaOwn)] });
    const item = (port: number) => `navette.sftp/harbor@${KC_HOST}:${port}`;
    expect(t.sftp.keychainItems.sort()).toEqual([item(2201), item(2202), item(2203)]);

    const removed = await t.service.sites.delete('site_beta', { confirmName: 'Beta' });
    await t.wait(removed);
    expect(t.job(removed.id).status).toBe('succeeded');
    expect(t.sftp.keychainItems.sort()).toEqual([item(2201), item(2202)]);

    const deleted = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' });
    await t.wait(deleted);
    expect(t.job(deleted.id).status).toBe('succeeded');
    // Acme still uses the shared one.
    expect(t.sftp.keychainItems).toEqual([item(2202)]);
  });

  it('demo: a simulated delete only hides the site, its Keychain items stay', async () => {
    const t = await deleteService({ demo: true, trash: false });
    const ref = (await t.service.environments.saveSftpPassword({ user: 'harbor', host: KC_HOST, port: 2201, password: KC_PASSWORD })).secretRef;
    await t.service.sites.update('site_gamma', { addEnvironments: [{ name: 'staging', url: 'https://harbor.example', host: kcHost(2201, ref) }] });
    const snap = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' });
    await t.wait(snap);
    expect(t.job(snap.id).status).toBe('succeeded');
    expect(t.sftp.keychainItems).toEqual([`navette.sftp/harbor@${KC_HOST}:2201`]);
  });
});

describe('service: a setup state Navette cannot read is unknown, never Remove from Navette (T101)', () => {
  it('a set-up site whose folder cannot be read (its state reads as not set up): plan unknown with a plain reason; delete refused; nothing runs', async () => {
    const t = await deleteService({ setup: { site_gamma: 'not-set-up' }, unreadable: { gamma: 'The site folder cannot be read (permission denied).' } });
    const plan = await t.service.sites.deletePlan('site_gamma');
    expect(plan).toMatchObject({ mode: 'unknown', steps: [], refusal: { rule: 'setup-unknown' } });
    expect(plan.removeReason).toBeUndefined();
    expect(plan.refusal?.message).toContain('The site folder cannot be read (permission denied).');
    expect(plan.refusal?.message).toContain('cannot tell whether Gamma Studio is set up');
    const err = await t.service.sites.delete('site_gamma', { confirmName: 'Gamma Studio' }).then(
      () => undefined,
      (e: unknown) => e as NavetteError,
    );
    expect(err).toMatchObject({ code: 'DELETE_REFUSED' });
    expect(err?.message).toContain('permission denied');
    expect(t.service.hub.list().filter((j) => j.kind === 'site.delete')).toHaveLength(0);
    expect(await t.registry.getSite('site_gamma')).toBeDefined();
    expect(t.fake.calls).toEqual([]);
  });

  it('a setup state that cannot be read at all (the read throws) is unknown too', async () => {
    const t = await deleteService();
    const spy = vi.spyOn(DemoSetup.prototype, 'state').mockRejectedValue(new Error('EIO: i/o error'));
    try {
      const plan = await t.service.sites.deletePlan('site_beta');
      expect(plan).toMatchObject({ mode: 'unknown', refusal: { rule: 'setup-unknown' } });
      expect(plan.refusal?.message).toContain('EIO: i/o error');
      await expect(t.service.sites.delete('site_beta', { confirmName: 'Beta' })).rejects.toMatchObject({ code: 'DELETE_REFUSED' });
      expect(await t.registry.getSite('site_beta')).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('the context menu still opens the sheet (Delete Site…), which says why', async () => {
    const sent: Array<[MenuCommand, string]> = [];
    const t = await deleteService({ siteCommand: (c, id) => sent.push([c, id]), setup: { site_gamma: 'not-set-up' }, unreadable: { gamma: 'The site folder cannot be read.' } });
    await t.service.sites.showMenu('site_gamma');
    expect(t.shown.at(-1)!.at(-1)).toMatchObject({ id: 'site-delete', label: 'Delete Site…' });
  });

  it('a readable folder that is simply not set up is still Remove from Navette', async () => {
    const t = await deleteService({ unreadable: { gamma: 'unreadable' } });
    expect(await t.service.sites.deletePlan('site_beta')).toMatchObject({ mode: 'remove', removeReason: 'local' });
  });
});

describe('folderGuardInput (T101)', () => {
  it('carries every other site’s “Copied from” folder, resolved, so the guard protects it', async () => {
    const other = { ...SITE, id: 'site_b', slug: 'b', name: 'B', root: '/scratch/sites/b', importedFrom: { tool: 'local', localSiteId: 'x', localDomain: 'b.local', localRoot: `${ROOT}/old-b` } } as unknown as Site;
    const input = await folderGuardInput(
      SITE,
      { home: '/Users/demo', dataDir: '/scratch/data', sites: [SITE, other] },
      { realpath: (p) => Promise.resolve(p.replace('/scratch/link', '/scratch/sites')), isSymlink: () => Promise.resolve(false) },
    );
    expect(input.otherSites).toEqual([{ name: 'B', root: '/scratch/sites/b', copiedFrom: `${ROOT}/old-b` }]);
    expect(checkTrashFolder(input)?.rule).toBe('copied-from');
  });
});

describe('real Delete Site backend: folder identity, export inspection, table prefix, unreadable setup (T101)', () => {
  const withBase = async (fn: (base: string, b: CoreDeleteSiteBackend) => Promise<void>) => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-delete-real-')));
    try {
      await fn(base, new CoreDeleteSiteBackend({} as DdevRuntime, base));
    } finally {
      await chmod(base, 0o755).catch(() => undefined);
      await rm(base, { recursive: true, force: true });
    }
  };

  it('inspectExport uses core’s dump inspection: complete, tables; a corrupt gzip throws', async () => {
    await withBase(async (base, b) => {
      const full = path.join(base, 'full.sql.gz');
      await writeFile(full, gzipSync('-- MySQL dump\nCREATE TABLE `wp_options` (id int);\nCREATE TABLE `wp_posts` (id int);\n-- Dump completed on 2026-12-09\n'));
      expect(await b.inspectExport(full)).toMatchObject({ complete: true, tables: ['wp_options', 'wp_posts'] });
      const header = path.join(base, 'header.sql.gz');
      await writeFile(header, gzipSync('-- MySQL dump\n/*!40101 SET NAMES utf8mb4 */;\n-- Dump completed on 2026-12-09\n'));
      expect(await b.inspectExport(header)).toMatchObject({ complete: true, tables: [] });
      const cut = path.join(base, 'cut.sql.gz');
      await writeFile(cut, gzipSync('-- MySQL dump\nCREATE TABLE `wp_options` (id int);\n'));
      expect(await b.inspectExport(cut)).toMatchObject({ complete: false });
      const corrupt = path.join(base, 'corrupt.sql.gz');
      await writeFile(corrupt, 'not gzip at all');
      await expect(b.inspectExport(corrupt)).rejects.toThrow();
    });
  });

  it('tablePrefix: wp-config.php’s literal $table_prefix, else undefined', async () => {
    await withBase(async (base, b) => {
      const docroot = path.join(base, 'site', 'app', 'public');
      await mkdir(docroot, { recursive: true });
      const site: Site = { ...SITE, root: path.join(base, 'site'), docroot };
      expect(await b.tablePrefix(site)).toBeUndefined();
      await writeFile(path.join(docroot, 'wp-config.php'), "<?php\n$table_prefix = 'an_';\n");
      expect(await b.tablePrefix(site)).toBe('an_');
    });
  });

  it('folderIdentity: the same folder keeps it; a folder put in its place does not', async () => {
    await withBase(async (base, b) => {
      const dir = path.join(base, 'site');
      await mkdir(dir);
      const first = await b.folderIdentity(dir);
      expect(await b.folderIdentity(dir)).toBe(first);
      await rename(dir, path.join(base, 'moved'));
      await mkdir(dir);
      expect(await b.folderIdentity(dir)).not.toBe(first);
    });
  });

  it('unreadableReason: a readable folder, or one gone from a folder that is there, can be told; a missing disk or a permission error cannot', async () => {
    await withBase(async (base, b) => {
      const root = path.join(base, 'site');
      await mkdir(path.join(root, '.ddev'), { recursive: true });
      expect(await b.unreadableReason(root)).toBeUndefined();
      await writeFile(path.join(root, '.ddev', 'navette.json'), '{"projectName":"site"}');
      expect(await b.unreadableReason(root)).toBeUndefined();
      // Gone, from a parent that is there: a folder deleted (Remove from Navette is right).
      expect(await b.unreadableReason(path.join(base, 'gone'))).toBeUndefined();
      // Neither it nor its parent: a disk that is not connected.
      expect(await b.unreadableReason(path.join(base, 'no-disk', 'site'))).toMatch(/cannot be found/);
      // navette.json there but not JSON.
      await writeFile(path.join(root, '.ddev', 'navette.json'), '{');
      expect(await b.unreadableReason(root)).toMatch(/navette\.json/);
      await writeFile(path.join(root, '.ddev', 'navette.json'), '{}');
      // .ddev unreadable, then the folder itself.
      await chmod(path.join(root, '.ddev'), 0o000);
      try {
        expect(await b.unreadableReason(root)).toMatch(/cannot be read/);
      } finally {
        await chmod(path.join(root, '.ddev'), 0o755);
      }
      await chmod(root, 0o000);
      try {
        expect(await b.unreadableReason(root)).toMatch(/cannot be read/);
      } finally {
        await chmod(root, 0o755);
      }
    });
  });
});

describe('IPC: sites.deletePlan / sites.delete', () => {
  it('only the site id and the name typed reach the service', async () => {
    const t = await deleteService();
    expect(await dispatch(t.service, 'sites.delete', ['site_gamma', { confirmName: 'x', root: '/' }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(t.service, 'sites.delete', ['site_gamma'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(t.service, 'sites.deletePlan', ['site_gamma', '/tmp'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(t.service, 'sites.delete', ['site_gamma', { confirmName: 'nope' }])).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } });
  });
});

describe('main’s Trash adapter', () => {
  it('a launch a person made calls the real Trash', async () => {
    const real = vi.fn(() => Promise.resolve());
    const t = trashAdapter({ background: false, real, dataDir: '/nowhere' });
    await t.trashItem('/x/site');
    expect(real).toHaveBeenCalledWith('/x/site');
    expect(t.recorded).toEqual([]);
  });

  it('a background launch never calls it: the folder moves into <dataDir>/trash, recorded', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'navette-trash-'));
    try {
      const site = path.join(base, 'sites', 'gamma');
      await mkdir(site, { recursive: true });
      await writeFile(path.join(site, EXPORT), 'x');
      const real = vi.fn(() => Promise.resolve());
      const dataDir = path.join(base, 'data');
      const t = trashAdapter({ background: true, real, dataDir, now: () => 42 });
      await t.trashItem(site);
      expect(real).not.toHaveBeenCalled();
      const movedTo = path.join(scratchTrashDir(dataDir), 'gamma-42');
      expect(t.recorded).toEqual([{ path: site, movedTo }]);
      expect(await readdir(movedTo)).toEqual([EXPORT]);
      await expect(stat(site)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
