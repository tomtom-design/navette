/*
 * Apply a site template (contract: .teams/shared/CONTRACTS.md#site-templates) to a newly created site,
 * before its first use. Steps, each a `ctx.step(TEMPLATE_STEPS[id])`:
 *
 *   clone       git clone --depth 1 [--branch <b>] into a temp dir (always removed): no hooks
 *               (core.hooksPath=/dev/null), no submodules, no LFS smudge, https/ssh/file transports only
 *   theme       <clone>/<themePath> -> <docroot>/wp-content/themes/<slug> (must not exist yet)
 *   plugins     <clone>/wp-content/plugins/*    -> the site's plugins, never overwriting anything
 *   mu-plugins  <clone>/wp-content/mu-plugins/* -> the site's mu-plugins, never overwriting anything
 *   replace     find -> with ({slug}, {name}, {localUrl}) in the theme's text files matching the globs
 *   git         fresh: git init + one initial commit in the theme folder (never a remote, never pushed)
 *   commands    the template's argv arrays, in the theme folder on the host (spawn, no shell, timeout)
 *   activate    wp theme activate <slug>, wp plugin activate <plugins…> (LocalTarget.wp: writes)
 *
 * Safety: the theme path must resolve inside the clone and the destination inside the docroot (symlinks
 * resolved); symlinks pointing outside the clone are never copied; files are created exclusively
 * (COPYFILE_EXCL / non-recursive mkdir) so nothing of the site is ever overwritten. Commands come only
 * from the template, never from the cloned repository.
 *
 * A failed step stops the job with TEMPLATE_STEP_FAILED (`details: { step, reason, steps, themeDir }`).
 * The site stays usable: the theme is only activated by the last step, and a theme folder left half
 * copied by a failed `theme` step is removed. The temp clone is removed in every case.
 */
import { constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { access, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../errors.js';
import type { Job, JobContext, JobManager, LogSink } from '../jobs/index.js';
import type { LocalTarget, RuntimeProvider } from '../runtime/types.js';
import { findExecutable } from '../secrets/process.js';
import { siteJobKey, withSiteLock } from '../sync/history.js';
import type { Site } from '../types/site.js';
import { exec, formatCommand } from '../util/exec.js';
import { isPathInside } from '../util/paths.js';
import { parseSiteTemplate } from './templates.js';
import type { SiteTemplate } from './templates.js';

export type TemplateStepId = 'clone' | 'theme' | 'plugins' | 'mu-plugins' | 'replace' | 'git' | 'commands' | 'activate';

/** Run order. */
export const TEMPLATE_STEP_IDS: readonly TemplateStepId[] = ['clone', 'theme', 'plugins', 'mu-plugins', 'replace', 'git', 'commands', 'activate'];

/** Stable step titles: the job's `step-start.title` is exactly one of these (details go to log lines). */
export const TEMPLATE_STEPS: Record<TemplateStepId, string> = {
  clone: 'Clone the template repository',
  theme: 'Copy the theme',
  plugins: 'Copy the plugins',
  'mu-plugins': 'Copy the must-use plugins',
  replace: 'Apply the replacements',
  git: 'Start a fresh git repository',
  commands: 'Run the template commands',
  activate: 'Activate the theme and plugins',
};

export const TEMPLATE_JOB_KIND = 'site.template';

export interface TemplateStepResult {
  id: TemplateStepId;
  status: 'ok' | 'skipped' | 'failed';
  detail?: string;
}

export interface TemplateResult {
  /** Every step, in run order. */
  steps: TemplateStepResult[];
  /** `<docroot>/wp-content/themes/<slug>`. */
  themeDir: string;
  /** Copied from the template (site-templates contract): absent when the template has none. */
  notes?: string;
  /** Copied from the template: absent when the template has none. Not present on a TEMPLATE_STEP_FAILED error's details. */
  manualSteps?: string[];
}

export interface TemplateInputs {
  /** Theme folder name (and `{slug}`). */
  slug: string;
  /** `{name}`, e.g. the theme's display name. */
  name: string;
}

export interface TemplateToolOptions {
  /** Environment of git and the commands, merged over process.env (tests isolate git config here). */
  processEnv?: NodeJS.ProcessEnv;
  /** git binary (default `git`). */
  git?: string;
  /** Parent of the temporary clone (default the OS temp dir). */
  tmpDir?: string;
  /** Clone timeout (default 10 min). */
  cloneTimeoutMs?: number;
  /**
   * Absolute directories searched first for the git binary (clone, check, fresh repo) and each
   * template command's executable, before PATH and the fallback dirs (unchanged). Also prepended,
   * after the program's own folder, to the PATH given to the spawned commands. A directory that
   * does not exist is silently ignored; a relative entry, an empty string or one containing
   * `path.delimiter` throws TEMPLATE_INVALID before anything runs.
   */
  extraPath?: readonly string[];
}

export interface ApplyTemplateOptions extends TemplateToolOptions {
  runtime: Pick<RuntimeProvider, 'localTarget'>;
  /** Navette data dir: the site lock lives there. */
  dataDir: string;
  /** Directories searched for a command after PATH (default Homebrew's; tests pass []). */
  fallbackDirs?: readonly string[];
  /** Timeout of each template command (default 30 min). */
  commandTimeoutMs?: number;
}

/** Text files bigger than this are left alone by the replacements. */
export const TEMPLATE_REPLACE_MAX_BYTES = 2 * 1024 * 1024;
/** Author of the initial commit when git config has none. */
export const TEMPLATE_GIT_AUTHOR = { name: 'Navette', email: 'navette@example.invalid' } as const;

const COMMAND_FALLBACK_DIRS: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'];
const THEME_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MIN = 60_000;

// ---------------------------------------------------------------------------
// extraPath
// ---------------------------------------------------------------------------

/** Each entry must be an absolute directory with no `path.delimiter` in it. Called before anything runs. */
function validateExtraPath(extraPath: readonly string[] | undefined): void {
  for (const p of extraPath ?? []) {
    if (!path.isAbsolute(p)) throw new NavetteError('TEMPLATE_INVALID', `extraPath entry "${p}" is not an absolute path`);
    if (p.includes(path.delimiter)) throw new NavetteError('TEMPLATE_INVALID', `extraPath entry "${p}" contains "${path.delimiter}"`);
  }
}

/** `name` found directly in one of `dirs`, searched in order (same executability check as `findExecutable`); else undefined. */
async function findInDirs(name: string, dirs: readonly string[]): Promise<string | undefined> {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // not here: a missing extraPath dir is silently ignored
    }
  }
  return undefined;
}

