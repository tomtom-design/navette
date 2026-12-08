import { describe, expect, it } from 'vitest';
import { describeJob, parseGhRunList, parseGhRunView, pickDeployRun, summarizeRun } from '../src/index.js';
import { ghFixtureText } from './helpers/fake-gh.js';

const SHA = '1111111111111111111111111111111111111111';

describe('gh run list parsing', () => {
  it('queued run: conclusion "" becomes null', () => {
    const runs = parseGhRunList(ghFixtureText('run-list-queued'));
    expect(runs).toEqual([
      {
        databaseId: 12345678901,
        status: 'queued',
        conclusion: null,
        url: 'https://github.com/acme/acme-theme/actions/runs/12345678901',
        workflowName: 'Deploy to WP Engine',
        headSha: SHA,
        createdAt: '2026-12-07T15:02:11Z',
      },
    ]);
  });

  it('no run yet: empty list, nothing picked', () => {
    expect(parseGhRunList('[]\n')).toEqual([]);
    expect(parseGhRunList('')).toEqual([]);
    expect(pickDeployRun(parseGhRunList('[]'), SHA)).toBeUndefined();
  });

  it('several runs: newest first; the deploy workflow of the commit wins over other workflows', () => {
    const runs = parseGhRunList(ghFixtureText('run-list-several'));
    expect(runs.map((r) => r.databaseId)).toEqual([12345678900, 12345678899, 12345670000]);
    expect(pickDeployRun(runs, SHA)!.databaseId).toBe(12345678900);
    expect(pickDeployRun(runs.filter((r) => r.workflowName === 'Lint'), SHA)!.databaseId).toBe(12345678899);
    expect(pickDeployRun(runs, '3333333333333333333333333333333333333333')).toBeUndefined();
  });

  it('unexpected output is DEPLOY_GH_UNAVAILABLE', () => {
    expect(() => parseGhRunList('not json')).toThrow(expect.objectContaining({ code: 'DEPLOY_GH_UNAVAILABLE' }));
    expect(() => parseGhRunList('[{"status":"queued"}]')).toThrow(expect.objectContaining({ code: 'DEPLOY_GH_UNAVAILABLE' }));
    expect(() => parseGhRunList('{"databaseId":1}')).toThrow(expect.objectContaining({ code: 'DEPLOY_GH_UNAVAILABLE' }));
  });
});

describe('gh run view parsing', () => {
  it('queued: no jobs yet', () => {
    const view = parseGhRunView(ghFixtureText('run-view-queued'));
    expect(view).toEqual({ status: 'queued', conclusion: null, url: 'https://github.com/acme/acme-theme/actions/runs/12345678901', jobs: [] });
    expect(summarizeRun(view)).toEqual({ completedJobs: 0, totalJobs: 0, message: 'queued', failedJobs: [] });
  });

  it('in progress: current step of each running job', () => {
    const view = parseGhRunView(ghFixtureText('run-view-in-progress'));
    expect(view.status).toBe('in_progress');
    expect(view.jobs[0]!.conclusion).toBeNull();
    expect(view.jobs[0]!.steps[0]).toEqual({ name: 'Set up job', status: 'completed', conclusion: 'success', number: 1 });
    expect(describeJob(view.jobs[0]!)).toBe('in_progress (step 4/6: Deploy to WP Engine (acmestg))');
    expect(summarizeRun(view)).toEqual({ completedJobs: 0, totalJobs: 1, message: 'deploy: in_progress (step 4/6: Deploy to WP Engine (acmestg))', failedJobs: [] });
  });

  it('completed success', () => {
    const view = parseGhRunView(ghFixtureText('run-view-success'));
    expect(view).toMatchObject({ status: 'completed', conclusion: 'success' });
    expect(describeJob(view.jobs[0]!)).toBe('completed (success)');
    expect(summarizeRun(view)).toEqual({ completedJobs: 1, totalJobs: 1, message: 'run success', failedJobs: [] });
  });

  it('completed failure and cancelled list the failed jobs', () => {
    const failure = parseGhRunView(ghFixtureText('run-view-failure'));
    expect(failure.conclusion).toBe('failure');
    expect(summarizeRun(failure)).toMatchObject({ completedJobs: 1, message: 'run failure', failedJobs: ['deploy'] });
    const cancelled = parseGhRunView(ghFixtureText('run-view-cancelled'));
    expect(cancelled.conclusion).toBe('cancelled');
    expect(summarizeRun(cancelled).failedJobs).toEqual(['deploy']);
  });

  it('jobs without steps or ids are fine', () => {
    const view = parseGhRunView('{"status":"in_progress","conclusion":null,"url":"u","jobs":[{"name":"build","status":"queued","conclusion":""}]}');
    expect(describeJob(view.jobs[0]!)).toBe('queued');
    expect(() => parseGhRunView('{"status":"queued"}')).toThrow(expect.objectContaining({ code: 'DEPLOY_GH_UNAVAILABLE' }));
  });
});
