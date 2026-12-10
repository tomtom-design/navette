/*
 * Demo runtime edits (PHP / database / local URL): plans with core's rules (choices of DDEV
 * v1.25.6 on Apple silicon, downgrade blockers, MySQL ↔ MariaDB warning, .local refused, admin
 * prompt outside ddev.site), and a simulated `site.runtime` job with core's step titles. Never
 * touches the disk, DDEV, /etc/hosts or the registry: a successful change lives in memory and is
 * shown through `view()`.
 *
 * Failure path (for the "Restore Previous Setup" flow): switching MySQL → MariaDB fails while the
 * database imports (a dropped connection), after the snapshot. Core now translates MySQL 8 /
 * MariaDB-only collations during the import (T86), so that is no longer a plausible failure here.
 */
import {
  checkLocalHostname,
  collationSwitchNote,
  compareVersions,
  DDEV_RUNTIME_TABLES,
  defaultLocalHostname,
  describeRuntimeChange,
  isDdevSiteHostname,
  localUrlChangeReplacements,
  NavetteError,
  revertSteps,
  RUNTIME_REVERT_STEPS,
  RUNTIME_STEPS,
  RuntimeSchema,
  runtimeChoicesFor,
} from '@navette/core';
import type {
  DatabaseChangeMethod,
  JobContext,
  RuntimeChange,
  RuntimeChangePlan,
  RuntimeChangeResult,
  RuntimeChoices,
  RuntimeEndpoint,
  RuntimeRevertStepId,
  RuntimeStepId,
  SearchReplacePair,
  Site,
  SiteSetupState,
} from '@navette/core';
import type { RuntimeEditBackend } from '../backends.js';
import { int, rng } from './fixtures.js';
import type { DemoRuntime } from './runtime.js';
import { sleep } from './sleep.js';

/** The DDEV the demo pretends to run (matches DemoRuntime.health). */
export const DEMO_DDEV_VERSION = 'v1.25.6';
const DEMO_ARCH = 'arm64';
const DDEV_LABEL = `DDEV ${DEMO_DDEV_VERSION}`;
const TABLE = DDEV_RUNTIME_TABLES['1.25']!;

export interface DemoRuntimeEditOptions {
  listSites: () => Promise<Site[]>;
  runtime: DemoRuntime;
  /** Setup state of a site (demo setup): only set-up sites may change. */
  setupState: (site: Site) => Promise<SiteSetupState>;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  now?: () => number;
}

const dbLabel = (type: string): string => (type === 'mysql' ? 'MySQL' : 'MariaDB');

const originOf = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
};

function endpointOf(site: Site): RuntimeEndpoint {
  return { php: site.runtime.php, webserver: site.runtime.webserver, database: { ...site.runtime.database }, localUrl: site.localUrl };
}

function siteWith(site: Site, e: RuntimeEndpoint): Site {
  const runtime = RuntimeSchema.parse({ provider: site.runtime.provider, php: e.php, webserver: e.webserver, database: { ...e.database } });
  return { ...site, runtime, localUrl: e.localUrl };
}

/** Core's step order per kind (runtime/ddev/edits.ts changeSteps). */
function changeSteps(kind: RuntimeChange['kind'], method: DatabaseChangeMethod | undefined, requiresAdmin: boolean): RuntimeStepId[] {
  switch (kind) {
    case 'php':
      return ['snapshot', 'configure', 'restart', 'verify'];
    case 'database':
      return method === 'migrate-database'
        ? ['snapshot', 'migrate', 'configure', 'verify']
        : ['snapshot', 'export', 'remove-volume', 'configure', 'start', 'import', 'verify'];
    case 'localUrl':
      return ['snapshot', ...(requiresAdmin ? (['hosts'] as const) : []), 'configure', 'restart', 'rewrite', 'verify'];
  }
}

