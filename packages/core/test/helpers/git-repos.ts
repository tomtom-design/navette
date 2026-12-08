/*
 * Temporary git repositories for git-deploy tests. Nothing ever reaches GitHub:
 *   - the "GitHub" origin is a local bare repo; the work tree's origin URL is the GitHub form
 *     (so detection sees `acme/acme-theme`) and `url.<bare>.insteadOf` rewrites it to the bare repo;
 *   - GIT_ALLOW_PROTOCOL=file makes git refuse any other transport (ssh/https) outright;
 *   - the user's global/system git config (hooks, signing...) is ignored.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const GIT_TEST_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Navette Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Navette Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_TEST_ENV }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function commitFile(work: string, file: string, content: string, message: string): Promise<string> {
  await mkdir(path.dirname(path.join(work, file)), { recursive: true });
  await writeFile(path.join(work, file), content);
  git(work, 'add', '--', file);
  git(work, 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD');
}

export interface TestRepo {
  /** Local bare repo standing in for GitHub. */
  bare: string;
  work: string;
  url: string;
}

/** Init `work` with origin `url` (rewritten to a new bare repo `bareDir`), one commit pushed to `branch`. */
export async function makeRepoWithOrigin(
  work: string,
  bareDir: string,
  opts: { url?: string; branch?: string; files?: Record<string, string> } = {},
): Promise<TestRepo> {
  const url = opts.url ?? 'git@github.com:acme/acme-theme.git';
  const branch = opts.branch ?? 'main';
  await mkdir(bareDir, { recursive: true });
  git(bareDir, 'init', '-q', '--bare', '-b', branch);
  await mkdir(work, { recursive: true });
  git(work, 'init', '-q', '-b', branch);
  git(work, 'remote', 'add', 'origin', url);
  git(work, 'config', `url.${bareDir}.insteadOf`, url);
  for (const [file, content] of Object.entries(opts.files ?? { 'style.css': '/* Theme Name: Acme */\n' })) {
    await mkdir(path.dirname(path.join(work, file)), { recursive: true });
    await writeFile(path.join(work, file), content);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'Initial commit');
  git(work, 'push', '-q', 'origin', branch);
  git(work, 'fetch', '-q', 'origin');
  return { bare: bareDir, work, url };
}

/** A second clone of the same origin (another developer), used to move origin ahead. */
export function cloneOther(repo: TestRepo, dir: string): string {
  git(path.dirname(dir), 'clone', '-q', repo.bare, dir);
  return dir;
}

/** sha of `branch` in the bare origin (undefined when the branch does not exist). */
export function originSha(repo: TestRepo, branch = 'main'): string | undefined {
  try {
    return git(repo.bare, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) || undefined;
  } catch {
    return undefined;
  }
}

export const WPE_WORKFLOW = `name: Deploy to WP Engine
on:
  push:
    branches: [develop, staging, main]
jobs:
  deploy:
    name: deploy
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Deploy to WP Engine
        uses: wpengine/github-action-wpe-site-deploy@v3
        with:
          WPE_SSHG_KEY_PRIVATE: \${{ secrets.WPE_SSHG_KEY_PRIVATE }}
          WPE_ENV: acmestg
          SRC_PATH: "./"
          REMOTE_PATH: "wp-content/themes/acme/"
`;
