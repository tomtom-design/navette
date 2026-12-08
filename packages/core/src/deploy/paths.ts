/*
 * Code paths of a git-deployed environment: what the GitHub repo owns under the local docroot.
 *
 *   explicit  `codeDeploy.paths` (docroot-relative), used as-is;
 *   detected  git checkouts whose origin remote is `codeDeploy.repo`, among the docroot itself,
 *             `wp-content/themes/*` and `wp-content/plugins/*`:
 *               - a theme/plugin checkout owns its folder;
 *               - a checkout AT the docroot (site repo) owns what its deploy workflow sends: the literal
 *                 `REMOTE_PATH`s of its wpengine/github-action-wpe-site-deploy steps; without one the action
 *                 deploys the whole repo, so it owns its tracked files (grouped per theme/plugin folder,
 *                 per top-level folder elsewhere).
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CodeDeploy } from '../types/index.js';
import { isNotFound } from '../util/fs.js';
import { runGit } from './git.js';
import type { DeployToolOptions, RunOptions } from './git.js';
import { parseGitConfigRemoteUrl, sameGitHubRepo } from './repo.js';

/** The GitHub Action that deploys to WP Engine. */
export const WPE_DEPLOY_ACTION = 'wpengine/github-action-wpe-site-deploy';

/** Folders (docroot-relative) whose direct subfolders are checked for git checkouts, after the docroot itself. */
export const CODE_CHECKOUT_PARENTS: readonly string[] = ['wp-content/themes', 'wp-content/plugins'];

export type CodePathOptions = DeployToolOptions & Pick<RunOptions, 'log' | 'signal'>;

export interface CodeCheckout {
  /** Absolute path of the working tree. */
  dir: string;
  /** Docroot-relative path; `.` is the docroot itself. */
  path: string;
  /** origin URL as configured. */
  originUrl: string;
}

/**
 * Normalize a docroot-relative code path (`./a/b/` → `a/b`). Undefined for the docroot itself;
 * throws on absolute paths and `..` segments.
 */
export function normalizeCodePath(p: string): string | undefined {
  const n = p
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
  if (n === '' || n === '.') return undefined;
  if (n.startsWith('/') || n.split('/').includes('..')) {
    throw new Error(`Code path "${p}" must be relative to the docroot (no leading "/" or "..")`);
  }
  return n.split('/').filter((s) => s !== '.').join('/') || undefined;
}

/** True when a code path is inside the selection, or contains part of it ([] = whole docroot). */
export function codePathSelected(codePath: string, selected: readonly string[]): boolean {
  if (selected.length === 0) return true;
  return selected.some((s) => s === codePath || codePath.startsWith(`${s}/`) || s.startsWith(`${codePath}/`));
}

/** origin URL of a working tree, when it has its own `.git` (folder: read its config; file: ask git). */
async function originUrlOf(dir: string, tools: CodePathOptions): Promise<string | undefined> {
  return (await gitCheckoutAt(dir, tools))?.originUrl;
}