/** `o.git` (or `git`) resolved against `o.extraPath` first; otherwise unchanged (PATH resolves a bare name as before). */
async function resolveGit(o: TemplateToolOptions): Promise<string> {
  const git = o.git ?? 'git';
  if (path.isAbsolute(git)) return git;
  return (await findInDirs(git, o.extraPath ?? [])) ?? git;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Variables that would point git at another repository or index (e.g. inherited from a hook). */
const GIT_REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX'];

function gitEnv(o: TemplateToolOptions): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...o.processEnv };
  for (const k of GIT_REPO_VARS) env[k] = undefined;
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ALLOW_PROTOCOL: 'https:ssh:file',
    LC_ALL: 'C',
  };
}

/**
 * Credentials in an http/https URL, redacted from every log line and error: the password, and the
 * username when it is at least 8 characters long (raw and percent-decoded, each when different from
 * the other). A token is always long; an ordinary username (`git`, `oauth2`, …) is short, so this
 * length gate keeps those common words out of the redaction list instead of blanking them from every
 * log line. ssh://, scp-like (`git@host:path`) and local paths return []: an ssh user is not a secret.
 */
export function urlSecrets(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return [];
  // A malformed %-sequence (`%zz`) makes decodeURIComponent throw: keep the raw form only.
  const decoded = (v: string): string => {
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };
  const secrets = [u.password, u.password ? decoded(u.password) : ''];
  if (u.username.length >= 8) secrets.push(u.username, decoded(u.username));
  return [...new Set(secrets.filter(Boolean))];
}

/** The URL for display: an http/https URL's userinfo (username and/or password), if any, replaced by `***`. */
export function displayRepoUrl(url: string): string {
  try {
    const u = new URL(url);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && (u.username || u.password)) {
      u.username = '***';
      u.password = '';
      return u.toString();
    }
  } catch {
    // scp-like or a local path: nothing to hide
  }
  return url;
}

