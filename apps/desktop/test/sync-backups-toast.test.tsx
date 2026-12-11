/*
 * T168 (review of T141): a pull or push that ends while the Activity drawer is closed says in its toast how many backups
 * it kept, and offers Show Backups (Activity on that job), unless a Deploy offer takes the toast's one button. A failed
 * sync says so too (its backups are in its history row, read again: main announces the row after the job ends), and a
 * cancelled one that kept backups gets a toast of its own. Renderer code (`window.navette` stubbed): a .tsx test, checked
 * under the renderer's tsconfig like sync-backups-render.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onJobFinished } from '../src/renderer/src/lib/actions';
import { getState, setState } from '../src/renderer/src/lib/store';
import type { JobSnapshot, Site, SyncBackupItem, SyncHistoryItem } from '../src/shared/types';

const SITE = {
  id: 'site_acme',
  slug: 'acme',
  name: 'Acme',
  environments: [
    { id: 'env_stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } },
    { id: 'env_prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' }, codeDeploy: { repo: 'acme/site', branch: 'main', paths: ['wp-content/themes/acme'] } },
  ],
} as unknown as Site;

const BACKUPS: SyncBackupItem[] = [
  { kind: 'remote-db', path: '/data/backups/acme/20261211T090000Z-staging-pre-push.sql.gz', description: 'staging database before the push' },
  { kind: 'remote-files', path: '/data/backups/acme/20261211T090000Z-staging-pre-push-files', description: '3 remote file(s) that the push overwrites or deletes' },
];

/** What main's sync.history answers (the stubbed bridge). */
let served: SyncHistoryItem[] = [];
const historyCalls: string[] = [];

function syncResult(backups: SyncBackupItem[], envId = 'env_stg') {
  return {
    historyId: 'sync_1',
    siteId: 'site_acme',
    envId,
    direction: 'push',
    files: { counts: { add: 2, update: 1, delete: 0 } },
    verification: { ok: true, checks: [] },
    backups,
    warnings: [],
  };
}

function finish(job: Partial<JobSnapshot>): JobSnapshot {
  const snap = {
    id: 'job_push',
    kind: 'sync.push',
    title: 'Push Local → staging · Acme',
    status: 'succeeded',
    createdAt: 1,
    lastSeq: 9,
    meta: { siteId: 'site_acme', envId: 'env_stg', action: 'push' },
    ...job,
  } as JobSnapshot;
  setState((s) => ({ jobs: { ...s.jobs, [snap.id]: snap } }));
  onJobFinished(snap.id);
  return snap;
}

const toasts = () => getState().toasts;

beforeEach(() => {
  served = [];
  historyCalls.length = 0;
  const ok = (value: unknown) => Promise.resolve({ ok: true, value });
  Object.assign(globalThis, {
    window: {
      navette: {
        sync: {
          history: (siteId: string) => {
            historyCalls.push(siteId);
            return ok(served);
          },
        },
        environments: { bridgeLeftovers: () => ok([]) },
      },
    },
  });
  setState({ sites: [SITE], jobs: {}, history: {}, toasts: [], activity: { open: false }, sheet: undefined });
});

afterEach(() => {
  setState({ toasts: [], jobs: {}, history: {}, activity: { open: false } });
  Reflect.deleteProperty(globalThis, 'window');
});

