import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeDeploySchema, detectCodeDeploy, SiteSchema } from '../src/index.js';
import type { CodeDeployCandidate, Site } from '../src/index.js';
import { evaluateCondition, evaluateTemplate, UNKNOWN } from '../src/deploy/expression.js';
import type { ContextResolver } from '../src/deploy/expression.js';
import { git, GIT_TEST_ENV, WPE_WORKFLOW } from './helpers/git-repos.js';

let dir: string;
let docroot: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-detect-'));
  docroot = path.join(dir, 'app', 'public');
  await mkdir(path.join(docroot, 'wp-content/themes'), { recursive: true });
  await mkdir(path.join(docroot, 'wp-content/plugins'), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const tools = { processEnv: { ...process.env, ...GIT_TEST_ENV } };

function makeSite(envs: { name: string; install?: string; type?: 'ssh' }[] = []): Site {
  return SiteSchema.parse({
    id: 'site-harbor',
    slug: 'harbor-bakery',
    name: 'Harbor Bakery',
    root: path.join(dir),
    docroot,
    localUrl: 'https://harbor-bakery.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: envs.map((e) => ({
      id: `env-${e.name}`,
      name: e.name,
      host: e.type === 'ssh' ? { type: 'ssh', host: 'h', user: 'u', root: '/srv/x' } : { type: 'wpengine', ...(e.install ? { install: e.install } : {}) },
    })),
  });
}

/** A git checkout (docroot-relative `rel`, `.` = docroot) with origin `origin` (never contacted) and workflow files. */
async function checkout(rel: string, origin: string | undefined, workflows: Record<string, string>, files: Record<string, string> = {}): Promise<string> {
  const d = rel === '.' ? docroot : path.join(docroot, rel);
  await mkdir(d, { recursive: true });
  git(d, 'init', '-q', '-b', 'main');
  if (origin) git(d, 'remote', 'add', 'origin', origin);
  for (const [name, text] of Object.entries(workflows)) {
    await mkdir(path.join(d, '.github/workflows'), { recursive: true });
    await writeFile(path.join(d, '.github/workflows', name), text);
  }
  for (const [f, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(d, f)), { recursive: true });
    await writeFile(path.join(d, f), text);
  }
  return d;
}

async function detect(site: Site): Promise<{ candidates: CodeDeployCandidate[]; warnings: string[] }> {
  const warnings: string[] = [];
  const candidates = await detectCodeDeploy(site, { ...tools, onWarning: (w) => warnings.push(w) });
  for (const c of candidates) if (c.codeDeploy) expect(CodeDeploySchema.safeParse(c.codeDeploy).success).toBe(true);
  return { candidates, warnings };
}

/** Common shape: job env WPE_INSTALL mapping branch → install, WPE_ENV: ${{ env.WPE_INSTALL }}. */
const ENV_MAPPING_WORKFLOW = `name: Deploy to WP Engine
on:
  push:
    branches: [develop, staging, main]
  workflow_dispatch:
concurrency:
  group: deploy-\${{ github.ref_name }}
  cancel-in-progress: false
jobs:
  deploy:
    name: deploy
    runs-on: ubuntu-latest
    env:
      WPE_INSTALL: \${{ github.ref_name == 'main' && 'acmeprod' || github.ref_name == 'staging' && 'acmestg' || 'acmedev' }}
    steps:
      - uses: actions/checkout@v7
      - name: Build assets
        run: npm run build
        env:
          GMAP_API_KEY: \${{ secrets.GMAP_API_KEY }}
      - name: Deploy to WP Engine (\${{ env.WPE_INSTALL }})
        uses: wpengine/github-action-wpe-site-deploy@v3
        with:
          WPE_SSHG_KEY_PRIVATE: \${{ secrets.WPE_SSHG_KEY_PRIVATE }}
          WPE_ENV: \${{ env.WPE_INSTALL }}
          SRC_PATH: "./"
          REMOTE_PATH: "wp-content/themes/acme/"
          CACHE_CLEAR: true
`;