export class DemoRuntimeEdit implements RuntimeEditBackend {
  /** Simulated result of successful changes, by site id. */
  private readonly overrides = new Map<string, Pick<Site, 'runtime' | 'localUrl'>>();
  /** Hostnames the demo "added" to /etc/hosts (asked once, like the real helper). */
  private readonly hostsEntries = new Set<string>();
  private readonly speed: number;
  private readonly now: () => number;

  constructor(private readonly opts: DemoRuntimeEditOptions) {
    this.speed = opts.speed ?? 1;
    this.now = opts.now ?? Date.now;
  }

  view(site: Site): Promise<Site> {
    const o = this.overrides.get(site.id);
    return Promise.resolve(o ? { ...site, runtime: o.runtime, localUrl: o.localUrl } : site);
  }

  choices(_site: Site): Promise<RuntimeChoices> {
    return Promise.resolve(runtimeChoicesFor(DEMO_DDEV_VERSION, DEMO_ARCH));
  }

  async plan(site: Site, change: RuntimeChange): Promise<RuntimeChangePlan> {
    const choices = runtimeChoicesFor(DEMO_DDEV_VERSION, DEMO_ARCH);
    const warnings: string[] = [];
    const blockers: string[] = [];
    const from = endpointOf(site);
    let to: RuntimeEndpoint = { ...from, database: { ...from.database } };
    let method: DatabaseChangeMethod | undefined;
    let requiresAdmin = false;
    let searchReplace: SearchReplacePair[] | undefined;

    const setup = await this.opts.setupState(site);
    if (setup !== 'set-up') blockers.push(`${site.slug} is not set up in DDEV yet (${setup}): set it up first`);

    switch (change.kind) {
      case 'php': {
        const webserver = change.webserver ?? from.webserver;
        to = { ...to, php: change.php, webserver };
        if (!choices.php.includes(change.php)) {
          blockers.push(`PHP ${change.php} is not available in ${DDEV_LABEL}: choose one of ${choices.php.join(', ')}`);
        } else if (!TABLE.phpPreinstalled.includes(change.php)) {
          warnings.push(`PHP ${change.php} is not preinstalled in DDEV's web image: the restart adds it (slower the first time, needs internet)`);
        }
        if (change.php === from.php && webserver === from.webserver) {
          blockers.push(`${site.slug} already runs PHP ${from.php} on ${from.webserver}: nothing to change`);
        } else if (webserver !== from.webserver) {
          warnings.push(
            `the web server changes from ${from.webserver} to ${webserver} (${webserver === 'apache-fpm' ? '.htaccess rules apply' : '.htaccess rules no longer apply'})`,
          );
        }
        break;
      }
      case 'database': {
        to = { ...to, database: { type: change.type, version: change.version } };
        const versions = choices.databases.find((d) => d.type === change.type)?.versions ?? [];
        const cur = from.database;
        if (!versions.includes(change.version)) {
          blockers.push(`${dbLabel(change.type)} ${change.version} is not available in ${DDEV_LABEL} on this Mac: choose one of ${versions.join(', ')}`);
        }
        if (change.type === cur.type && change.version === cur.version) {
          blockers.push(`${site.slug} already uses ${dbLabel(cur.type)} ${cur.version}: nothing to change`);
        } else if (change.type === cur.type && compareVersions(change.version, cur.version) < 0) {
          blockers.push(
            `downgrading ${dbLabel(cur.type)} ${cur.version} to ${change.version} is refused: a database written by a newer server may not load into an older one`,
          );
        } else if (change.type !== cur.type) {
          // Core's exact wording (util/sql-collations collationSwitchNote): the renderer turns
          // this into a neutral note instead of showing it as a warning (T90).
          const note = collationSwitchNote(cur, { type: change.type, version: change.version });
          warnings.push(
            `switching from ${dbLabel(cur.type)} to ${dbLabel(change.type)}${note ? `: ${note}` : ''} (the snapshot keeps the current data)`,
          );
        }
        // Local imports keep WordPress's own database name ("local"): DDEV's migrate-database only carries "db".
        const dbName = site.importedFrom ? 'local' : 'db';
        method = dbName === 'db' ? 'migrate-database' : 'export-import';
        warnings.push(
          method === 'migrate-database'
            ? "DDEV's migrate-database exports the database, recreates its volume and imports it (DDEV keeps a snapshot of its own too)"
            : `the "${dbName}" database is exported in full, its volume removed and recreated for ${dbLabel(change.type)} ${change.version}, then imported (DDEV's migrate-database only carries a database named "db")`,
        );
        break;
      }
      case 'localUrl': {
        const check = checkLocalHostname(change.hostname);
        if (!check.ok) {
          blockers.push(check.reason);
          break;
        }
        const hostname = check.hostname;
        const port = new URL(from.localUrl).port;
        const url = `https://${hostname}${port && port !== '443' ? `:${port}` : ''}`;
        to = { ...to, localUrl: url };
        if (originOf(url) === originOf(from.localUrl)) {
          blockers.push(`${site.slug} already uses ${url}: nothing to change`);
          break;
        }
        blockers.push(...(await this.collisions(site, hostname)));
        searchReplace = localUrlChangeReplacements(from.localUrl, url);
        if (!isDdevSiteHostname(hostname)) {
          const present = this.hostsEntries.has(hostname);
          requiresAdmin = !present;
          warnings.push(
            present
              ? `${hostname} is already in /etc/hosts: no administrator password needed`
              : `${hostname} is not under ddev.site: Navette adds it to /etc/hosts, which asks for your macOS administrator password`,
          );
        }
        const oldHost = new URL(from.localUrl).hostname;
        if (!isDdevSiteHostname(oldHost)) warnings.push(`the previous hostname ${oldHost} stays in /etc/hosts (harmless)`);
        warnings.push('post GUIDs keep the old URL (WordPress convention); every other occurrence is rewritten');
        break;
      }
    }

    return {
      siteId: site.id,
      site,
      change,
      from,
      to,
      ...(method ? { method } : {}),
      requiresAdmin,
      ...(searchReplace ? { searchReplace } : {}),
      steps: changeSteps(change.kind, method, requiresAdmin).map((id) => ({ id, title: RUNTIME_STEPS[id] })),
      warnings,
      blockers,
    };
  }

