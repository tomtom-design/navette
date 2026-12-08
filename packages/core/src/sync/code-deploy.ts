/*
 * File syncs with an environment that deploys code through git (WP Engine GitHub Action):
 * pushes exclude the code paths owned by the repo; pulls keep them and warn that the git-managed
 * copies are overwritten.
 */
import { codePathSelected, resolveCodePaths } from '../deploy/paths.js';
import type { CodePathOptions } from '../deploy/paths.js';
import type { Environment, SyncDirection } from '../types/index.js';
import type { FilePlan } from './types.js';

export interface CodeDeployFiles {
  codeDeployed: NonNullable<FilePlan['codeDeployed']>;
  /** Code paths the transfer must exclude (pushes only). */
  exclude: string[];
  warnings: string[];
}

const list = (paths: readonly string[]): string => (paths.length > 5 ? `${paths.slice(0, 5).join(', ')} and ${paths.length - 5} more` : paths.join(', '));

/** Undefined when the environment has no git deploy. `selected`: normalized `--files` paths ([] = whole site). */
export async function planCodeDeployFiles(
  env: Environment,
  docroot: string,
  direction: SyncDirection,
  selected: readonly string[],
  tools: CodePathOptions = {},
): Promise<CodeDeployFiles | undefined> {
  const cd = env.codeDeploy;
  if (!cd) return undefined;
  const paths = await resolveCodePaths(docroot, cd, tools);
  const where = `${cd.repo}@${cd.branch}`;
  const codeDeployed = { repo: cd.repo, branch: cd.branch, paths };
  const warnings: string[] = [];
  if (paths.length === 0) {
    if (direction === 'push') {
      warnings.push(
        `${env.name} deploys code through git (${where}), but no local checkout of ${cd.repo} was found under the docroot: theme/plugin code is NOT excluded from this push (set the environment's code paths)`,
      );
    }
    return { codeDeployed, exclude: [], warnings };
  }
  const touched = paths.filter((p) => codePathSelected(p, selected));
  if (direction === 'push') {
    if (touched.length) warnings.push(`Code deployed through git (${where}) is excluded from this push: ${list(touched)} (deploy it with git)`);
    return { codeDeployed, exclude: paths, warnings };
  }
  if (touched.length) {
    warnings.push(`Git-managed code (${where}) will be overwritten by the ${env.name} copy: ${list(touched)} (commit or stash local changes first)`);
  }
  return { codeDeployed, exclude: [], warnings };
}
