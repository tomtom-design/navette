/*
 * Demo "Set Up in Navette": in-memory setup states and a simulated adopt job (copy with file
 * progress, configure, start, import, rewrite, verify). Never touches the filesystem, DDEV or the
 * registry: the result of a setup lives in memory and is shown through `view()`.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { ADOPT_STEPS, DEFAULT_SITES_ROOT, expandHome, localUrlReplacements, NavetteError } from '@navette/core';
import type { AdoptCopyPlan, AdoptPlan, AdoptResult, AdoptStepId, JobContext, LocalDbMethod, Site, SiteSetupState } from '@navette/core';
import { folderNameProblem } from '../../../shared/adopt.js';
import type { AdoptDbSourceInfo } from '../../../shared/adopt.js';
import type { SetupBackend, SetupPlanInput, SetupRunInput } from '../backends.js';
import { int, rng } from './fixtures.js';
import type { DemoRuntime } from './runtime.js';
import { sleep } from './sleep.js';

/** Run order (core: AdoptStepId); titles are core's ADOPT_STEPS. */
const STEP_ORDER: readonly AdoptStepId[] = ['extract', 'copy', 'configure', 'start', 'import', 'rewrite', 'verify'];

export interface DemoSetupOptions {
  listSites: () => Promise<Site[]>;
  runtime: DemoRuntime;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  /** Fixed initial states by site id (tests). Default: a mix seeded from the site list. */
  initial?: Record<string, SiteSetupState>;
  /** States pinned by site id over the default mix (screenshot mode's synthetic sites). */
  pinned?: Record<string, DemoSetupPin>;
  now?: () => number;
  home?: string;
}

export interface DemoSetupPin {
  state: SiteSetupState;
  /** An earlier copy already holds the site's folder name in the sites folder (the sheet offers a suffix). */
  folderTaken?: boolean;
}

interface Adopted {
  root: string;
  docroot: string;
  localRoot: string;
  adoptedAt: string;
}

const DAY = 86_400_000;

export class DemoSetup implements SetupBackend {
  private readonly states = new Map<string, SiteSetupState>();
  private readonly adopted = new Map<string, Adopted>();
  /** Folder names that already exist in the (pretend) sites folder. */
  private readonly taken = new Set<string>();
  private seeded: Promise<void> | undefined;
  private readonly speed: number;
  private readonly now: () => number;
  private readonly home: string;

  constructor(private readonly opts: DemoSetupOptions) {
    this.speed = opts.speed ?? 1;
    this.now = opts.now ?? Date.now;
    this.home = opts.home ?? homedir();
  }

  async state(site: Site): Promise<SiteSetupState> {
    await this.seed();
    return this.states.get(site.id) ?? (isLocalImport(site) ? 'not-set-up' : 'set-up');
  }

  async view(site: Site): Promise<Site> {
    await this.seed();
    const a = this.adopted.get(site.id);
    if (!a) return site;
    const importedFrom = site.importedFrom ? { ...site.importedFrom, localRoot: a.localRoot, adoptedAt: a.adoptedAt } : undefined;
    return { ...site, root: a.root, docroot: a.docroot, ...(importedFrom ? { importedFrom } : {}) };
  }

