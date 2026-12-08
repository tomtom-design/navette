/*
 * Demo new site: plans with core's rules (slug / folder derivation, input checks, folder exists
 * with a suggested free name, slug taken, SFTP and missing install name refused) and a simulated
 * `site.create` job with core's step titles: blank (download, install) or clone (a full pull with
 * byte and table progress). Never touches the disk, DDEV, wordpress.org or a server. On success
 * the site is added to the registry like a real one (the demo's own data dir), so it can be
 * selected, started and synced like any demo site.
 *
 * Deterministic paths (screenshots, tests):
 *  - folders in DEMO_EXISTING_FOLDERS (and the folders of sites this demo created) "already exist"
 *    in the sites folder: blocker + suggested `<name>-2`;
 *  - cloning an SSH host whose name ends in `.invalid` fails while connecting (SSH_CONNECT_FAILED),
 *    after the folders were "created": the job rolls them back like core.
 */
import path from 'node:path';
import {
  DEFAULT_DB,
  DEFAULT_PHP,
  endpointLabel,
  EnvironmentSchema,
  FOLDER_NAME_RE,
  IdSchema,
  MAJOR_MINOR_RE,
  NavetteError,
  NEW_SITE_STEPS,
  newId,
  resolveSshEndpoint,
  runtimeChoicesFor,
  SiteSchema,
  slugify,
} from '@navette/core';
import type {
  Environment,
  EnvironmentInput,
  JobContext,
  NewSiteInput,
  NewSitePlan,
  NewSiteResult,
  NewSiteStepId,
  Runtime,
  RuntimeChoices,
  Site,
  SiteRegistry,
  SshIdentitySettings,
} from '@navette/core';
import { z } from 'zod';
import { ftpHostOf } from '../../../shared/ftp.js';
import { ADMIN_USER_RE, LOCALE_RE, NEW_SITE_STEP_ORDER, SLUG_RE } from '../../../shared/new-site.js';
import type { NewSiteBackend, NewSitePlanInput, NewSiteRunInput } from '../backends.js';
import { int, rng } from './fixtures.js';
import { DEMO_DDEV_VERSION } from './runtime-edit.js';
import type { DemoRuntime } from './runtime.js';
import { sleep } from './sleep.js';

/** Folders the demo pretends are already in the sites folder (the blocker + suggestion path). */
export const DEMO_EXISTING_FOLDERS: readonly string[] = ['sandbox', 'wordpress', 'test'];

/** The demo router's HTTPS port (DemoRuntime health). */
const ROUTER_HTTPS = 8443;

export interface DemoNewSiteOptions {
  runtime: DemoRuntime;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  /** Simulated SSH identity preflight (`navette` identity mode), as the demo sync does. */
  sshPreflight?: (env: Environment, settings: SshIdentitySettings | undefined) => Promise<void>;
}

type Code = 'SITE_CREATE_BAD_INPUT' | 'SITE_CREATE_DEST_EXISTS' | 'SITE_CREATE_SLUG_TAKEN';

interface Checked {
  slug: string;
  name: string;
  folderName: string;
  root: string;
  runtime: Runtime;
  problems: Array<{ code: Code; message: string }>;
  suggestedFolderName?: string;
}

const EnvironmentInputSchema = EnvironmentSchema.extend({ id: IdSchema.optional() });
const EmailSchema = z.email();

export class DemoNewSite implements NewSiteBackend {
  private readonly speed: number;
  /** Sites this demo created (by id), with their folder name: removed again by `reset()`. */
  private readonly created = new Map<string, { registry: SiteRegistry; folder: string }>();
  /** Folder names a running creation holds. */
  private readonly inProgress = new Set<string>();

  constructor(private readonly opts: DemoNewSiteOptions) {
    this.speed = opts.speed ?? 1;
  }

  choices(): Promise<RuntimeChoices> {
    return Promise.resolve(runtimeChoicesFor(DEMO_DDEV_VERSION, 'arm64'));
  }

  async plan(input: NewSiteInput, opts: NewSitePlanInput): Promise<NewSitePlan> {
    const c = await this.check(input, opts);
    const kind = input.source?.kind === 'environment' ? 'environment' : 'blank';
    return {
      siteId: newId('site'),
      slug: c.slug,
      name: c.name,
      root: c.root,
      docroot: path.join(c.root, 'app', 'public'),
      url: urlOf(c.slug),
      runtime: c.runtime,
      source: sourceSummary(input),
      steps: NEW_SITE_STEP_ORDER[kind].map((id) => ({ id, title: NEW_SITE_STEPS[id] })),
      warnings: [],
      blockers: c.problems.map((p) => p.message),
      ...(c.suggestedFolderName ? { suggestedFolderName: c.suggestedFolderName } : {}),
    };
  }