  async apply(plan: RuntimeChangePlan, ctx: JobContext): Promise<RuntimeChangeResult & { demo: true }> {
    // Like core: the plan is recomputed (one that crossed IPC is never trusted).
    const fresh = await this.plan(plan.site, plan.change);
    if (fresh.blockers.length) {
      throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `runtime change refused: ${fresh.blockers.join('; ')}`, { details: { blockers: fresh.blockers } });
    }
    const site = fresh.site;
    const change = fresh.change;
    const next = siteWith(site, fresh.to);
    const runtime = this.opts.runtime;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const ids = fresh.steps.map((s) => s.id);
    const step = <T>(id: RuntimeStepId, fn: () => Promise<T>): Promise<T> => {
      ctx.progress(ids.indexOf(id), ids.length, { unit: 'step', message: RUNTIME_STEPS[id] });
      return ctx.step(RUNTIME_STEPS[id], fn);
    };
    const r = rng(`${site.id}:runtime:${describeRuntimeChange(fresh)}`);
    const dumpMb = (int(r, 8_000_000, 90_000_000) / 1e6).toFixed(1);
    const stamp = new Date(this.now()).toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const snapshot = `navette-${change.kind === 'localUrl' ? 'url' : change.kind}-${stamp}-${int(r, 0x1000, 0xffff).toString(16)}`;

    try {
      await step('snapshot', async () => {
        const st = await runtime.status(site);
        if (st.state !== 'running') {
          ctx.info(`${site.slug} is ${st.state}: starting it to take the snapshot`);
          await runtime.start(site, ctx);
        }
        ctx.log('info', `Creating database snapshot ${snapshot}`, { stream: 'stdout' });
        await d(600);
        ctx.log('info', `Created database snapshot ${snapshot}`, { stream: 'stdout' });
        ctx.info(`snapshot "${snapshot}" saved in .ddev/db_snapshots (revert restores it)`);
      });
    } catch (err) {
      throw new NavetteError('RUNTIME_CHANGE_FAILED', `could not snapshot the database, nothing was changed: ${errText(err)}`, { cause: err });
    }

