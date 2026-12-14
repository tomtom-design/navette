/*
 * IPC handlers: one `ipcMain.handle` per service method. Every call is checked (trusted sender,
 * zod-validated arguments) before it reaches the service; results and errors travel as an
 * IpcResult envelope so error codes survive the bridge. No Electron runtime import: testable in Node.
 */
import {
  AbsolutePathSchema,
  checkLocalHostname,
  DDEV_RUNTIME_TABLES,
  EnvironmentSchema,
  IdSchema,
  RuntimeChangeSchema,
  serializeError,
  SyncDirectionSchema,
  SyncRequestSchema,
  WPE_INSTALL_RE,
} from '@navette/core';
import type { SerializedError } from '@navette/core';
import { z } from 'zod';
import { LOG_COPY_MAX_CHARS } from '../shared/job-logs.js';
import { IGNORE_PATH_MAX, ignorePathProblem } from '../shared/ignore-list.js';
import { FOLDER_NAME_MAX, FOLDER_NAME_RE, LOCAL_DB_SOURCES } from '../shared/adopt.js';
import { NAME_MAX, PASSWORD_MAX, SLUG_RE } from '../shared/new-site.js';
import { MAX_SUGGESTED_INSTALLS } from '../shared/wpe-suggest.js';
import { WP_ADMIN_USER_MAX } from '../shared/wp-admin.js';
import { channelFor, SERVICE_METHODS } from '../shared/ipc.js';
import type { MethodArgs, ServiceMethod } from '../shared/ipc.js';
import type { IpcResult, NavetteService } from '../shared/types.js';
import { BACKUP_INDEX_MAX, BackupItemIdSchema } from './service/backups.js';
import { SettingsPatchSchema } from './service/settings.js';
import { NotificationEmailSchema, WpeKeychainInputSchema, WpeRefsInputSchema } from './service/wpe.js';
import { RELEASE_TAG_VERSION_RE } from './service/shell.js';
import { FtpDraftSchema, FtpPasswordInputSchema, FtpTestOptionsSchema, FtpTrustOptionsSchema, FtpTrustTargetSchema, PlainFtpConfirmedSchema } from './service/ftp.js';
import { NewSiteTemplateChoiceSchema, TemplateDraftSchema } from './service/templates.js';
import { SftpDraftSchema, SftpPasswordInputSchema, SftpTestOptionsSchema, SftpTrustOptionsSchema, SftpTrustTargetSchema } from './service/sftp.js';

// ---------------------------------------------------------------------------
// Argument schemas
// ---------------------------------------------------------------------------

// `urlSource` is written by main and the sync engine only (T56/T82): a renderer payload carrying it is refused.
const EnvironmentInputSchema = EnvironmentSchema.omit({ id: true, urlSource: true }).extend({ id: IdSchema.optional() }).strict();
const EnvironmentPatchSchema = EnvironmentSchema.omit({ id: true, urlSource: true }).partial().strict();

export const SiteUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    removeEnvironments: z.array(IdSchema).max(50).optional(),
    updateEnvironments: z.array(z.object({ id: IdSchema, patch: EnvironmentPatchSchema }).strict()).max(50).optional(),
    addEnvironments: z.array(EnvironmentInputSchema).max(50).optional(),
    // T127: "Use Plain FTP" answered for the server of the protected plain-FTP environment this update writes.
    plainFtpConfirmed: PlainFtpConfirmedSchema,
  })
  .strict();

const EditorIdSchema = z.enum(['vscode', 'cursor']);

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

/** A site link (main checks the URL against the site's hosts, http/https only). */
export const SiteUrlTargetSchema = z.object({ kind: z.literal('url'), siteId: IdSchema, url: z.string().min(1).max(2048) }).strict();

/**
 * WP Admin (T74): a site id and, for "Log In As…", a login (main checks it is one of the administrators it listed).
 * Never a URL, a token or a browser: main builds the URL (a one-time login URL from core, or /wp-admin/).
 */
export const WpAdminTargetSchema = z
  .object({
    kind: z.literal('wpAdmin'),
    siteId: IdSchema,
    user: z
      .string()
      .min(1)
      .max(WP_ADMIN_USER_MAX)
      .refine((v) => v.trim() === v && !CONTROL_RE.test(v), 'must be a WordPress login')
      .optional(),
  })
  .strict();

