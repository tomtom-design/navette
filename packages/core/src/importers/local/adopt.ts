import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { JobContext } from '../../jobs/index.js';
import { defaultDataDir } from '../../registry/paths.js';
import type { SiteRegistry } from '../../registry/registry.js';
import { clearProjectAdopted, GENERATED_MARKER, markProjectAdopted } from '../../runtime/ddev/project.js';
import { siteSetupState } from '../../runtime/ddev/runtime.js';
import type { DdevRuntime, SiteSetupState } from '../../runtime/ddev/runtime.js';
import { withSiteLock } from '../../sync/history.js';
import type { Site } from '../../types/index.js';
import { exec } from '../../util/exec.js';
import { expandHome, isPathInside } from '../../util/paths.js';
import {
  COPY_HEADROOM_BYTES,
  copyAppTree,
  copyMethodFor,
  DEFAULT_SITES_ROOT,
  FOLDER_NAME_RE,
  nearestExisting,
  scanAppTree,
} from './copy.js';
import type { AppTreeScan, CopyMethod } from './copy.js';
import { extractLocalDb, localSiteFolder, probeLocalDbSources } from './db.js';
import type { ExtractLocalDbOptions, ExtractLocalDbResult, LocalDbMethod, LocalDbSource } from './db.js';
import { defaultLocalDataDir } from './paths.js';

export interface UrlPair {
  from: string;
  to: string;
  /** Host-boundary match, see SearchReplacePair.boundary. */
  boundary?: 'host';
}

/**
 * Every form in which a Local URL can be stored: http, https, protocol-relative, and the
 * JSON-escaped variants (`http:\/\/host`) found in block/Elementor/Yoast JSON. `https` first so
 * `http://` never half-matches; `//host` last, once the schemed forms are gone. Host-boundary
 * pairs: `acme.local` never rewrites `acme.localhost` or `acme.local.test`.
 */