    try {
      switch (change.kind) {
        case 'php':
          await step('configure', () => this.writeConfig(next, ctx, d));
          await step('restart', () => runtime.restart(next, ctx));
          break;
        case 'database': {
          const failsImport = site.runtime.database.type === 'mysql' && change.type === 'mariadb';
          if (fresh.method === 'migrate-database') {
            await step('migrate', async () => {
              ctx.log('info', `Exporting database db (${dumpMb} MB)...`, { stream: 'stdout' });
              await d(700);
              ctx.log('info', `Deleting project with snapshot, then starting it with ${change.type}:${change.version}`, { stream: 'stdout' });
              // The site runs (snapshot step): a start would leave it as is since T79, a restart applies the new database.
              await runtime.restart(next, ctx);
              ctx.log('info', `Importing database (${dumpMb} MB)...`, { stream: 'stdout' });
              await d(700);
              if (failsImport) throw importFailureError();
              ctx.log('info', `Database migrated to ${change.type}:${change.version}`, { stream: 'stdout' });
            });
            await step('configure', () => this.writeConfig(next, ctx, d));
          } else {
            await step('export', async () => {
              ctx.log('info', `Exporting database local (${dumpMb} MB)...`, { stream: 'stdout' });
              await d(800);
              ctx.info(`database exported to .ddev/navette-tmp/${snapshot}.sql.gz`);
            });
            await step('remove-volume', async () => {
              await runtime.stop(site, ctx);
              ctx.log('info', `Volume ${site.slug}-${site.runtime.database.type} removed`, { stream: 'stdout' });
              await d(300);
            });
            await step('configure', () => this.writeConfig(next, ctx, d));
            await step('start', () => runtime.start(next, ctx));
            await step('import', async () => {
              ctx.log('info', `Importing database (${dumpMb} MB)...`, { stream: 'stdout' });
              await d(900);
              if (failsImport) throw importFailureError();
              ctx.log('info', `Successfully imported database for ${site.slug}`, { stream: 'stdout' });
            });
          }
          break;
        }
        case 'localUrl': {
          const hostname = new URL(next.localUrl).hostname;
          if (fresh.requiresAdmin) {
            await step('hosts', async () => {
              ctx.info(`asking for an administrator password to add ${hostname} -> 127.0.0.1 to /etc/hosts`);
              await d(1200);
              ctx.info('Demo backend: no macOS dialog was shown and /etc/hosts was not changed');
              this.hostsEntries.add(hostname);
              ctx.info(`added ${hostname} -> 127.0.0.1 to /etc/hosts`);
            });
          }
          await step('configure', () => this.writeConfig(next, ctx, d));
          await step('restart', () => runtime.restart(next, ctx));
          await step('rewrite', async () => {
            ctx.info(`rewriting ${originOf(fresh.from.localUrl)} to ${originOf(next.localUrl)}`);
            await d(600);
            ctx.log('info', `Success: Made ${int(r, 300, 4_200).toLocaleString('en-US')} replacements.`, { stream: 'stdout' });
          });
          break;
        }
      }
      await step('verify', async () => {
        await d(400);
        const db = next.runtime.database;
        ctx.info(`DDEV reports running: PHP ${next.runtime.php}, ${dbLabel(db.type)} ${db.version}, ${originOf(next.localUrl)}`);
        ctx.info(`${originOf(next.localUrl)}/ answered 200`);
      });
    } catch (err) {
      throw new NavetteError(
        'RUNTIME_CHANGE_FAILED',
        `${describeRuntimeChange(fresh)} failed: ${errText(err)}. The database snapshot "${snapshot}" was taken first: revert to restore it.`,
        { cause: err, details: { snapshot } },
      );
    }