/** Undefined when `dir` has no `.git` of its own; else its origin URL, if any. */
async function gitCheckoutAt(dir: string, tools: CodePathOptions): Promise<{ originUrl?: string } | undefined> {
  let isDir: boolean;
  try {
    isDir = (await lstat(path.join(dir, '.git'))).isDirectory();
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
  const found = (originUrl: string | undefined): { originUrl?: string } => (originUrl ? { originUrl } : {});
  if (isDir) {
    try {
      return found(parseGitConfigRemoteUrl(await readFile(path.join(dir, '.git', 'config'), 'utf8')));
    } catch (err) {
      if (isNotFound(err)) return {};
      throw err;
    }
  }
  // `.git` file: a worktree or submodule, its config lives elsewhere
  try {
    const res = await runGit(dir, ['remote', 'get-url', 'origin'], tools, { ...(tools.signal ? { signal: tools.signal } : {}), timeoutMs: 30_000 });
    return found(res.stdout.trim() || undefined);
  } catch (err) {
    if ((err as { code?: unknown }).code === 'EXEC_ABORTED') throw err;
    return {};
  }
}

async function subfolders(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch (err) {
    if (isNotFound(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
    throw err;
  }
  const out: string[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    try {
      if ((await stat(path.join(dir, name))).isDirectory()) out.push(name); // symlinked themes count too
    } catch {
      // dangling symlink
    }
  }
  return out;
}

/** A folder under the docroot with its own `.git` (any origin, or none). */
export interface GitCheckout {
  /** Absolute path of the working tree. */
  dir: string;
  /** Docroot-relative path; `.` is the docroot itself. */
  path: string;
  /** origin URL as configured; absent when the checkout has no origin remote. */
  originUrl?: string;
}

/** Every git checkout where code checkouts are looked for: the docroot itself first, then themes, then plugins (sorted). */
export async function listGitCheckouts(docroot: string, tools: CodePathOptions = {}): Promise<GitCheckout[]> {
  const candidates = ['.'];
  for (const parent of CODE_CHECKOUT_PARENTS) {
    for (const name of await subfolders(path.join(docroot, parent))) candidates.push(`${parent}/${name}`);
  }
  const out: GitCheckout[] = [];
  for (const rel of candidates) {
    const dir = rel === '.' ? docroot : path.join(docroot, rel);
    const found = await gitCheckoutAt(dir, tools);
    if (found) out.push({ dir, path: rel, ...found });
  }
  return out;
}

/** Git checkouts of `repo` under the docroot: the docroot itself first, then themes, then plugins (sorted). */
export async function findCodeCheckouts(docroot: string, repo: string, tools: CodePathOptions = {}): Promise<CodeCheckout[]> {
  const out: CodeCheckout[] = [];
  for (const c of await listGitCheckouts(docroot, tools)) {
    if (c.originUrl && sameGitHubRepo(c.originUrl, repo)) out.push({ dir: c.dir, path: c.path, originUrl: c.originUrl });
  }
  return out;
}

export interface DeployWorkflow {
  /** File name under `.github/workflows/`. */
  file: string;
  /** Top-level `name:` of the workflow, when set. */
  name?: string;
  text: string;
}

function workflowName(text: string): string | undefined {
  const m = /^name:\s*(?:"([^"]*)"|'([^']*)'|(.+?))\s*(?:#.*)?$/m.exec(text);
  const v = m ? (m[1] ?? m[2] ?? m[3]) : undefined;
  return v?.trim() || undefined;
}

/**
 * Workflows of a checkout that use the WP Engine deploy action (sorted by file name).
 * With `workflow`, only the one whose file name or `name:` matches it.
 */
export async function findDeployWorkflows(checkoutDir: string, workflow?: string): Promise<DeployWorkflow[]> {
  const dir = path.join(checkoutDir, '.github', 'workflows');
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => /\.ya?ml$/i.test(f)).sort();
  } catch (err) {
    if (isNotFound(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
    throw err;
  }
  const out: DeployWorkflow[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(path.join(dir, file), 'utf8');
    } catch {
      continue;
    }
    if (!text.includes(WPE_DEPLOY_ACTION)) continue;
    const name = workflowName(text);
    if (workflow !== undefined && file !== workflow && name !== workflow) continue;
    out.push({ file, ...(name ? { name } : {}), text });
  }
  return out;
}

/**
 * Literal `REMOTE_PATH` values of a workflow (docroot-relative, normalized). Values with expressions
 * (`${{ ... }}`) are skipped; an empty value (the install root) is returned as `.`.
 */
export function workflowRemotePaths(text: string): string[] {
  const out: string[] = [];
  const re = /^\s*REMOTE_PATH\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]*))/gm;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (raw.includes('${{')) continue;
    let p: string | undefined;
    try {
      p = normalizeCodePath(raw);
    } catch {
      continue;
    }
    const v = p ?? '.';
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** Tracked files of a checkout grouped into units: `wp-content/<kind>/<name>` folders, else top-level entries. */
export function groupTrackedFiles(files: readonly string[]): string[] {
  const units = new Set<string>();
  for (const f of files) {
    const parts = f.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    if (parts[0] === 'wp-content') units.add(parts.length > 3 ? parts.slice(0, 3).join('/') : parts.join('/'));
    else units.add(parts.length > 1 ? parts[0]! : f);
  }
  return [...units].sort();
}