export function localUrlReplacements(localDomain: string, targetUrl: string): UrlPair[] {
  const target = new URL(targetUrl);
  const base = `${target.protocol}//${target.host}`;
  const esc = (s: string): string => s.replace(/\//g, '\\/');
  return [
    { from: `https://${localDomain}`, to: base },
    { from: `http://${localDomain}`, to: base },
    { from: esc(`https://${localDomain}`), to: esc(base) },
    { from: esc(`http://${localDomain}`), to: esc(base) },
    { from: `//${localDomain}`, to: `//${target.host}` },
    { from: esc(`//${localDomain}`), to: esc(`//${target.host}`) },
  ].map((p): UrlPair => ({ ...p, boundary: 'host' }));
}

export type AdoptStepId = 'extract' | 'copy' | 'configure' | 'start' | 'import' | 'rewrite' | 'verify';

/** Stable step titles: the adopt job's `step-start.title` is exactly one of these (details go to log lines). */
export const ADOPT_STEPS: Record<AdoptStepId, string> = {
  extract: 'Extract the database from Local (read-only)',
  copy: 'Copy the site files from Local',
  configure: 'Configure the DDEV project',
  start: 'Start the DDEV project',
  import: 'Import the database',
  rewrite: 'Rewrite Local URLs to the DDEV URL',
  verify: 'Verify the home page',
};

/** Run order. */
const STEP_ORDER: readonly AdoptStepId[] = ['extract', 'copy', 'configure', 'start', 'import', 'rewrite', 'verify'];

export interface AdoptPlanOptions {
  runtime: DdevRuntime;
  dbSource?: LocalDbSource;
  localDir?: string;
  /** Parent folder of adopted sites (default `DEFAULT_SITES_ROOT`; `~` is expanded). */
  sitesRoot?: string;
  /** Destination folder name under `sitesRoot` (default: the slug); `[a-z0-9][a-z0-9_-]*`. */
  folderName?: string;
}

export interface AdoptOptions extends AdoptPlanOptions, Omit<ExtractLocalDbOptions, 'method'> {
  /**
   * When given, after the rewrite the site's `root`, `docroot` (the copy), `localUrl` and
   * `importedFrom.localRoot` / `importedFrom.adoptedAt` are updated. Callers do not do it themselves.
   */
  registry?: Pick<SiteRegistry, 'updateSite'> & Partial<Pick<SiteRegistry, 'dataDir'>>;
  /** Navette data dir holding the per-site lock. Default: the registry's, else `defaultDataDir()`. */
  dataDir?: string;
  /**
   * Required to adopt a site that is already `set-up`: re-extracts Local's database into the
   * existing copy (no copy step). Without it adopt throws `ADOPT_ALREADY_SET_UP`.
   */
  reimport?: boolean;
  /** Skip the final HTTP check. */
  skipVerify?: boolean;
  verifyTimeoutMs?: number;
}

export interface AdoptResult {
  url: string;
  /** The site's root after adoption (the copy). */
  root: string;
  extraction: Omit<ExtractLocalDbResult, 'file'>;
  replacements: UrlPair[];
  httpStatus?: number;
}

export interface AdoptCopyPlan {
  /** Local's `<root>/app` (only app/ is copied; conf/ and logs/ are not). */
  source: string;
  /** `<sitesRoot>/<folderName>`: becomes `site.root`. */
  destination: string;
  /** Adopt refuses with ADOPT_DEST_EXISTS, never overwrites. */
  destinationExists: boolean;
  /** First free `<folderName>-2`, `-3`… when the destination exists. */
  suggestedFolderName?: string;
  bytes: number;
  files: number;
  /** clone = APFS clonefile on the same volume: near-instant, no space used until files change. */
  method: CopyMethod;
  freeBytes: number;
  enoughSpace: boolean;
  /** Left out of the copy (relative to Local's root): `.teams/.state/` at any depth. */
  excluded: string[];
  /** e.g. git repos / .teams configs duplicated by the copy (they diverge from Local's). */
  notes: string[];
}

/** Dry run of `adoptLocalSite`: what it would do, computed without writing or starting anything. */
export interface AdoptPlan {
  siteId: string;
  slug: string;
  setup: SiteSetupState;
  /** null only for a reimport of an already adopted site. */
  copy: AdoptCopyPlan | null;
  /** Root and docroot of the site AFTER adoption (the copy). */
  approot: string;
  docroot: string;
  /** .ddev files under the copy's root (+ config.yaml.navette-bak when foreign-ddev). */
  writes: string[];
  /** Nothing is ever written in Local's folder. */
  localUntouched: true;
  /** Local's domain being rewritten. */
  localDomain: string;
  /** Expected DDEV URL (`https://<slug>.ddev.site[:router https port]`). */
  targetUrl: string;
  /** Requested source (default 'auto'). */
  dbSource: LocalDbSource;
  /** What `dbSource` resolves to now; null = nothing usable. */
  dbMethod: LocalDbMethod | null;
  /** socket, datadir, dump. */
  dbSources: { method: LocalDbMethod; available: boolean; detail: string; warning?: string }[];
  replacements: UrlPair[];
  /** In run order. */
  steps: { id: AdoptStepId; title: string }[];
  warnings: string[];
  /** Why adopt would refuse now (destination exists, no space, no DB source…). */
  blockers: string[];
}

function requireLocalDomain(site: Site): string {
  const domain = site.importedFrom?.localDomain;
  if (!domain) throw new NavetteError('ADOPT_NO_LOCAL_DOMAIN', `site ${site.slug} has no importedFrom.localDomain: cannot rewrite URLs`);
  return domain;
}

interface AdoptTarget {
  /** The site still lives in Local's folder: adopt copies it. */
  needsCopy: boolean;
  /** Local's original folder. */
  localRoot: string;
  sitesRoot: string;
  folderName: string;
  /** Root / docroot after adoption. */
  root: string;
  docroot: string;
}

function resolveTarget(site: Site, opts: AdoptPlanOptions): AdoptTarget {
  const local = localSiteFolder(site);
  const needsCopy = path.resolve(local.root) === path.resolve(site.root);
  const sitesRoot = path.resolve(expandHome(opts.sitesRoot ?? DEFAULT_SITES_ROOT));
  const folderName = opts.folderName ?? site.slug;
  if (!needsCopy) return { needsCopy, localRoot: local.root, sitesRoot, folderName, root: site.root, docroot: site.docroot };
  if (!FOLDER_NAME_RE.test(folderName)) {
    throw new NavetteError('ADOPT_BAD_FOLDER_NAME', `folder name "${folderName}" must match [a-z0-9][a-z0-9_-]*`);
  }
  const root = path.join(sitesRoot, folderName);
  return { needsCopy, localRoot: local.root, sitesRoot, folderName, root, docroot: path.join(root, 'app', 'public') };
}

const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);

