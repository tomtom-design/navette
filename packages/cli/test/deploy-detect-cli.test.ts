import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { deployCliDeps } from '../src/commands/deploy.js';
import type { CliIO } from '../src/io.js';
import { git, GIT_TEST_ENV } from '../../core/test/helpers/git-repos.js';

let dir: string;
let dataDir: string;
let docroot: string;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

const WORKFLOW = `name: Deploy to WP Engine
on:
  push:
    branches: [develop, main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      WPE_INSTALL: \${{ github.ref_name == 'main' && 'acmeprod' || 'acmedev' }}
    steps:
      - uses: wpengine/github-action-wpe-site-deploy@v3
        with:
          WPE_ENV: \${{ env.WPE_INSTALL }}
          REMOTE_PATH: wp-content/themes/acme/
`;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-detect-cli-'));
  dataDir = path.join(dir, 'data');
  docroot = path.join(dir, 'acme', 'app', 'public');
  const theme = path.join(docroot, 'wp-content/themes/acme');
  await mkdir(path.join(theme, '.github/workflows'), { recursive: true });
  git(theme, 'init', '-q', '-b', 'main');
  git(theme, 'remote', 'add', 'origin', 'git@github.com:example-org/acme-theme.git');
  await writeFile(path.join(theme, '.github/workflows/deploy.yml'), WORKFLOW);
  await writeFile(path.join(theme, '.github/workflows/broken.yml'), 'on: [push\n  - uses: wpengine/github-action-wpe-site-deploy@v3\n');
  deployCliDeps.options = { processEnv: { ...process.env, ...GIT_TEST_ENV }, fallbackDirs: [] };
  await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [{ name: 'development', host: { type: 'wpengine', install: 'acmedev' } }],
  });
});

afterEach(async () => {
  delete deployCliDeps.options;
  await rm(dir, { recursive: true, force: true });
});

describe('navette deploy detect', { timeout: 30_000 }, () => {
  it('prints the candidates as a table, then the warnings; changes nothing', async () => {
    const registryFile = path.join(dataDir, 'sites.json');
    const before = await readFile(registryFile, 'utf8').catch(() => undefined);
    const io = memoryIO();
    expect(await runCli(['deploy', 'detect', 'acme'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain('GitHub Action deploys in acme (read-only scan)');
    expect(out).toMatch(/^#\s+BRANCH\s+INSTALL\s+ENVIRONMENT\s+REPO\s+PATHS\s+WORKFLOW$/m);
    expect(out).toMatch(/^1\s+develop\s+acmedev\s+development\s+example-org\/acme-theme\s+wp-content\/themes\/acme\s+wp-content\/themes\/acme\/\.github\/workflows\/deploy\.yml$/m);
    expect(out).toMatch(/^2\s+main\s+acmeprod\s+-\s+example-org\/acme-theme\s+wp-content\/themes\/acme\s+/m);
    expect(out).toContain("  [2] install acmeprod is not one of this site's environments");
    expect(out).toMatch(/^ {2}! wp-content\/themes\/acme\/\.github\/workflows\/broken\.yml: not valid YAML/m);
    expect(await readFile(registryFile, 'utf8').catch(() => undefined)).toBe(before);
  });

  it('--json prints { candidates, warnings }', async () => {
    const io = memoryIO();
    expect(await runCli(['deploy', 'detect', 'acme', '--json'], io)).toBe(0);
    const res = JSON.parse(io.stdout()) as { candidates: Record<string, unknown>[]; warnings: string[] };
    expect(res.candidates).toHaveLength(2);
    expect(res.candidates[0]).toMatchObject({
      branch: 'develop',
      install: 'acmedev',
      envName: 'development',
      repo: 'example-org/acme-theme',
      workflow: '.github/workflows/deploy.yml',
      codeDeploy: { method: 'git', repo: 'example-org/acme-theme', branch: 'develop', paths: ['wp-content/themes/acme'], workflow: 'deploy.yml' },
    });
    expect(res.warnings).toEqual([expect.stringContaining('broken.yml: not valid YAML')]);
  });

  it('nothing found, unknown site; deploy <slug> <env> still parses as before', async () => {
    await rm(path.join(docroot, 'wp-content/themes/acme/.github'), { recursive: true });
    const io = memoryIO();
    expect(await runCli(['deploy', 'detect', 'acme'], io)).toBe(0);
    expect(io.stdout()).toContain('No GitHub Action deploy (wpengine/github-action-wpe-site-deploy) found in acme');

    const missing = memoryIO();
    expect(await runCli(['deploy', 'detect', 'nope'], missing)).toBe(1);

    const legacy = memoryIO();
    expect(await runCli(['deploy', 'acme', 'development', '--dry-run'], legacy)).toBe(1);
    expect(legacy.stderr()).toContain('Environment "development" is not deployed with git'); // the deploy command ran, not "detect"
  });
});