/** What "Open in ▸" accepts (T64): a site link, or WP Admin (T74). */
export const SiteLinkTargetSchema = z.discriminatedUnion('kind', [SiteUrlTargetSchema, WpAdminTargetSchema]);

export const ShellTargetSchema = z.discriminatedUnion('kind', [
  SiteUrlTargetSchema,
  WpAdminTargetSchema,
  z.object({ kind: z.literal('folder'), siteId: IdSchema, path: AbsolutePathSchema.optional() }).strict(),
  z.object({ kind: z.literal('reveal'), siteId: IdSchema, path: AbsolutePathSchema.optional() }).strict(),
  z.object({ kind: z.literal('editor'), siteId: IdSchema, editor: EditorIdSchema.optional() }).strict(),
  z.object({ kind: z.literal('dbClient'), siteId: IdSchema }).strict(),
  z.object({ kind: z.literal('localOriginal'), siteId: IdSchema }).strict(),
  // A deploy job's GitHub Actions run: main reads the URL from the job and checks it (no URL from here).
  z.object({ kind: z.literal('deployRun'), siteId: IdSchema, jobId: IdSchema }).strict(),
  // A GitHub Actions run of an environment's deploy workflow, by id: main finds it (history or listed runs) and computes the URL.
  z.object({ kind: z.literal('actionsRun'), siteId: IdSchema, envId: IdSchema, runId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ kind: z.literal('dataDir') }).strict(),
  // About Navette's "Made by" link: no URL from here, main opens its fixed constant.
  z.object({ kind: z.literal('vendorSite') }).strict(),
  // T88: a release page of Navette's fixed GitHub repository (main builds the URL); a version, never a URL.
  z.object({ kind: z.literal('releasePage'), version: z.string().max(64).regex(RELEASE_TAG_VERSION_RE, 'must be a version (1.2.3)').optional() }).strict(),
  // T148: where to get Docker Desktop or Homebrew: a tool name, never a URL (main opens its fixed page).
  z.object({ kind: z.literal('toolDownload'), tool: z.enum(['docker-desktop', 'homebrew']) }).strict(),
]);

/** Setup choices: a folder name (not a path), a DB source, the reimport flag. sitesRoot comes from settings in main. */
export const SetupOptionsSchema = z
  .object({
    folderName: z.string().max(FOLDER_NAME_MAX).regex(FOLDER_NAME_RE, 'lowercase letters, digits, - and _, starting with a letter or digit').optional(),
    dbSource: z.enum(LOCAL_DB_SOURCES).optional(),
    reimport: z.boolean().optional(),
  })
  .strict();

/** Every PHP / database version some known DDEV release supports (the plan checks the installed one). */
const KNOWN_VERSIONS = (() => {
  const tables = Object.values(DDEV_RUNTIME_TABLES);
  return {
    php: new Set(tables.flatMap((t) => t.php)),
    mysql: new Set(tables.flatMap((t) => [...t.mysql.amd64, ...t.mysql.arm64])),
    mariadb: new Set(tables.flatMap((t) => [...t.mariadb.amd64, ...t.mariadb.arm64])),
  };
})();

/**
 * A runtime edit (core's RuntimeChangeSchema), refused at the boundary when it names a PHP or
 * database version no known DDEV release has, or a hostname core's checkLocalHostname rejects
 * (`.local`, a URL, invalid characters). Planning still checks it against the installed DDEV.
 */
export const RuntimeChangeInputSchema = RuntimeChangeSchema.superRefine((change, ctx) => {
  switch (change.kind) {
    case 'php':
      if (!KNOWN_VERSIONS.php.has(change.php)) ctx.addIssue({ code: 'custom', path: ['php'], message: `unknown PHP version ${change.php}` });
      break;
    case 'database':
      if (!KNOWN_VERSIONS[change.type].has(change.version)) {
        ctx.addIssue({ code: 'custom', path: ['version'], message: `unknown ${change.type} version ${change.version}` });
      }
      break;
    case 'localUrl': {
      const check = checkLocalHostname(change.hostname);
      if (!check.ok) ctx.addIssue({ code: 'custom', path: ['hostname'], message: check.reason });
      break;
    }
  }
});

