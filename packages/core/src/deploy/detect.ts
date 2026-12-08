/*
 * Detection of GitHub Action deploys (read-only): git checkouts under the docroot (the docroot itself,
 * `wp-content/themes/*`, `wp-content/plugins/*`) whose `.github/workflows/*.yml|yaml` use
 * wpengine/github-action-wpe-site-deploy. One candidate per branch in `on.push.branches` (and per WP Engine
 * install, when one branch deploys to several), with what is statically readable:
 *
 *   install  `with.WPE_ENV`: a literal, or `${{ }}` expressions over the push's `github` context and
 *            `env` values of the workflow/job/step (e.g. `env.WPE_INSTALL` mapping branch → install);
 *            `vars`, `secrets`, `inputs`, matrix... are not readable → install unknown + warning;
 *   paths    `with.REMOTE_PATH` (docroot-relative), else the checkout's own folder; a docroot-level repo
 *            deploying the whole repo owns its tracked files (as in paths.ts, resolved again at each sync);
 *   env      the site environment whose WP Engine install is that install.
 *
 * Job and step `if:` conditions are evaluated per branch the same way: a step that cannot run for a branch
 * does not deploy it. The YAML is parsed with a real parser; nothing is ever run.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { CodeDeploySchema } from '../types/index.js';
import type { CodeDeploy, Site } from '../types/index.js';
import { evaluateCondition, evaluateTemplate, exprToString, UNKNOWN } from './expression.js';
import type { ContextResolver, ExprValue } from './expression.js';
import { findDeployWorkflows, listGitCheckouts, normalizeCodePath, trackedCodeUnits, WPE_DEPLOY_ACTION } from './paths.js';
import type { CodePathOptions, GitCheckout } from './paths.js';
import { normalizeGitHubRepo } from './repo.js';

export interface CodeDeployCandidate {
  /** Absolute path of the git checkout. */
  checkout: string;
  /** Workflow file relative to the checkout, e.g. `.github/workflows/deploy.yml`. */
  workflow: string;
  /** `owner/name` from the checkout's origin; null without a usable origin. */
  repo: string | null;
  /** One candidate per branch in `on.push.branches`. */
  branch: string;
  /** WP Engine install, when statically known (literal WPE_ENV, or env/expression mapping branch → install). */
  install?: string;
  /** Docroot-relative code paths (from REMOTE_PATH, else the checkout's own path). */
  paths: string[];
  /** Site environment whose WP Engine install is `install`. */
  envId?: string;
  envName?: string;
  /** Ready to save on that environment; absent when `repo` is null or it would not validate (see warnings). */
  codeDeploy?: CodeDeploy;
  warnings: string[];
}

export interface DetectCodeDeployOptions extends CodePathOptions {
  /** Problems that yield no candidate (unparseable YAML, no push trigger, docroot missing...). */
  onWarning?: (warning: string) => void;
}

const WORKFLOWS_DIR = '.github/workflows';
/** Branch filter characters GitHub reads as a pattern (`*`, `**`, `?`, `+`, `[...]`, `\` escapes). */
const GLOB_RE = /[*?+[\]\\]/;
/** Nested `env` references followed before giving up (cycles). */
const MAX_ENV_DEPTH = 10;

type Dict = Record<string, unknown>;
type EnvScope = Dict | 'unknown';

