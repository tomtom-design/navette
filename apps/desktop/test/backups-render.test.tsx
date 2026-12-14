/*
 * T142, rendered (SSR with react-dom/server, like sync-backups-render.test.tsx; checked under the renderer's tsconfig).
 * The site page's Backups card says how many backups the site has and their total size, beside "Backups…"; it has a
 * loading and an empty state. The sheet's panel lists them newest first: date, the kind in plain words, environment and
 * direction, size and state, Reveal in Finder for a file or folder that is there (by item id), room in every row for
 * Restore and Delete (T143/T144), Show Backups Folder, and the unusual cases as text.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BackupInventory } from '@navette/core';
import { BackupsCard, BackupsPanel } from '../src/renderer/src/components/Backups';
import { setState } from '../src/renderer/src/lib/store';
import type { Site } from '../src/shared/types';

const SITE = {
  id: 'site_acme',
  slug: 'acme',
  name: 'Acme',
  runtime: { php: '8.2', database: { type: 'mysql', version: '8.0' } },
  environments: [
    { id: 'env_prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' } },
    { id: 'env_stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } },
  ],
} as unknown as Site;

const INV: BackupInventory = {
  siteId: 'site_acme',
  totalBytes: 48_200_000,
  snapshots: 'listed',
  // Core's order: newest first, the same time by id.
  items: [
    {
      id: '20261209T120000Z-staging-pre-pull-files.tar.gz',
      kind: 'local-files',
      at: '2026-12-09T12:00:00.000Z',
      envName: 'staging',
      envNameSource: 'history',
      envId: 'env_stg',
      direction: 'pull',
      path: '/data/backups/acme/20261209T120000Z-staging-pre-pull-files.tar.gz',
      sizeBytes: 9_000_000,
      state: 'present',
      verified: true,
      historyEntryId: 'sync_pull',
      description: '4 local file(s) that the pull overwrites or deletes',
    },
    {
      id: 'snapshot:navette-20261209T120000Z-pre-pull',
      kind: 'local-db-snapshot',
      at: '2026-12-09T12:00:00.000Z',
      envName: 'staging',
      envNameSource: 'history',
      envId: 'env_stg',
      direction: 'pull',
      name: 'navette-20261209T120000Z-pre-pull',
      sizeBytes: 21_000_000,
      state: 'present',
      verified: true,
      historyEntryId: 'sync_pull',
      description: 'Local database before the pull',
    },
    { id: 'snapshot:navette-20261207120000', kind: 'local-db-snapshot', at: '2026-12-07T12:00:00.000Z', name: 'navette-20261207120000', sizeBytes: 18_000_000, state: 'present', verified: false, userMade: true },
    {
      id: '20261205T120000Z-production-pre-push-files',
      kind: 'remote-files',
      at: '2026-12-05T12:00:00.000Z',
      envName: 'production',
      envNameSource: 'history',
      envId: 'env_prod',
      direction: 'push',
      path: '/data/backups/acme/20261205T120000Z-production-pre-push-files',
      state: 'missing',
      verified: true,
      historyEntryId: 'sync_push',
    },
    {
      id: '20261202T120000Z-staging-pre-pull-files.tar.gz',
      kind: 'local-files',
      at: '2026-12-02T12:00:00.000Z',
      envName: 'staging',
      envNameSource: 'file-name',
      direction: 'pull',
      path: '/data/backups/acme/20261202T120000Z-staging-pre-pull-files.tar.gz',
      sizeBytes: 200_000,
      state: 'present',
      verified: false,
    },
    {
      id: '20261121T120000Z-production-pre-push.sql.gz',
      kind: 'remote-db',
      at: '2026-11-21T12:00:00.000Z',
      envName: 'production',
      envNameSource: 'history',
      envId: 'env_prod',
      direction: 'push',
      path: '/data/backups/acme/20261121T120000Z-production-pre-push.sql.gz',
      state: 'missing',
      removedAt: '2026-12-01T12:00:00.000Z',
      verified: true,
      historyEntryId: 'sync_old',
    },
  ],
};

const EMPTY: BackupInventory = { siteId: 'site_acme', totalBytes: 0, items: [], snapshots: 'listed' };

/** The markup of each listed backup, by item id, in order. */
function rows(html: string): Array<[string, string]> {
  return html
    .split(/(?=<div[^>]*data-backup-row=")/)
    .flatMap((part): Array<[string, string]> => {
      const m = /data-backup-row="([^"]+)"/.exec(part);
      return m ? [[m[1]!, part]] : [];
    });
}

