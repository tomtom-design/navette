import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyGhFailure, findWorkflowFile, parseGhRunHistory, parseGhRunList, pickDispatchedRun, workflowDispatch } from '../src/index.js';
import { ghFixtureText } from './helpers/fake-gh.js';

const SHA = '1111111111111111111111111111111111111111';

describe('workflowDispatch (on: string, list or map)', () => {
  it('declared', () => {
    expect(workflowDispatch('on: workflow_dispatch\njobs: {}\n')).toEqual({ ok: true });
    expect(workflowDispatch('on: [push, workflow_dispatch]\njobs: {}\n')).toEqual({ ok: true });
    expect(workflowDispatch('on:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs: {}\n')).toEqual({ ok: true });
    expect(workflowDispatch('on:\n  workflow_dispatch:\n    inputs:\n      note:\n        required: false\n      level:\n        required: true\n        default: full\n')).toEqual({ ok: true });
  });

  it('not declared, unusable, or not a workflow', () => {
    expect(workflowDispatch('on: push\n')).toMatchObject({ ok: false, why: 'no-dispatch' });
    expect(workflowDispatch('on: [push, pull_request]\n')).toMatchObject({ ok: false, why: 'no-dispatch' });
    expect(workflowDispatch('on:\n  push:\n    branches: [main]\n')).toMatchObject({ ok: false, why: 'no-dispatch' });
    expect(workflowDispatch('name: x\n')).toMatchObject({ ok: false, why: 'no-dispatch' });
    expect(workflowDispatch('on:\n  workflow_dispatch:\n    inputs:\n      target:\n        required: true\n')).toMatchObject({
      ok: false,
      why: 'required-inputs',
      detail: expect.stringMatching(/\(target\)/),
    });
    expect(workflowDispatch('on: [unclosed\n')).toMatchObject({ ok: false, why: 'invalid' });
    expect(workflowDispatch('- just\n- a list\n')).toMatchObject({ ok: false, why: 'invalid' });
  });
});

describe('findWorkflowFile', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'navette-wf-'));
    await mkdir(path.join(dir, '.github', 'workflows'), { recursive: true });
    await writeFile(path.join(dir, '.github', 'workflows', 'deploy.yml'), 'name: "Deploy to WP Engine"\non: workflow_dispatch\n');
    await writeFile(path.join(dir, '.github', 'workflows', 'lint.yaml'), 'name: Lint\non: push\n');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('by file name, by .github/workflows path, by workflow name; undefined otherwise', async () => {
    expect(await findWorkflowFile(dir, 'deploy.yml')).toMatchObject({ file: 'deploy.yml', name: 'Deploy to WP Engine' });
    expect(await findWorkflowFile(dir, '.github/workflows/lint.yaml')).toMatchObject({ file: 'lint.yaml', name: 'Lint' });
    expect(await findWorkflowFile(dir, 'Deploy to WP Engine')).toMatchObject({ file: 'deploy.yml' });
    expect(await findWorkflowFile(dir, 'missing.yml')).toBeUndefined();
    expect(await findWorkflowFile(path.join(dir, 'nowhere'), 'deploy.yml')).toBeUndefined();
  });
});

describe('pickDispatchedRun', () => {
  const run = (databaseId: number, createdAt: string, headSha = SHA) => ({
    databaseId,
    status: 'queued',
    conclusion: null,
    url: `https://github.com/acme/acme-theme/actions/runs/${databaseId}`,
    workflowName: 'Deploy to WP Engine',
    headSha,
    createdAt,
  });
  const since = Date.parse('2026-12-08T10:00:00Z');

  it('a run created since the dispatch that was not listed before, oldest first, the dispatched head preferred', () => {
    const runs = [run(3, '2026-12-08T10:00:20Z'), run(2, '2026-12-08T10:00:10Z', '2'.repeat(40)), run(1, '2026-12-08T10:00:05Z'), run(0, '2026-12-08T09:00:00Z')];
    expect(pickDispatchedRun(runs, { since, known: new Set([1]), sha: SHA })!.databaseId).toBe(3);
    expect(pickDispatchedRun(runs, { since, known: new Set([1, 3]), sha: SHA })!.databaseId).toBe(2);
    expect(pickDispatchedRun(runs, { since, known: new Set([1, 2, 3]), sha: SHA })).toBeUndefined();
    expect(pickDispatchedRun(runs, { since, known: new Set(), sha: SHA, runId: 0 })!.databaseId).toBe(0);
    expect(pickDispatchedRun(parseGhRunList('[]'), { since, known: new Set(), sha: SHA })).toBeUndefined();
  });
});

describe('parseGhRunHistory', () => {
  it('newest first; conclusion "" and gh zero times become null / undefined', () => {
    const runs = parseGhRunHistory(ghFixtureText('run-list-history'));
    expect(runs.map((r) => r.databaseId)).toEqual([12345678950, 12345678901, 12345670000]);
    expect(runs[0]).toMatchObject({ conclusion: null, event: 'workflow_dispatch', displayTitle: 'Deploy to WP Engine' });
    expect(runs[1]!.startedAt).toBeUndefined();
    expect(parseGhRunHistory('')).toEqual([]);
    expect(() => parseGhRunHistory('{"databaseId":1}')).toThrow(expect.objectContaining({ code: 'DEPLOY_GH_UNAVAILABLE' }));
  });
});

describe('classifyGhFailure', () => {
  const failed = (stderr: string, code = 'EXEC_NONZERO') => Object.assign(new Error(`Command failed (exit 1): gh run list\n${stderr}`), { code, result: { stdout: '', stderr } });
  const what = { command: 'gh run list', repo: 'acme/acme-theme', workflow: 'deploy.yml' };

  it('maps gh failures to short typed problems', () => {
    expect(classifyGhFailure(failed('To get started with GitHub CLI, please run:  gh auth login'), what)).toEqual({
      code: 'DEPLOY_GH_UNAVAILABLE',
      message: 'The GitHub CLI (gh) is not logged in to github.com: run gh auth login',
    });
    expect(classifyGhFailure(failed('HTTP 401: Bad credentials (https://api.github.com/graphql)'), what).code).toBe('DEPLOY_GH_UNAVAILABLE');
    expect(classifyGhFailure(failed('Unknown JSON field: "startedAt"\nAvailable fields: ...'), what).message).toMatch(/too old/);
    expect(classifyGhFailure(failed('could not find any workflows named deploy.yml'), what).code).toBe('DEPLOY_NO_WORKFLOW');
    expect(classifyGhFailure(failed('HTTP 404: Not Found (https://api.github.com/repos/acme/acme-theme/actions/runs)'), what).code).toBe('DEPLOY_GH_NO_ACCESS');
    expect(classifyGhFailure(failed('', 'EXEC_TIMEOUT'), what)).toMatchObject({ code: 'DEPLOY_GH_UNAVAILABLE', message: expect.stringMatching(/did not answer in time/) });
    expect(classifyGhFailure(failed('', 'EXEC_SPAWN_FAILED'), what).message).toMatch(/could not be started/);
    const long = classifyGhFailure(failed(`${'x'.repeat(400)}\nmore`), what);
    expect(long.message.length).toBeLessThan(200);
    expect(long.message).not.toMatch(/\n/);
  });
});
