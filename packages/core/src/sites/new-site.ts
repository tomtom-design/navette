/*
 * New site (contract: .teams/shared/CONTRACTS.md#new-site): a site created from scratch in
 * `<sitesRoot>/<folderName>/` (Local layout `app/public` + `app/sql`) running in DDEV, either
 *
 *   blank        wp core download (en_US, latest or a given version) + wp core install (admin user /
 *                email / password) + wp language core install <locale> --activate when locale != en_US
 *                (never a download with --locale: WordPress.org's localized package lags its en_US
 *                one, T83), or
 *   environment  the same blank skeleton (placeholder install) + a FULL pull of the environment
 *                (files + database) through the sync engine, with a pull's safety (plan, local snapshot).
 *
 * `planNewSite` is read-only. `createSite` is the `site.create` job body: the site is added to the
 * registry only once everything succeeded; a failure or cancel removes the DDEV project and the
 * folders this job created, and nothing else. Verify (home page answers 2xx/3xx) is fatal for a blank
 * site only: a clone whose pull completed is registered and kept, with a warning in the result. A
 * blank site whose locale has no language pack yet is also only a warning (`result.warnings`): the
 * site is kept, installed in English, with its WPLANG set so a later update installs the real pack.
 *
 * The admin password is a job secret: it never appears in argv (it reaches `wp core install
 * --prompt=admin_password` on stdin), in the plan, in the result or in logs.
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import { localHttpStatus, suggestFolderName } from '../importers/local/adopt.js';
import { DEFAULT_SITES_ROOT, FOLDER_NAME_RE, nearestExisting } from '../importers/local/copy.js';
import { defaultLocalDataDir } from '../importers/local/paths.js';
import { slugify } from '../importers/local/plan.js';
import { DEFAULT_DB, DEFAULT_PHP } from '../importers/local/runtime-map.js';
import type { JobContext } from '../jobs/index.js';
import type { EnvironmentInput, SiteRegistry } from '../registry/registry.js';
import { parseList } from '../runtime/ddev/parse.js';
import type { DdevRuntime } from '../runtime/ddev/runtime.js';
import type { LocalTarget } from '../runtime/types.js';
import { SyncSession, uncancellable } from '../sync/engine.js';
import { withSiteLock } from '../sync/history.js';
import type { SiteLock } from '../sync/history.js';
import type { SyncPlan, SyncResult } from '../sync/types.js';
import { createTransport } from '../transports/index.js';
import type { TransportOptions } from '../transports/index.js';
import { endpointLabel, resolveSshEndpoint } from '../transports/ssh/connection.js';
import type { RemoteSiteInfo, Transport } from '../transports/types.js';
import { IdSchema, MAJOR_MINOR_RE, SLUG_RE } from '../types/common.js';
import { EnvironmentSchema, environmentNeedsInstall, refineEnvironmentEdit, SiteSchema } from '../types/site.js';
import type { Environment, Runtime, Site } from '../types/site.js';
import { ExecError } from '../util/exec.js';
import { newId } from '../util/ids.js';
import { expandHome, isPathInside } from '../util/paths.js';

// ---------------------------------------------------------------------------
// Contract shapes
// ---------------------------------------------------------------------------

export type NewSiteSource =
  | {
      kind: 'blank';
      /** Default `en_US`. */
      locale?: string;
      /** Default `latest`. */
      wpVersion?: string;
      /** The password is typed by the user: a job secret, never logged or returned. */
      admin: { user: string; email: string; password: string };
    }
  | {
      kind: 'environment';
      /** Same shape as the registry's addEnvironment input; attached to the new site. */
      environment: EnvironmentInput;
    };

export interface NewSiteInput {
  name: string;
  /** Default: from the name. */
  slug?: string;
  /** Default: the slug. `[a-z0-9][a-z0-9_-]*` */
  folderName?: string;
  /** Defaults: Navette's (PHP 8.2, MySQL 8.0, nginx-fpm). */
  runtime?: Partial<{ php: string; webserver: 'nginx-fpm' | 'apache-fpm'; database: { type: 'mysql' | 'mariadb'; version: string } }>;
  source: NewSiteSource;
}

export type NewSiteStepId = 'folders' | 'configure' | 'start' | 'download' | 'install' | 'pull' | 'verify';

/** Stable step titles: the `site.create` job's `step-start.title` is exactly one of these (details go to log lines). */
export const NEW_SITE_STEPS: Record<NewSiteStepId, string> = {
  folders: 'Create the site folders',
  configure: 'Configure the DDEV project',
  start: 'Start the DDEV project',
  download: 'Download WordPress',
  install: 'Install WordPress',
  pull: 'Pull files and database from the environment',
  verify: 'Verify the home page',
};