/** Shallow clone of the template's branch into `dest` (which must not exist). */
async function cloneTemplate(
  template: SiteTemplate,
  dest: string,
  o: TemplateToolOptions & { log?: LogSink; signal?: AbortSignal },
): Promise<void> {
  const args = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'submodule.recurse=false',
    'clone', '--depth', '1', '--single-branch', '--no-tags', '--no-recurse-submodules',
    ...(template.repo.branch ? ['--branch', template.repo.branch] : []),
    '--', template.repo.url, dest,
  ];
  await exec(await resolveGit(o), args, {
    env: gitEnv(o),
    redact: urlSecrets(template.repo.url),
    ...(o.log ? { log: o.log } : {}),
    logCommand: o.log !== undefined,
    ...(o.signal ? { signal: o.signal } : {}),
    stdoutLevel: 'debug',
    stderrLevel: 'debug',
    timeoutMs: o.cloneTimeoutMs ?? 10 * MIN,
    killProcessGroup: true, // git spawns ssh / remote helpers
  });
}

/** `<clone>/<rel>` resolved (symlinks too) when it exists inside the clone; undefined when missing; throws when it escapes. */
async function resolveInClone(cloneReal: string, rel: string): Promise<string | undefined> {
  let real: string;
  try {
    real = await realpath(path.join(cloneReal, rel));
  } catch {
    return undefined;
  }
  if (!isPathInside(real, cloneReal)) throw new NavetteError('TEMPLATE_UNSAFE_PATH', `${rel} points outside the repository`);
  return real;
}

// ---------------------------------------------------------------------------
// Copies: exclusive creates only (never overwrite), symlinks checked
// ---------------------------------------------------------------------------

interface CopyStats {
  files: number;
  links: number;
  /** Repository-relative paths not copied, with why. */
  skipped: string[];
}

interface CopyRoots {
  /** realpath of the clone. */
  clone: string;
  /** realpath of the folder being copied (theme, plugins, mu-plugins). */
  subtree: string;
}

const EXISTS = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'EEXIST';

/** Copy the contents of `srcDir` into the existing, empty `dstDir`. `.git` entries are never copied. */
async function copyDirContents(srcDir: string, dstDir: string, roots: CopyRoots, stats: CopyStats, signal: AbortSignal): Promise<void> {
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const e of entries) await copyEntry(e, srcDir, dstDir, roots, stats, signal);
}

async function copyEntry(e: Dirent, srcDir: string, dstDir: string, roots: CopyRoots, stats: CopyStats, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Cancelled');
  if (e.name === '.git') return;
  const src = path.join(srcDir, e.name);
  const dst = path.join(dstDir, e.name);
  const rel = path.relative(roots.clone, src);
  if (e.isDirectory()) {
    await mkdir(dst); // not recursive: EEXIST rather than merging into something that exists
    await copyDirContents(src, dst, roots, stats, signal);
  } else if (e.isFile()) {
    await copyFile(src, dst, constants.COPYFILE_EXCL);
    stats.files++;
  } else if (e.isSymbolicLink()) {
    await copyLink(src, dst, rel, roots, stats);
  } else {
    stats.skipped.push(`${rel} (not a regular file)`);
  }
}

/**
 * A symlink is copied only when it stays in the repository: as a symlink when it is relative and stays in
 * the copied folder, as the file it points to otherwise. Links leaving the clone, dangling links and
 * links to folders elsewhere in the clone are skipped.
 */
async function copyLink(src: string, dst: string, rel: string, roots: CopyRoots, stats: CopyStats): Promise<void> {
  const text = await readlink(src);
  let real: string;
  try {
    real = await realpath(src);
  } catch {
    stats.skipped.push(`${rel} (dangling symlink)`);
    return;
  }
  if (!isPathInside(real, roots.clone)) {
    stats.skipped.push(`${rel} (symlink pointing outside the repository)`);
    return;
  }
  const lexical = path.resolve(path.dirname(src), text);
  if (!path.isAbsolute(text) && isPathInside(real, roots.subtree) && isPathInside(lexical, roots.subtree)) {
    await symlink(text, dst);
    stats.links++;
    return;
  }
  if ((await stat(real)).isFile()) {
    await copyFile(real, dst, constants.COPYFILE_EXCL);
    stats.files++;
    return;
  }
  stats.skipped.push(`${rel} (symlink to a folder outside ${path.relative(roots.clone, roots.subtree) || 'the theme'})`);
}