describe('T142: the site page’s Backups card', () => {
  it('loading, then how many and their total size beside Backups…', () => {
    setState({ sites: [SITE], backups: {} });
    let html = renderToStaticMarkup(<BackupsCard site={SITE} />);
    expect(html).toContain('data-backups-card="loading"');
    expect(html).toContain('Reading the backups…');

    setState({ backups: { site_acme: { loading: false, value: INV } } });
    html = renderToStaticMarkup(<BackupsCard site={SITE} />);
    expect(html).toContain('data-backups-card="ready"');
    expect(html).toContain('data-backups-count="6"');
    expect(html).toContain('6 backups');
    expect(html).toContain('48 MB');
    expect(html).toContain('1 missing');
    expect(html).toMatch(/<button[^>]*>[^<]*(<svg[\s\S]*?<\/svg>)?Backups…<\/button>/);

    // A refresh keeps the list it had on screen (no flash back to loading).
    setState({ backups: { site_acme: { loading: true, value: INV } } });
    expect(renderToStaticMarkup(<BackupsCard site={SITE} />)).toContain('data-backups-card="ready"');
  });

  it('empty: says what Navette keeps and when; a failed read says why', () => {
    setState({ sites: [SITE], backups: { site_acme: { loading: false, value: EMPTY } } });
    let html = renderToStaticMarkup(<BackupsCard site={SITE} />);
    expect(html).toContain('data-backups-card="empty"');
    expect(html).toContain('No backups yet');
    expect(html).toContain('before each pull and push');
    setState({ backups: { site_acme: { loading: false, error: 'Could not read the backups folder' } } });
    html = renderToStaticMarkup(<BackupsCard site={SITE} />);
    expect(html).toContain('data-backups-card="error"');
    expect(html).toContain('Could not read the backups folder');
  });
});