describe('T168: a finished pull or push says in its toast how many backups it kept (Activity drawer closed)', () => {
  it('a push that kept backups: "2 backups kept" after its summary, and Show Backups opens Activity on the job', () => {
    finish({ result: syncResult(BACKUPS) });
    expect(toasts()).toHaveLength(1);
    const [t] = toasts();
    expect(t).toMatchObject({ kind: 'success', title: 'Push Local → staging · Acme' });
    expect(t!.message).toMatch(/^Pushed 3 files to staging · 2 backups kept$/);
    expect(t!.action?.label).toBe('Show Backups');
    t!.action!.run();
    expect(getState().activity).toEqual({ open: true, jobId: 'job_push' });
  });

  it('one backup: "1 backup kept"', () => {
    finish({ result: syncResult(BACKUPS.slice(0, 1)) });
    expect(toasts()[0]!.message).toMatch(/ · 1 backup kept$/);
  });

  it('a push that backed up nothing: its summary alone, no button', () => {
    finish({ result: syncResult([]) });
    const [t] = toasts();
    expect(t!.message).toBe('Pushed 3 files to staging');
    expect(t!.action).toBeUndefined();
  });

  it('a push to an environment GitHub deploys: Deploy keeps the button, the message still counts the backups', () => {
    finish({ meta: { siteId: 'site_acme', envId: 'env_prod', action: 'push' }, title: 'Push Local → production · Acme', result: syncResult(BACKUPS, 'env_prod') });
    const [t] = toasts();
    expect(t!.message).toMatch(/ · 2 backups kept$/);
    expect(t!.action?.label).toBe('Deploy Theme Too');
  });

  it('a failed push: its error, then the backups its history row lists (read again), and Show Backups', async () => {
    served = [
      {
        id: 'sync_9',
        siteId: 'site_acme',
        envId: 'env_stg',
        envName: 'staging',
        direction: 'push',
        at: '2026-12-11T09:01:00.000Z',
        status: 'failed',
        source: 'navette',
        jobId: 'job_push',
        scope: { files: true, db: true },
        backups: BACKUPS.slice(0, 1).map((b) => ({ ...b, state: 'present' as const })),
      },
    ];
    // The store's history predates the run: main announces the new row after the job ends.
    setState({ history: { site_acme: [] } });
    finish({ status: 'failed', error: { name: 'NavetteError', code: 'DB_IMPORT_FAILED', message: 'The database import failed on staging' } });
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    const [t] = toasts();
    expect(t).toMatchObject({ kind: 'error', title: 'Push Local → staging · Acme failed', message: 'The database import failed on staging · 1 backup kept' });
    expect(t!.action?.label).toBe('Show Backups');
    expect(historyCalls).toContain('site_acme');
    t!.action!.run();
    expect(getState().activity).toEqual({ open: true, jobId: 'job_push' });
  });

  it('a failed push that backed up nothing: its error alone', async () => {
    finish({ status: 'failed', error: { name: 'NavetteError', code: 'SYNC_FAILED', message: 'Could not connect to staging' } });
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toMatchObject({ kind: 'error', message: 'Could not connect to staging' });
    expect(toasts()[0]!.action).toBeUndefined();
  });

  it('a cancelled pull that kept backups: a toast says so and offers Show Backups; none when it kept nothing', async () => {
    served = [
      {
        id: 'sync_7',
        siteId: 'site_acme',
        envId: 'env_stg',
        envName: 'staging',
        direction: 'pull',
        at: '2026-12-11T09:01:00.000Z',
        status: 'cancelled',
        source: 'navette',
        jobId: 'job_pull',
        scope: { files: true, db: true },
        backups: [
          { kind: 'local-db-snapshot', name: 'navette-20261211T090000-pre-pull', description: 'Local database before the pull' },
          { kind: 'local-files', path: '/data/backups/acme/a-files.tar.gz', description: '2 local file(s)', state: 'present' },
        ],
      },
    ];
    finish({ id: 'job_pull', kind: 'sync.pull', title: 'Pull staging → Local · Acme', status: 'cancelled', meta: { siteId: 'site_acme', envId: 'env_stg', action: 'pull' } });
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    const [t] = toasts();
    expect(t).toMatchObject({ kind: 'info', title: 'Pull staging → Local · Acme cancelled', message: '2 backups kept' });
    expect(t!.action?.label).toBe('Show Backups');

    setState({ toasts: [] });
    served = [];
    finish({ id: 'job_pull2', kind: 'sync.pull', title: 'Pull staging → Local · Acme', status: 'cancelled', meta: { siteId: 'site_acme', envId: 'env_stg', action: 'pull' } });
    await vi.waitFor(() => expect(historyCalls.length).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(toasts()).toEqual([]);
  });

  it('a cancelled sync while the Activity drawer is open: no toast (the drawer shows it)', async () => {
    setState({ activity: { open: true, jobId: 'job_pull' } });
    finish({ id: 'job_pull', kind: 'sync.pull', title: 'Pull staging → Local · Acme', status: 'cancelled', meta: { siteId: 'site_acme', envId: 'env_stg', action: 'pull' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(toasts()).toEqual([]);
  });
});