/**
 * Copy each top-level entry of `srcDir` into `dstDir` unless the site already has one with that name
 * (kept as is: a plugin is never merged into or overwritten).
 */
async function copyMissingEntries(
  srcDir: string,
  dstDir: string,
  roots: CopyRoots,
  signal: AbortSignal,
): Promise<{ added: string[]; kept: string[]; stats: CopyStats }> {
  const stats: CopyStats = { files: 0, links: 0, skipped: [] };
  const added: string[] = [];
  const kept: string[] = [];
  for (const e of await readdir(srcDir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const exists = await lstat(path.join(dstDir, e.name)).then(() => true, () => false);
    if (exists) {
      kept.push(e.name);
      continue;
    }
    try {
      await copyEntry(e, srcDir, dstDir, roots, stats, signal);
      added.push(e.name);
    } catch (err) {
      if (!EXISTS(err)) throw err;
      kept.push(e.name); // appeared meanwhile: still never overwritten
    }
  }
  return { added, kept, stats };
}

/** realpath of `<docroot>/<rel>` when it exists and stays inside the docroot. */
async function docrootDir(docrootReal: string, rel: string, opts: { create?: boolean } = {}): Promise<string> {
  const p = path.join(docrootReal, rel);
  if (opts.create) {
    const parent = await realpath(path.dirname(p));
    if (!isPathInside(parent, docrootReal)) throw new NavetteError('TEMPLATE_UNSAFE_PATH', `${path.dirname(rel)} points outside the docroot`);
    await mkdir(path.join(parent, path.basename(p))).catch((err: unknown) => {
      if (!EXISTS(err)) throw err;
    });
  }
  let real: string;
  try {
    real = await realpath(p);
  } catch {
    throw new NavetteError('TEMPLATE_NO_WORDPRESS', `the site has no ${rel} folder: is WordPress installed?`);
  }
  if (!isPathInside(real, docrootReal) || !(await stat(real)).isDirectory()) {
    throw new NavetteError('TEMPLATE_UNSAFE_PATH', `${rel} is not a folder inside the docroot`);
  }
  return real;
}

// ---------------------------------------------------------------------------
// Replacements
// ---------------------------------------------------------------------------

/** `{slug}`, `{name}`, `{localUrl}` in a replacement's `with`. */
export function expandTemplatePlaceholders(text: string, values: { slug: string; name: string; localUrl: string }): string {
  return text.replace(/\{(slug|name|localUrl)\}/g, (_m, key: 'slug' | 'name' | 'localUrl') => values[key]);
}

/** Regular files under `dir` (posix paths relative to it); symlinks, `.git` and `node_modules` are not entered. */
async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      out.push(...(await listFiles(dir, rel)));
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The file's text, or why it is left alone (binary, too big, not UTF-8). */
async function readText(file: string): Promise<{ text: string } | { skip: string }> {
  const st = await lstat(file);
  if (!st.isFile()) return { skip: 'not a regular file' };
  if (st.size > TEMPLATE_REPLACE_MAX_BYTES) return { skip: `bigger than ${TEMPLATE_REPLACE_MAX_BYTES / 1024 / 1024} MB` };
  const buf = await readFile(file);
  if (buf.subarray(0, 8192).includes(0)) return { skip: 'binary' };
  try {
    return { text: utf8.decode(buf) };
  } catch {
    return { skip: 'not UTF-8 text' };
  }
}

/** Apply the template's replacements, in order, to the theme's matching text files. Returns a summary. */
async function applyReplacements(
  themeDir: string,
  template: SiteTemplate,
  values: { slug: string; name: string; localUrl: string },
  ctx: JobContext,
): Promise<string> {
  const files = await listFiles(themeDir);
  const changed = new Set<string>();
  const skipped = new Map<string, string>();
  for (const [i, r] of template.replacements.entries()) {
    const value = expandTemplatePlaceholders(r.with, values);
    const matching = files.filter((f) => r.files.some((g) => path.posix.matchesGlob(f, g)));
    if (matching.length === 0) {
      ctx.warn(`replacement ${i + 1} ("${r.find}"): no file matches ${r.files.join(', ')}`);
      continue;
    }
    let count = 0;
    for (const rel of matching) {
      ctx.throwIfCancelled();
      const file = path.join(themeDir, rel);
      const read = await readText(file);
      if ('skip' in read) {
        skipped.set(rel, read.skip);
        continue;
      }
      const parts = read.text.split(r.find);
      if (parts.length === 1) continue;
      await writeFile(file, parts.join(value));
      count += parts.length - 1;
      changed.add(rel);
      ctx.info(`${rel}: replaced ${parts.length - 1} × "${r.find}"`);
    }
    if (count === 0) ctx.info(`replacement ${i + 1} ("${r.find}"): not found in ${matching.length} matching file(s)`);
  }
  for (const [rel, why] of skipped) ctx.info(`${rel}: left alone (${why})`);
  return `${changed.size} file(s) changed`;
}

// ---------------------------------------------------------------------------
// git fresh, commands, activate
// ---------------------------------------------------------------------------

/** `git init` + `git add -A` + one commit in the theme folder. No remote: nothing is ever pushed. */
async function freshRepo(themeDir: string, template: SiteTemplate, ctx: JobContext, o: TemplateToolOptions): Promise<string> {
  const gitBin = await resolveGit(o);
  const git = (args: string[], okExitCodes?: number[]) =>
    exec(gitBin, ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: themeDir,
      env: gitEnv(o),
      log: ctx,
      signal: ctx.signal,
      stdoutLevel: 'debug',
      stderrLevel: 'debug',
      timeoutMs: 2 * MIN,
      ...(okExitCodes ? { okExitCodes } : {}),
    });
  await git(['init', '-q']);
  await git(['add', '-A']);
  // The user's identity when git config has one, else Navette's fixed (fictional) author.
  const name = (await git(['config', '--get', 'user.name'], [0, 1])).stdout.trim();
  const email = (await git(['config', '--get', 'user.email'], [0, 1])).stdout.trim();
  const ident = [
    ...(name ? [] : ['-c', `user.name=${TEMPLATE_GIT_AUTHOR.name}`]),
    ...(email ? [] : ['-c', `user.email=${TEMPLATE_GIT_AUTHOR.email}`]),
  ];
  await git([...ident, 'commit', '-q', '--no-verify', '--allow-empty', '-m', `Initial commit from the ${template.name} template`]);
  const sha = (await git(['rev-parse', '--short', 'HEAD'])).stdout.trim();
  const who = `${name || TEMPLATE_GIT_AUTHOR.name} <${email || TEMPLATE_GIT_AUTHOR.email}>`;
  ctx.info(`git repository created in the theme folder: initial commit ${sha} by ${who} (no remote)`);
  return `initial commit ${sha}`;
}

