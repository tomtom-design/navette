import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSyncHistory, SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { deployCliDeps } from '../src/commands/deploy.js';
import type { CliIO } from '../src/io.js';
import { ghFixture, installFakeGh } from '../../core/test/helpers/fake-gh.js';
import type { FakeGh } from '../../core/test/helpers/fake-gh.js';
import { commitFile, git, GIT_TEST_ENV, makeRepoWithOrigin, originSha, WPE_WORKFLOW } from '../../core/test/helpers/git-repos.js';
import type { TestRepo } from '../../core/test/helpers/git-repos.js';

const RUN_ID = 12345678901;
const DISPATCH_WORKFLOW = WPE_WORKFLOW.replace('on:\n  push:', 'on:\n  workflow_dispatch:\n  push:');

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

describe('navette deploy --redeploy', { timeout: 30_000 }, () => {
  async function allowDispatch(): Promise<string> {
    const sha = await commitFile(theme, '.github/workflows/deploy.yml', DISPATCH_WORKFLOW, 'Allow manual deploys');
    git(theme, 'push', '-q', 'origin', 'main');
    git(theme, 'fetch', '-q', 'origin');
    return sha;
  }

  it('starts the workflow again on the branch as it is on GitHub, follows the run, records it', async () => {
    const sha = await allowDispatch();
    const fresh = ghFixture('run-list-queued', { headSha: sha, createdAt: new Date(Date.now() + 60_000).toISOString() });
    await gh.setState({
      auth: true,
      runList: [[], [], fresh],
      runView: { [String(RUN_ID)]: [ghFixture('run-view-in-progress'), ghFixture('run-view-success')] },
    });
    const dry = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging', '--redeploy', '--dry-run'], dry)).toBe(0);
    expect(dry.stdout()).toContain(`redeploy  available: deploy.yml on main at ${sha.slice(0, 7)} (workflow_dispatch)`);
    expect(dry.stdout()).toContain('Dry run: nothing started.');
    expect((await gh.calls()).some((c) => c[0] === 'workflow')).toBe(false);

    const io = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging', '--redeploy', '--yes'], io)).toBe(0);
    expect(io.stderr()).toContain('==> Start the workflow');
    expect(io.stderr()).toContain('==> Follow the deploy');
    expect(io.stdout()).toContain(`Redeployed ${sha.slice(0, 7)} to main: run ${RUN_ID} (Deploy to WP Engine) success`);
    expect((await gh.calls()).filter((c) => c[0] === 'workflow')).toEqual([['workflow', 'run', 'deploy.yml', '--ref=main', '--repo=acme/acme-theme']]);
    expect(originSha(repo)).toBe(sha);
    const site = await new SiteRegistry({ dataDir }).requireSite('acme');
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry).toMatchObject({ kind: 'deploy', direction: 'push', status: 'succeeded', envName: 'staging', deploy: { mode: 'redeploy', sha, runId: RUN_ID } });
  });

  it('refuses when no redeploy is possible, saying why; protected environments need the phrase', async () => {
    const noDispatch = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging', '--redeploy', '--yes'], noDispatch)).toBe(1);
    expect(noDispatch.stdout()).toContain('redeploy  unavailable (no-dispatch)');
    expect(noDispatch.stderr()).toMatch(/navette: redeploy unavailable: deploy\.yml cannot be started by hand \(no workflow_dispatch trigger\)/);

    await allowDispatch();
    await commitFile(theme, 'style.css', '/* v2 */\n', 'Bump style');
    const ahead = memoryIO();
    expect(await runCli(['deploy', 'acme', 'staging', '--redeploy', '--yes'], ahead)).toBe(1);
    expect(ahead.stderr()).toMatch(/redeploy unavailable: Local main has 1 commit\(s\) that are not on GitHub: deploy pushes them/);
    git(theme, 'reset', '-q', '--hard', 'HEAD~1');

    const prod = memoryIO();
    expect(await runCli(['deploy', 'acme', 'production', '--redeploy'], prod)).toBe(1);
    expect(prod.stderr()).toContain('"production" is protected: pass --yes-phrase acmeprod');
    expect((await gh.calls()).some((c) => c[0] === 'workflow')).toBe(false);
  });
});

describe('navette deploy runs', { timeout: 30_000 }, () => {
  it('lists the recent runs of the deploy workflow: table, --json, --limit', async () => {
    await gh.setState({ auth: true, runList: [ghFixture('run-list-history')] });
    const io = memoryIO();
    expect(await runCli(['deploy', 'runs', 'acme', 'staging'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain('Deploy runs of acme staging (acme/acme-theme@main), newest first');
    expect(out).toMatch(/RUN\s+STARTED\s+EVENT\s+RESULT\s+SHA\s+TITLE\s+URL/);
    expect(out).toMatch(/12345678950\s+2026-12-07 15:10:03 UTC\s+workflow_dispatch\s+in_progress\s+1111111\s+Deploy to WP Engine/);
    expect(out).toMatch(/12345670000\s+.*push\s+failure\s+2222222\s+Fix header spacing/);
    expect(out.indexOf('12345678950')).toBeLessThan(out.indexOf('12345670000'));

    const json = memoryIO();
    expect(await runCli(['deploy', 'runs', 'acme', 'staging', '--json', '--limit', '2'], json)).toBe(0);
    const parsed = JSON.parse(json.stdout()) as { runs: Array<{ id: number; event: string }>; error?: unknown };
    expect(parsed.error).toBeUndefined();
    expect(parsed.runs.map((r) => r.id)).toEqual([12345678950, 12345678901]);
    expect((await gh.calls()).at(-1)).toEqual(expect.arrayContaining(['--limit=2', '--workflow=deploy.yml', '--branch=main']));

    const bad = memoryIO();
    expect(await runCli(['deploy', 'runs', 'acme', 'staging', '--limit', 'lots'], bad)).toBe(1);
    expect(bad.stderr()).toContain('--limit must be a number from 1 to 100');
  });

  it('gh problems: exit 1 with a short typed message (in the JSON too)', async () => {
    await gh.setState({ auth: false });
    const io = memoryIO();
    expect(await runCli(['deploy', 'runs', 'acme', 'staging'], io)).toBe(1);
    expect(io.stderr()).toContain('navette: The GitHub CLI (gh) is not logged in to github.com: run gh auth login (DEPLOY_GH_UNAVAILABLE)');

    await gh.setState({ auth: true, runList: [{ __exit: 1, stderr: 'HTTP 403: Resource not accessible by integration' }] });
    const json = memoryIO();
    expect(await runCli(['deploy', 'runs', 'acme', 'staging', '--json'], json)).toBe(1);
    expect(JSON.parse(json.stdout())).toEqual({ runs: [], error: { code: 'DEPLOY_GH_NO_ACCESS', message: expect.stringMatching(/cannot access acme\/acme-theme/) } });
  });
});