/**
 * A new site as the renderer describes it (core's NewSiteInput without the admin password: a
 * `password` key is refused). A folder name, never a path: sitesRoot comes from the settings, in
 * main. PHP / database versions must exist in some known DDEV release; core checks the rest and
 * reports it as plan blockers.
 */
export const NewSiteDraftSchema = z
  .object({
    name: z.string().trim().min(1).max(NAME_MAX),
    slug: z.string().regex(SLUG_RE, 'lowercase letters, digits and dashes (DNS label)').optional(),
    folderName: z.string().max(FOLDER_NAME_MAX).regex(FOLDER_NAME_RE, 'lowercase letters, digits, - and _, starting with a letter or digit').optional(),
    runtime: z
      .object({
        php: z
          .string()
          .refine((v) => KNOWN_VERSIONS.php.has(v), 'unknown PHP version')
          .optional(),
        webserver: z.enum(['nginx-fpm', 'apache-fpm']).optional(),
        database: z
          .object({ type: z.enum(['mysql', 'mariadb']), version: z.string() })
          .strict()
          .refine((d) => KNOWN_VERSIONS[d.type].has(d.version), { message: 'unknown database version', path: ['version'] })
          .optional(),
      })
      .strict()
      .optional(),
    source: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('blank'),
          locale: z.string().min(1).max(32).optional(),
          wpVersion: z.string().min(1).max(32).optional(),
          admin: z.object({ user: z.string().max(60), email: z.string().max(254) }).strict(),
        })
        .strict(),
      z.object({ kind: z.literal('environment'), environment: EnvironmentInputSchema }).strict(),
    ]),
    // T76: a template id and its inputs (main reads the template itself); a blank site only.
    template: NewSiteTemplateChoiceSchema.optional(),
  })
  .strict()
  .refine((d) => !d.template || d.source.kind === 'blank', { message: 'a template only applies to a blank site', path: ['template'] });

/** `sites.create` options: the admin password, sent once (issue messages never quote it), and the previewed template's hash. */
export const NewSiteCreateOptionsSchema = z
  .object({
    adminPassword: z
      .string()
      .min(1, 'the admin password is empty')
      .max(PASSWORD_MAX, 'the admin password is too long')
      .refine((v) => !CONTROL_RE.test(v), 'the admin password must be a single line')
      .optional(),
    // T117: the previewed template's hash (main's HMAC-SHA256, hex), sent back so Create runs that template.
    templateHash: z.string().regex(/^[0-9a-f]{64}$/, 'not a template hash').optional(),
  })
  .strict();

/**
 * Installs chosen from a WP Engine suggestion: names only (at most one per environment), never an
 * environment. Main checks them against the suggestions it computed and builds the environments itself.
 */
export const WpeSuggestionChoiceSchema = z
  .object({
    wpeSiteId: z.string().min(1).max(200).nullable(),
    installs: z.array(z.string().regex(WPE_INSTALL_RE, 'must be a WP Engine install name')).min(1).max(MAX_SUGGESTED_INSTALLS),
  })
  .strict();

/** Local site ids of the last import plan. */
const LocalSiteIdSchema = z.string().min(1).max(200);

export const ImportWpeChoiceSchema = WpeSuggestionChoiceSchema.extend({ localSiteId: LocalSiteIdSchema }).strict();

/**
 * A path for a site's ignore list (T123): docroot-relative, a trailing `/` for a folder (Skip a Folder… sends one of the
 * plan's folders), never absolute, no `.` / `..` / empty part, no control character, no wildcard (core's
 * IGNORE_PATH_INVALID rules). Main also checks it stays inside the site's docroot.
 */