const BLANK_STEPS: readonly NewSiteStepId[] = ['folders', 'configure', 'start', 'download', 'install', 'verify'];
const ENVIRONMENT_STEPS: readonly NewSiteStepId[] = ['folders', 'configure', 'start', 'pull', 'verify'];

export interface NewSitePlan {
  /** Id the site gets in the registry (and the job's exclusive key). */
  siteId: string;
  slug: string;
  name: string;
  /** `<sitesRoot>/<folderName>`. */
  root: string;
  /** `<root>/app/public`. */
  docroot: string;
  /** Expected DDEV URL (`https://<slug>.ddev.site[:router https port]`). */
  url: string;
  runtime: Runtime;
  source: { kind: 'blank'; locale: string; wpVersion: string } | { kind: 'environment'; envName: string; label: string };
  /** In run order. */
  steps: { id: NewSiteStepId; title: string }[];
  warnings: string[];
  /** Why createSite would refuse now: folder exists, slug taken (registry or DDEV), invalid input, environment needs an install name. */
  blockers: string[];
  /** First free `<folderName>-2`, `-3`… when the folder exists. */
  suggestedFolderName?: string;
}

export interface NewSitePlanOptions {
  runtime: DdevRuntime;
  registry: SiteRegistry;
  /** Parent folder of the site (default `DEFAULT_SITES_ROOT`; `~` is expanded). */
  sitesRoot?: string;
}

export interface CreateSiteOptions extends NewSitePlanOptions {
  /** Data dir for the site lock and the clone's pull (backups, sync history). Default: the registry's. */
  dataDir?: string;
  /** Transport options for the clone's pull (ssh identity, control dir…). */
  transportOptions?: TransportOptions;
  /** Use this transport for the clone (tests); it is not closed. */
  transport?: Transport;
  /** Local target of the new site (tests). Default: `runtime.localTarget(site)`. */
  localTarget?: (site: Site) => LocalTarget;
  /** HTTP status of a URL (tests). Default: curl pinned to 127.0.0.1 (verify), fetch (the pull's own check). */
  httpStatus?: (url: string) => Promise<number>;
  /** How long the home page may take to answer 2xx/3xx (default 120 s). */
  verifyTimeoutMs?: number;
}

export interface NewSiteResult {
  /** The registry entry (with its environment for a clone). */
  site: Site;
  url: string;
  /** Non-fatal problems (e.g. a clone whose home page did not answer 2xx/3xx): the site was kept. */
  warnings: string[];
}

export type NewSiteErrorCode = 'SITE_CREATE_BAD_INPUT' | 'SITE_CREATE_DEST_EXISTS' | 'SITE_CREATE_SLUG_TAKEN' | 'SITE_CREATE_FAILED';

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;
/** WordPress locales: `en_US`, `fr_FR`, `de_DE_formal`, `pt_PT_ao90`, `fi`. */
const LOCALE_RE = /^[a-z]{2,3}(?:_[A-Z]{2})?(?:_[a-z0-9]+)?$/;
/** `latest`, `nightly`, `6.7`, `6.7.1`, `6.8-RC1`. */
const WP_VERSION_RE = /^(?:latest|nightly|\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)$/;
/** WordPress logins (sanitize_user, strict): letters, digits, space, `_ . - @`; no leading/trailing space. */
const ADMIN_USER_RE = /^[A-Za-z0-9_.@-](?:[A-Za-z0-9_.@ -]{0,58}[A-Za-z0-9_.@-])?$/;
/** `$table_prefix` values written into wp-config.php. */
const TABLE_PREFIX_RE = /^[A-Za-z0-9_]{1,32}$/;

/** The environment to clone from, as typed in: checked as an edit (refineEnvironmentEdit), as SiteRegistry will. */
const EnvironmentInputSchema = EnvironmentSchema.extend({ id: IdSchema.optional() }).superRefine(refineEnvironmentEdit);

const NewSiteInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'name is required')
    .max(200, 'name is too long (200 characters max)')
    .refine((s) => !CONTROL_RE.test(s), 'name must be a single line'),
  slug: z.string().regex(SLUG_RE, 'slug must be lowercase letters, digits and dashes (DNS label, 63 max)').optional(),
  folderName: z.string().regex(FOLDER_NAME_RE, 'folder name must match [a-z0-9][a-z0-9_-]*').optional(),
  runtime: z
    .object({
      php: z.string().regex(MAJOR_MINOR_RE, 'php must be major.minor, e.g. 8.3').optional(),
      webserver: z.enum(['nginx-fpm', 'apache-fpm']).optional(),
      database: z
        .object({
          type: z.enum(['mysql', 'mariadb']),
          version: z.string().regex(MAJOR_MINOR_RE, 'database version must be major.minor, e.g. 8.0'),
        })
        .optional(),
    })
    .optional(),
  source: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('blank'),
      locale: z.string().regex(LOCALE_RE, 'locale must look like en_US or fr_FR').optional(),
      wpVersion: z.string().regex(WP_VERSION_RE, 'WordPress version must be latest or like 6.7 / 6.7.1').optional(),
      admin: z.object({
        user: z.string().regex(ADMIN_USER_RE, 'admin user: letters, digits, space and _ . - @ (60 max)'),
        email: z.email('admin email is not a valid email address'),
        // Never echo the value: these messages are shown and logged.
        password: z
          .string()
          .min(1, 'admin password is required')
          .max(1000, 'admin password is too long')
          .refine((s) => !CONTROL_RE.test(s), 'admin password must not contain control characters (newlines, tabs)'),
      }),
    }),
    z.object({ kind: z.literal('environment'), environment: EnvironmentInputSchema }),
  ]),
});