/** First free `<name>-2`, `-3`… under `sitesRoot`. */
export async function suggestFolderName(sitesRoot: string, name: string): Promise<string | undefined> {
  for (let i = 2; i < 1000; i++) {
    const candidate = `${name}-${i}`;
    if (!(await exists(path.join(sitesRoot, candidate)))) return candidate;
  }
  return undefined;
}

/** `p` with its existing part resolved through symlinks. */
async function realish(p: string): Promise<string> {
  const anchor = await nearestExisting(p);
  const real = await realpath(anchor).catch(() => anchor);
  return path.join(real, path.relative(anchor, path.resolve(p)));
}

/** Why the destination may not be used (inside Local's folder or data dir), or undefined. */
async function unsafeDestination(dest: string, localRoot: string, localDir: string): Promise<string | undefined> {
  const [d, lr, ld] = await Promise.all([realish(dest), realish(localRoot), realish(localDir)]);
  if (isPathInside(d, lr) || isPathInside(lr, d)) return `destination ${dest} overlaps Local's site folder ${localRoot}`;
  if (isPathInside(d, ld)) return `destination ${dest} is inside Local's data dir ${localDir}`;
  return undefined;
}

const fmtBytes = (n: number): string =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : `${Math.ceil(n / 1024)} KiB`;

const listSome = (items: string[], max = 5): string =>
  items.slice(0, max).join(', ') + (items.length > max ? ` (+${items.length - max} more)` : '');

async function planCopy(t: AdoptTarget, localDir: string): Promise<{ copy: AdoptCopyPlan; blockers: string[]; scan?: AppTreeScan }> {
  const source = path.join(t.localRoot, 'app');
  const blockers: string[] = [];
  const destinationExists = await exists(t.root);
  const copy: AdoptCopyPlan = {
    source,
    destination: t.root,
    destinationExists,
    bytes: 0,
    files: 0,
    method: 'copy',
    freeBytes: 0,
    enoughSpace: false,
    excluded: [],
    notes: ["only app/ is copied: Local's conf/ and logs/ stay in Local's folder"],
  };
  const unsafe = await unsafeDestination(t.root, t.localRoot, localDir);
  if (unsafe) blockers.push(unsafe);
  if (destinationExists) {
    const suggestion = await suggestFolderName(t.sitesRoot, t.folderName);
    if (suggestion) copy.suggestedFolderName = suggestion;
    blockers.push(`${t.root} already exists${suggestion ? `: use another folder name, e.g. ${suggestion}` : ''}`);
  }

  let scan: AppTreeScan | undefined;
  try {
    scan = await scanAppTree(source);
  } catch {
    blockers.push(`Local's app/ folder is missing or unreadable: ${source}`);
  }
  const { method, freeBytes } = await copyMethodFor(scan ? source : t.localRoot, t.root).catch(() => ({ method: 'copy' as const, freeBytes: 0 }));
  copy.method = method;
  copy.freeBytes = freeBytes;
  if (scan) {
    const rel = (p: string): string => path.relative(t.localRoot, p) || '.';
    copy.bytes = scan.bytes;
    copy.files = scan.files;
    copy.excluded = scan.excluded.map((p) => `${rel(p)}/`);
    if (scan.gitRepos.length) {
      copy.notes.push(`git repositories are duplicated; the copy's history will diverge from Local's: ${listSome(scan.gitRepos.map(rel))}`);
    }
    if (scan.teamsConfigs.length) {
      copy.notes.push(`.teams configs are duplicated (not their .teams/.state run state): ${listSome(scan.teamsConfigs.map(rel))}`);
    }
    if (scan.specials.length) copy.notes.push(`sockets/FIFOs are not copied: ${listSome(scan.specials.map(rel))}`);
  }
  copy.enoughSpace = method === 'clone' || freeBytes >= copy.bytes + COPY_HEADROOM_BYTES;
  if (scan && !copy.enoughSpace) {
    blockers.push(`not enough free space for a full copy: ${fmtBytes(copy.bytes)} needed (+${fmtBytes(COPY_HEADROOM_BYTES)} headroom), ${fmtBytes(freeBytes)} free`);
  }
  return { copy, blockers, ...(scan ? { scan } : {}) };
}

/**
 * Read-only preview of `adoptLocalSite`: setup state, the copy into the sites root (size, clone or
 * copy, free space, exclusions), files it would write, which database source it would use (probed
 * without starting any mysqld), the URL rewrite, the steps and what would block it. Writes nothing,
 * starts neither DDEV nor Local.
 */
