import { z } from 'zod';
import {
  AbsolutePathSchema,
  HttpUrlSchema,
  IdSchema,
  IsoDateSchema,
  MAJOR_MINOR_RE,
  SlugSchema,
  WPE_INSTALL_RE,
} from './common.js';
import { sshOptionValueIssue } from './ssh-option-value.js';

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

/** ssh option names (`-o Name=value`): letters/digits only, so they can never smuggle extra args. */
const SSH_OPTION_NAME_RE = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * An ssh user or host name (generic SSH hosts, WP Engine gateway override) must never start with `-`, which
 * ssh (and rsync's remote spec) would read as an option (`-oProxyCommand=…`, `-F…`). Not a rule of the
 * stored schemas (SshHostSchema, WpEngineGatewaySchema): an environment saved by an earlier build with such
 * a name must not make the whole registry unreadable. It is refused where a host is created or edited
 * (hostEditIssues, EnvironmentEditSchema) and where it is tested or used (resolveSshEndpoint:
 * SSH_UNSAFE_REMOTE_ARG).
 */
const SSH_NAME_DASH_MESSAGE = 'must not start with "-" (ssh would read it as an option)';

/**
 * Which ssh identity a host uses:
 * - `navette`: Navette's own key (1Password agent + `~/.navette/ssh/wpengine.pub`) through a
 *   Navette-owned ssh config (`ssh -F ~/.navette/ssh/config`); the user's `~/.ssh/config` is not read.
 * - `system`: the user's `~/.ssh/config` and agent, as-is.
 */
export const SshIdentityModeSchema = z.enum(['navette', 'system']);

/**
 * Extra ssh settings for a host. Real hosts normally need none: WP Engine hosts use Navette's own
 * identity, generic SSH hosts the user's `~/.ssh/config` and agent (see `identity`). Test hosts set an
 * identity file and options such as
 * `{ IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' }`.
 */
export const SshConnectionOptionsSchema = z.object({
  /**
   * Default: `navette` for `wpengine` hosts, `system` for `ssh` hosts. Ignored when `identityFile`
   * is set (that host keeps its explicit key, ssh config as-is).
   */
  identity: SshIdentityModeSchema.optional(),
  /** Private key path (`~` allowed). Adds `-i <file> -o IdentitiesOnly=yes`. */
  identityFile: z.string().min(1).optional(),
  /**
   * `-o Name=value` options; they take precedence over Navette's defaults. ssh reads a value as a config
   * line (words split on whitespace, `"…"`, `'…'` and `\ ` honoured); Navette passes it as it is, except the
   * value of a path option (UserKnownHostsFile, IdentityAgent, ControlPath…) with spaces, or an apostrophe in
   * a name (`Alex's`), and no quoting of its own (a `"`, a `\`, or an apostrophe that starts a word or a path
   * segment), which is double-quoted as ONE path (`/a b/kh`), unless it is a list of known_hosts files
   * (sshOptionValue in ssh-option-value.ts):
   * - UserKnownHostsFile / GlobalKnownHostsFile: a value whose every word starts like a path (`/`, `~`, `%`,
   *   `$`, `.`: `~/.navette/kh ~/.ssh/known_hosts`) stays that list, so a single path whose later word starts
   *   like a path (`/srv/my .keys/kh`, a folder `my .keys`) must be quoted or escaped, as in ssh_config. A
   *   list naming `none` is passed as it is (ssh refuses it: `none` must be alone). An unquoted value whose
   *   later word starts like a path but not every word does (`~/Library/Application Support/x/kh
   *   ~/.ssh/known_hosts`) is ambiguous: refused when edited (hostEditIssues) and used (resolveSshEndpoint),
   *   never guessed. To mix a path with spaces into a list, quote or escape it (`"/a b/kh" /c/kh`,
   *   `/a\ b/kh /c/kh`).
   * - A path containing an apostrophe works for ssh (connection test, WP-CLI, database) but cannot be used for
   *   file pulls and pushes over rsync, whose `-e` command line cannot carry it (SSH_UNQUOTABLE_ARG): use a
   *   path without one, or a symlink to it.
   * Ambiguous values are not refused here: sites.json must always load.
   */
  options: z
    .record(
      z.string().regex(SSH_OPTION_NAME_RE, 'ssh option names are letters/digits only'),
      z.string().refine((v) => !/[\r\n\0]/.test(v), 'ssh option values must be single-line'),
    )
    .optional(),
});

/**
 * Override of the WP Engine SSH Gateway endpoint (tests point it at the `ssh-wp` container). A leading `-` in
 * `host` / `user` is refused when edited (hostEditIssues), not when stored.
 */
export const WpEngineGatewaySchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  /** Default: the install name. */
  user: z.string().min(1).optional(),
});