type ParsedInput = z.infer<typeof NewSiteInputSchema>;

function inputIssues(err: z.ZodError): string[] {
  return err.issues.map((i) => {
    const where = i.path.map(String).join('.');
    return `invalid input${where ? ` (${where})` : ''}: ${i.message}`;
  });
}

function parseInput(input: NewSiteInput): ParsedInput {
  const res = NewSiteInputSchema.safeParse(input);
  if (!res.success) throw new NavetteError('SITE_CREATE_BAD_INPUT', inputIssues(res.error).join('; '));
  return res.data;
}

// ---------------------------------------------------------------------------
// Derived values + checks shared by plan and create
// ---------------------------------------------------------------------------

interface Resolved {
  name: string;
  slug: string;
  folderName: string;
  sitesRoot: string;
  root: string;
  docroot: string;
  runtime: Runtime;
  url: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Best effort even for invalid input (the plan still shows what it can); validation is separate. */
async function resolveInput(input: Partial<NewSiteInput>, opts: NewSitePlanOptions): Promise<Resolved> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const slug = str(input.slug) ?? slugify(name);
  const folderName = str(input.folderName) ?? slug;
  const sitesRoot = path.resolve(expandHome(opts.sitesRoot ?? DEFAULT_SITES_ROOT));
  const root = path.join(sitesRoot, folderName);
  const rt = input.runtime ?? {};
  const runtime: Runtime = {
    provider: 'ddev',
    php: rt.php ?? DEFAULT_PHP,
    database: rt.database ?? { ...DEFAULT_DB },
    webserver: rt.webserver ?? 'nginx-fpm',
  };
  const url = await opts.runtime.expectedUrl({ slug } as Site);
  return { name, slug, folderName, sitesRoot, root, docroot: path.join(root, 'app', 'public'), runtime, url };
}

interface Problem {
  code: Exclude<NewSiteErrorCode, 'SITE_CREATE_FAILED'>;
  message: string;
  details?: Record<string, unknown>;
}

const exists = (p: string): Promise<boolean> => lstat(p).then(
  () => true,
  () => false,
);

/** `p` with its existing part resolved through symlinks. */
async function realish(p: string): Promise<string> {
  const anchor = await nearestExisting(p);
  const real = await realpath(anchor).catch(() => anchor);
  return path.join(real, path.relative(anchor, path.resolve(p)));
}

/** Folder taken (with a suggestion), or overlapping another site's folder / Local's data dir. */
async function destinationProblems(r: Resolved, sites: Site[]): Promise<{ problems: Problem[]; suggestedFolderName?: string }> {
  const problems: Problem[] = [];
  if (!FOLDER_NAME_RE.test(r.folderName)) return { problems };
  let suggestedFolderName: string | undefined;
  const taken = await exists(r.root);
  if (taken) {
    suggestedFolderName = await suggestFolderName(r.sitesRoot, r.folderName);
    problems.push({
      code: 'SITE_CREATE_DEST_EXISTS',
      message: `${r.root} already exists${suggestedFolderName ? `: use another folder name, e.g. ${suggestedFolderName}` : ''}`,
      details: { destination: r.root, ...(suggestedFolderName ? { suggestedFolderName } : {}) },
    });
  }
  const dest = await realish(r.root);
  const localDir = await realish(defaultLocalDataDir());
  if (isPathInside(dest, localDir)) {
    problems.push({ code: 'SITE_CREATE_BAD_INPUT', message: `destination ${r.root} is inside Local's data dir ${localDir}` });
  }
  for (const s of sites) {
    for (const other of [s.root, s.importedFrom?.localRoot]) {
      if (!other) continue;
      const o = await realish(other);
      // (the very same folder, when it exists, is already reported above)
      if ((isPathInside(dest, o) || isPathInside(o, dest)) && !(taken && dest === o)) {
        problems.push({ code: 'SITE_CREATE_BAD_INPUT', message: `destination ${r.root} overlaps the folder of site "${s.slug}" (${other})` });
      }
    }
  }
  return { problems, ...(suggestedFolderName ? { suggestedFolderName } : {}) };
}