export async function planAdoptLocalSite(site: Site, opts: AdoptPlanOptions): Promise<AdoptPlan> {
  const localDomain = requireLocalDomain(site);
  const setup = await siteSetupState(site);
  const t = resolveTarget(site, opts);
  const localDir = opts.localDir ?? defaultLocalDataDir();
  const warnings: string[] = [];
  const blockers: string[] = [];

  let copy: AdoptCopyPlan | null = null;
  const ddevDir = path.join(t.root, '.ddev');
  const writes: string[] = [];
  if (t.needsCopy) {
    const c = await planCopy(t, localDir);
    copy = c.copy;
    blockers.push(...c.blockers);
    if (setup === 'foreign-ddev') warnings.push(".ddev/ in Local's folder is not copied: the copy gets a Navette-generated DDEV config");
  } else if (setup === 'foreign-ddev') {
    // mirrors writeProjectFiles: a config.yaml it did not generate is copied aside first
    const cfg = await readFile(path.join(ddevDir, 'config.yaml'), 'utf8').catch(() => '');
    if (!cfg.includes(GENERATED_MARKER)) {
      writes.push(path.join(ddevDir, 'config.yaml.navette-bak'));
      warnings.push('.ddev/config.yaml was not generated by Navette: it is saved as .ddev/config.yaml.navette-bak, then replaced');
    }
  }
  writes.push(
    path.join(ddevDir, 'config.yaml'),
    path.join(ddevDir, 'php', 'navette.ini'),
    path.join(ddevDir, 'navette-prepend.php'),
    path.join(ddevDir, 'navette.json'),
  );
  // T180: `ddev import-db --no-drop`: the dump's tables replace the same tables, the others stay
  if (setup === 'set-up') {
    warnings.push("already set up: adopting again (reimport) replaces the tables that are in Local's database; tables that are only in the DDEV database stay");
  }

  const targetUrl = await opts.runtime.expectedUrl(site);
  const dbSource = opts.dbSource ?? 'auto';
  const probe = await probeLocalDbSources(site, { method: dbSource, exec: opts.runtime.cli.run, localDir });
  warnings.push(...probe.warnings);
  const chosen = probe.sources.find((s) => s.method === probe.method);
  if (chosen?.warning) warnings.push(chosen.warning);
  if (probe.method === null) {
    blockers.push(
      dbSource === 'auto'
        ? 'no usable database source (Local is stopped, no data dir with a Local mysqld, no app/sql/local.sql)'
        : `database source "${dbSource}" is not usable: ${probe.sources.find((s) => s.method === dbSource)?.detail ?? 'unknown'}`,
    );
  }

  return {
    siteId: site.id,
    slug: site.slug,
    setup,
    copy,
    approot: t.root,
    docroot: t.docroot,
    writes,
    localUntouched: true,
    localDomain,
    targetUrl,
    dbSource,
    dbMethod: probe.method,
    dbSources: probe.sources.map((s) => ({ ...s })),
    replacements: localUrlReplacements(localDomain, targetUrl),
    steps: STEP_ORDER.filter((id) => id !== 'copy' || copy !== null).map((id) => ({ id, title: ADOPT_STEPS[id] })),
    warnings,
    blockers,
  };
}

/**
 * HTTP status of a local DDEV URL (0 = no answer), with curl pinned to 127.0.0.1: `--resolve` keeps
 * it working offline (the *.ddev.site wildcard DNS needs internet); `-k`: mkcert may be untrusted.
 */