export const WpEngineHostSchema = z.object({
  type: z.literal('wpengine'),
  /**
   * SSH install name (`<install>@<install>.ssh.wpengine.net`, root `/sites/<install>`).
   * Optional on purpose: imported environments whose install could not be determined are kept
   * with `install` unset and must be completed (UI / WPE API) before any sync is allowed.
   * See `environmentNeedsInstall()`.
   */
  install: z.string().regex(WPE_INSTALL_RE, 'invalid WP Engine install name').optional(),
  /** WP Engine *site* id (groups the prod/stg/dev installs). */
  wpeSiteId: z.string().min(1).optional(),
  /** WP Engine account id (for API calls). */
  wpeAccountId: z.string().min(1).optional(),
  /** Default `<install>@<install>.ssh.wpengine.net:22`. */
  gateway: WpEngineGatewaySchema.optional(),
  ssh: SshConnectionOptionsSchema.optional(),
});

/** A leading `-` in `host` / `user` is refused when edited (hostEditIssues), not when stored. */
export const SshHostSchema = z.object({
  type: z.literal('ssh'),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().min(1),
  /** WordPress root on the remote (absolute). */
  root: AbsolutePathSchema,
  wpCliPath: z.string().min(1).optional(),
  ssh: SshConnectionOptionsSchema.optional(),
});

export const SftpHostSchema = z.object({
  type: z.literal('sftp'),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().min(1),
  root: AbsolutePathSchema,
  /** Keychain reference for the password (never the password itself). */
  secretRef: z.string().min(1),
  /** Public URL of the docroot, needed to reach the temporary PHP DB bridge. */
  publicUrl: HttpUrlSchema,
  /**
   * Allow a plain `http:` publicUrl on a non-loopback host (the database then travels unencrypted).
   * Never honoured for a protected environment.
   */
  allowInsecureHttp: z.boolean().optional(),
});

/** FTP security: explicit FTPS (AUTH TLS, default), implicit FTPS (TLS from the first byte), or plain FTP (opt-in). */
export const FtpSecuritySchema = z.enum(['ftps-explicit', 'ftps-implicit', 'plain']);

export const FtpHostSchema = z
  .object({
    type: z.literal('ftp'),
    host: z.string().min(1),
    /** Default 21, or 990 for `ftps-implicit`. */
    port: z.number().int().min(1).max(65535).optional(),
    user: z.string().min(1),
    root: AbsolutePathSchema,
    /** Keychain / 1Password reference for the password (never the password itself). */
    secretRef: z.string().min(1),
    /** Public URL of the docroot, needed to reach the temporary PHP DB bridge. */
    publicUrl: HttpUrlSchema,
    /** Default `ftps-explicit`. Passive mode only; FTPS protects the data connections too (PROT P). */
    security: FtpSecuritySchema.optional(),
    /**
     * Required for `security: 'plain'` (password and files unencrypted). Honoured on any environment,
     * protected ones included (T120): never silently, every plan, sync and connection test on plain FTP
     * warns (`securityWarnings`, one WARN log line per job), and nothing ever falls back from FTPS to plain.
     */
    allowInsecureFtp: z.boolean().optional(),
    /** As for SFTP: allow a plain `http:` publicUrl on a non-loopback host (never for a protected environment). */
    allowInsecureHttp: z.boolean().optional(),
  })
  .refine((h) => h.security !== 'plain' || h.allowInsecureFtp === true, {
    message: "security 'plain' requires allowInsecureFtp: true",
    path: ['allowInsecureFtp'],
  });

export const HostSchema = z.discriminatedUnion('type', [WpEngineHostSchema, SshHostSchema, SftpHostSchema, FtpHostSchema]);

/**
 * A structured security warning (contract ftp-transport changes, T120) on a sync plan, its result and
 * history entry, and an FTP connection test. `PLAIN_FTP`: the environment uses plain FTP (message:
 * PLAIN_FTP_WARNING).
 */
export const SecurityWarningSchema = z.object({ code: z.literal('PLAIN_FTP'), message: z.string() });

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/**
 * Git branch names Navette accepts: what `git check-ref-format --branch` accepts, minus names starting
 * with `-` (so a branch can never be read as a command-line option by git or gh).
 */
export function isSafeGitBranchName(b: string): boolean {
  return (
    b.length > 0 &&
    b.length <= 255 &&
    b !== '@' &&
    !b.startsWith('-') &&
    !b.startsWith('/') &&
    !b.endsWith('/') &&
    !b.endsWith('.') &&
    !b.endsWith('.lock') &&
    !b.includes('..') &&
    !b.includes('//') &&
    !b.includes('@{') &&
    !b.split('/').some((part) => part.startsWith('.')) &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x20\x7f~^:?*[\\]/.test(b)
  );
}