/** Slug taken in the registry or by another DDEV project. `ddevChecked` false when DDEV could not be asked. */
async function nameProblems(r: Resolved, sites: Site[], runtime: DdevRuntime): Promise<{ problems: Problem[]; ddevChecked: boolean }> {
  const problems: Problem[] = [];
  if (!SLUG_RE.test(r.slug)) return { problems, ddevChecked: true };
  const taken = sites.find((s) => s.slug === r.slug);
  if (taken) {
    problems.push({ code: 'SITE_CREATE_SLUG_TAKEN', message: `a site with slug "${r.slug}" already exists in Navette (${taken.root})` });
  }
  let projects;
  try {
    const res = await runtime.cli.ddev(['list', '-j'], { cwd: homedir(), timeoutMs: 60_000, logCommand: false });
    projects = parseList(res.stdout);
  } catch {
    return { problems, ddevChecked: false };
  }
  const project = projects.find((p) => p.name === r.slug);
  if (project) {
    problems.push({
      code: 'SITE_CREATE_SLUG_TAKEN',
      message: `a DDEV project named "${r.slug}" already exists at ${project.approot}: choose another slug`,
    });
  }
  return { problems, ddevChecked: true };
}

function environmentProblems(env: ParsedInput['source']): Problem[] {
  if (env.kind !== 'environment') return [];
  const e = env.environment as Environment;
  if (e.host.type === 'sftp') {
    return [{ code: 'SITE_CREATE_BAD_INPUT', message: `environment "${e.name}" is an SFTP host: cloning from SFTP is not supported yet` }];
  }
  if (e.host.type === 'ftp') {
    return [{ code: 'SITE_CREATE_BAD_INPUT', message: `environment "${e.name}" is an FTP host: cloning from FTP is not supported yet` }];
  }
  if (environmentNeedsInstall(e)) {
    return [{ code: 'SITE_CREATE_BAD_INPUT', message: `environment "${e.name}" has no WP Engine install name yet: set it before cloning` }];
  }
  return [];
}

function environmentLabel(env: Partial<EnvironmentInput> | undefined): string {
  if (!env?.host) return '';
  try {
    return endpointLabel(resolveSshEndpoint({ id: 'env', name: env.name ?? '', ...env } as Environment));
  } catch {
    const h = env.host as { type?: string; install?: string; host?: string };
    return `${h.type ?? 'unknown'} ${h.install ?? h.host ?? '(install unknown)'}`;
  }
}