describe('detectCodeDeploy', () => {
  it("env mapping by branch (per-branch env mapping workflow): one candidate per branch, matched to the environments", async () => {
    const theme = await checkout('wp-content/themes/acme', 'git@github.com:example-org/acme-theme.git', { 'deploy.yml': ENV_MAPPING_WORKFLOW });
    const site = makeSite([{ name: 'production', install: 'acmeprod' }, { name: 'development', install: 'acmedev' }]);
    const { candidates, warnings } = await detect(site);
    expect(warnings).toEqual([]);
    expect(candidates.map((c) => [c.branch, c.install, c.envName])).toEqual([
      ['develop', 'acmedev', 'development'],
      ['staging', 'acmestg', undefined],
      ['main', 'acmeprod', 'production'],
    ]);
    expect(candidates[0]).toEqual({
      checkout: theme,
      workflow: '.github/workflows/deploy.yml',
      repo: 'example-org/acme-theme',
      branch: 'develop',
      install: 'acmedev',
      paths: ['wp-content/themes/acme'],
      envId: 'env-development',
      envName: 'development',
      codeDeploy: { method: 'git', repo: 'example-org/acme-theme', branch: 'develop', paths: ['wp-content/themes/acme'], workflow: 'deploy.yml' },
      warnings: [],
    });
    expect(candidates[1]!.envId).toBeUndefined();
    expect(candidates[1]!.warnings).toEqual(["install acmestg is not one of this site's environments"]);
  });

  it('workflow-level env, ${{ vars }} and run-time values: install only when statically readable', async () => {
    await checkout('wp-content/themes/acme', 'https://github.com/acme/acme-theme.git', {
      'deploy.yml': `on:
  push:
    branches: develop
env:
  INSTALL_DEV: acmedev
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: wpengine/github-action-wpe-site-deploy@main
        env:
          # step env may read the workflow env (workflow/job env may not: GitHub has no env context there)
          WPE_INSTALL: \${{ github.ref == 'refs/heads/develop' && env.INSTALL_DEV || vars.PROD_INSTALL }}
        with:
          WPE_ENV: \${{ env.WPE_INSTALL }}
`,
      'vars.yml': `on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: wpengine/github-action-wpe-site-deploy@v3
        with: { WPE_ENV: "\${{ vars.WPE_ENV }}" }
`,
      'runtime.yml': `on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    env: { WPE_INSTALL: acmeprod }
    steps:
      - run: echo "WPE_INSTALL=acmestg" >> "$GITHUB_ENV"
      - uses: wpengine/github-action-wpe-site-deploy@v3
        with: { WPE_ENV: "\${{ env.WPE_INSTALL }}" }
`,
    });
    const { candidates, warnings } = await detect(makeSite([{ name: 'development', install: 'acmedev' }, { name: 'production', install: 'acmeprod' }]));
    expect(warnings).toEqual([]);
    const [dev, runtime, vars] = candidates; // sorted by file name
    expect(dev).toMatchObject({ workflow: '.github/workflows/deploy.yml', branch: 'develop', install: 'acmedev', envName: 'development', paths: ['wp-content/themes/acme'] });
    expect(vars).toMatchObject({ workflow: '.github/workflows/vars.yml', branch: 'main', paths: ['wp-content/themes/acme'] });
    expect(vars!.install).toBeUndefined();
    expect(vars!.envId).toBeUndefined();
    expect(vars!.codeDeploy).toEqual({ method: 'git', repo: 'acme/acme-theme', branch: 'main', paths: ['wp-content/themes/acme'], workflow: 'vars.yml' });
    expect(vars!.warnings).toEqual([expect.stringContaining('WPE_ENV "${{ vars.WPE_ENV }}" is not statically readable for branch main')]);
    expect(runtime).toMatchObject({ install: 'acmeprod', envName: 'production' });
    expect(runtime!.warnings).toEqual([expect.stringContaining('may set WPE_INSTALL at run time ($GITHUB_ENV)')]);
  });

  it('literal WPE_ENV: one candidate per branch, globs and negations handled, invalid branches not saveable', async () => {
    await checkout('.', 'git@github.com:acme/acme-site.git', {
      'deploy.yml': WPE_WORKFLOW.replace('branches: [develop, staging, main]', "branches: [develop, 'release/**', staging, main, '!main', 'bad..name']"),
    });
    const { candidates, warnings } = await detect(makeSite([{ name: 'staging', install: 'acmestg' }]));
    expect(warnings).toEqual([]);
    expect(candidates.map((c) => c.branch)).toEqual(['develop', 'staging', 'bad..name']);
    for (const c of candidates) {
      expect(c).toMatchObject({ checkout: docroot, repo: 'acme/acme-site', install: 'acmestg', envId: 'env-staging', paths: ['wp-content/themes/acme'] });
      expect(c.warnings).toContain('branch pattern "release/**" is not a single branch: not listed (add it by hand if it deploys)');
    }
    expect(candidates[1]!.codeDeploy).toEqual({ method: 'git', repo: 'acme/acme-site', branch: 'staging', paths: ['wp-content/themes/acme'], workflow: 'deploy.yml' });
    expect(candidates[2]!.codeDeploy).toBeUndefined();
    expect(candidates[2]!.warnings).toContainEqual(expect.stringMatching(/^cannot be saved as a git deploy \(branch: invalid git branch name\)/));
  });

  it('expression mappings on github.ref / github.ref_name, and job/step if: conditions per branch', async () => {
    await checkout('wp-content/plugins/acme-blocks', 'git@github.com:acme/acme-blocks.git', {
      'ternary.yml': `on:
  push:
    branches: [main, develop]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: wpengine/github-action-wpe-site-deploy@v3
        with:
          WPE_ENV: \${{ github.ref == 'refs/heads/main' && 'acmeprod' || 'acmedev' }}
          REMOTE_PATH: wp-content/plugins/acme-blocks
`,
      'partial.yml': `on:
  push:
    branches: [develop, main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: wpengine/github-action-wpe-site-deploy@v3
        with:
          WPE_ENV: \${{ github.ref_name == 'develop' && 'acmedev' }}
`,
      'jobs.yml': `on:
  push:
    branches: [main, staging, develop]
jobs:
  prod:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: wpengine/github-action-wpe-site-deploy@v3
        with: { WPE_ENV: acmeprod }
  others:
    if: \${{ github.ref != 'refs/heads/main' }}
    runs-on: ubuntu-latest
    steps:
      - if: success() && startsWith(github.ref, 'refs/heads/stag')
        uses: wpengine/github-action-wpe-site-deploy@v3
        with: { WPE_ENV: acmestg }
      - if: github.ref_name == 'develop'
        uses: wpengine/github-action-wpe-site-deploy@v3
        with: { WPE_ENV: acmedev }
`,
    });
    const { candidates, warnings } = await detect(makeSite([{ name: 'production', install: 'acmeprod' }, { name: 'staging', install: 'acmestg' }, { name: 'development', install: 'acmedev' }]));
    expect(warnings).toEqual([]);
    const rows = candidates.map((c) => [path.posix.basename(c.workflow), c.branch, c.install ?? null, c.envName ?? null]);
    expect(rows).toEqual([
      ['jobs.yml', 'main', 'acmeprod', 'production'],
      ['jobs.yml', 'staging', 'acmestg', 'staging'],
      ['jobs.yml', 'develop', 'acmedev', 'development'],
      ['partial.yml', 'develop', 'acmedev', 'development'],
      ['partial.yml', 'main', null, null],
      ['ternary.yml', 'main', 'acmeprod', 'production'],
      ['ternary.yml', 'develop', 'acmedev', 'development'],
    ]);
    expect(candidates[4]!.warnings).toEqual([expect.stringContaining('gives no install for branch main (false)')]);
    for (const c of candidates) expect(c.paths).toEqual(['wp-content/plugins/acme-blocks']);
  });

  it('non-WPE workflows are ignored; unparseable or branch-less WPE workflows only warn', async () => {
    await checkout('wp-content/themes/acme', 'git@github.com:acme/acme-theme.git', {
      'build.yml': 'on: [push, pull_request]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n',
      'broken-other.yml': 'on: [push\n  jobs: : :\n',
      'comment.yml': '# later: wpengine/github-action-wpe-site-deploy\non: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n',
      'broken.yaml': 'on:\n  push:\n    branches: [main\njobs:\n  deploy:\n    steps:\n      - uses: wpengine/github-action-wpe-site-deploy@v3\n',
      'any-branch.yml': 'on: push\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: wpengine/github-action-wpe-site-deploy@v3\n        with: { WPE_ENV: acmedev }\n',
      'manual.yml': 'on: workflow_dispatch\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: wpengine/github-action-wpe-site-deploy@v3\n        with: { WPE_ENV: acmedev }\n',
      'deploy.yml': WPE_WORKFLOW,
    });
    const { candidates, warnings } = await detect(makeSite());
    expect(candidates.map((c) => [path.posix.basename(c.workflow), c.branch])).toEqual([
      ['deploy.yml', 'develop'],
      ['deploy.yml', 'staging'],
      ['deploy.yml', 'main'],
    ]);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/^wp-content\/themes\/acme\/\.github\/workflows\/any-branch\.yml: runs on pushes to any branch/);
    expect(warnings[1]).toMatch(/^wp-content\/themes\/acme\/\.github\/workflows\/broken\.yaml: not valid YAML \(.+\): skipped$/);
    expect(warnings[2]).toMatch(/^wp-content\/themes\/acme\/\.github\/workflows\/manual\.yml: does not run on branch pushes/);
  });

  it('REMOTE_PATH normalisation and fallbacks (checkout folder; docroot repo: its tracked files, never the whole docroot)', async () => {
    const wf = (remote: string | undefined, branch = 'main'): string =>
      `on: { push: { branches: [${branch}] } }\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: wpengine/github-action-wpe-site-deploy@v3\n        with:\n          WPE_ENV: acmedev\n${remote === undefined ? '' : `          REMOTE_PATH: ${remote}\n`}`;
    await checkout('wp-content/plugins/acme-blocks', 'git@github.com:acme/acme-blocks.git', {
      '1-messy.yml': wf('"/wp-content//plugins/./acme-blocks/"'),
      '2-escape.yml': wf('"../../etc"'),
      '3-absent.yml': wf(undefined),
      '4-root.yml': wf('""'),
      '5-vars.yml': wf("${{ vars.REMOTE }}"),
      '6-branch.yml': wf("\"wp-content/plugins/acme-blocks-${{ github.ref_name }}\"", 'beta'),
    });
    const site = await checkout('.', 'git@github.com:acme/acme-site.git', { 'deploy.yml': wf(undefined) }, { 'index.php': '<?php', 'wp-content/themes/acme/style.css': 'x', '.gitignore': 'wp-content/uploads/\n' });
    git(site, 'add', 'index.php', '.gitignore', 'wp-content/themes/acme/style.css');
    git(site, 'commit', '-q', '-m', 'init');

    const { candidates, warnings } = await detect(makeSite([{ name: 'development', install: 'acmedev' }]));
    expect(warnings).toEqual([]);
    const byWorkflow = Object.fromEntries(candidates.map((c) => [`${path.relative(docroot, c.checkout) || '.'}:${path.posix.basename(c.workflow)}`, c]));
    expect(byWorkflow['wp-content/plugins/acme-blocks:1-messy.yml']).toMatchObject({ paths: ['wp-content/plugins/acme-blocks'], warnings: [] });
    expect(byWorkflow['wp-content/plugins/acme-blocks:2-escape.yml']).toMatchObject({
      paths: ['wp-content/plugins/acme-blocks'],
      warnings: ['REMOTE_PATH "../../etc" leaves the install root: code paths taken from the checkout'],
    });
    expect(byWorkflow['wp-content/plugins/acme-blocks:3-absent.yml']).toMatchObject({ paths: ['wp-content/plugins/acme-blocks'], warnings: [] });
    expect(byWorkflow['wp-content/plugins/acme-blocks:4-root.yml']).toMatchObject({ paths: ['wp-content/plugins/acme-blocks'], warnings: [] });
    expect(byWorkflow['wp-content/plugins/acme-blocks:5-vars.yml']!.warnings).toEqual([expect.stringContaining('REMOTE_PATH "${{ vars.REMOTE }}" is not statically readable')]);
    expect(byWorkflow['wp-content/plugins/acme-blocks:6-branch.yml']).toMatchObject({ branch: 'beta', paths: ['wp-content/plugins/acme-blocks-beta'] });
    const siteRepo = byWorkflow['.:deploy.yml']!;
    expect(siteRepo.paths).toEqual(['.gitignore', 'index.php', 'wp-content/themes/acme']);
    expect(siteRepo.codeDeploy).toEqual({ method: 'git', repo: 'acme/acme-site', branch: 'main', workflow: 'deploy.yml' }); // paths re-detected at each sync

    // an empty docroot repo: nothing tracked, never the whole docroot
    await rm(path.join(docroot, 'wp-content/plugins/acme-blocks'), { recursive: true });
    await rm(path.join(docroot, '.git'), { recursive: true });
    await checkout('.', 'git@github.com:acme/acme-site.git', {});
    const empty = (await detect(makeSite())).candidates;
    expect(empty).toHaveLength(1);
    expect(empty[0]!.paths).toEqual([]);
    expect(empty[0]!.warnings).toContainEqual(expect.stringContaining('refusing to treat the whole docroot as code'));
  });

  it('env matching: wpengine installs only, case-insensitive, first of several; no codeDeploy without a usable origin', async () => {
    await checkout('wp-content/themes/acme', undefined, { 'deploy.yml': WPE_WORKFLOW.replace('[develop, staging, main]', '[main]') });
    await checkout('wp-content/themes/local-origin', '/srv/git/acme.git', { 'deploy.yml': WPE_WORKFLOW.replace('[develop, staging, main]', '[main]') });
    const site = makeSite([{ name: 'ssh', type: 'ssh' }, { name: 'stg', install: 'acmestg' }, { name: 'stg-copy', install: 'acmestg' }, { name: 'unknown' }]);
    const { candidates } = await detect(site);
    expect(candidates).toHaveLength(2);
    for (const c of candidates) {
      expect(c).toMatchObject({ repo: null, install: 'acmestg', envId: 'env-stg', envName: 'stg' });
      expect(c.codeDeploy).toBeUndefined();
      expect(c.warnings).toContain('install acmestg matches several environments (stg, stg-copy): stg is used');
    }
    expect(candidates[0]!.warnings[0]).toBe('the checkout has no origin remote: it cannot be used for git deploy');
    expect(candidates[1]!.warnings[0]).toBe('the origin remote is not a GitHub owner/name repository: it cannot be used for git deploy');

    await writeFile(path.join(docroot, 'wp-content/themes/acme/.github/workflows/deploy.yml'), WPE_WORKFLOW.replace('[develop, staging, main]', '[main]').replace('WPE_ENV: acmestg', 'WPE_ENV: AcmeStg'));
    const upper = (await detect(makeSite([{ name: 'stg', install: 'acmestg' }]))).candidates[0]!;
    expect(upper).toMatchObject({ install: 'AcmeStg', envName: 'stg' });
  });

  it('a missing docroot or a site without checkouts gives no candidate', async () => {
    expect((await detect(makeSite())).candidates).toEqual([]);
    await rm(docroot, { recursive: true });
    const { candidates, warnings } = await detect(makeSite());
    expect(candidates).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('not found: nothing to scan')]);
  });
});