/** Docroot-relative path of git-deployed code (`wp-content/themes/acme`): no leading `/`, no `..`, not the docroot itself. */
export const CodePathSchema = z
  .string()
  .min(1)
  .max(500)
  // eslint-disable-next-line no-control-regex
  .refine((p) => !/[\x00-\x1f\x7f\\]/.test(p), 'must be a plain relative path (no control characters or backslashes)')
  .refine((p) => !p.startsWith('/'), 'must be relative to the docroot')
  .refine((p) => !p.split('/').includes('..'), 'must not contain ".." segments')
  .refine((p) => !['', '.'].includes(p.replace(/^(\.\/)+/, '').replace(/\/+$/, '')), 'must name a folder or file under the docroot');

export const CodeDeploySchema = z.object({
  method: z.literal('git'),
  /** GitHub repository, `owner/name` (https / ssh / git@ URLs of it are understood too). */
  repo: z.string().min(1),
  /** Branch whose pushes the GitHub Action deploys to this environment. */
  branch: z.string().min(1).refine(isSafeGitBranchName, 'invalid git branch name'),
  /**
   * Code paths owned by the repo, relative to the docroot (`wp-content/themes/acme`). File pushes exclude them.
   * Absent: detected (git checkouts of `repo` under the local docroot, see deploy/paths.ts).
   */
  paths: z.array(CodePathSchema).optional(),
  /** GitHub Actions workflow (file name such as `deploy.yml`, or its name) that deploys; absent: detected. */
  workflow: z
    .string()
    .min(1)
    .max(200)
    // eslint-disable-next-line no-control-regex
    .refine((w) => !/[\x00-\x1f\x7f]/.test(w), 'invalid workflow name')
    .optional(),
});

export const EnvironmentSchema = z.object({
  id: IdSchema,
  /** 'production' | 'staging' | 'development' | custom */
  name: z.string().min(1).max(64),
  /**
   * Public URL of the environment (search-replace source/target).
   * Optional: when unknown it is resolved at sync time (`wp option get home`) and stored after a
   * successful sync when a registry is given (see `SiteRegistry.setEnvironmentUrlIfUnset`).
   */
  url: HttpUrlSchema.optional(),
  /**
   * Where `url` came from: 'sync' = the remote home read during a successful sync. Absent = typed by
   * the user or imported. `SiteRegistry.updateEnvironment` clears it when a patch sets `url`.
   */
  urlSource: z.literal('sync').optional(),
  host: HostSchema,
  codeDeploy: CodeDeploySchema.optional(),
  /** Production defaults to true: push requires typed confirmation. */
  protected: z.boolean().optional(),
});

/**
 * What a host as created or edited breaks that the stored schema lets through: an ssh user or host starting
 * with `-` (`ssh` hosts, the WP Engine gateway override; see SSH_NAME_DASH_MESSAGE), and an ssh option value
 * Navette cannot pass unambiguously (an unquoted known_hosts list mixing a path with spaces and other files,
 * see sshOptionValueIssue). Paths are under the host.
 */
export function hostEditIssues(host: Host): Array<{ path: string[]; message: string }> {
  const issues: Array<{ path: string[]; message: string }> = [];
  const check = (value: string | undefined, at: string[]): void => {
    if (value?.startsWith('-')) issues.push({ path: at, message: SSH_NAME_DASH_MESSAGE });
  };
  if (host.type === 'ssh') {
    check(host.host, ['host']);
    check(host.user, ['user']);
  } else if (host.type === 'wpengine' && host.gateway) {
    check(host.gateway.host, ['gateway', 'host']);
    check(host.gateway.user, ['gateway', 'user']);
  }
  if (host.type === 'ssh' || host.type === 'wpengine') {
    for (const [name, value] of Object.entries(host.ssh?.options ?? {})) {
      const message = sshOptionValueIssue(name, value);
      if (message !== undefined) issues.push({ path: ['ssh', 'options', name], message });
    }
  }
  return issues;
}

/**
 * An environment as created or edited (SiteRegistry.addSites / addEnvironment / updateEnvironment of its
 * host, a new site cloned from an environment): EnvironmentSchema plus hostEditIssues. Never used to read
 * the registry, so one environment saved by an earlier build cannot make every site unreadable; that one
 * fails when it is used (resolveSshEndpoint: SSH_UNSAFE_REMOTE_ARG) and can be fixed by editing its host.
 */
export const EnvironmentEditSchema = EnvironmentSchema.superRefine(refineEnvironmentEdit);