function sourceSummary(input: Partial<NewSiteInput>): NewSitePlan['source'] {
  const src = input.source as Partial<NewSiteSource> | undefined;
  if (src?.kind === 'environment') {
    const env = (src as { environment?: Partial<EnvironmentInput> }).environment;
    return { kind: 'environment', envName: typeof env?.name === 'string' ? env.name : '', label: environmentLabel(env) };
  }
  const blank = src as { locale?: unknown; wpVersion?: unknown } | undefined;
  return { kind: 'blank', locale: str(blank?.locale) ?? 'en_US', wpVersion: str(blank?.wpVersion) ?? 'latest' };
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/**
 * Read-only preview of `createSite`: where the site goes, its URL and runtime, the steps, and what
 * would block it (folder exists + a suggested free name, slug taken in the registry or by a DDEV
 * project, invalid input, an environment without an install name). Writes nothing, starts nothing,
 * never connects to the environment. Never contains the admin password.
 */
export async function planNewSite(input: NewSiteInput, opts: NewSitePlanOptions): Promise<NewSitePlan> {
  const raw = (input ?? {}) as Partial<NewSiteInput>;
  const r = await resolveInput(raw, opts);
  const warnings: string[] = [];
  const problems: Problem[] = [];

  const parsed = NewSiteInputSchema.safeParse(input);
  if (!parsed.success) for (const message of inputIssues(parsed.error)) problems.push({ code: 'SITE_CREATE_BAD_INPUT', message });
  else if (!str(raw.slug) && !SLUG_RE.test(r.slug)) problems.push({ code: 'SITE_CREATE_BAD_INPUT', message: `cannot derive a slug from "${r.name}": pass one` });
  if (parsed.success) problems.push(...environmentProblems(parsed.data.source));

  const sites = await opts.registry.listSites();
  const dest = await destinationProblems(r, sites);
  problems.push(...dest.problems);
  const names = await nameProblems(r, sites, opts.runtime);
  problems.push(...names.problems);
  if (!names.ddevChecked) warnings.push('could not list DDEV projects (is DDEV installed?): the project name is checked again when the site is created');

  const source = sourceSummary(raw);
  const stepIds = source.kind === 'blank' ? BLANK_STEPS : ENVIRONMENT_STEPS;
  if (!(await exists(r.sitesRoot))) warnings.push(`the sites folder ${r.sitesRoot} does not exist yet: it will be created`);

  return {
    siteId: newId('site'),
    slug: r.slug,
    name: r.name,
    root: r.root,
    docroot: r.docroot,
    url: r.url,
    runtime: r.runtime,
    source,
    steps: stepIds.map((id) => ({ id, title: NEW_SITE_STEPS[id] })),
    warnings,
    blockers: problems.map((p) => p.message),
    ...(dest.suggestedFolderName ? { suggestedFolderName: dest.suggestedFolderName } : {}),
  };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

const SALT_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,-./:;<=>?@[]^_`{|}~';

function randomString(length: number, alphabet: string): string {
  let out = '';
  for (const b of randomBytes(length)) out += alphabet[b % alphabet.length];
  return out;
}

/**
 * Local-style wp-config.php (DB_HOST localhost, root/root like Local; Navette's DDEV prepend points
 * WordPress at the db container). DB_NAME `db`: the database every DDEV project starts with.
 */
export function newSiteWpConfig(tablePrefix = 'wp_'): string {
  if (!TABLE_PREFIX_RE.test(tablePrefix)) throw new NavetteError('SITE_CREATE_FAILED', `unsupported table prefix "${tablePrefix}"`);
  const salts = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];
  return [
    '<?php',
    '/**',
    ' * Written by Navette for a new site. In DDEV, .ddev/navette-prepend.php defines the database',
    ' * settings first (the DB_* values below are what Local would use).',
    ' */',
    "define( 'DB_NAME', 'db' );",
    "define( 'DB_USER', 'root' );",
    "define( 'DB_PASSWORD', 'root' );",
    "define( 'DB_HOST', 'localhost' );",
    "define( 'DB_CHARSET', 'utf8mb4' );",
    "define( 'DB_COLLATE', '' );",
    '',
    ...salts.map((k) => `define( '${k}', '${randomString(64, SALT_CHARS)}' );`),
    '',
    `$table_prefix = '${tablePrefix}';`,
    '',
    "define( 'WP_DEBUG', false );",
    "define( 'WP_ENVIRONMENT_TYPE', 'local' );",
    '',
    "if ( ! defined( 'ABSPATH' ) ) {",
    "\tdefine( 'ABSPATH', __DIR__ . '/' );",
    '}',
    "require_once ABSPATH . 'wp-settings.php';",
    '',
  ].join('\n');
}

const errText = (err: unknown): string => (err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err));

/**
 * Always `en_US`: WordPress.org publishes a release's full localized package later than its (much
 * lighter) translation files, so downloading the target locale directly can fail for weeks on a brand
 * new version (T83) — and we never want to fall back to an older version just to get one. The target
 * locale (if any) is installed afterwards with `activateLocale`, against the newest WordPress either way.
 */
async function downloadCore(local: LocalTarget, ctx: JobContext, o: { version: string }): Promise<void> {
  ctx.info(`downloading WordPress ${o.version} (en_US) from wordpress.org`);
  await local.wp(['core', 'download', '--locale=en_US', ...(o.version === 'latest' ? [] : [`--version=${o.version}`])], ctx, {
    timeoutMs: 15 * 60_000,
  });
}

/** `wp core install`, the password on stdin (`--prompt=admin_password`): never in argv. Always en_US;
 * a non-English locale is installed and activated afterwards (`activateLocale`). */
async function installCore(
  local: LocalTarget,
  ctx: JobContext,
  o: { url: string; title: string; admin: { user: string; email: string; password: string } },
): Promise<void> {
  ctx.addSecret(o.admin.password);
  await local.wp(
    ['core', 'install', `--url=${o.url}`, `--title=${o.title}`, `--admin_user=${o.admin.user}`, `--admin_email=${o.admin.email}`, '--skip-email', '--prompt=admin_password'],
    ctx,
    { input: `${o.admin.password}\n`, timeoutMs: 5 * 60_000 },
  );
}

/** First line of `err`, or the ExecError's captured stderr when there is one (more than the single
 * line `errText` below keeps, which is what we need to recognize "no language pack yet"). */
function errStderr(err: unknown): string {
  if (err instanceof ExecError) return err.result?.stderr ?? errText(err);
  return errText(err);
}

/**
 * `wp language core list --format=json`'s `english_name` for `locale`, or `locale` itself when the
 * list can't be read or doesn't have it (offline, or a locale WordPress.org doesn't know).
 */
async function languageEnglishName(local: LocalTarget, ctx: JobContext, locale: string): Promise<string> {
  try {
    const r = await local.wp(['language', 'core', 'list', '--format=json'], ctx, { timeoutMs: 60_000 });
    const list = JSON.parse(r.stdout) as Array<{ language?: unknown; english_name?: unknown }>;
    const found = list.find((l) => l.language === locale);
    if (typeof found?.english_name === 'string' && found.english_name) return found.english_name;
  } catch {
    // offline, or a non-JSON/unexpected response: the locale code is still a fine label.
  }
  return locale;
}

/**
 * `sanitize_option('WPLANG', …)` silently reverts to the old value unless the locale is already
 * installed (has a `.mo` file) or matches a `WPLANG` constant already `define()`d in wp-config.php —
 * so a brand new locale with no language pack yet can never be written to the option that way. Adding
 * that `define()` first (the locale passed validation, so it is a safe PHP string literal) is what
 * `wp option update WPLANG <locale>` needs to actually take: WordPress then keeps asking
 * WordPress.org for that locale (background update checks) until it is published and installed.
 * Best effort: never fatal, only logged.
 */
async function setLocaleAnyway(local: LocalTarget, ctx: JobContext, locale: string): Promise<void> {
  const marker = "require_once ABSPATH . 'wp-settings.php';";
  try {
    const configPath = path.join(local.docroot, 'wp-config.php');
    const content = await readFile(configPath, 'utf8');
    const define = `define( 'WPLANG', '${locale}' );`;
    if (content.includes(marker) && !content.includes(define)) await writeFile(configPath, content.replace(marker, `${define}\n${marker}`));
    await local.wp(['option', 'update', 'WPLANG', locale], ctx, { timeoutMs: 60_000 });
  } catch (err) {
    ctx.warn(`could not set the site language to ${locale} ahead of its release: ${errText(err)}`);
  }
}

/** Installed WordPress version (`wp core version`), for the "not published yet" warning. 'unknown' if it can't be read. */
async function coreVersion(local: LocalTarget, ctx: JobContext): Promise<string> {
  const r = await local.wp(['core', 'version'], ctx, { timeoutMs: 60_000 }).catch(() => undefined);
  return r?.stdout.trim().split('\n').pop()?.trim() || 'unknown';
}

/**
 * Installs and activates `locale`'s core language pack (a no-op for `en_US`). Never fatal: WordPress.org
 * may not have published this release's pack yet (T83), or the install may fail for any other reason
 * (network…) — either way the site stays installed and working in English, the locale is still set
 * (`setLocaleAnyway`) so a later update picks up the real pack, and the caller gets one warning.
 */
async function activateLocale(local: LocalTarget, ctx: JobContext, locale: string): Promise<string | undefined> {
  if (locale === 'en_US') return undefined;
  try {
    await local.wp(['language', 'core', 'install', locale, '--activate'], ctx, { timeoutMs: 5 * 60_000 });
    return undefined;
  } catch (err) {
    const name = await languageEnglishName(local, ctx, locale);
    await setLocaleAnyway(local, ctx, locale);
    if (/not available/i.test(errStderr(err))) {
      const version = await coreVersion(local, ctx);
      return `${name} translation not available yet for WordPress ${version}; WordPress will update it when it's published`;
    }
    return `could not install the ${name} language pack (${errText(err)}); the site is set up in English for now`;
  }
}