async function siteRepoCodePaths(checkoutDir: string, workflow: string | undefined, tools: CodePathOptions): Promise<string[]> {
  const remote: string[] = [];
  for (const wf of await findDeployWorkflows(checkoutDir, workflow)) {
    for (const p of workflowRemotePaths(wf.text)) if (!remote.includes(p)) remote.push(p);
  }
  const specific = remote.filter((p) => p !== '.');
  if (specific.length > 0 && specific.length === remote.length) return specific;
  return trackedCodeUnits(checkoutDir, tools);
}

/** What a docroot-level repo deploying the whole repo owns: its tracked files, grouped (`groupTrackedFiles`). */
export async function trackedCodeUnits(checkoutDir: string, tools: CodePathOptions = {}): Promise<string[]> {
  const res = await runGit(checkoutDir, ['ls-files', '-z'], tools, { ...(tools.signal ? { signal: tools.signal } : {}), timeoutMs: 120_000 });
  const files = res.stdout
    .replace(/\n$/, '')
    .split('\0')
    .filter((f) => f !== '');
  return groupTrackedFiles(files);
}

/**
 * Docroot-relative code paths of an environment with git deploy (sorted, unique): the explicit
 * `paths`, else what the detected checkouts own. [] when nothing was found.
 */
export async function resolveCodePaths(docroot: string, codeDeploy: CodeDeploy, tools: CodePathOptions = {}): Promise<string[]> {
  const out = new Set<string>();
  if (codeDeploy.paths?.length) {
    for (const p of codeDeploy.paths) {
      const n = normalizeCodePath(p);
      if (n) out.add(n);
    }
    return [...out].sort();
  }
  for (const c of await findCodeCheckouts(docroot, codeDeploy.repo, tools)) {
    if (c.path === '.') for (const p of await siteRepoCodePaths(c.dir, codeDeploy.workflow, tools)) out.add(p);
    else out.add(c.path);
  }
  return [...out].sort();
}

/**
 * Checkouts to deploy from. Explicit `paths`: the git work trees containing them (`git rev-parse --show-toplevel`)
 * whose origin is the repo; otherwise the detected checkouts. Order: as in `findCodeCheckouts` / `paths`.
 */
export async function findDeployCheckouts(docroot: string, codeDeploy: CodeDeploy, tools: CodePathOptions = {}): Promise<CodeCheckout[]> {
  if (!codeDeploy.paths?.length) return findCodeCheckouts(docroot, codeDeploy.repo, tools);
  // git prints real paths (/private/var/... on macOS): compare against the real docroot
  const realDocroot = await realpath(docroot).catch(() => docroot);
  const out: CodeCheckout[] = [];
  for (const p of codeDeploy.paths) {
    const rel = normalizeCodePath(p);
    if (!rel) continue;
    const abs = path.join(docroot, rel);
    let dir: string;
    try {
      const st = await stat(abs);
      const res = await runGit(st.isDirectory() ? abs : path.dirname(abs), ['rev-parse', '--show-toplevel'], tools, {
        ...(tools.signal ? { signal: tools.signal } : {}),
        timeoutMs: 30_000,
      });
      dir = res.stdout.trim();
    } catch (err) {
      if ((err as { code?: unknown }).code === 'EXEC_ABORTED') throw err;
      continue; // missing, or not inside a git work tree
    }
    if (!dir || out.some((c) => c.dir === dir)) continue;
    const originUrl = await originUrlOf(dir, tools);
    if (!originUrl || !sameGitHubRepo(originUrl, codeDeploy.repo)) continue;
    const relDir = path.relative(realDocroot, dir).split(path.sep).join('/');
    out.push({ dir, path: relDir === '' ? '.' : relDir.startsWith('../') || relDir === '..' ? rel : relDir, originUrl });
  }
  return out;
}