function isDict(v: unknown): v is Dict {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Key of a mapping, exact first, then ignoring case (GitHub contexts and action inputs are case-insensitive). */
function findKey(d: Dict, name: string): string | undefined {
  if (Object.hasOwn(d, name)) return name;
  const lower = name.toLowerCase();
  return Object.keys(d).find((k) => k.toLowerCase() === lower);
}

function envScope(v: unknown): EnvScope {
  if (v === undefined || v === null) return {};
  return isDict(v) ? v : 'unknown'; // `env: ${{ fromJSON(...) }}`: anything could be in it
}

/** Resolver of the `github` context of a push to `branch` and of `env` values from the given scopes (innermost first). */
function pushResolver(branch: string, scopes: readonly EnvScope[], consulted: Set<string>, depth = 0): ContextResolver {
  return (p) => {
    const [ctx, ...rest] = p;
    if (rest.length !== 1) return UNKNOWN;
    const key = rest[0]!;
    switch (ctx?.toLowerCase()) {
      case 'github':
        switch (key.toLowerCase()) {
          case 'ref':
            return `refs/heads/${branch}`;
          case 'ref_name':
            return branch;
          case 'ref_type':
            return 'branch';
          case 'event_name':
            return 'push';
          case 'head_ref':
          case 'base_ref':
            return '';
          default:
            return UNKNOWN;
        }
      case 'env':
        return lookupEnv(key, branch, scopes, consulted, depth);
      default:
        return UNKNOWN;
    }
  };
}

function lookupEnv(name: string, branch: string, scopes: readonly EnvScope[], consulted: Set<string>, depth: number): ExprValue {
  consulted.add(name);
  if (depth >= MAX_ENV_DEPTH) return UNKNOWN;
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i]!;
    if (scope === 'unknown') return UNKNOWN;
    const k = findKey(scope, name);
    if (k === undefined) continue;
    const raw = scope[k];
    // an env value is defined in terms of the outer scopes only
    if (typeof raw === 'string') return evaluateTemplate(raw, pushResolver(branch, scopes.slice(i + 1), consulted, depth + 1));
    if (raw === null) return '';
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
    return UNKNOWN;
  }
  return UNKNOWN; // not in the YAML: could be set at run time ($GITHUB_ENV)
}

/** Install from `with.WPE_ENV` for a branch, or why it is not known. */
function resolveInstall(withArgs: Dict, branch: string, resolve: ContextResolver): { install?: string; warning?: string } {
  const k = findKey(withArgs, 'WPE_ENV');
  const raw = k === undefined ? undefined : withArgs[k];
  if (raw === undefined || raw === null) return { warning: 'the deploy step sets no WPE_ENV: choose the environment by hand' };
  if (typeof raw === 'number') return { install: String(raw) };
  if (typeof raw !== 'string') return { warning: 'WPE_ENV is not a string: choose the environment by hand' };
  const v = evaluateTemplate(raw, resolve);
  if (v === UNKNOWN) {
    return { warning: `WPE_ENV "${raw.trim()}" is not statically readable for branch ${branch} (e.g. vars, secrets or values set at run time): choose the environment by hand` };
  }
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  if (s === '') return { warning: `WPE_ENV "${raw.trim()}" gives no install for branch ${branch} (${typeof v === 'string' ? 'empty' : exprToString(v) || 'null'})` };
  return { install: s };
}

/** Docroot-relative destination of `with.REMOTE_PATH`: a path, `root` (install root / absent), or unknown + warning. */
function resolveRemotePath(withArgs: Dict, branch: string, resolve: ContextResolver): { path?: string; root?: true; warning?: string } {
  const k = findKey(withArgs, 'REMOTE_PATH');
  const raw = k === undefined ? undefined : withArgs[k];
  if (raw === undefined || raw === null) return { root: true };
  if (typeof raw !== 'string') return { warning: 'REMOTE_PATH is not a string: code paths taken from the checkout' };
  const v = evaluateTemplate(raw, resolve);
  if (v === UNKNOWN || (typeof v !== 'string' && v !== null)) {
    return { warning: `REMOTE_PATH "${raw.trim()}" is not statically readable for branch ${branch}: code paths taken from the checkout` };
  }
  let p: string | undefined;
  try {
    p = normalizeCodePath((v ?? '').trim().replace(/^\/+/, '')); // relative to the install root, a leading "/" included
  } catch {
    return { warning: `REMOTE_PATH "${raw.trim()}" leaves the install root: code paths taken from the checkout` };
  }
  return p === undefined ? { root: true } : { path: p };
}