/** Each argv of the template, in the theme folder (spawn, no shell), output streamed to the job log. */
async function runCommands(themeDir: string, template: SiteTemplate, ctx: JobContext, opts: ApplyTemplateOptions): Promise<string> {
  const env = { ...process.env, ...opts.processEnv };
  for (const argv of template.commands) {
    ctx.throwIfCancelled();
    const [cmd, ...args] = argv as [string, ...string[]];
    const extraPath = opts.extraPath ?? [];
    const bin = path.isAbsolute(cmd)
      ? cmd
      : (await findInDirs(cmd, extraPath)) ??
        (await findExecutable(cmd, { env, defaultFallbackDirs: COMMAND_FALLBACK_DIRS, ...(opts.fallbackDirs ? { fallbackDirs: opts.fallbackDirs } : {}) }));
    if (!bin) {
      const fallbackDirs = opts.fallbackDirs ?? COMMAND_FALLBACK_DIRS;
      const extra = [...extraPath, ...fallbackDirs];
      throw new NavetteError(
        'TEMPLATE_COMMAND_NOT_FOUND',
        `${cmd} is not installed (not found on PATH${extra.length ? ` nor in ${extra.join(', ')}` : ''}): install it, or change the template's commands`,
      );
    }
    ctx.info(`$ ${formatCommand(cmd, args)}`);
    // The program's own folder first on PATH: `npm` finds the `node` it was installed with.
    const PATH = [path.dirname(bin), ...extraPath, env.PATH].filter(Boolean).join(path.delimiter);
    await exec(bin, args, {
      cwd: themeDir,
      // no inherited GIT_DIR / GIT_INDEX_FILE…: a `prepare` script running git must see the theme's repo
      env: { ...opts.processEnv, ...Object.fromEntries(GIT_REPO_VARS.map((k) => [k, undefined])), PATH },
      log: ctx,
      signal: ctx.signal,
      logCommand: false,
      stdoutLevel: 'info',
      stderrLevel: 'info',
      timeoutMs: opts.commandTimeoutMs ?? 30 * MIN,
      killProcessGroup: true,
    });
  }
  return `${template.commands.length} command(s) run`;
}