/**
 * Create the site planned by `planNewSite(input)`: the `site.create` job body (run it with
 * `exclusiveKey: siteJobKey(plan.siteId)`). Steps are titled with `NEW_SITE_STEPS` and reported as
 * `progress(i, n, { unit: 'step' })` when each starts.
 *
 *   blank:        folders, configure, start, download, install, verify
 *   environment:  folders, configure (reads the remote's table prefix), start, pull, verify
 *
 * Everything is re-checked first (nothing is written before): SITE_CREATE_BAD_INPUT,
 * SITE_CREATE_DEST_EXISTS (details.suggestedFolderName), SITE_CREATE_SLUG_TAKEN. The registry entry
 * (with the environment for a clone) is added only after success. A failure or a cancel removes the
 * DDEV project and the folders this job created (registry untouched). Verify = the home page answers
 * 2xx or 3xx: fatal (rollback) for a blank site; for a clone, a failing verify after a completed pull
 * is only a warning (job log + `result.warnings`) and the site is registered and kept.
 *
 * The whole job holds the cross-process lock on `plan.siteId` (op `create`; SYNC_SITE_BUSY when
 * another operation holds it), released after the rollback too. A clone's pull runs under that same
 * lock: it is handed to `SyncSession.execute` (`siteLock`), which then does not take it again.
 */
export async function createSite(plan: NewSitePlan, input: NewSiteInput, ctx: JobContext, opts: CreateSiteOptions): Promise<NewSiteResult> {
  const dataDir = opts.dataDir ?? opts.registry.dataDir;
  return await withSiteLock(dataDir, plan.siteId, { op: 'create', jobId: ctx.jobId }, (lock) => create(plan, input, ctx, { ...opts, dataDir }, lock));
}