type PushBranches = { kind: 'none' } | { kind: 'any'; why: string } | { kind: 'list'; list: unknown[] };

function pushBranches(on: unknown): PushBranches {
  if (typeof on === 'string') return on === 'push' ? { kind: 'any', why: 'runs on pushes to any branch' } : { kind: 'none' };
  if (Array.isArray(on)) return on.includes('push') ? { kind: 'any', why: 'runs on pushes to any branch' } : { kind: 'none' };
  if (!isDict(on) || !Object.hasOwn(on, 'push')) return { kind: 'none' };
  const push = on.push;
  if (isDict(push) && push.branches !== undefined && push.branches !== null) {
    return { kind: 'list', list: Array.isArray(push.branches) ? push.branches : [push.branches] };
  }
  if (isDict(push) && push['branches-ignore'] !== undefined) return { kind: 'any', why: 'runs on pushes to any branch not in on.push.branches-ignore' };
  if (isDict(push) && (push.tags !== undefined || push['tags-ignore'] !== undefined)) return { kind: 'none' }; // tag pushes only
  return { kind: 'any', why: 'runs on pushes to any branch' };
}

/** Literal branches of an `on.push.branches` filter (later `!name` removes a name); patterns are reported. */
function literalBranches(list: unknown[], warnings: string[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    const s = typeof item === 'string' ? item.trim() : typeof item === 'number' ? String(item) : undefined;
    if (!s) {
      warnings.push('on.push.branches has an entry that is not a branch name: ignored');
      continue;
    }
    if (s.startsWith('!')) {
      const i = out.indexOf(s.slice(1));
      if (i !== -1) out.splice(i, 1);
      continue;
    }
    if (GLOB_RE.test(s)) {
      warnings.push(`branch pattern "${s}" is not a single branch: not listed (add it by hand if it deploys)`);
      continue;
    }
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

interface DeployStep {
  job: string;
  jobIf: unknown;
  stepIf: unknown;
  withArgs: Dict;
  scopes: EnvScope[];
  /** `run:` scripts of the earlier steps of the job (they may write $GITHUB_ENV). */
  earlierRuns: string[];
}

function usesWpeAction(uses: unknown): boolean {
  if (typeof uses !== 'string') return false;
  const at = uses.indexOf('@');
  return (at === -1 ? uses : uses.slice(0, at)).trim().toLowerCase() === WPE_DEPLOY_ACTION;
}

function deploySteps(wf: Dict): DeployStep[] {
  const out: DeployStep[] = [];
  if (!isDict(wf.jobs)) return out;
  const wfEnv = envScope(wf.env);
  for (const [jobId, job] of Object.entries(wf.jobs)) {
    if (!isDict(job) || !Array.isArray(job.steps)) continue;
    const jobEnv = envScope(job.env);
    const runs: string[] = [];
    for (const step of job.steps) {
      if (!isDict(step)) continue;
      if (usesWpeAction(step.uses)) {
        out.push({
          job: jobId,
          jobIf: job.if,
          stepIf: step.if,
          withArgs: isDict(step.with) ? step.with : {},
          scopes: [envScope(step.env), jobEnv, wfEnv],
          earlierRuns: [...runs],
        });
      }
      if (typeof step.run === 'string') runs.push(step.run);
    }
  }
  return out;
}

interface Target {
  install?: string;
  paths: Set<string>;
  /** Code paths are the docroot repo's tracked files (resolved again at each sync, as in paths.ts). */
  trackedFiles: boolean;
  warnings: string[];
}

type ParsedWorkflow = { ok: true; wf: Dict } | { ok: false; warning: string };

function parseWorkflow(text: string): ParsedWorkflow {
  const doc = parseDocument(text, { merge: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!.message.split('\n')[0] ?? 'parse error';
    return { ok: false, warning: `not valid YAML (${first}): skipped` };
  }
  let js: unknown;
  try {
    js = doc.toJS({ maxAliasCount: 100 });
  } catch (err) {
    return { ok: false, warning: `not readable (${err instanceof Error ? err.message : String(err)}): skipped` };
  }
  if (!isDict(js)) return { ok: false, warning: 'not a workflow (the top level is not a mapping): skipped' };
  return { ok: true, wf: js };
}

function uniquePush(list: string[], items: readonly string[]): void {
  for (const i of items) if (!list.includes(i)) list.push(i);
}

/**
 * Candidates for git deploy of a site (read-only): workflows using wpengine/github-action-wpe-site-deploy in the
 * git checkouts at the docroot, `wp-content/themes/*` and `wp-content/plugins/*`, one per pushed branch
 * (and install), matched to the site's WP Engine environments.
 */
export async function detectCodeDeploy(site: Site, opts: DetectCodeDeployOptions = {}): Promise<CodeDeployCandidate[]> {
  const warn = (w: string): void => opts.onWarning?.(w);
  try {
    if (!(await stat(site.docroot)).isDirectory()) throw new Error('not a directory');
  } catch {
    warn(`docroot ${site.docroot} not found: nothing to scan`);
    return [];
  }
  const checkouts = await listGitCheckouts(site.docroot, opts);
  const out: CodeDeployCandidate[] = [];
  for (const checkout of checkouts) {
    const workflows = await findDeployWorkflows(checkout.dir);
    if (workflows.length === 0) continue;
    const repoInfo = checkoutRepo(checkout);
    let tracked: string[] | undefined;
    const trackedUnits = async (): Promise<string[]> => {
      if (tracked === undefined) {
        try {
          tracked = await trackedCodeUnits(checkout.dir, opts);
        } catch (err) {
          if ((err as { code?: unknown }).code === 'EXEC_ABORTED') throw err;
          tracked = [];
        }
      }
      return tracked;
    };

    for (const { file, text } of workflows) {
      const rel = `${WORKFLOWS_DIR}/${file}`;
      const where = checkout.path === '.' ? rel : `${checkout.path}/${rel}`;
      const parsed = parseWorkflow(text);
      if (!parsed.ok) {
        warn(`${where}: ${parsed.warning}`);
        continue;
      }
      const steps = deploySteps(parsed.wf);
      if (steps.length === 0) continue; // mentions the action without a step using it

      const wfWarnings: string[] = [];
      const trigger = pushBranches(parsed.wf.on);
      if (trigger.kind === 'none') {
        warn(`${where}: does not run on branch pushes (manual or other triggers only): no branch to deploy from`);
        continue;
      }
      if (trigger.kind === 'any') {
        warn(`${where}: ${trigger.why}: no branch can be listed (set the branch by hand)`);
        continue;
      }
      const branches = literalBranches(trigger.list, wfWarnings);
      const wfCandidates: CodeDeployCandidate[] = [];

      for (const branch of branches) {
        const targets: Target[] = [];
        for (const step of steps) {
          const consulted = new Set<string>();
          if (evaluateCondition(step.jobIf, pushResolver(branch, [], consulted)) === false) continue;
          const resolve = pushResolver(branch, step.scopes, consulted);
          if (evaluateCondition(step.stepIf, resolve) === false) continue;

          const stepWarnings: string[] = [];
          const { install, warning } = resolveInstall(step.withArgs, branch, resolve);
          if (warning) stepWarnings.push(warning);
          const remote = resolveRemotePath(step.withArgs, branch, resolve);
          if (remote.warning) stepWarnings.push(remote.warning);
          const runtimeEnv = [...consulted].filter((name) => step.earlierRuns.some((r) => r.includes('GITHUB_ENV') && r.includes(name)));
          if (runtimeEnv.length > 0) {
            stepWarnings.push(`earlier steps of job ${step.job} may set ${runtimeEnv.join(', ')} at run time ($GITHUB_ENV): check the install`);
          }

          let target = targets.find((t) => t.install === install);
          if (!target) {
            target = { ...(install !== undefined ? { install } : {}), paths: new Set(), trackedFiles: false, warnings: [] };
            targets.push(target);
          }
          uniquePush(target.warnings, stepWarnings);
          if (remote.path !== undefined) {
            target.paths.add(remote.path);
          } else if (checkout.path !== '.') {
            target.paths.add(checkout.path);
          } else {
            // docroot-level repo deploying the whole repo: never the whole docroot, its tracked files (as in paths.ts)
            target.trackedFiles = true;
            const units = await trackedUnits();
            for (const u of units) target.paths.add(u);
            if (units.length === 0) uniquePush(target.warnings, ['the repo deploys the whole docroot and tracks no files: no code path (refusing to treat the whole docroot as code)']);
          }
        }
        if (targets.length === 0) {
          wfWarnings.push(`branch ${branch} is in on.push.branches but no deploy step runs for it`);
          continue;
        }
        for (const t of targets) wfCandidates.push(makeCandidate(site, checkout, file, repoInfo, branch, t));
      }

      if (wfCandidates.length === 0) {
        for (const w of wfWarnings) warn(`${where}: ${w}`);
        if (wfWarnings.length === 0) warn(`${where}: no branch to deploy from`);
      }
      for (const c of wfCandidates) uniquePush(c.warnings, wfWarnings);
      out.push(...wfCandidates);
    }
  }
  return out;
}

function checkoutRepo(checkout: GitCheckout): { repo: string | null; warning?: string } {
  if (!checkout.originUrl) return { repo: null, warning: 'the checkout has no origin remote: it cannot be used for git deploy' };
  const repo = normalizeGitHubRepo(checkout.originUrl);
  if (!repo) return { repo: null, warning: 'the origin remote is not a GitHub owner/name repository: it cannot be used for git deploy' };
  return { repo };
}

function makeCandidate(
  site: Site,
  checkout: GitCheckout,
  file: string,
  repoInfo: { repo: string | null; warning?: string },
  branch: string,
  target: Target,
): CodeDeployCandidate {
  const warnings: string[] = [];
  if (repoInfo.warning) warnings.push(repoInfo.warning);
  warnings.push(...target.warnings);
  const paths = [...target.paths].sort();
  const c: CodeDeployCandidate = {
    checkout: checkout.dir,
    workflow: `${WORKFLOWS_DIR}/${file}`,
    repo: repoInfo.repo,
    branch,
    ...(target.install !== undefined ? { install: target.install } : {}),
    paths,
    warnings,
  };

  if (target.install !== undefined) {
    const install = target.install.toLowerCase();
    const envs = site.environments.filter((e) => e.host.type === 'wpengine' && e.host.install?.toLowerCase() === install);
    if (envs.length === 0) {
      warnings.push(`install ${target.install} is not one of this site's environments`);
    } else {
      c.envId = envs[0]!.id;
      c.envName = envs[0]!.name;
      if (envs.length > 1) warnings.push(`install ${target.install} matches several environments (${envs.map((e) => e.name).join(', ')}): ${envs[0]!.name} is used`);
    }
  }

  if (repoInfo.repo !== null) {
    const cd = {
      method: 'git' as const,
      repo: repoInfo.repo,
      branch,
      ...(target.trackedFiles || paths.length === 0 ? {} : { paths }),
      workflow: path.posix.basename(c.workflow),
    };
    const res = CodeDeploySchema.safeParse(cd);
    if (res.success) {
      c.codeDeploy = res.data;
    } else {
      const issue = res.error.issues[0];
      warnings.push(`cannot be saved as a git deploy (${issue ? `${issue.path.join('.') || 'value'}: ${issue.message}` : 'invalid'})`);
    }
  }
  return c;
}
