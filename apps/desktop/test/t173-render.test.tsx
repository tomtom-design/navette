/*
 * T173, rendered (SSR with react-dom/server, like sync-backups-render.test.tsx; checked under the renderer's tsconfig).
 * Import Database…'s confirmation says what core's import does: `ddev import-db --no-drop` replaces the tables the file
 * holds and keeps the others (packages/core/src/runtime/ddev/target.ts importInto). A restore of local backups in
 * Recent Syncs reads "Restored local backup", never "Pulled from …" (T179: what it restored, never "Taken before …").
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DatabaseImportAlert } from '../src/renderer/src/components/Database';
import { RecentSyncs } from '../src/renderer/src/components/RecentSyncs';
import { setState } from '../src/renderer/src/lib/store';
import type { RuntimeSiteStatus, Site, SyncHistoryItem } from '../src/shared/types';

const SITE = {
  id: 'site_acme',
  slug: 'acme',
  name: 'Acme',
  runtime: { php: '8.2', database: { type: 'mysql', version: '8.0' } },
  environments: [{ id: 'env_stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }],
} as unknown as Site;

describe('T173: Import Database…’s confirmation', () => {
  it('says the file’s tables replace the same tables and the others are kept, never that it replaces everything', () => {
    const running: RuntimeSiteStatus = { state: 'running' };
    setState({ sites: [SITE], statuses: { site_acme: running } });
    const html = renderToStaticMarkup(<DatabaseImportAlert siteId="site_acme" choice={{ id: 'dbimport_1', siteId: 'site_acme', fileName: 'acme.sql.gz', bytes: 2048 }} />);
    expect(html).toContain('aria-label="Import into Acme’s database?"');
    expect(html).toContain('replaces the tables it contains in Acme’s local database; tables that aren’t in the file are kept.');
    expect(html).toContain('Navette takes a snapshot before importing, and restores it if the import fails.');
    expect(html).not.toMatch(/replaces everything|Replace Acme/);
  });
});

describe('T173: a restore of local backups in Recent Syncs', () => {
  const base = { siteId: 'site_acme', direction: 'pull' as const, status: 'succeeded' as const, source: 'navette' as const };

  it('reads “Restored local backup” (T179: “Restore of local backup” when it failed), never “Pulled from”', () => {
    const items: SyncHistoryItem[] = [
      { ...base, id: 'sync_r', envId: 'env_stg', envName: 'staging', at: '2026-12-09T10:00:00.000Z', kind: 'restore', scope: { files: true, db: true } },
      { ...base, id: 'sync_l', envId: 'local', envName: 'local', at: '2026-12-08T10:00:00.000Z', kind: 'restore', status: 'failed', scope: { files: false, db: true } },
    ];
    setState({ history: { site_acme: items } });
    const html = renderToStaticMarkup(<RecentSyncs site={SITE} />);
    expect(html.match(/data-recent-row="restore"/g)).toHaveLength(2);
    expect(html).not.toContain('data-recent-row="sync"');
    expect(html).not.toMatch(/Pulled from/);
    expect(html.match(/>Restored local backup</g)).toHaveLength(1);
    // T179: the failed one put back nothing, or part: its badge says so, and it never reads "Restored".
    expect(html.match(/>Restore of local backup</g)).toHaveLength(1);
    // T179: what it restored, never what its backups were taken before (a restore of a restore's keeps the pull's env).
    expect(html).toContain('>Database + Files</div>');
    expect(html).not.toMatch(/Taken before/);
    expect(html).toContain('>Database</div>');
    expect(html).toContain('title="Restored local backup · Database + Files"');
    expect(html).toContain('title="Restore of local backup · Database"');
    expect(html).not.toMatch(/>Local</);
    expect(html).toContain('Failed');
  });

  it('a restore on the remote (engine T136: direction push) reads “Restored <Env> from backup”', () => {
    const items: SyncHistoryItem[] = [
      { ...base, id: 'sync_rr', direction: 'push', envId: 'env_stg', envName: 'staging', at: '2026-12-10T10:00:00.000Z', kind: 'restore', scope: { files: true, db: true } },
      { ...base, id: 'sync_rf', direction: 'push', envId: 'env_stg', envName: 'staging', at: '2026-12-09T10:00:00.000Z', kind: 'restore', scope: { files: true, db: false } },
    ];
    setState({ history: { site_acme: items } });
    const html = renderToStaticMarkup(<RecentSyncs site={SITE} />);
    expect(html.match(/data-recent-row="restore"/g)).toHaveLength(2);
    expect(html.match(/>Restored Staging from backup</g)).toHaveLength(2);
    // T179: what it restored; undoing a remote restore restores backups taken before that restore, not a push.
    expect(html).toContain('>Database + Files</div>');
    expect(html).toContain('>Files</div>');
    expect(html).toContain('title="Restored Staging from backup · Database + Files"');
    expect(html).not.toMatch(/Restored local backup|Taken before|Pushed to/);
  });
});