describe('static GitHub expressions', () => {
  const push = (branch: string, env: Record<string, string> = {}): ContextResolver => (p) => {
    const [ctx, key] = [p[0]!.toLowerCase(), p[1]];
    if (p.length !== 2 || key === undefined) return UNKNOWN;
    if (ctx === 'github') return ({ ref: `refs/heads/${branch}`, ref_name: branch } as Record<string, string>)[key.toLowerCase()] ?? UNKNOWN;
    if (ctx === 'env') return env[key] ?? UNKNOWN;
    return UNKNOWN;
  };

  it('evaluates templates with GitHub semantics', () => {
    expect(evaluateTemplate('acme', push('main'))).toBe('acme');
    expect(evaluateTemplate("${{ github.ref_name == 'MAIN' && 'prod' || 'dev' }}", push('main'))).toBe('prod'); // strings compare ignoring case
    expect(evaluateTemplate("${{ github.ref_name == 'main' && 'prod' || 'dev' }}", push('feature/x'))).toBe('dev');
    expect(evaluateTemplate("${{ github.ref_name == 'develop' && 'dev' }}", push('main'))).toBe(false);
    expect(evaluateTemplate("site-${{ github.ref_name }}-${{ 'it''s' }}", push('main'))).toBe("site-main-it's");
    expect(evaluateTemplate("${{ format('{0}-{1}', 'a', github.ref_name) }}", push('dev'))).toBe('a-dev');
    expect(evaluateTemplate("${{ env['X'] }}", push('dev', { X: 'x' }))).toBe('x');
    expect(evaluateTemplate("${{ (github.ref_name == 'main') && '}}' || 'b' }}", push('main'))).toBe('}}');
    // UNKNOWN propagates unless short-circuited
    expect(evaluateTemplate('${{ vars.X }}', push('main'))).toBe(UNKNOWN);
    expect(evaluateTemplate("${{ github.ref_name == 'main' && vars.PROD || 'dev' }}", push('develop'))).toBe('dev');
    expect(evaluateTemplate("${{ github.ref_name == 'main' && vars.PROD || 'dev' }}", push('main'))).toBe(UNKNOWN);
    expect(evaluateTemplate('${{ toJSON(github) }}', push('main'))).toBe(UNKNOWN);
    expect(evaluateTemplate("${{ 'unterminated }}", push('main'))).toBe(UNKNOWN);
    expect(evaluateTemplate('${{ github.ref ==  }}', push('main'))).toBe(UNKNOWN);
    expect(evaluateTemplate('${{ 1 == true && null == 0 && 0x10 == 16 }}', push('main'))).toBe(true);
  });

  it('evaluates if: conditions', () => {
    expect(evaluateCondition(undefined, push('main'))).toBe(true);
    expect(evaluateCondition(false, push('main'))).toBe(false);
    expect(evaluateCondition("github.ref == 'refs/heads/main'", push('main'))).toBe(true);
    expect(evaluateCondition("${{ github.ref == 'refs/heads/main' }}", push('dev'))).toBe(false);
    expect(evaluateCondition("!startsWith(github.ref_name, 'release/')", push('release/1'))).toBe(false);
    expect(evaluateCondition("always() && contains(github.ref, 'MAIN')", push('main'))).toBe(true);
    expect(evaluateCondition("failure() || github.ref_name != 'main'", push('main'))).toBe(false);
    expect(evaluateCondition("steps.x.outputs.ok == 'true'", push('main'))).toBeUndefined();
  });
});
