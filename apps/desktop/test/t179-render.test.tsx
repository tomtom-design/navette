/*
 * T179, rendered (SSR with react-dom/server, like t173-render.test.tsx; checked under the renderer's tsconfig).
 * Set Up's re-import says what core's import does (`ddev import-db --no-drop`, as Import Database…'s confirmation says):
 * Local's tables replace the same tables, tables that aren't in Local are kept; never that the database is replaced.
 * A restore row that failed or was cancelled reads "Restore of …" (its badge says how it ended), never "Restored …".
 * A restore row names no "Taken before a pull from <Env>" / "a push": core records the pull's environment on a restore
 * of a restore's backups too (until engine T178 item 8), and undoing a remote restore puts back backups taken before
 * that restore, not before a push.
 */
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RecentSyncs } from '../src/renderer/src/components/RecentSyncs';
import { ChangesCard, SetupSheet } from '../src/renderer/src/components/SetupSheet';
import { SiteView } from '../src/renderer/src/components/SiteView';
import type * as UiModule from '../src/renderer/src/components/ui';
import { setState } from '../src/renderer/src/lib/store';
import type { AdoptPlan } from '../src/shared/adopt';
import type { Site, SyncHistoryItem } from '../src/shared/types';

// The sheet's frame watches the open sheets with useSyncExternalStore (no server snapshot): its content is enough here.
vi.mock('../src/renderer/src/components/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof UiModule>()),
  Sheet: ({ children }: { children: ReactNode }) => <div data-sheet>{children}</div>,
}));

