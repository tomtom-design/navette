import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { deployCliDeps } from '../src/commands/deploy.js';
import type { CliIO } from '../src/io.js';
import { ghFixture, installFakeGh } from '../../core/test/helpers/fake-gh.js';
import type { FakeGh } from '../../core/test/helpers/fake-gh.js';
import { commitFile, GIT_TEST_ENV, makeRepoWithOrigin, originSha, WPE_WORKFLOW } from '../../core/test/helpers/git-repos.js';
import type { TestRepo } from '../../core/test/helpers/git-repos.js';

const RUN_ID = 12345678901;

let dir: string;
let dataDir: string;
let theme: string;
let repo: TestRepo;
let gh: FakeGh;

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

async function ghRunScript(sha: string): Promise<void> {
  await gh.setState({
    auth: true,
    runList: [[], ghFixture('run-list-queued', { headSha: sha })],
    runView: { [String(RUN_ID)]: [ghFixture('run-view-in-progress'), ghFixture('run-view-success')] },
  });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-deploy-cli-'));
  dataDir = path.join(dir, 'data');
  const docroot = path.join(dir, 'acme', 'app', 'public');
  theme = path.join(docroot, 'wp-content/themes/acme');
  repo = await makeRepoWithOrigin(theme, path.join(dir, 'github', 'acme-theme.git'), {
    files: { 'style.css': '/* Theme Name: Acme */\n', '.github/workflows/deploy.yml': WPE_WORKFLOW },
  });
  gh = await installFakeGh(path.join(dir, 'gh'), { auth: true });
  deployCliDeps.options = { processEnv: { ...gh.env, ...GIT_TEST_ENV }, fallbackDirs: [], pollIntervalMs: 5, runAppearTimeoutMs: 5_000 };
  const codeDeploy = { method: 'git' as const, repo: 'acme/acme-theme', branch: 'main' };
  await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'production', host: { type: 'wpengine', install: 'acmeprod' }, codeDeploy },
      { name: 'staging', host: { type: 'wpengine', install: 'acmestg' }, codeDeploy },
    ],
  });
});

afterEach(async () => {
  delete deployCliDeps.options;
  delete deployCliDeps.prompt;
  await rm(dir, { recursive: true, force: true });
});

describe('navette deploy', { timeout: 30_000 }, () => {
  it('--dry-run prints the plan and pushes nothing', async () => {
    const before = originSha(repo);
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const io = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('Deploy local → staging  (acme, acme/acme-theme@main)');
    expect(io.stdout()).toContain(`${sha.slice(0, 7)} Bump style`);
    expect(io.stdout()).toContain('workflow  deploy.yml');
    expect(io.stdout()).toContain('Dry run: nothing pushed.');
    expect(originSha(repo)).toBe(before);
  });

  it('protected environments need --yes-phrase (exact), unprotected ones --yes when not interactive', async () => {
    const before = originSha(repo);
    await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const noPhrase = memoryIO();
    expect(await runCli(['deploy', 'acme', 'production'], noPhrase)).toBe(1);
    expect(noPhrase.stderr()).toContain('"production" is protected: pass --yes-phrase acmeprod');
    const wrong = memoryIO();
    expect(await runCli(['deploy', 'acme', 'production', '--yes-phrase', 'acme'], wrong)).toBe(1);
    expect(wrong.stderr()).toMatch(/Confirmation does not match "acmeprod"/);
    const noYes = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging'], noYes)).toBe(1);
    expect(noYes.stderr()).toContain('pass --yes to deploy');
    expect(originSha(repo)).toBe(before);
  });

  it('deploys: pushes the branch and follows the run to success', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    await ghRunScript(sha);
    const io = memoryIO();
    expect(await runCli(['deploy', 'acme', 'production', '--yes-phrase', 'acmeprod'], io)).toBe(0);
    expect(originSha(repo)).toBe(sha);
    expect(io.stderr()).toContain('==> Push main to GitHub');
    expect(io.stderr()).toContain('==> Follow the deploy');
    expect(io.stderr()).toContain('Job deploy: in_progress (step 4/6: Deploy to WP Engine (acmestg))');
    expect(io.stdout()).toContain(`Deployed ${sha.slice(0, 7)} to main: run ${RUN_ID} (Deploy to WP Engine) success`);
    expect(io.stdout()).not.toContain('"databaseId"'); // gh JSON stays out of the output
  });

  it('a failed run exits 1 with the run url', async () => {
    const sha = await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    await gh.setState({
      auth: true,
      runList: [ghFixture('run-list-queued', { headSha: sha })],
      runView: { [String(RUN_ID)]: [ghFixture('run-view-failure')] },
    });
    const io = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging', '--yes'], io)).toBe(1);
    expect(io.stderr()).toMatch(/navette: The GitHub Actions run ended with "failure" \(deploy\): https:\/\/github.com\/acme\/acme-theme\/actions\/runs\/12345678901/);
  });
});