  async plan(site: Site, input: SetupPlanInput): Promise<AdoptPlan> {
    const setup = await this.state(site);
    const localDomain = site.importedFrom?.localDomain;
    if (!localDomain) throw new NavetteError('ADOPT_NO_LOCAL_DOMAIN', `site ${site.slug} has no importedFrom.localDomain: cannot rewrite URLs`);
    const folderName = input.folderName ?? site.slug;
    const problem = folderNameProblem(folderName);
    if (problem) throw new NavetteError('ADOPT_BAD_FOLDER_NAME', `"${folderName}": ${problem}`);

    const r = rng(`${site.id}:adopt`);
    const adopted = this.adopted.get(site.id);
    const warnings: string[] = [];
    const blockers: string[] = [];
    let copy: AdoptCopyPlan | null = null;
    let approot: string;
    if (setup === 'set-up') {
      approot = adopted?.root ?? site.root;
      // T179: engine T178 item 9's wording for core's warning (`ddev import-db --no-drop`: other tables stay).
      warnings.push("already set up: adopting again (reimport) imports Local's database over the DDEV one (tables in Local replace the same tables, others stay)");
    } else {
      const destination = path.join(input.sitesRoot, folderName);
      const destinationExists = this.taken.has(folderName);
      const files = int(r, 6_000, 48_000);
      const bytes = files * int(r, 40_000, 260_000);
      const freeBytes = 412_700_000_000 + int(r, 0, 9_000_000_000);
      const repos = [`wp-content/themes/${site.slug}`, ...(r() < 0.5 ? [`wp-content/plugins/${site.slug}-blocks`] : [])];
      copy = {
        source: path.join(site.root, 'app'),
        destination,
        destinationExists,
        ...(destinationExists ? { suggestedFolderName: this.freeName(folderName) } : {}),
        bytes,
        files,
        method: 'clone',
        freeBytes,
        enoughSpace: true,
        excluded: ['.teams/.state/'],
        // Core's wording.
        notes: [
          `git repositories are duplicated; the copy's history will diverge from Local's: ${repos.map((p) => `app/public/${p}`).join(', ')}`,
          `.teams configs are duplicated (not their .teams/.state run state): app/public/wp-content/themes/${site.slug}/.teams`,
        ],
      };
      if (destinationExists) blockers.push(`${destination} already exists: use another folder name, e.g. ${this.freeName(folderName)}`);
      approot = destination;
      if (setup === 'foreign-ddev') {
        warnings.push(".ddev/ in Local's folder is not copied: the copy gets a Navette-generated DDEV config");
      }
    }

    const dbSources = demoDbSources(site, r);
    const dbSource = input.dbSource ?? 'auto';
    const usable = (m: LocalDbMethod) => dbSources.find((s) => s.method === m)?.available === true;
    const dbMethod: LocalDbMethod | null =
      dbSource === 'auto' ? (dbSources.find((s) => s.available)?.method ?? null) : usable(dbSource) ? dbSource : null;
    if (dbMethod === null) {
      blockers.push(
        dbSource === 'auto'
          ? 'no usable database source (Local is stopped, no data dir with a Local mysqld, no app/sql/local.sql)'
          : `database source "${dbSource}" is not usable: ${dbSources.find((s) => s.method === dbSource)?.detail ?? 'unknown'}`,
      );
    } else {
      const warning = dbSources.find((s) => s.method === dbMethod)?.warning;
      if (warning) warnings.push(warning);
    }

    const ddev = path.join(approot, '.ddev');
    const writes = [
      path.join(ddev, 'config.yaml'),
      path.join(ddev, 'php', 'navette.ini'),
      path.join(ddev, 'navette-prepend.php'),
      path.join(ddev, 'navette.json'),
    ];
    return {
      siteId: site.id,
      slug: site.slug,
      setup,
      copy,
      approot,
      docroot: path.join(approot, 'app', 'public'),
      writes,
      localUntouched: true,
      localDomain,
      targetUrl: site.localUrl,
      dbSource,
      dbMethod,
      dbSources,
      replacements: localUrlReplacements(localDomain, site.localUrl),
      steps: STEP_ORDER.filter((id) => id !== 'copy' || copy).map((id) => ({ id, title: ADOPT_STEPS[id] })),
      warnings,
      blockers,
    };
  }