const SITE = {
  id: 'site_acme',
  slug: 'acme',
  name: 'Acme',
  root: '/Users/me/Sites/acme',
  docroot: '/Users/me/Sites/acme/public',
  localUrl: 'https://acme.ddev.site',
  runtime: { php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  importedFrom: { tool: 'local', localSiteId: 'loc1', localDomain: 'acme.local', localRoot: '/Users/me/Local Sites/acme', adoptedAt: '2026-12-01T10:00:00.000Z' },
  environments: [{ id: 'env_stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }],
} as unknown as Site;

/** What Import Database… says, in Set Up's words: Local is the file. */
const KEEPS = /tables that aren’t in Local are kept/;
const OVERSTATED = /Replace the DDEV database|Replaces the DDEV database|database of the copy is replaced|replaces the DDEV database/;

describe('T179: Set Up’s re-import says Local’s tables replace the same tables, and the others are kept', () => {
  it('the re-import sheet’s subtitle', () => {
    setState({ sites: [SITE], setup: { site_acme: 'set-up' }, statuses: {} });
    const html = renderToStaticMarkup(<SetupSheet siteId="site_acme" reimport />);
    expect(html).toContain('Re-import Database from Local');
    expect(html).toContain('Local’s tables replace the same tables in the DDEV database');
    expect(html).not.toMatch(OVERSTATED);
  });

  it('the “is set up” card that offers it', () => {
    setState({ sites: [SITE], setup: { site_acme: 'set-up' }, statuses: {} });
    const html = renderToStaticMarkup(<SetupSheet siteId="site_acme" />);
    expect(html).toContain('Acme is set up in Navette');
    expect(html).toContain('Imports Local’s database into this copy again: its tables replace the same tables, and tables that aren’t in Local are kept. Files are not copied again.');
    expect(html).not.toMatch(OVERSTATED);
  });

  it('the plan’s What changes', () => {
    const plan = { approot: SITE.root, localDomain: 'acme.local', targetUrl: 'https://acme.ddev.site', writes: [] } as unknown as AdoptPlan;
    const html = renderToStaticMarkup(<ChangesCard plan={plan} reimport />);
    expect(html).toContain('Only the DDEV database of the copy changes: Local’s tables replace the same tables, and tables that aren’t in Local are kept.');
    expect(html).toMatch(KEEPS);
    expect(html).not.toMatch(OVERSTATED);
  });

  it('the site page’s Re-import… tooltip', () => {
    setState({ sites: [SITE], setup: { site_acme: 'set-up' }, statuses: {}, history: {}, hints: {} });
    const html = renderToStaticMarkup(<SiteView site={SITE} />);
    expect(html).toContain('title="Re-import the database from Local (its tables replace the same tables; tables that aren’t in Local are kept)"');
    expect(html).not.toMatch(OVERSTATED);
  });
});

describe('T179: restore rows in Recent Syncs', () => {
  const base = { siteId: 'site_acme', source: 'navette' as const, kind: 'restore' as const };

  it('a failed or cancelled restore reads “Restore of …” with its badge, never “Restored …”', () => {
    const items: SyncHistoryItem[] = [
      { ...base, id: 'sync_lf', direction: 'pull', status: 'failed', envId: 'env_stg', envName: 'staging', at: '2026-12-10T10:00:00.000Z', scope: { files: true, db: true } },
      { ...base, id: 'sync_lc', direction: 'pull', status: 'cancelled', envId: 'local', envName: 'local', at: '2026-12-09T10:00:00.000Z', scope: { files: false, db: true } },
      { ...base, id: 'sync_rf', direction: 'push', status: 'failed', envId: 'env_stg', envName: 'staging', at: '2026-12-08T10:00:00.000Z', scope: { files: true, db: true } },
      { ...base, id: 'sync_rc', direction: 'push', status: 'cancelled', envId: 'env_stg', envName: 'staging', at: '2026-12-07T10:00:00.000Z', scope: { files: true, db: false } },
    ];
    setState({ history: { site_acme: items } });
    const html = renderToStaticMarkup(<RecentSyncs site={SITE} />);
    expect(html.match(/data-recent-row="restore"/g)).toHaveLength(4);
    expect(html).not.toMatch(/Restored/);
    expect(html.match(/>Restore of local backup</g)).toHaveLength(2);
    expect(html.match(/>Restore of Staging from backup</g)).toHaveLength(2);
    expect(html.match(/>Failed</g)).toHaveLength(2);
    expect(html.match(/>Cancelled</g)).toHaveLength(2);
    expect(html).toContain('title="Restore of local backup · Database + Files"');
    expect(html).toContain('title="Restore of Staging from backup · Files"');
  });

  it('a restore that worked reads “Restored …”, and no row says what its backups were taken before', () => {
    // As core records them today: undoing a restore of a pull's backups keeps that pull's environment (staging), so
    // the row can't tell it from a restore of the pull's own backups (engine T178 item 8 will record `local`).
    const items: SyncHistoryItem[] = [
      { ...base, id: 'sync_undo', direction: 'pull', status: 'succeeded', envId: 'env_stg', envName: 'staging', at: '2026-12-10T10:00:00.000Z', scope: { files: true, db: true } },
      { ...base, id: 'sync_r', direction: 'pull', status: 'succeeded', envId: 'env_stg', envName: 'staging', at: '2026-12-09T10:00:00.000Z', scope: { files: true, db: true } },
      { ...base, id: 'sync_rr', direction: 'push', status: 'succeeded', envId: 'env_stg', envName: 'staging', at: '2026-12-08T10:00:00.000Z', scope: { files: true, db: false } },
    ];
    setState({ history: { site_acme: items } });
    const html = renderToStaticMarkup(<RecentSyncs site={SITE} />);
    expect(html.match(/>Restored local backup</g)).toHaveLength(2);
    expect(html.match(/>Restored Staging from backup</g)).toHaveLength(1);
    expect(html.match(/>Database \+ Files<\/div>/g)).toHaveLength(2);
    expect(html).toContain('>Files</div>');
    expect(html).toContain('title="Restored local backup · Database + Files"');
    expect(html).toContain('title="Restored Staging from backup · Files"');
    expect(html).not.toMatch(/Taken before|before a pull|before a push|Restore of/);
  });
});