export const IgnorePathSchema = z
  .string()
  .max(IGNORE_PATH_MAX)
  .superRefine((p, ctx) => {
    const problem = ignorePathProblem(p);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const none = z.tuple([]);
const id = z.tuple([IdSchema]);

/** Argument schema per method; the mapped type ties each schema to the service signature. */
export const ARG_SCHEMAS: { [M in ServiceMethod]: z.ZodType<MethodArgs<M>> } = {
  'app.info': none,
  // T88: no argument (main records the running version itself).
  'app.dismissWhatsNew': none,
  'settings.get': none,
  'settings.update': z.tuple([SettingsPatchSchema]),
  'settings.editors': none,
  'settings.terminals': none,
  // T64: no argument; main detects the browsers and answers with names and icons (data: URLs), never paths.
  'settings.browsers': none,
  // T94: Node and npm in the host command PATH; at most a Read Again flag (no path, no command either way).
  'settings.hostTools': z.tuple([z.object({ readAgain: z.literal(true).optional() }).strict().optional()]),
  'settings.chooseSitesRoot': none,
  'settings.resetSitesRoot': none,
  // Favorites: a site id and a flag; main checks the site is in the registry before adding it.
  'settings.setFavorite': z.tuple([IdSchema, z.boolean()]),
  // "Found on WP Engine" card: a site id and a flag; main checks the site is in the registry before hiding it.
  'settings.setWpeSuggestionsDismissed': z.tuple([IdSchema, z.boolean()]),
  // References only (op://, validated with core's parser); `keychain:` refs are generated in main.
  'wpengine.status': none,
  'wpengine.saveRefs': z.tuple([WpeRefsInputSchema]),
  'wpengine.saveKeychain': z.tuple([WpeKeychainInputSchema]),
  'wpengine.setEmail': z.tuple([NotificationEmailSchema]),
  'wpengine.remove': none,
  'wpengine.test': none,
  'wpengine.listInstalls': none,
  // Suggestions are computed in main from the site and the API's install list: the site id only.
  'wpengine.suggest': id,
  // T55: install → primary domain of this site's own WP Engine environments. The site id only.
  'wpengine.primaryDomains': id,
  // Settings > Connections: no argument ever carries a path (the picker runs in main).
  'connections.sshIdentity': none,
  'connections.chooseSshPublicKey': none,
  'connections.resetSshPublicKey': none,
  'connections.resetSshAgentSocket': none,
  // SFTP environments: form values and ids only. The password is sent once (test or save), never returned;
  // `keychain:` references are derived in main; trusting a new host key needs the confirmation flag.
  'environments.testSftp': z.tuple([IdSchema, SftpDraftSchema, SftpTestOptionsSchema.optional()]),
  'environments.trustSftpHostKey': z.tuple([IdSchema, SftpTrustTargetSchema, SftpTrustOptionsSchema]),
  'environments.saveSftpPassword': z.tuple([SftpPasswordInputSchema]),
  // FTP environments: the same rules; a certificate is trusted only by the id main issued with its details
  // (never a host nor a fingerprint from the renderer), and only with the confirmation flag.
  'environments.testFtp': z.tuple([IdSchema, FtpDraftSchema, FtpTestOptionsSchema.optional()]),
  'environments.trustFtpCertificate': z.tuple([IdSchema, FtpTrustTargetSchema, FtpTrustOptionsSchema]),
  'environments.saveFtpPassword': z.tuple([FtpPasswordInputSchema]),
  // T109: the DB bridges an earlier run left on the site's SFTP/FTP servers, from the local record. The site id only.
  'environments.bridgeLeftovers': id,
  'sites.list': none,
  'sites.get': id,
  'sites.update': z.tuple([IdSchema, SiteUpdateSchema]),
  'sites.hints': id,
  'sites.theme': id,
  // Site icon (T58): the site id only; main resolves, caches and answers with a data: URL (never a path).
  'sites.icon': id,
  // Sidebar row context menu: the site id only (main builds the items and acts on the click).
  'sites.showMenu': id,
  // Log In As… (T74): the site id only; main answers with logins and display names (never emails).
  'sites.adminUsers': id,
  // New site: a draft without password or path; then the plan id main keeps, plus the password (once).
  'sites.newChoices': none,
  'sites.planNew': z.tuple([NewSiteDraftSchema]),
  'sites.create': z.tuple([IdSchema, NewSiteCreateOptionsSchema.optional()]),
  // "Found on WP Engine › Add": install names of the suggestion; main computes it again and builds the environments.
  'sites.addSuggestedEnvironments': z.tuple([IdSchema, WpeSuggestionChoiceSchema]),
  // Delete Site / Remove from Navette (T72): the site id and the name as typed; main decides the mode and every path.
  'sites.deletePlan': id,
  // T117: `action: 'remove'`: Remove from Navette for a set-up site whose delete got past `ddev delete` (main checks).
  'sites.delete': z.tuple([IdSchema, z.object({ confirmName: z.string().max(500), action: z.literal('remove').optional() }).strict()]),
  'import.planLocal': none,
  'import.wpeSuggestions': none,
  // Choices: install names per Local site, checked against the suggestions of the plan main keeps.
  'import.applyLocal': z.tuple([z.array(LocalSiteIdSchema).min(1).max(500), z.array(ImportWpeChoiceSchema).max(500).optional()]),
  'setup.states': none,
  'setup.plan': z.tuple([IdSchema, SetupOptionsSchema.optional()]),
  'setup.run': z.tuple([IdSchema, SetupOptionsSchema.optional()]),
  'runtime.health': none,
  'runtime.statusAll': none,
  'runtime.start': id,
  'runtime.stop': id,
  'runtime.restart': id,
  // Runtime edits: the renderer sends a validated change, then the plan id main keeps (no paths).
  'runtime.choices': id,
  'runtime.planChange': z.tuple([IdSchema, RuntimeChangeInputSchema]),
  'runtime.applyChange': z.tuple([IdSchema, IdSchema]),
  'runtime.revertChange': z.tuple([IdSchema, IdSchema]),
  // T147: main shows the panels and keeps the paths; the renderer sends the site, and the import choice main kept.
  'database.export': id,
  'database.chooseImport': id,
  'database.import': z.tuple([IdSchema, IdSchema]),
  'database.snapshot': id,
  // T125: the sheet's own id for this preview (stopped with sync.cancelPlan); never a job id.
  'sync.plan': z.tuple([SyncRequestSchema, z.object({ previewId: IdSchema.optional() }).strict().optional()]),
  'sync.execute': z.tuple([IdSchema, z.object({ confirmation: z.string().max(200).optional() }).strict().optional()]),
  'sync.tables': z.tuple([z.object({ siteId: IdSchema, envId: IdSchema, direction: SyncDirectionSchema }).strict()]),
  'sync.history': id,
  'sync.discard': id,
  // T123: a site's ignore list (.navette-ignore): the site id, and a relative path (never absolute); main finds the file.
  'sync.ignoreList': id,
  // T127: a top-level path (wp-content/) only with the user's confirmation { topLevel: true }; main refuses it otherwise.
  'sync.ignoreAdd': z.tuple([IdSchema, IgnorePathSchema, z.object({ topLevel: z.literal(true).optional() }).strict().optional()]),
  'sync.ignoreRemove': z.tuple([IdSchema, IgnorePathSchema]),
  // T125: a preview id the sheet sent with sync.plan; main cancels only the plan job (or drops the plan) of that preview.
  'sync.cancelPlan': id,
  // T141: Reveal in Finder for a backup: the site id, its history entry id and the backup's index, never a path (main
  // reads the path from the history and shows only what is inside the realpath of <dataDir>/backups).
  'sync.revealBackup': z.tuple([IdSchema, IdSchema, z.number().int().nonnegative().max(BACKUP_INDEX_MAX)]),
  // T142: a site's backups (core's inventory): the site id only; Reveal in Finder the site id and an item id from the
  // list, never a path (main finds the item in a fresh inventory and shows only what is inside <dataDir>/backups).
  'backups.list': id,
  'backups.reveal': z.tuple([IdSchema, BackupItemIdSchema]),
  'backups.showFolder': id,
  // Git deploy: ids only (main keeps the plan; repo, checkout and commands never come from the renderer).
  'deploy.detect': id,
  'deploy.plan': z.tuple([IdSchema, IdSchema]),
  // Redeploy: a flag only (main checks plan.redeploy.available; sha and branch come from the plan it keeps).
  'deploy.run': z.tuple([IdSchema, z.object({ confirmation: z.string().max(200).optional(), redeploy: z.literal(true).optional() }).strict().optional()]),
  'deploy.runs': id,
  'jobs.list': none,
  'jobs.subscribe': none,
  'jobs.events': z.tuple([IdSchema, z.number().int().nonnegative().optional()]),
  'jobs.cancel': id,
  // Saved job logs (T70): a job id only; main maps it to its file (no path either way). A selection is bounded text.
  'logs.list': none,
  'logs.read': id,
  'logs.reveal': id,
  'logs.copy': z.tuple([IdSchema, z.object({ selection: z.string().min(1).max(LOG_COPY_MAX_CHARS).optional() }).strict().optional()]),
  // Settings › Templates (T76): form values only (core's schema; never a path outside the repository, commands are argv).
  // A masked repository URL sent back keeps the stored one (main); an id names the template to replace.
  'templates.list': none,
  'templates.save': z.tuple([TemplateDraftSchema]),
  'templates.remove': id,
  'templates.check': z.tuple([TemplateDraftSchema]),
  // Site updates (T78): a site id or nothing. Main reads the cache or queues the read-only check; data dir, SSH identity
  // and pins come from main (no path, host or option from here).
  'siteUpdates.cached': id,
  'siteUpdates.overview': none,
  'siteUpdates.check': id,
  // Auto-update: no arguments (the "Check for updates automatically" toggle is a settings.update boolean).
  'update.status': none,
  'update.check': none,
  'update.restart': none,
  'shell.open': z.tuple([ShellTargetSchema]),
  // T64: a site link only; main checks it, then builds the "Open in ▸" menu from its own browser list (no bundle id from here).
  // T74: or WP Admin (a site id, at most a listed login): main builds its URL once a browser is picked.
  'shell.showOpenInMenu': z.tuple([SiteLinkTargetSchema]),
  'shell.openTheme': z.tuple([IdSchema, z.object({ target: z.enum(['finder', 'terminal']) }).strict()]),
};

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void;
  removeHandler(channel: string): void;
}

export interface IpcEventLike {
  senderFrame?: { url: string } | null;
}

export interface RegisterIpcOptions {
  /** Only our own renderer may call in (checked on every call). */
  isTrustedSender(url: string | undefined): boolean;
  /** Called with a method's first argument after a successful `jobs.subscribe` (per-window bookkeeping). */
  onSubscribe?: (event: IpcEventLike) => void;
}

function validationError(message: string): SerializedError {
  return { name: 'ValidationError', code: 'INVALID_INPUT', message };
}

/** Validate and run one call. Exported for tests. */
export async function dispatch(
  service: NavetteService,
  method: ServiceMethod,
  rawArgs: unknown[],
): Promise<IpcResult<unknown>> {
  const schema = ARG_SCHEMAS[method] as z.ZodType<unknown[]>;
  const expected = schema instanceof z.ZodTuple ? (schema.def.items as unknown[]).length : rawArgs.length;
  if (rawArgs.length > expected) {
    return { ok: false, error: validationError(`${method}: expected at most ${expected} argument(s), got ${rawArgs.length}`) };
  }
  // Pad trailing optional arguments so tuples with optional elements validate.
  const args = [...rawArgs, ...Array<undefined>(Math.max(0, expected - rawArgs.length)).fill(undefined)];
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, error: validationError(`${method}: ${z.prettifyError(parsed.error)}`) };
  }
  const [ns, name] = method.split('.') as [keyof NavetteService, string];
  const target = service[ns] as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  try {
    const value = await target[name]!(...parsed.data);
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: serializeError(err) };
  }
}

export function registerIpc(ipcMain: IpcMainLike, service: NavetteService, opts: RegisterIpcOptions): () => void {
  for (const method of SERVICE_METHODS) {
    ipcMain.handle(channelFor(method), async (event, ...args) => {
      if (!opts.isTrustedSender(event.senderFrame?.url)) {
        return { ok: false, error: { name: 'SecurityError', code: 'UNTRUSTED_SENDER', message: 'Untrusted IPC sender' } };
      }
      const result = await dispatch(service, method, args);
      if (method === 'jobs.subscribe' && result.ok) opts.onSubscribe?.(event);
      return result;
    });
  }
  return () => {
    for (const method of SERVICE_METHODS) ipcMain.removeHandler(channelFor(method));
  };
}