  async adopt(site: Site, ctx: JobContext, input: SetupRunInput): Promise<AdoptResult & { demo: true }> {
    const setup = await this.state(site);
    if (setup === 'set-up' && !input.reimport) {
      throw new NavetteError('ADOPT_ALREADY_SET_UP', `${site.slug} is already set up: re-importing replaces its DDEV database (pass reimport to confirm)`);
    }
    const plan = await this.plan(site, input);
    if (plan.copy?.destinationExists) {
      throw new NavetteError('ADOPT_DEST_EXISTS', `${plan.copy.destination} already exists: Navette never overwrites a folder`);
    }
    const method = plan.dbMethod;
    if (method === null) throw new NavetteError('LOCAL_DB_NO_SOURCE', plan.blockers.join(' '));

    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const steps = plan.steps;
    const step = <T>(id: AdoptStepId, fn: () => Promise<T>): Promise<T> => {
      ctx.progress(steps.findIndex((s) => s.id === id), steps.length, { unit: 'step', message: ADOPT_STEPS[id] });
      return ctx.step(ADOPT_STEPS[id], fn);
    };
    const r = rng(`${site.id}:adopt-run`);
    const dumpBytes = int(r, 8_000_000, 90_000_000);
    const dumpMb = (dumpBytes / 1e6).toFixed(1);
    const root = plan.approot;
    const docroot = plan.docroot;
    const shown: Site = { ...site, root, docroot };
    let started = false;

    try {
      await step('extract', async () => {
        const via = { socket: 'Local’s running MySQL', datadir: 'a copy of Local’s data folder', dump: 'app/sql/local.sql' }[method];
        ctx.info(`database source: ${via}`);
        await d(300);
        if (method === 'datadir') {
          ctx.info(`copying ${int(r, 120, 480)} MB of MySQL files to a scratch folder (Local’s files are only read)`);
          await d(500);
          ctx.log('info', 'mysqld 8.0.35 starting on a private socket (--skip-networking)', { stream: 'stdout' });
          await d(400);
        }
        ctx.log('info', `mysqldump --single-transaction local > local.sql (${dumpMb} MB)`, { stream: 'stdout' });
        await d(400);
        ctx.info(`database extracted via ${method}: ${dumpMb} MB`);
      });

      if (plan.copy) {
        const c = plan.copy;
        await step('copy', async () => {
          ctx.info(`${c.method === 'clone' ? 'APFS clone' : 'copy'}: ${c.source} → ${path.join(c.destination, 'app')}`);
          ctx.info(`excluded: ${c.excluded.join(', ')}`);
          const ticks = 24;
          for (let i = 1; i <= ticks; i++) {
            await d(110);
            const done = Math.round((c.files * i) / ticks);
            ctx.progress(done, c.files, { unit: 'file', message: `${done.toLocaleString('en-US')} of ${c.files.toLocaleString('en-US')} files` });
          }
          ctx.info(`copied ${c.files.toLocaleString('en-US')} files (${(c.bytes / 1e9).toFixed(1)} GB) in ${(2.6 + r()).toFixed(1)} s`);
        });
      }

      await step('configure', async () => {
        for (const f of plan.writes) {
          ctx.info(`wrote ${path.relative(root, f)}`);
          await d(120);
        }
        ctx.info(`database name: local (from wp-config.php)`);
      });

      const url = await step('start', async () => {
        const status = await this.opts.runtime.start(shown, ctx);
        started = true;
        if (status.state !== 'running' || !status.url) throw new NavetteError('ADOPT_START_FAILED', `DDEV project did not start (state: ${status.state})`);
        return status.url;
      });

      await step('import', async () => {
        ctx.log('info', `Importing database (${dumpMb} MB)...`, { stream: 'stdout' });
        await d(700);
        ctx.log('info', 'Successfully imported database for ' + site.slug, { stream: 'stdout' });
        await d(200);
      });

      await step('rewrite', async () => {
        ctx.info(`rewriting ${plan.localDomain} to ${url}`);
        await d(500);
        ctx.log('info', `Success: Made ${int(r, 300, 4_200).toLocaleString('en-US')} replacements.`, { stream: 'stdout' });
        await d(200);
      });

      // Set up from here on (as with core: a verify failure does not undo it).
      const prev = this.adopted.get(site.id);
      this.adopted.set(site.id, { root, docroot, localRoot: prev?.localRoot ?? site.root, adoptedAt: new Date(this.now()).toISOString() });
      this.states.set(site.id, 'set-up');
      this.taken.add(path.basename(root));
      ctx.info(`site now runs from ${root}`);

      await step('verify', async () => {
        await d(400);
        ctx.info(`${url}/ answered 200`);
      });
      ctx.info('Demo backend: nothing was copied/changed');
      const extraction = { method, dbName: 'local', bytes: dumpBytes, detail: `demo ${method} extraction`, warnings: [] };
      return { url, root, extraction, replacements: localUrlReplacements(plan.localDomain, url), httpStatus: 200, demo: true as const };
    } catch (err) {
      // Like core: a failed or cancelled adopt before the rewrite removes what it created.
      if (this.states.get(site.id) !== 'set-up' && started) this.opts.runtime.forget(site.id);
      throw err;
    }
  }