async function create(
  plan: NewSitePlan,
  input: NewSiteInput,
  ctx: JobContext,
  opts: CreateSiteOptions & { dataDir: string },
  lock: SiteLock,
): Promise<NewSiteResult> {
  const parsed = parseInput(input);
  const src = parsed.source;
  if (src.kind === 'blank') ctx.addSecret(src.admin.password);
  const r = await resolveInput(parsed, opts);
  if (!SLUG_RE.test(r.slug)) throw new NavetteError('SITE_CREATE_BAD_INPUT', `cannot derive a slug from "${r.name}": pass one`);
  if (plan.slug !== r.slug || path.resolve(plan.root) !== r.root || plan.source.kind !== src.kind || !IdSchema.safeParse(plan.siteId).success) {
    throw new NavetteError('SITE_CREATE_BAD_INPUT', 'the plan does not match this input: plan again');
  }

  // Preflight: nothing is written before these pass.
  const sites = await opts.registry.listSites();
  const problems = [
    ...environmentProblems(src),
    ...(await destinationProblems(r, sites)).problems,
    ...(await nameProblems(r, sites, opts.runtime)).problems,
  ];
  const first = problems[0];
  if (first) throw new NavetteError(first.code, first.message, first.details ? { details: first.details } : undefined);

  let site: Site = SiteSchema.parse({
    id: plan.siteId,
    slug: r.slug,
    name: r.name,
    root: r.root,
    docroot: r.docroot,
    localUrl: r.url,
    runtime: r.runtime,
    environments: [],
  });
  const env: Environment | undefined = src.kind === 'environment' ? { ...src.environment, id: src.environment.id ?? newId('env') } : undefined;

  const steps = src.kind === 'blank' ? BLANK_STEPS : ENVIRONMENT_STEPS;
  const step = <T>(id: NewSiteStepId, fn: () => Promise<T>): Promise<T> => {
    ctx.progress(steps.indexOf(id), steps.length, { unit: 'step', message: NEW_SITE_STEPS[id] });
    return ctx.step(NEW_SITE_STEPS[id], fn);
  };
  const httpStatus = (url: string): Promise<number> => (opts.httpStatus ? opts.httpStatus(url) : localHttpStatus(url, ctx, opts.runtime.cli.run));

  let createdSitesRoot: string | undefined; // first folder `mkdir -p` created for the sites root
  let createdRoot = false;
  const conn: { transport?: Transport; owned: boolean } = { owned: false };

  const rollback = async (): Promise<void> => {
    const c = uncancellable(ctx);
    ctx.warn(`site creation did not finish: removing the DDEV project and ${r.root}`);
    if (createdRoot) {
      try {
        await opts.runtime.remove(site, c, { keepDatabase: false });
      } catch (err) {
        ctx.warn(`could not remove the DDEV project (${errText(err)}); run "ddev delete -O -y" in ${r.root}`);
      }
      // Only the folder this job created, and only inside the sites root.
      if (isPathInside(r.root, r.sitesRoot) && path.resolve(r.root) !== path.resolve(r.sitesRoot)) {
        await rm(r.root, { recursive: true, force: true });
      }
    }
    // The sites root (and parents) only when this job created them and they are empty again.
    if (createdSitesRoot) {
      for (let d = r.sitesRoot; isPathInside(d, createdSitesRoot); d = path.dirname(d)) {
        if (!(await rmdir(d).then(() => true, () => false))) break;
        if (d === createdSitesRoot) break;
      }
    }
  };

  try {
    await step('folders', async () => {
      createdSitesRoot = await mkdir(r.sitesRoot, { recursive: true });
      try {
        await mkdir(r.root); // not recursive: fails if it appeared meanwhile, so we never take over a folder
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new NavetteError('SITE_CREATE_DEST_EXISTS', `${r.root} already exists`);
        throw err;
      }
      createdRoot = true;
      await mkdir(path.join(r.root, 'app', 'public'), { recursive: true });
      await mkdir(path.join(r.root, 'app', 'sql'), { recursive: true });
      ctx.info(`created ${r.root} (app/public, app/sql)`);
    });

    let remote: RemoteSiteInfo | undefined;
    await step('configure', async () => {
      let prefix = 'wp_';
      if (env) {
        conn.transport = opts.transport ?? createTransport(env, opts.transportOptions);
        conn.owned = !opts.transport;
        ctx.info(`reading ${env.name} (${conn.transport.label}) to match its table prefix`);
        remote = await conn.transport.probe(ctx);
        if (remote.multisite) throw new NavetteError('SITE_CREATE_FAILED', `${env.name} is a multisite: cloning a multisite is not supported`);
        if (!TABLE_PREFIX_RE.test(remote.tablePrefix)) {
          throw new NavetteError('SITE_CREATE_FAILED', `${env.name} uses an unsupported table prefix "${remote.tablePrefix}"`);
        }
        prefix = remote.tablePrefix;
        ctx.info(`${env.name}: WordPress ${remote.wpVersion ?? '(version unknown)'} at ${remote.home}, table prefix ${prefix}`);
      }
      await writeFile(path.join(site.docroot, 'wp-config.php'), newSiteWpConfig(prefix), { mode: 0o640, flag: 'wx' });
      ctx.info(`wrote app/public/wp-config.php (database "db", table prefix ${prefix})`);
      await opts.runtime.ensureProject(site, ctx);
    });

    const url = await step('start', async () => {
      const status = await opts.runtime.start(site, ctx);
      if (status.state !== 'running' || !status.url) {
        throw new NavetteError('SITE_CREATE_FAILED', `the DDEV project did not start (state: ${status.state})`);
      }
      if (status.url !== site.localUrl) ctx.warn(`DDEV serves the site at ${status.url} (planned: ${site.localUrl})`);
      return status.url;
    });
    site = { ...site, localUrl: url };
    const local = opts.localTarget?.(site) ?? opts.runtime.localTarget(site);
    const warnings: string[] = [];

    if (src.kind === 'blank') {
      const locale = src.locale ?? 'en_US';
      await step('download', () => downloadCore(local, ctx, { version: src.wpVersion ?? 'latest' }));
      await step('install', async () => {
        await installCore(local, ctx, { url, title: r.name, admin: src.admin });
        ctx.info(`WordPress installed at ${url} (admin user: ${src.admin.user})`);
        const warning = await activateLocale(local, ctx, locale);
        if (warning) {
          warnings.push(warning);
          ctx.warn(warning);
        } else if (locale !== 'en_US') {
          ctx.info(`WordPress language set to ${locale}`);
        }
      });
    } else {
      const environment = env!;
      const transport = conn.transport!;
      await step('pull', async () => {
        // The sync engine pulls into a working WordPress: install a placeholder (same version as the
        // remote when it is a release), which the full pull then replaces (files with --delete, database).
        const version = remote?.wpVersion && /^\d+\.\d+(?:\.\d+)?$/.test(remote.wpVersion) ? remote.wpVersion : 'latest';
        await downloadCore(local, ctx, { version });
        const placeholder = { user: 'navette-placeholder', email: 'placeholder@example.invalid', password: randomString(32, SALT_CHARS) };
        await installCore(local, ctx, { url, title: r.name, admin: placeholder });
        ctx.info(`placeholder WordPress installed: the pull from ${environment.name} replaces its files and database`);

        const session = new SyncSession({
          site: { ...site, environments: [environment] },
          env: environment,
          local,
          dataDir: opts.dataDir,
          transport,
          ...(opts.httpStatus ? { httpStatus: opts.httpStatus } : {}),
        });
        const syncPlan: SyncPlan = await session.plan(
          { siteId: site.id, envId: environment.id, direction: 'pull', files: { paths: [], delete: true }, db: { mode: 'full' } },
          ctx,
        );
        for (const w of syncPlan.warnings) ctx.info(`pull plan: ${w}`);
        if (syncPlan.blockers.length > 0) throw new NavetteError('SYNC_BLOCKED', `pull blocked: ${syncPlan.blockers.join('; ')}`);
        // This job already holds the site's lock: the engine runs under it instead of refusing itself.
        const result: SyncResult = await session.execute(syncPlan, ctx, { siteLock: lock });
        if (!result.verification.ok) ctx.warn('the pull verification reported a problem: see the checks above');
      });
    }

    await step('verify', async () => {
      const deadline = Date.now() + (opts.verifyTimeoutMs ?? 120_000);
      for (;;) {
        ctx.throwIfCancelled();
        const code = await httpStatus(url + '/').catch((err: unknown) => {
          if (ctx.signal.aborted) throw err;
          ctx.info(`home page check failed: ${errText(err)}`);
          return 0;
        });
        if (code >= 200 && code < 400) {
          ctx.info(`${url}/ answered ${code}`);
          return;
        }
        if (Date.now() >= deadline) {
          const msg = `${url}/ answered ${code || 'nothing'}, expected 2xx or 3xx`;
          // A blank site has nothing worth keeping; a completed clone (possibly a multi-GB pull) does:
          // real sites often redirect, ask for a login or show maintenance locally.
          if (src.kind === 'blank') throw new NavetteError('SITE_CREATE_FAILED', msg);
          const warning = `${msg}: the clone is kept and registered, check the site (redirects, maintenance mode, login)`;
          warnings.push(warning);
          ctx.warn(warning);
          return;
        }
        await new Promise((res) => setTimeout(res, 3000));
      }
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
    ctx.info(`registry: ${added.slug} added (${added.root})`);
    return { site: added, url, warnings };
  } catch (err) {
    try {
      await rollback();
    } catch (cleanupErr) {
      ctx.warn(`rollback incomplete: ${errText(cleanupErr)}; remove ${r.root} by hand`);
    }
    throw err;
  } finally {
    if (conn.transport && conn.owned) await conn.transport.close().catch(() => undefined);
  }
}