  async create(plan: NewSitePlan, input: NewSiteInput, ctx: JobContext, opts: NewSiteRunInput): Promise<NewSiteResult & { demo: true }> {
    const src = input.source;
    if (src.kind === 'blank') ctx.addSecret(src.admin.password);
    // Everything is checked again first, like core (nothing is "written" before).
    const c = await this.check(input, opts);
    if (c.slug !== plan.slug || c.root !== plan.root || plan.source.kind !== src.kind) {
      throw new NavetteError('SITE_CREATE_BAD_INPUT', 'the plan does not match this input: plan again');
    }
    const first = c.problems[0];
    if (first) throw new NavetteError(first.code, first.message);

    const env: Environment | undefined = src.kind === 'environment' ? { ...src.environment, id: src.environment.id ?? newId('env') } : undefined;
    let site: Site = SiteSchema.parse({
      id: plan.siteId,
      slug: c.slug,
      name: c.name,
      root: c.root,
      docroot: path.join(c.root, 'app', 'public'),
      localUrl: urlOf(c.slug),
      runtime: c.runtime,
      environments: [],
    });
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const steps = NEW_SITE_STEP_ORDER[src.kind];
    const step = <T>(id: NewSiteStepId, fn: () => Promise<T>): Promise<T> => {
      ctx.progress(steps.indexOf(id), steps.length, { unit: 'step', message: NEW_SITE_STEPS[id] });
      return ctx.step(NEW_SITE_STEPS[id], fn);
    };
    const r = rng(`${c.slug}:create`);
    let started = false;
    this.inProgress.add(c.folderName);

    try {
      await step('folders', async () => {
        await d(250);
        ctx.info(`created ${c.root} (app/public, app/sql)`);
      });

      let prefix = 'wp_';
      await step('configure', async () => {
        if (env) {
          ctx.info(`reading ${env.name} (${labelOf(env)}) to match its table prefix`);
          await this.opts.sshPreflight?.(env, opts.sshIdentity);
          ctx.log('info', `ssh -o BatchMode=yes ${labelOf(env)} (demo)`, { stream: 'system' });
          await d(450);
          if (env.host.type === 'ssh' && env.host.host.endsWith('.invalid')) {
            throw new NavetteError(
              'SSH_CONNECT_FAILED',
              `Cannot connect to ${labelOf(env)}: ssh: Could not resolve hostname ${env.host.host}: nodename nor servname provided, or not known`,
            );
          }
          prefix = r() < 0.7 ? 'wp_' : `wp${int(r, 1, 9)}_`;
          ctx.info(`${env.name}: WordPress 6.8.3 at ${env.url ?? `https://${hostOf(env)}`}, table prefix ${prefix}`);
        }
        await d(200);
        ctx.info(`wrote app/public/wp-config.php (database "db", table prefix ${prefix})`);
        for (const f of ['config.yaml', 'php/navette.ini', 'navette-prepend.php', 'navette.json']) {
          ctx.info(`wrote .ddev/${f}`);
          await d(90);
        }
      });

      const url = await step('start', async () => {
        const status = await this.opts.runtime.start(site, ctx);
        started = true;
        if (status.state !== 'running' || !status.url) throw new NavetteError('SITE_CREATE_FAILED', `the DDEV project did not start (state: ${status.state})`);
        return status.url;
      });
      site = { ...site, localUrl: url };

      if (src.kind === 'blank') {
        const locale = src.locale ?? 'en_US';
        const version = src.wpVersion && src.wpVersion !== 'latest' ? src.wpVersion : '6.9';
        await step('download', async () => {
          ctx.info(`downloading WordPress ${src.wpVersion ?? 'latest'} (${locale}) from wordpress.org`);
          ctx.log('info', `Downloading WordPress ${version} (${locale})...`, { stream: 'stdout' });
          await d(700);
          ctx.log('info', 'md5 hash verified: 2c5f7b4c0e8d31a7b9e1f4d6a8c2e0b3', { stream: 'stdout' });
          await d(200);
          ctx.log('info', 'Success: WordPress downloaded.', { stream: 'stdout' });
        });
        await step('install', async () => {
          await d(600);
          ctx.log('info', 'Success: WordPress installed successfully.', { stream: 'stdout' });
          ctx.info(`WordPress installed at ${url} (admin user: ${src.admin.user})`);
        });
      } else {
        await step('pull', () => this.pull(env!, url, prefix, ctx, d, r));
      }

      await step('verify', async () => {
        await d(350);
        ctx.info(`${url}/ answered 200`);
      });

      const added = await opts.registry.addSite({
        id: site.id,
        slug: site.slug,
        name: site.name,
        root: site.root,
        docroot: site.docroot,
        localUrl: url,
        runtime: site.runtime,
        environments: env ? [env] : [],
      });
      this.created.set(added.id, { registry: opts.registry, folder: c.folderName });
      ctx.info(`registry: ${added.slug} added (${added.root})`);
      ctx.info('Demo backend: nothing was created on disk or in DDEV');
      return { site: added, url, warnings: [], demo: true };
    } catch (err) {
      // Like core: a failed or cancelled creation removes the DDEV project and the folders it made.
      ctx.warn(`site creation did not finish: removing the DDEV project and ${c.root}`);
      if (started) this.opts.runtime.forget(site.id);
      throw err;
    } finally {
      this.inProgress.delete(c.folderName);
    }
  }

  /** Remove the sites this demo created from the registry (screenshot mode, before each theme pass). */
  async reset(): Promise<void> {
    const created = [...this.created.entries()];
    this.created.clear();
    for (const [id, { registry }] of created) {
      this.opts.runtime.forget(id);
      await registry.removeSite(id).catch(() => undefined);
    }
  }

  /** Placeholder install, then a full pull (files with delete, whole database), as core's clone does. */
  private async pull(env: Environment, url: string, prefix: string, ctx: JobContext, d: (ms: number) => Promise<void>, r: () => number): Promise<void> {
    ctx.log('info', 'Success: WordPress downloaded.', { stream: 'stdout' });
    await d(250);
    ctx.log('info', 'Success: WordPress installed successfully.', { stream: 'stdout' });
    ctx.info(`placeholder WordPress installed: the pull from ${env.name} replaces its files and database`);
    const files = int(r, 4_000, 26_000);
    const bytes = files * int(r, 60_000, 180_000);
    const tables = int(r, 18, 46);
    await ctx.step(`Connect to ${env.name}`, async () => {
      await d(300);
      ctx.info(`connected to ${labelOf(env)}: WordPress 6.8.3, PHP 8.2, table prefix ${prefix}`);
    });
    await ctx.step('Compare files (dry run)', async () => {
      await d(450);
      ctx.info(`${files.toLocaleString('en-US')} files to download (${(bytes / 1e9).toFixed(2)} GB), local placeholder files are replaced`);
    });
    await ctx.step('Back up destination', async () => {
      await d(300);
      ctx.info('local database snapshot: navette-pre-pull (placeholder site)');
    });
    await ctx.step('Transfer files', async () => {
      const ticks = 28;
      for (let i = 1; i <= ticks; i++) {
        await d(120);
        ctx.progress(Math.round((bytes * i) / ticks), bytes, { unit: 'bytes' });
      }
      ctx.log('info', `sent 1.84M bytes  received ${(bytes / 1e6).toFixed(1)}M bytes  total size ${(bytes / 1e6).toFixed(1)}M`, { stream: 'stdout' });
    });
    await ctx.step('Database', async () => {
      for (let i = 1; i <= tables; i++) {
        if (i % 3 === 0 || i === tables) await d(40);
        ctx.progress(i, tables, { unit: 'tables' });
      }
      ctx.info(`imported ${tables} tables; rewrote ${env.url ?? `https://${hostOf(env)}`} → ${url}`);
      ctx.log('info', `Success: Made ${int(r, 400, 6_000).toLocaleString('en-US')} replacements.`, { stream: 'stdout' });
    });
    await ctx.step('Verify', async () => {
      await d(250);
      ctx.info(`${url}/ answered 200`);
    });
  }

  private async check(input: NewSiteInput, opts: NewSitePlanInput): Promise<Checked> {
    const raw = (input ?? {}) as Partial<NewSiteInput>;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const slug = raw.slug || slugify(name);
    const folderName = raw.folderName || slug;
    const root = path.join(path.resolve(opts.sitesRoot), folderName);
    const rt = raw.runtime ?? {};
    const runtime: Runtime = { provider: 'ddev', php: rt.php ?? DEFAULT_PHP, database: rt.database ?? { ...DEFAULT_DB }, webserver: rt.webserver ?? 'nginx-fpm' };
    const problems: Checked['problems'] = inputProblems(raw).map((message) => ({ code: 'SITE_CREATE_BAD_INPUT' as const, message }));

    let suggestedFolderName: string | undefined;
    if (FOLDER_NAME_RE.test(folderName)) {
      const taken = await this.takenFolders(opts);
      if (taken.has(folderName)) {
        suggestedFolderName = freeName(folderName, taken);
        problems.push({ code: 'SITE_CREATE_DEST_EXISTS', message: `${root} already exists: use another folder name, e.g. ${suggestedFolderName}` });
      }
    }
    if (SLUG_RE.test(slug)) {
      const other = (await opts.registry.listSites()).find((s) => s.slug === slug);
      if (other) problems.push({ code: 'SITE_CREATE_SLUG_TAKEN', message: `a site with slug "${slug}" already exists in Navette (${other.root})` });
    }
    return { slug, name, folderName, root, runtime, problems, ...(suggestedFolderName ? { suggestedFolderName } : {}) };
  }

  /** Pretend folders, the folders of registered sites inside the sites folder, and creations in flight. */
  private async takenFolders(opts: NewSitePlanInput): Promise<Set<string>> {
    const root = path.resolve(opts.sitesRoot);
    const taken = new Set([...DEMO_EXISTING_FOLDERS, ...this.inProgress]);
    for (const s of await opts.registry.listSites()) if (path.dirname(path.resolve(s.root)) === root) taken.add(path.basename(s.root));
    return taken;
  }
}

function urlOf(slug: string): string {
  return `https://${slug}.ddev.site:${ROUTER_HTTPS}`;
}

function freeName(base: string, taken: Set<string>): string {
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

function labelOf(env: Partial<EnvironmentInput>): string {
  try {
    return endpointLabel(resolveSshEndpoint({ id: 'env', name: env.name ?? '', ...env } as Environment));
  } catch {
    const h = env.host as { type?: string; install?: string; host?: string } | undefined;
    return `${h?.type ?? 'unknown'} ${h?.install ?? h?.host ?? '(install unknown)'}`;
  }
}

function hostOf(env: Environment): string {
  return env.host.type === 'wpengine' ? `${env.host.install ?? 'install'}.wpenginepowered.com` : env.host.host;
}

function sourceSummary(input: Partial<NewSiteInput>): NewSitePlan['source'] {
  const src = input.source;
  if (src?.kind === 'environment') return { kind: 'environment', envName: src.environment?.name ?? '', label: labelOf(src.environment ?? {}) };
  return { kind: 'blank', locale: src?.locale || 'en_US', wpVersion: src?.wpVersion || 'latest' };
}

/** Core's input checks (same wording: `invalid input (<field>): <reason>`), then the environment rules. */
function inputProblems(input: Partial<NewSiteInput>): string[] {
  const out: string[] = [];
  const bad = (where: string, message: string) => out.push(`invalid input (${where}): ${message}`);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) bad('name', 'name is required');
  else if (name.length > 200) bad('name', 'name is too long (200 characters max)');
  if (input.slug !== undefined && !SLUG_RE.test(input.slug)) bad('slug', 'slug must be lowercase letters, digits and dashes (DNS label, 63 max)');
  if (input.folderName !== undefined && !FOLDER_NAME_RE.test(input.folderName)) bad('folderName', 'folder name must match [a-z0-9][a-z0-9_-]*');
  if (input.runtime?.php !== undefined && !MAJOR_MINOR_RE.test(input.runtime.php)) bad('runtime.php', 'php must be major.minor, e.g. 8.3');
  const src = input.source;
  if (src?.kind === 'blank') {
    if (src.locale !== undefined && !LOCALE_RE.test(src.locale)) bad('source.locale', 'locale must look like en_US or fr_FR');
    if (!ADMIN_USER_RE.test(src.admin?.user ?? '')) bad('source.admin.user', 'admin user: letters, digits, space and _ . - @ (60 max)');
    if (!EmailSchema.safeParse(src.admin?.email).success) bad('source.admin.email', 'admin email is not a valid email address');
    if (!src.admin?.password) bad('source.admin.password', 'admin password is required');
  } else if (src?.kind === 'environment') {
    const parsed = EnvironmentInputSchema.safeParse(src.environment);
    if (!parsed.success) {
      for (const i of parsed.error.issues) bad(['source', 'environment', ...i.path.map(String)].join('.'), i.message);
    } else {
      const e = parsed.data;
      if (e.host.type === 'sftp') out.push(`environment "${e.name}" is an SFTP host: cloning from SFTP is not supported yet`);
      else if (ftpHostOf(e.host)) out.push(`environment "${e.name}" is an FTP host: cloning from FTP is not supported yet`);
      else if (e.host.type === 'wpengine' && !e.host.install) out.push(`environment "${e.name}" has no WP Engine install name yet: set it before cloning`);
    }
  } else {
    bad('source', 'expected a blank or environment source');
  }
  return out;
}