  /** Forget simulated setups and start again from the initial states (screenshot mode, before each theme pass). */
  reset(): void {
    this.states.clear();
    this.adopted.clear();
    this.taken.clear();
    this.seeded = undefined;
  }

  private freeName(base: string): string {
    for (let i = 2; ; i++) if (!this.taken.has(`${base}-${i}`)) return `${base}-${i}`;
  }

  /**
   * Initial mix: pinned sites get their pinned state; sites that are not Local imports and the ones
   * already running are set up; among the other Local imports (slug order) every third is not set
   * up, one holds a foreign DDEV project, and the second not-set-up one finds its folder already taken.
   */
  private seed(): Promise<void> {
    this.seeded ??= (async () => {
      const sites = [...(await this.opts.listSites())].sort((a, b) => a.slug.localeCompare(b.slug));
      const sitesRoot = expandHome(DEFAULT_SITES_ROOT, this.home);
      const markAdopted = (site: Site, i: number) => {
        const root = path.join(sitesRoot, site.slug);
        const adoptedAt = new Date(this.now() - (3 + (i % 9)) * DAY).toISOString();
        this.adopted.set(site.id, { root, docroot: path.join(root, 'app', 'public'), localRoot: site.root, adoptedAt });
        this.taken.add(site.slug);
      };
      if (this.opts.initial) {
        for (const site of sites) {
          const s = this.opts.initial[site.id] ?? (isLocalImport(site) ? 'not-set-up' : 'set-up');
          this.states.set(site.id, s);
        }
        return;
      }
      // Not statusAll: NAVETTE_DEMO_HEALTH can make that one fail as `ddev list` does (T148).
      const statuses = await this.opts.runtime.simulatedStates();
      const notSetUp: Site[] = [];
      let i = 0;
      for (const [n, site] of sites.entries()) {
        const pin = this.opts.pinned?.[site.id];
        if (pin) {
          this.states.set(site.id, pin.state);
          if (pin.state === 'set-up' && isLocalImport(site)) markAdopted(site, n);
          if (pin.folderTaken) this.taken.add(site.slug);
          continue;
        }
        if (!isLocalImport(site)) {
          this.states.set(site.id, 'set-up');
          continue;
        }
        if (statuses.get(site.id)?.state === 'running') {
          this.states.set(site.id, 'set-up');
          markAdopted(site, i);
          continue;
        }
        const state: SiteSetupState = i % 3 === 0 ? 'not-set-up' : i === 4 ? 'foreign-ddev' : 'set-up';
        this.states.set(site.id, state);
        if (state === 'set-up') markAdopted(site, i);
        if (state === 'not-set-up') notSetUp.push(site);
        i++;
      }
      // An earlier copy of the second one is already in the sites folder (the sheet offers a suffix).
      if (notSetUp[1]) this.taken.add(notSetUp[1].slug);
    })();
    return this.seeded;
  }
}

function isLocalImport(site: Site): boolean {
  return !!site.importedFrom?.localDomain;
}

function demoDbSources(site: Site, r: () => number): AdoptDbSourceInfo[] {
  const localId = site.importedFrom?.localSiteId ?? site.slug;
  const dumpDays = int(r, 2, 40);
  const hasDump = r() < 0.8;
  return [
    // Local is quit while sites move over: its MySQL socket is never up in the demo.
    { method: 'socket', available: false, detail: `Local is not running this site (no mysqld.sock in Local/run/${localId}/mysql)` },
    { method: 'datadir', available: true, detail: 'Local’s MySQL 8.0.35 data folder, read with a throwaway server (Local stays stopped)' },
    hasDump
      ? {
          method: 'dump',
          available: true,
          detail: `app/sql/local.sql, ${dumpDays} days old`,
          warning: `app/sql/local.sql is ${dumpDays} days old: changes made in Local since then are not in it.`,
        }
      : { method: 'dump', available: false, detail: 'no app/sql/local.sql in Local’s folder' },
  ];
}