    this.overrides.set(site.id, { runtime: next.runtime, localUrl: next.localUrl });
    ctx.info(`registry: ${site.slug} updated (${describeRuntimeChange(fresh)})`);
    ctx.info('Demo backend: nothing was changed on disk, in DDEV or in the registry');
    return { site: next, snapshot, url: originOf(next.localUrl), demo: true };
  }

  async revert(plan: RuntimeChangePlan, snapshot: string, ctx: JobContext): Promise<{ site: Site; demo: true }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(snapshot)) throw new NavetteError('RUNTIME_CHANGE_BLOCKED', `invalid snapshot name "${snapshot}"`);
    const original = siteWith(plan.site, plan.from);
    const runtime = this.opts.runtime;
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const steps = revertSteps(plan);
    const ids = steps.map((s) => s.id);
    const step = <T>(id: RuntimeRevertStepId, fn: () => Promise<T>): Promise<T> => {
      ctx.progress(ids.indexOf(id), ids.length, { unit: 'step', message: RUNTIME_REVERT_STEPS[id] });
      return ctx.step(RUNTIME_REVERT_STEPS[id], fn);
    };
    try {
      if (plan.change.kind === 'database') {
        await step('remove-volume', async () => {
          await runtime.stop(original, ctx);
          ctx.log('info', `Volume ${original.slug}-${plan.to.database.type} removed`, { stream: 'stdout' });
          await d(300);
        });
        await step('configure', () => this.writeConfig(original, ctx, d));
        await step('start', () => runtime.start(original, ctx));
      } else {
        await step('configure', () => this.writeConfig(original, ctx, d));
        await step('restart', () => runtime.restart(original, ctx));
      }
      await step('restore', async () => {
        ctx.log('info', `Restoring database snapshot ${snapshot}`, { stream: 'stdout' });
        await d(800);
        ctx.log('info', `Database snapshot ${snapshot} was restored`, { stream: 'stdout' });
      });
    } catch (err) {
      throw new NavetteError('RUNTIME_CHANGE_FAILED', `reverting ${describeRuntimeChange(plan)} failed: ${errText(err)}`, { cause: err, details: { snapshot } });
    }
    this.overrides.set(original.id, { runtime: original.runtime, localUrl: original.localUrl });
    ctx.info(`registry: ${original.slug} back to its previous setup`);
    ctx.info('Demo backend: nothing was changed on disk, in DDEV or in the registry');
    return { site: original, demo: true };
  }

  private async writeConfig(site: Site, ctx: JobContext, d: (ms: number) => Promise<void>): Promise<void> {
    const host = new URL(site.localUrl).hostname;
    const extra =
      host === defaultLocalHostname(site.slug)
        ? ''
        : isDdevSiteHostname(host)
          ? `, additional_hostnames: [${host.slice(0, -'.ddev.site'.length)}]`
          : `, additional_fqdns: [${host}]`;
    ctx.info(
      `wrote .ddev/config.yaml (php_version: "${site.runtime.php}", webserver_type: ${site.runtime.webserver}, database: ${site.runtime.database.type}:${site.runtime.database.version}${extra})`,
    );
    await d(250);
  }

  /** Another site already answers on this hostname. */
  private async collisions(site: Site, hostname: string): Promise<string[]> {
    const out: string[] = [];
    for (const raw of await this.opts.listSites()) {
      if (raw.id === site.id) continue;
      const other = await this.view(raw);
      if (defaultLocalHostname(other.slug) === hostname || new URL(other.localUrl).hostname === hostname) {
        out.push(`${hostname} is the address of the DDEV project "${other.slug}" (${other.root})`);
      }
    }
    return out;
  }
}

function importFailureError(): Error {
  return new Error('ERROR 2013 (HY000): Lost connection to server during query');
}

const errText = (err: unknown): string => (err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err));