describe('T142: the Backups sheet', () => {
  it('newest first: date, kind, environment and direction, size and state; Reveal only for what is there; room for more actions', () => {
    setState({ sites: [SITE], backups: { site_acme: { loading: false, value: INV } } });
    const html = renderToStaticMarkup(<BackupsPanel siteId="site_acme" onDone={() => undefined} />);
    expect(html).toContain('data-backups-list="ready"');
    const r = rows(html);
    expect(r.map(([id]) => id)).toEqual(INV.items.map((i) => i.id));
    const row = new Map(r);
    const snap = row.get('snapshot:navette-20261209T120000Z-pre-pull')!;
    expect(snap).toContain('Local database snapshot');
    expect(snap).toContain('Before a pull from Staging');
    expect(snap).toContain('navette-20261209T120000Z-pre-pull');
    expect(snap).toContain('Dec 9, 2026');
    expect(snap).toContain('21 MB');
    const archive = row.get('20261209T120000Z-staging-pre-pull-files.tar.gz')!;
    expect(archive).toContain('Local files archive');
    expect(archive).toContain('9.0 MB');
    expect(row.get('20261205T120000Z-production-pre-push-files')).toContain('Remote files copy');
    expect(row.get('20261205T120000Z-production-pre-push-files')).toContain('Before a push to Production');
    expect(row.get('20261121T120000Z-production-pre-push.sql.gz')).toContain('Remote database copy');

    // Reveal in Finder: the files there, by item id (never a path); none for a snapshot or what is gone.
    const reveals = r.filter(([, h]) => h.includes('Reveal in Finder')).map(([id]) => id);
    expect(reveals).toEqual(['20261209T120000Z-staging-pre-pull-files.tar.gz', '20261202T120000Z-staging-pre-pull-files.tar.gz']);
    expect(archive).toContain('data-backup-reveal="20261209T120000Z-staging-pre-pull-files.tar.gz"');
    expect(html).not.toMatch(/data-backup-reveal="\//);
    // Every row has its actions cell (T143/T144 add Restore and Delete there).
    expect(r.every(([, h]) => h.includes('data-backup-actions'))).toBe(true);

    // The site's total, and Show Backups Folder.
    expect(html).toContain('48 MB on this Mac');
    expect(html).toContain('Show Backups Folder');
    expect(html).toContain('data-backups-folder');
  });

  it('what is not normal, as text: yours, not in the sync history, missing, removed, and the snapshots note', () => {
    setState({ sites: [SITE], backups: { site_acme: { loading: false, value: INV } } });
    let row = new Map(rows(renderToStaticMarkup(<BackupsPanel siteId="site_acme" onDone={() => undefined} />)));
    expect(row.get('snapshot:navette-20261207120000')).toContain('Yours');
    expect(row.get('snapshot:navette-20261207120000')).not.toContain('Not in this site’s sync history');
    expect(row.get('20261202T120000Z-staging-pre-pull-files.tar.gz')).toContain('Not in this site’s sync history');
    expect(row.get('20261205T120000Z-production-pre-push-files')).toContain('data-backup-state="missing"');
    expect(row.get('20261205T120000Z-production-pre-push-files')).toContain('Missing');
    expect(row.get('20261121T120000Z-production-pre-push.sql.gz')).toContain('data-backup-state="removed"');
    expect(row.get('20261121T120000Z-production-pre-push.sql.gz')).toContain('Removed');
    expect(row.get('20261209T120000Z-staging-pre-pull-files.tar.gz')).toContain('data-backup-state="present"');

    const unreachable: BackupInventory = {
      ...INV,
      snapshots: 'unreachable',
      snapshotsErrorCode: 'SITE_ROOT_MISSING',
      warnings: ['Local database snapshots could not be listed: The site folder was not found'],
      items: INV.items.map((i) => (i.kind === 'local-db-snapshot' && i.verified ? { ...i, state: 'unknown' as const, sizeBytes: undefined } : i)).filter((i) => !i.userMade),
    };
    setState({ backups: { site_acme: { loading: false, value: unreachable } } });
    const html = renderToStaticMarkup(<BackupsPanel siteId="site_acme" onDone={() => undefined} />);
    row = new Map(rows(html));
    expect(row.get('snapshot:navette-20261209T120000Z-pre-pull')).toContain('data-backup-state="unknown"');
    expect(row.get('snapshot:navette-20261209T120000Z-pre-pull')).toContain('Unknown');
    expect(html).toContain('data-snapshots-note');
    expect(html).toContain('the site folder was not found');
    // The note says it once: the snapshot listing's own warning is not repeated.
    expect(html).not.toContain('Local database snapshots could not be listed');
  });

  it('loading, empty and failed states', () => {
    setState({ sites: [SITE], backups: {} });
    let html = renderToStaticMarkup(<BackupsPanel siteId="site_acme" onDone={() => undefined} />);
    expect(html).toContain('data-backups-list="loading"');
    expect(html).toContain('Reading the backups…');

    setState({ backups: { site_acme: { loading: false, value: EMPTY } } });
    html = renderToStaticMarkup(<BackupsPanel siteId="site_acme" onDone={() => undefined} />);
    expect(html).toContain('data-backups-list="empty"');
    expect(html).toContain('No backups yet');
    expect(html).not.toContain('data-backup-row');
    expect(html).toContain('Show Backups Folder');

    setState({ backups: { site_acme: { loading: false, error: 'EACCES: permission denied' } } });
    html = renderToStaticMarkup(<BackupsPanel siteId="site_acme" onDone={() => undefined} />);
    expect(html).toContain('data-backups-list="error"');
    expect(html).toContain('EACCES: permission denied');
    expect(html).toContain('Try Again');
  });
});