export async function localHttpStatus(url: string, ctx: JobContext, run: typeof exec = exec): Promise<number> {
  const u = new URL(url);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const r = await run(
    'curl',
    ['-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '60', '--resolve', `${u.hostname}:${port}:127.0.0.1`, u.href],
    { log: ctx, logCommand: false, okExitCodes: [0, 7, 28, 35, 52, 56] },
  );
  return Number(r.stdout.trim()) || 0;
}

/** The same context with a fresh signal: rollback must run even when the job was cancelled. */
function detachedContext(ctx: JobContext): JobContext {
  return { ...ctx, signal: new AbortController().signal, throwIfCancelled: () => undefined };
}

const errText = (err: unknown): string => (err instanceof Error ? err.message.split('\n')[0] ?? '' : String(err));

/**
 * Adopt a Local-imported site into DDEV: extract Local's DB (read-only), COPY Local's `app/` into
 * `<sitesRoot>/<folderName>/` (APFS clone when possible), configure + start DDEV on the copy,
 * import, rewrite Local's URL to the DDEV URL, and check the home page answers 200.
 * Never writes inside Local's folders.
 *
 * Steps are titled with `ADOPT_STEPS` and reported as `progress(i, n, { unit: 'step' })` when each
 * starts (file progress inside `copy`). `adoptedAt` is stamped into the copy's `.ddev/navette.json`
 * and `registry` updated only once the rewrite succeeded. A failure or cancel before that removes
 * the DDEV project and the folder this job created, so the site stays `not-set-up` and a retry
 * works. A reimport (no copy) clears `adoptedAt` when its import starts.
 *
 * Runs under the site's cross-process lock (`acquireSiteLock`, op `adopt`), released after the
 * rollback too: SYNC_SITE_BUSY while a sync, runtime edit or another adopt holds it.
 */
export async function adoptLocalSite(site: Site, ctx: JobContext, opts: AdoptOptions): Promise<AdoptResult> {
  const dataDir = opts.dataDir ?? opts.registry?.dataDir ?? defaultDataDir();
  return await withSiteLock(dataDir, site.id, { op: 'adopt', jobId: ctx.jobId }, () => adopt(site, ctx, opts));
}

async function adopt(site: Site, ctx: JobContext, opts: AdoptOptions): Promise<AdoptResult> {
  const { runtime } = opts;
  const domain = requireLocalDomain(site);
  if (!opts.reimport && (await siteSetupState(site)) === 'set-up') {
    throw new NavetteError(
      'ADOPT_ALREADY_SET_UP',
      `${site.slug} is already set up in DDEV: adopting again replaces the tables Local has in its DDEV database, other tables stay (pass reimport to confirm)`,
    );
  }
  const t = resolveTarget(site, opts);
  const localDir = opts.localDir ?? defaultLocalDataDir();

  // Preflight for the copy: nothing is written before these pass.
  let scan: AppTreeScan | undefined;
  let method: CopyMethod = 'copy';
  if (t.needsCopy) {
    const unsafe = await unsafeDestination(t.root, t.localRoot, localDir);
    if (unsafe) throw new NavetteError('ADOPT_DEST_UNSAFE', unsafe);
    if (await exists(t.root)) {
      const suggestion = await suggestFolderName(t.sitesRoot, t.folderName);
      throw new NavetteError('ADOPT_DEST_EXISTS', `${t.root} already exists${suggestion ? `: use another folder name, e.g. ${suggestion}` : ''}`, {
        details: { destination: t.root, ...(suggestion ? { suggestedFolderName: suggestion } : {}) },
      });
    }
    const source = path.join(t.localRoot, 'app');
    try {
      scan = await scanAppTree(source);
    } catch (err) {
      throw new NavetteError('ADOPT_SOURCE_MISSING', `cannot read Local's app/ folder ${source}: ${errText(err)}`, { cause: err });
    }
    const m = await copyMethodFor(source, t.root);
    method = m.method;
    if (method === 'copy' && m.freeBytes < scan.bytes + COPY_HEADROOM_BYTES) {
      throw new NavetteError(
        'ADOPT_NO_SPACE',
        `not enough free space to copy ${fmtBytes(scan.bytes)} into ${t.sitesRoot} (+${fmtBytes(COPY_HEADROOM_BYTES)} headroom): ${fmtBytes(m.freeBytes)} free`,
      );
    }
  }

  const adopted: Site = { ...site, root: t.root, docroot: t.docroot };
  const steps = STEP_ORDER.filter((id) => (id !== 'copy' || t.needsCopy) && (id !== 'verify' || !opts.skipVerify));
  const step = <T>(id: AdoptStepId, fn: () => Promise<T>): Promise<T> => {
    ctx.progress(steps.indexOf(id), steps.length, { unit: 'step', message: ADOPT_STEPS[id] });
    return ctx.step(ADOPT_STEPS[id], fn);
  };

  let createdDest = false;
  let committed = false;
  const rollback = async (): Promise<void> => {
    const c = detachedContext(ctx);
    ctx.warn(`adopt did not finish: removing the DDEV project and the copy at ${t.root}`);
    try {
      await runtime.remove(adopted, c, { keepDatabase: false });
    } catch (err) {
      ctx.warn(`could not remove the DDEV project (${errText(err)}); run "ddev delete -O -y" in ${t.root}`);
    }
    // Only the folder this job created, and only inside the sites root.
    const root = path.resolve(t.root);
    if (!createdDest || !isPathInside(root, t.sitesRoot) || root === path.resolve(t.sitesRoot)) return;
    await rm(root, { recursive: true, force: true });
  };

  const tmp = await mkdtemp(path.join(opts.scratchRoot ?? tmpdir(), 'navette-adopt-'));
  try {
    const dump = path.join(tmp, 'local.sql');
    const extractOpts: ExtractLocalDbOptions = { ...opts, method: opts.dbSource ?? 'auto' };
    // `site` (not the copy): the database is read from Local's own folder and data dir.
    const extraction = await step('extract', async () => {
      const r = await extractLocalDb(site, dump, ctx, extractOpts);
      ctx.info(`database extracted via ${r.method}: ${r.detail} (${(r.bytes / 1024).toFixed(0)} KiB)`);
      for (const w of r.warnings) ctx.warn(w);
      return r;
    });

    if (scan) {
      const tree = scan;
      await step('copy', async () => {
        await mkdir(t.sitesRoot, { recursive: true });
        try {
          await mkdir(t.root); // not recursive: fails if it appeared meanwhile, so we never take over a folder
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new NavetteError('ADOPT_DEST_EXISTS', `${t.root} already exists`);
          throw err;
        }
        createdDest = true;
        ctx.info(
          `${method === 'clone' ? 'cloning (APFS, no extra space)' : 'copying'} ${tree.files} files (${fmtBytes(tree.bytes)}) from ${tree.source} to ${path.join(t.root, 'app')}`,
        );
        for (const p of tree.excluded) ctx.info(`not copied (run state): ${p}`);
        for (const p of tree.specials) ctx.info(`not copied (socket/FIFO): ${p}`);
        await copyAppTree(tree, path.join(t.root, 'app'), {
          method,
          ...(opts.exec ? { exec: opts.exec } : {}),
          signal: ctx.signal,
          onProgress: (done, total) => ctx.progress(done, total, { unit: 'file' }),
        });
      });
    }

    await step('configure', () => runtime.ensureProject(adopted, ctx));
    const url = await step('start', async () => {
      const status = await runtime.start(adopted, ctx);
      if (status.state !== 'running' || !status.url) {
        throw new NavetteError('ADOPT_START_FAILED', `DDEV project did not start (state: ${status.state})`);
      }
      return status.url;
    });
    const target = runtime.localTarget(adopted);

    await step('import', async () => {
      // On a reimport the tables in Local's dump are about to replace the same tables of the DDEV database
      // (other tables stay): not set up until the rewrite is done.
      await clearProjectAdopted(adopted.root);
      await target.dbImport(dump, ctx);
    });
    const replacements = localUrlReplacements(domain, url);
    await step('rewrite', async () => {
      ctx.info(`rewriting ${domain} to ${url}`);
      await target.searchReplace(replacements, ctx);
    });
    // The site now counts as set up (a verify failure below does not undo that).
    const adoptedAt = await markProjectAdopted(adopted.root);
    if (opts.registry) {
      await opts.registry.updateSite(site.id, {
        root: adopted.root,
        docroot: adopted.docroot,
        localUrl: url,
        importedFrom: { ...site.importedFrom!, localRoot: t.localRoot, adoptedAt },
      });
      ctx.info(`registry: ${site.slug} now lives in ${adopted.root} (${url})`);
    }
    committed = true;

    let code: number | undefined;
    if (!opts.skipVerify) {
      code = await step('verify', async () => {
        const deadline = Date.now() + (opts.verifyTimeoutMs ?? 120_000);
        for (;;) {
          ctx.throwIfCancelled();
          const last = await localHttpStatus(url + '/', ctx);
          if (last === 200) {
            ctx.info(`${url}/ answered 200`);
            return last;
          }
          if (Date.now() > deadline) throw new NavetteError('ADOPT_VERIFY_FAILED', `${url}/ answered ${last || 'no response'}, expected 200`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      });
    }
    const { file: _file, ...rest } = extraction;
    return { url, root: adopted.root, extraction: rest, replacements, ...(code !== undefined ? { httpStatus: code } : {}) };
  } catch (err) {
    if (!committed && createdDest) {
      try {
        await rollback();
      } catch (cleanupErr) {
        ctx.warn(`rollback incomplete: ${errText(cleanupErr)}; remove ${t.root} by hand`);
      }
    }
    throw err;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