async function activate(site: Site, slug: string, template: SiteTemplate, ctx: JobContext, opts: ApplyTemplateOptions): Promise<string> {
  const local: LocalTarget = opts.runtime.localTarget(site);
  const done: string[] = [];
  if (template.activate.theme) {
    await local.wp(['theme', 'activate', slug], ctx, { timeoutMs: 2 * MIN });
    ctx.info(`theme ${slug} activated`);
    done.push(`theme ${slug}`);
  }
  const plugins = template.activate.plugins;
  if (plugins.length > 0) {
    await local.wp(['plugin', 'activate', ...plugins], ctx, { timeoutMs: 5 * MIN });
    ctx.info(`plugins activated: ${plugins.join(', ')}`);
    done.push(`${plugins.length} plugin(s)`);
  }
  return `activated ${done.join(' and ')}`;
}

// ---------------------------------------------------------------------------
// applyTemplate / checkTemplate
// ---------------------------------------------------------------------------

/** Why a step failed: the error's message (an ExecError's carries the command and its last stderr lines). */
function reasonOf(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.trim() || 'unknown error';
}

/**
 * Apply `template` to a newly created site, before its first use: the job body (run it with
 * `exclusiveKey: siteJobKey(site.id)`, see `enqueueApplyTemplate`). Each step runs as
 * `ctx.step(TEMPLATE_STEPS[id], fn, { id })` (job step id = the result's step id) and is reported as
 * `progress(i, 8, { unit: 'step' })`; steps the
 * template turns off are not run and come back as `skipped`.
 *
 * Invalid template or inputs: TEMPLATE_INVALID (nothing written). A failed step: TEMPLATE_STEP_FAILED,
 * `details: { step, reason, steps, themeDir }`; the site stays usable (see the header). The whole job
 * holds the cross-process lock on the site (op `create`: the end of creating it).
 */
export async function applyTemplate(
  site: Site,
  template: SiteTemplate,
  inputs: TemplateInputs,
  ctx: JobContext,
  opts: ApplyTemplateOptions,
): Promise<TemplateResult> {
  const tpl = parseSiteTemplate(template);
  validateExtraPath(opts.extraPath);
  if (!THEME_SLUG_RE.test(inputs.slug)) {
    throw new NavetteError('TEMPLATE_INVALID', `invalid theme slug "${inputs.slug}": lowercase letters, digits, "-" and "_"`);
  }
  if (!inputs.name.trim()) throw new NavetteError('TEMPLATE_INVALID', 'the name cannot be empty');
  for (const s of urlSecrets(tpl.repo.url)) ctx.addSecret(s);
  return await withSiteLock(opts.dataDir, site.id, { op: 'create', jobId: ctx.jobId }, () => apply(site, tpl, inputs, ctx, opts));
}