/** The superRefine of EnvironmentEditSchema, for other shapes of an edited environment (`{ host }` at least). */
export function refineEnvironmentEdit(env: { host: Host }, ctx: z.RefinementCtx): void {
  for (const issue of hostEditIssues(env.host)) ctx.addIssue({ code: 'custom', path: ['host', ...issue.path], message: issue.message });
}

// ---------------------------------------------------------------------------
// Site
// ---------------------------------------------------------------------------

export const RuntimeSchema = z.object({
  provider: z.literal('ddev'),
  php: z.string().regex(MAJOR_MINOR_RE, 'php must be major.minor'),
  database: z.object({
    type: z.enum(['mysql', 'mariadb']),
    version: z.string().regex(MAJOR_MINOR_RE, 'database version must be major.minor'),
  }),
  webserver: z.enum(['nginx-fpm', 'apache-fpm']),
});

export const ImportedFromSchema = z.object({
  tool: z.literal('local'),
  localSiteId: z.string().min(1),
  /** Local's `<name>.local` domain (needed for search-replace when migrating Local's DB). */
  localDomain: z.string().min(1).optional(),
  importedAt: IsoDateSchema.optional(),
  /**
   * Local's own folder for the site, set once adopt copied it into the sites root (`root` is then
   * the copy). Local's folder is only ever read (database extraction).
   */
  localRoot: AbsolutePathSchema.optional(),
  /** When adopt finished (same value as `adoptedAt` in the copy's `.ddev/navette.json`). */
  adoptedAt: IsoDateSchema.optional(),
});

/**
 * Last active theme WordPress reported (`wp option get stylesheet` / `template`), cached so a
 * stopped site still knows its real theme. Folder names under `<docroot>/wp-content/themes/`.
 */
export const SiteThemeSchema = z.object({
  /** Active theme folder (the child theme when one is active). */
  stylesheet: z.string().min(1).max(200),
  /** Parent theme folder, when the active theme is a child theme. */
  template: z.string().min(1).max(200).optional(),
  detectedAt: IsoDateSchema,
});

export const SiteSchema = z
  .object({
    id: IdSchema,
    slug: SlugSchema,
    name: z.string().min(1),
    /** ~/LocalSites/<folder> (absolute, `~` expanded). */
    root: AbsolutePathSchema,
    /** root + '/app/public' */
    docroot: AbsolutePathSchema,
    /** https://<slug>.ddev.site[:<router https port>] (8443 while Local holds 443; no port on 443). */
    localUrl: HttpUrlSchema,
    runtime: RuntimeSchema,
    environments: z.array(EnvironmentSchema),
    importedFrom: ImportedFromSchema.optional(),
    /** Cached WordPress answer for the active theme (see sites/theme.ts). */
    theme: SiteThemeSchema.optional(),
    createdAt: IsoDateSchema.optional(),
    updatedAt: IsoDateSchema.optional(),
  })
  .superRefine((site, ctx) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    site.environments.forEach((env, i) => {
      if (ids.has(env.id)) {
        ctx.addIssue({ code: 'custom', path: ['environments', i, 'id'], message: `duplicate environment id "${env.id}"` });
      }
      if (names.has(env.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['environments', i, 'name'],
          message: `duplicate environment name "${env.name}"`,
        });
      }
      ids.add(env.id);
      names.add(env.name);
    });
  });

export type SshIdentityMode = z.infer<typeof SshIdentityModeSchema>;
export type SshConnectionOptions = z.infer<typeof SshConnectionOptionsSchema>;
export type WpEngineGateway = z.infer<typeof WpEngineGatewaySchema>;
export type WpEngineHost = z.infer<typeof WpEngineHostSchema>;
export type SshHost = z.infer<typeof SshHostSchema>;
export type SftpHost = z.infer<typeof SftpHostSchema>;
export type FtpHost = z.infer<typeof FtpHostSchema>;
export type Host = z.infer<typeof HostSchema>;
export type SecurityWarning = z.infer<typeof SecurityWarningSchema>;
export type CodeDeploy = z.infer<typeof CodeDeploySchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;
export type Runtime = z.infer<typeof RuntimeSchema>;
export type ImportedFrom = z.infer<typeof ImportedFromSchema>;
export type SiteTheme = z.infer<typeof SiteThemeSchema>;
export type Site = z.infer<typeof SiteSchema>;

/** True when an environment cannot be synced yet because its WP Engine install name is unknown. */
export function environmentNeedsInstall(env: Environment): boolean {
  return env.host.type === 'wpengine' && !env.host.install;
}

/** Default protection: production environments require typed confirmation on push. */
export function isEnvironmentProtected(env: Environment): boolean {
  return env.protected ?? env.name === 'production';
}
