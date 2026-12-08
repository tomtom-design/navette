import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildFilterRules,
  codeDeployExcludes,
  CodeDeploySchema,
  defaultExcludes,
  filterArgs,
  findCodeCheckouts,
  findDeployCheckouts,
  groupTrackedFiles,
  normalizeGitHubRepo,
  parseGitConfigRemoteUrl,
  planSync,
  resolveCodePaths,
  sameGitHubRepo,
  SiteSchema,
  workflowRemotePaths,
} from '../src/index.js';
import type { CodeDeploy, Site, SyncDeps } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { git, GIT_TEST_ENV, WPE_WORKFLOW } from './helpers/git-repos.js';

let dir: string;
let docroot: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-codepaths-'));
  docroot = path.join(dir, 'public');
  await mkdir(path.join(docroot, 'wp-content/themes'), { recursive: true });
  await mkdir(path.join(docroot, 'wp-content/plugins'), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A folder that looks like a git checkout with this origin (only `.git/config`: detection reads it). */
async function fakeCheckout(rel: string, originUrl: string | undefined): Promise<void> {
  const d = path.join(docroot, rel);
  await mkdir(path.join(d, '.git'), { recursive: true });
  await writeFile(
    path.join(d, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n${originUrl ? `[remote "upstream"]\n\turl = git@github.com:someone/else.git\n[remote "origin"]\n\turl = ${originUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : ''}`,
  );
  await writeFile(path.join(d, 'style.css'), 'x');
}

const tools = { processEnv: { ...process.env, ...GIT_TEST_ENV } };

describe('GitHub repo identity', () => {
  it('normalizes owner/name from https, ssh and git@ remote forms', () => {
    const forms = [
      'acme/acme-theme',
      'https://github.com/acme/acme-theme',
      'https://github.com/acme/acme-theme.git',
      'https://github.com/acme/acme-theme/',
      'https://x-access-token:abc@github.com/acme/acme-theme.git',
      'http://github.com/acme/acme-theme.git',
      'ssh://git@github.com/acme/acme-theme.git',
      'ssh://git@github.com:22/acme/acme-theme.git',
      'git@github.com:acme/acme-theme.git',
      'git@github.com:acme/acme-theme',
      'github-work:acme/acme-theme.git',
      'git://github.com/acme/acme-theme.git',
    ];
    for (const f of forms) expect(normalizeGitHubRepo(f), f).toBe('acme/acme-theme');
    expect(sameGitHubRepo('git@github.com:ACME/Acme-Theme.git', 'acme/acme-theme')).toBe(true);
    expect(sameGitHubRepo('git@github.com:acme/other.git', 'acme/acme-theme')).toBe(false);
    for (const bad of ['', 'acme', '/srv/git/acme/acme-theme.git', '../a/b', 'https://github.com/acme', 'https://github.com/a/b/c', 'acme/acme theme']) {
      expect(normalizeGitHubRepo(bad), bad).toBeUndefined();
    }
  });

  it('reads the origin url of a git config (quoted values, comments, other remotes ignored)', () => {
    const text = '[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@github.com:x/y.git\n[Remote "origin"] ; c\n\tURL = "git@github.com:acme/acme-theme.git" # comment\n';
    expect(parseGitConfigRemoteUrl(text)).toBe('git@github.com:acme/acme-theme.git');
    expect(parseGitConfigRemoteUrl(text, 'upstream')).toBe('git@github.com:x/y.git');
    expect(parseGitConfigRemoteUrl('[remote "origin"]\n\tfetch = x\n')).toBeUndefined();
  });
});

describe('CodeDeploySchema', () => {
  it('accepts optional docroot-relative paths and a workflow', () => {
    const cd = CodeDeploySchema.parse({ method: 'git', repo: 'acme/acme-theme', branch: 'release/2026', paths: ['wp-content/themes/acme', './wp-content/plugins/acme-blocks/'], workflow: 'deploy.yml' });
    expect(cd.paths).toHaveLength(2);
    expect(CodeDeploySchema.parse({ method: 'git', repo: 'acme/acme-theme', branch: 'main' }).paths).toBeUndefined();
  });

  it('refuses unsafe paths and branch names that could be read as options', () => {
    const base = { method: 'git', repo: 'acme/acme-theme', branch: 'main' };
    for (const p of ['/wp-content/themes/acme', '../acme', 'wp-content/../wp-config.php', '.', './', '', 'a\\b', 'a\nb']) {
      expect(CodeDeploySchema.safeParse({ ...base, paths: [p] }).success, JSON.stringify(p)).toBe(false);
    }
    for (const b of ['-f', '--upload-pack=x', 'a..b', 'a b', 'a~1', 'a:b', 'feature/', 'x.lock', '.hidden', '@']) {
      expect(CodeDeploySchema.safeParse({ ...base, branch: b }).success, b).toBe(false);
    }
  });
});

describe('code path resolution', () => {
  it('detects theme/plugin checkouts whose origin is the repo, in any URL form', async () => {
    await fakeCheckout('wp-content/themes/acme', 'https://github.com/acme/acme-theme.git');
    await fakeCheckout('wp-content/themes/other', 'git@github.com:acme/other-theme.git');
    await fakeCheckout('wp-content/themes/no-origin', undefined);
    await fakeCheckout('wp-content/plugins/acme-blocks', 'git@github.com:Acme/ACME-theme.git');
    await mkdir(path.join(docroot, 'wp-content/plugins/akismet'), { recursive: true });
    await writeFile(path.join(docroot, 'wp-content/plugins/hello.php'), '<?php');
    const found = await findCodeCheckouts(docroot, 'acme/acme-theme', tools);
    expect(found.map((c) => c.path)).toEqual(['wp-content/themes/acme', 'wp-content/plugins/acme-blocks']);
    const cd: CodeDeploy = { method: 'git', repo: 'ssh://git@github.com/acme/acme-theme.git', branch: 'main' };
    expect(await resolveCodePaths(docroot, cd, tools)).toEqual(['wp-content/plugins/acme-blocks', 'wp-content/themes/acme']);
  });

  it('uses explicit paths as-is (normalized), without looking for checkouts', async () => {
    await fakeCheckout('wp-content/themes/acme', 'git@github.com:acme/acme-theme.git');
    const cd: CodeDeploy = { method: 'git', repo: 'acme/acme-theme', branch: 'main', paths: ['./wp-content/themes/custom/', 'wp-content//mu-plugins/acme.php'] };
    expect(await resolveCodePaths(docroot, cd, tools)).toEqual(['wp-content/mu-plugins/acme.php', 'wp-content/themes/custom']);
  });

  it('a .git file (worktree) is resolved with git remote get-url', async () => {
    const main = path.join(dir, 'theme-main');
    await mkdir(main, { recursive: true });
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'remote', 'add', 'origin', 'https://github.com/acme/acme-theme.git');
    await writeFile(path.join(main, 'style.css'), 'x');
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'wt', path.join(docroot, 'wp-content/themes/acme'));
    const found = await findCodeCheckouts(docroot, 'acme/acme-theme', tools);
    expect(found).toEqual([expect.objectContaining({ path: 'wp-content/themes/acme', originUrl: 'https://github.com/acme/acme-theme.git' })]);
  });

  it('a site repo at the docroot owns the REMOTE_PATH of its deploy workflow, else its tracked files', async () => {
    git(docroot, 'init', '-q', '-b', 'main');
    git(docroot, 'remote', 'add', 'origin', 'git@github.com:acme/acme-site.git');
    await mkdir(path.join(docroot, 'wp-content/themes/acme'), { recursive: true });
    await mkdir(path.join(docroot, 'wp-content/plugins/acme-blocks/src'), { recursive: true });
    await writeFile(path.join(docroot, 'wp-content/themes/acme/style.css'), 'x');
    await writeFile(path.join(docroot, 'wp-content/plugins/acme-blocks/src/a.php'), 'x');
    await writeFile(path.join(docroot, '.gitignore'), 'wp-content/uploads/\n');
    git(docroot, 'add', '-A');
    git(docroot, 'commit', '-q', '-m', 'init');
    const cd: CodeDeploy = { method: 'git', repo: 'acme/acme-site', branch: 'main' };
    // no workflow: the action would deploy the whole repo
    expect(await resolveCodePaths(docroot, cd, tools)).toEqual(['.gitignore', 'wp-content/plugins/acme-blocks', 'wp-content/themes/acme']);
    // workflow deploying the theme only
    await mkdir(path.join(docroot, '.github/workflows'), { recursive: true });
    await writeFile(path.join(docroot, '.github/workflows/deploy.yml'), WPE_WORKFLOW);
    expect(await resolveCodePaths(docroot, cd, tools)).toEqual(['wp-content/themes/acme']);
    expect((await findDeployCheckouts(docroot, cd, tools)).map((c) => c.path)).toEqual(['.']);
  });

  it('explicit paths: the deploy checkout is the git work tree that contains them', async () => {
    const theme = path.join(docroot, 'wp-content/themes/acme');
    await mkdir(theme, { recursive: true });
    git(theme, 'init', '-q', '-b', 'main');
    git(theme, 'remote', 'add', 'origin', 'git@github.com:acme/acme-theme.git');
    await mkdir(path.join(theme, 'inc'), { recursive: true });
    const cd: CodeDeploy = { method: 'git', repo: 'acme/acme-theme', branch: 'main', paths: ['wp-content/themes/acme/inc', 'wp-content/themes/missing'] };
    const found = await findDeployCheckouts(docroot, cd, tools);
    expect(found).toHaveLength(1);
    expect(found[0]!.path).toBe('wp-content/themes/acme');
  });

  it('workflow REMOTE_PATH parsing and tracked-file grouping', () => {
    expect(workflowRemotePaths(WPE_WORKFLOW)).toEqual(['wp-content/themes/acme']);
    expect(workflowRemotePaths('  REMOTE_PATH: wp-content/plugins/x/ # c\n  REMOTE_PATH: "${{ env.P }}"\n  REMOTE_PATH: ""\n')).toEqual(['wp-content/plugins/x', '.']);
    expect(groupTrackedFiles(['index.php', 'wp-admin/a.php', 'wp-admin/b/c.php', 'wp-content/index.php', 'wp-content/themes/acme/style.css', 'wp-content/themes/acme/inc/x.php', 'wp-content/themes/index.php'])).toEqual([
      'index.php',
      'wp-admin',
      'wp-content/index.php',
      'wp-content/themes/acme',
      'wp-content/themes/index.php',
    ]);
  });
});

describe('filters', () => {
  it('code exclusions come right after the defaults, before ignore files and path selection', () => {
    const rules = buildFilterRules({
      direction: 'push',
      ignoreFiles: [{ name: '.wpe-push-ignore', text: '!wp-content/themes/acme\n*.log\n' }],
      paths: ['wp-content/themes'],
      codePaths: ['wp-content/themes/acme', 'wp-content/plugins/[odd]*'],
    });
    const n = defaultExcludes().length;
    expect(rules.slice(n, n + 2)).toEqual([
      { type: 'exclude', pattern: '/wp-content/themes/acme', source: 'git-deploy' },
      { type: 'exclude', pattern: '/wp-content/plugins/\\[odd]\\*', source: 'git-deploy' },
    ]);
    expect(rules[n + 2]).toMatchObject({ source: '.wpe-push-ignore' });
    expect(rules.at(-1)).toEqual({ type: 'exclude', pattern: '*', source: '--files' });
    expect(codeDeployExcludes(['a', 'a'])).toHaveLength(1);
    expect(buildFilterRules({ direction: 'push', ignoreFiles: [], paths: [] })).toEqual(defaultExcludes());
  });

  it.skipIf(!existsSync('/usr/bin/rsync'))('rsync really skips the code paths (local dry run)', async () => {
    const src = path.join(dir, 'src');
    const dst = path.join(dir, 'dst');
    for (const f of ['wp-content/themes/acme/style.css', 'wp-content/themes/acme-child/style.css', 'wp-content/plugins/acme-blocks/a.php', 'wp-content/uploads/a.jpg']) {
      await mkdir(path.dirname(path.join(src, f)), { recursive: true });
      await writeFile(path.join(src, f), 'x');
    }
    await mkdir(dst, { recursive: true });
    const run = (paths: string[]): string[] => {
      const rules = buildFilterRules({ direction: 'push', ignoreFiles: [], paths, codePaths: ['wp-content/themes/acme', 'wp-content/plugins/acme-blocks'] });
      const out = execFileSync('/usr/bin/rsync', ['-rn', '--out-format=%n', ...filterArgs(rules), `${src}/`, `${dst}/`], { encoding: 'utf8' });
      return out
        .split('\n')
        .filter((l) => l && !l.endsWith('/'))
        .sort();
    };
    expect(run([])).toEqual(['wp-content/themes/acme-child/style.css', 'wp-content/uploads/a.jpg']);
    expect(run(['wp-content/themes/acme'])).toEqual([]);
    expect(run(['wp-content/themes'])).toEqual(['wp-content/themes/acme-child/style.css']);
  });
});

describe('sync plans of a git-deployed environment', () => {
  let site: Site;
  const STG = {
    id: 'env-stg',
    name: 'staging',
    host: { type: 'wpengine' as const, install: 'acmestg' },
    codeDeploy: { method: 'git' as const, repo: 'acme/acme-theme', branch: 'staging' },
  };
  const deps = (): SyncDeps => ({
    site,
    env: site.environments[0]!,
    local: new FakeLocal(site, docroot),
    dataDir: path.join(dir, 'data'),
    transport: new FakeTransport(),
    httpStatus: () => Promise.resolve(200),
  });
  beforeEach(() => {
    site = SiteSchema.parse({
      id: 'site-acme',
      slug: 'acme',
      name: 'Acme',
      root: dir,
      docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [STG],
    });
  });

  it('push: excludes the detected code paths and lists them', async () => {
    await fakeCheckout('wp-content/themes/acme', 'git@github.com:acme/acme-theme.git');
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [] } }, deps(), createTestContext());
    expect(plan.files!.codeDeployed).toEqual({ repo: 'acme/acme-theme', branch: 'staging', paths: ['wp-content/themes/acme'] });
    expect(plan.files!.filters[defaultExcludes().length]).toEqual({ type: 'exclude', pattern: '/wp-content/themes/acme', source: 'git-deploy' });
    expect(plan.warnings.join('\n')).toMatch(/excluded from this push: wp-content\/themes\/acme/);
    expect(plan.warnings.join('\n')).not.toMatch(/prefer git/);
  });

  it('pull: keeps the code paths (no exclusion) and warns they get overwritten', async () => {
    await fakeCheckout('wp-content/themes/acme', 'git@github.com:acme/acme-theme.git');
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: [] } }, deps(), createTestContext());
    expect(plan.files!.codeDeployed!.paths).toEqual(['wp-content/themes/acme']);
    expect(plan.files!.filters.some((r) => r.source === 'git-deploy')).toBe(false);
    expect(plan.warnings.join('\n')).toMatch(/Git-managed code \(acme\/acme-theme@staging\) will be overwritten.*wp-content\/themes\/acme/);
    // a pull of unrelated paths does not warn
    const uploads = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'pull', files: { paths: ['wp-content/uploads'] } }, deps(), createTestContext());
    expect(uploads.warnings.join('\n')).not.toMatch(/Git-managed/);
  });

  it('push without a local checkout warns that nothing is excluded; explicit paths need none', async () => {
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [] } }, deps(), createTestContext());
    expect(plan.files!.codeDeployed!.paths).toEqual([]);
    expect(plan.warnings.join('\n')).toMatch(/NOT excluded from this push/);
    site.environments[0] = { ...STG, codeDeploy: { ...STG.codeDeploy, paths: ['wp-content/themes/acme'] } };
    const explicit = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [] } }, deps(), createTestContext());
    expect(explicit.files!.filters).toContainEqual({ type: 'exclude', pattern: '/wp-content/themes/acme', source: 'git-deploy' });
  });

  it('environments without git deploy are unchanged', async () => {
    site.environments[0] = { id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } };
    const plan = await planSync({ siteId: site.id, envId: 'env-stg', direction: 'push', files: { paths: [] } }, deps(), createTestContext());
    expect(plan.files!.codeDeployed).toBeUndefined();
    expect(plan.files!.filters).toEqual(defaultExcludes());
  });
});