async function apply(site: Site, tpl: SiteTemplate, inputs: TemplateInputs, ctx: JobContext, opts: ApplyTemplateOptions): Promise<TemplateResult> {
  const themeDir = path.join(site.docroot, 'wp-content', 'themes', inputs.slug);
  const results = new Map<TemplateStepId, TemplateStepResult>();
  const record = (id: TemplateStepId, status: TemplateStepResult['status'], detail?: string): void => {
    results.set(id, { id, status, ...(detail ? { detail } : {}) });
  };
  const ordered = (): TemplateStepResult[] => TEMPLATE_STEP_IDS.map((id) => results.get(id) ?? { id, status: 'skipped', detail: 'not run' });

  let current: TemplateStepId = 'clone';
  const step = async (id: TemplateStepId, fn: () => Promise<string>): Promise<void> => {
    current = id;
    ctx.progress(TEMPLATE_STEP_IDS.indexOf(id), TEMPLATE_STEP_IDS.length, { unit: 'step', message: TEMPLATE_STEPS[id] });
    const detail = await ctx.step(TEMPLATE_STEPS[id], fn, { id }); // job step id = TemplateResult step id
    record(id, 'ok', detail);
  };
  const skip = (id: TemplateStepId, why: string): void => {
    record(id, 'skipped', why);
    ctx.info(`${TEMPLATE_STEPS[id]}: skipped (${why})`);
  };

  let tmp: string | undefined;
  /** The theme folder while the theme step fills it (removed if that step fails). */
  let partialTheme: string | undefined;
  /** realpaths, set by the theme step. */
  let docrootReal = '';
  let themeReal = '';
  try {
    tmp = await mkdtemp(path.join(opts.tmpDir ?? tmpdir(), 'navette-template-'));
    const clone = path.join(tmp, 'repo');
    let cloneReal = '';
    await step('clone', async () => {
      const where = `${displayRepoUrl(tpl.repo.url)}${tpl.repo.branch ? ` (branch ${tpl.repo.branch})` : ''}`;
      ctx.info(`cloning ${where} into a temporary folder`);
      await cloneTemplate(tpl, clone, { ...opts, log: ctx, signal: ctx.signal });
      cloneReal = await realpath(clone);
      const sha = await exec(await resolveGit(opts), ['-C', cloneReal, 'rev-parse', '--short', 'HEAD'], { env: gitEnv(opts), logCommand: false });
      ctx.info(`cloned ${where} at ${sha.stdout.trim()}`);
      return `${where} at ${sha.stdout.trim()}`;
    });

    await step('theme', async () => {
      const src = await resolveInClone(cloneReal, tpl.themePath);
      if (!src || !(await stat(src)).isDirectory()) throw new NavetteError('TEMPLATE_THEME_NOT_FOUND', `${tpl.themePath} is not a folder in the repository`);
      docrootReal = await realpath(site.docroot);
      const themesDir = await docrootDir(docrootReal, 'wp-content/themes');
      const dest = path.join(themesDir, inputs.slug);
      if (!isPathInside(dest, docrootReal)) throw new NavetteError('TEMPLATE_UNSAFE_PATH', `${dest} is outside the docroot`);
      try {
        await mkdir(dest); // not recursive: never into an existing theme
      } catch (err) {
        if (EXISTS(err)) throw new NavetteError('TEMPLATE_THEME_EXISTS', `wp-content/themes/${inputs.slug} already exists: it is left untouched`);
        throw err;
      }
      partialTheme = dest;
      const stats: CopyStats = { files: 0, links: 0, skipped: [] };
      await copyDirContents(src, dest, { clone: cloneReal, subtree: src }, stats, ctx.signal);
      for (const s of stats.skipped) ctx.warn(`not copied: ${s}`);
      partialTheme = undefined; // complete: kept from now on, whatever happens next
      themeReal = dest;
      const detail = `${stats.files} file(s)${stats.links ? ` and ${stats.links} symlink(s)` : ''} copied from ${tpl.themePath} to wp-content/themes/${inputs.slug}`;
      ctx.info(detail);
      return detail;
    });

    for (const [id, rel] of [['plugins', 'wp-content/plugins'], ['mu-plugins', 'wp-content/mu-plugins']] as const) {
      if (!(id === 'plugins' ? tpl.copyPlugins : tpl.copyMuPlugins)) {
        skip(id, `the template does not copy ${rel}`);
        continue;
      }
      current = id; // a symlink escaping the clone fails this step
      const src = await resolveInClone(cloneReal, rel);
      if (!src || !(await stat(src)).isDirectory()) {
        skip(id, `the repository has no ${rel} folder`);
        continue;
      }
      await step(id, async () => {
        const dest = await docrootDir(docrootReal, rel, { create: id === 'mu-plugins' });
        const r = await copyMissingEntries(src, dest, { clone: cloneReal, subtree: src }, ctx.signal);
        for (const s of r.stats.skipped) ctx.warn(`not copied: ${s}`);
        if (r.added.length) ctx.info(`${rel}: added ${r.added.join(', ')}`);
        if (r.kept.length) ctx.info(`${rel}: kept the site's own ${r.kept.join(', ')} (never overwritten)`);
        return `${r.added.length} added, ${r.kept.length} already there (kept)`;
      });
    }

    const values = { slug: inputs.slug, name: inputs.name, localUrl: site.localUrl.replace(/\/+$/, '') };
    if (tpl.replacements.length === 0) skip('replace', 'no replacements in the template');
    else await step('replace', () => applyReplacements(themeReal, tpl, values, ctx));

    if (tpl.gitMode === 'none') skip('git', 'git mode is none');
    else await step('git', () => freshRepo(themeReal, tpl, ctx, opts));

    if (tpl.commands.length === 0) skip('commands', 'no commands in the template');
    else await step('commands', () => runCommands(themeReal, tpl, ctx, opts));

    if (!tpl.activate.theme && tpl.activate.plugins.length === 0) skip('activate', 'nothing to activate');
    else await step('activate', () => activate(site, inputs.slug, tpl, ctx, opts));

    return { steps: ordered(), themeDir, ...(tpl.notes ? { notes: tpl.notes } : {}), ...(tpl.manualSteps?.length ? { manualSteps: tpl.manualSteps } : {}) };
  } catch (err) {
    if (partialTheme) {
      // A half-copied theme is not worth keeping (and would block a retry); only the folder this job created.
      await rm(partialTheme, { recursive: true, force: true }).catch(() => undefined);
    }
    if (ctx.signal.aborted) throw err;
    const reason = reasonOf(err);
    record(current, 'failed', reason);
    for (const id of TEMPLATE_STEP_IDS) if (!results.has(id)) record(id, 'skipped', `not run: ${current} failed`);
    ctx.error(`${TEMPLATE_STEPS[current]} failed: ${reason}`);
    throw new NavetteError('TEMPLATE_STEP_FAILED', `${TEMPLATE_STEPS[current]} failed: ${reason}`, {
      cause: err,
      details: { step: current, reason, steps: ordered(), themeDir },
    });
  } finally {
    if (tmp) {
      await rm(tmp, { recursive: true, force: true }).catch((err: unknown) => {
        ctx.warn(`could not remove the temporary clone ${tmp}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
}

/** Queue applyTemplate on a JobManager (kind `site.template`, per-site exclusive key). */
export function enqueueApplyTemplate(
  jobs: JobManager,
  site: Site,
  template: SiteTemplate,
  inputs: TemplateInputs,
  opts: ApplyTemplateOptions,
): Job<TemplateResult> {
  return jobs.enqueue(TEMPLATE_JOB_KIND, (ctx) => applyTemplate(site, template, inputs, ctx, opts), {
    title: `${site.name}: ${template.name} template`,
    exclusiveKey: siteJobKey(site.id),
    meta: { siteId: site.id, templateId: template.id },
  });
}

export interface CheckTemplateResult {
  ok: boolean;
  themePathFound: boolean;
  error?: { code: string; message: string };
}

/**
 * A shallow clone of the template's branch into a temp dir (always removed) to check that `themePath` is
 * a folder in it. Writes nothing else. Never throws: problems are in `error` (TEMPLATE_INVALID,
 * TEMPLATE_CLONE_FAILED, TEMPLATE_THEME_NOT_FOUND, TEMPLATE_UNSAFE_PATH).
 */
export async function checkTemplate(template: SiteTemplate, opts: TemplateToolOptions & { signal?: AbortSignal } = {}): Promise<CheckTemplateResult> {
  let tpl: SiteTemplate;
  try {
    tpl = parseSiteTemplate(template);
    validateExtraPath(opts.extraPath);
  } catch (err) {
    return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_INVALID', message: reasonOf(err) } };
  }
  let tmp: string | undefined;
  try {
    tmp = await mkdtemp(path.join(opts.tmpDir ?? tmpdir(), 'navette-template-check-'));
    const clone = path.join(tmp, 'repo');
    try {
      await cloneTemplate(tpl, clone, opts);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_CLONE_FAILED', message: reasonOf(err) } };
    }
    const cloneReal = await realpath(clone);
    let src: string | undefined;
    try {
      src = await resolveInClone(cloneReal, tpl.themePath);
    } catch (err) {
      return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_UNSAFE_PATH', message: reasonOf(err) } };
    }
    if (!src || !(await stat(src)).isDirectory()) {
      const message = `${tpl.themePath} is not a folder in ${displayRepoUrl(tpl.repo.url)}${tpl.repo.branch ? ` (branch ${tpl.repo.branch})` : ''}`;
      return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_THEME_NOT_FOUND', message } };
    }
    return { ok: true, themePathFound: true };
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}
