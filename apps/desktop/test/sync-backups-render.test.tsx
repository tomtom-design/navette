/*
 * T141: how a sync's backups render. A file or folder present gets Reveal in Finder (by entry id and index, never a
 * path), one deleted since says Missing and offers no Reveal, a DDEV snapshot shows its name and a WP Engine backup
 * point its id and description, as text. A Recent Syncs row stays one line: its backups are behind Show Backups.
 * A renderer/component test like skip-folder-hint-render.test.tsx: SSR with react-dom/server (no jsdom needed),
 * checked under the renderer's own tsconfig (jsx + dom lib).
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BackupList } from '../src/renderer/src/components/SyncBackups';
import { RecentSyncs } from '../src/renderer/src/components/RecentSyncs';
import { setState } from '../src/renderer/src/lib/store';
import type { Site, SyncBackupItem, SyncHistoryItem } from '../src/shared/types';

const ITEMS: SyncBackupItem[] = [
  { kind: 'local-db-snapshot', name: 'navette-20261205T090000-pre-pull', description: 'Local database before the pull' },
  { kind: 'local-files', path: '/data/backups/acme/20261205T090000Z-staging-pre-pull-files.tar.gz', description: '2 local file(s) that the pull overwrites or deletes', state: 'present' },
  { kind: 'remote-db', path: '/data/backups/acme/20261207T115900Z-production-pre-push.sql.gz', description: 'production database before the push', state: 'missing' },
  { kind: 'remote-files', path: '/data/backups/acme/20261207T115900Z-production-pre-push-files', description: '3 remote file(s) that the push overwrites or deletes', state: 'present' },
  { kind: 'wpe-backup-point', name: '48213977', description: 'WP Engine backup point of acmeprod before the push' },
];

/** The markup of each backup row, by index. */
function rows(html: string): Map<number, string> {
  const out = new Map<number, string>();
  const parts = html.split(/(?=<div[^>]*data-backup-index=")/);
  for (const part of parts) {
    const m = /data-backup-index="(\d+)"/.exec(part);
    if (m) out.set(Number(m[1]), part);
  }
  return out;
}

describe('T141: backups of a sync, rendered', () => {
  it('Reveal in Finder for each file or folder present, Missing without Reveal for one deleted since, names and ids as text', () => {
    const html = renderToStaticMarkup(<BackupList siteId="site_acme" historyId="sync_1" items={ITEMS} />);
    const r = rows(html);
    expect([...r.keys()]).toEqual([0, 1, 2, 3, 4]);
    const reveal = (i: number) => r.get(i)!.includes('Reveal in Finder');
    expect([0, 1, 2, 3, 4].map(reveal)).toEqual([false, true, false, true, false]);
    expect(r.get(0)).toContain('navette-20261205T090000-pre-pull');
    expect(r.get(0)).toContain('Local database before the pull');
    expect(r.get(1)).toContain('20261205T090000Z-staging-pre-pull-files.tar.gz');
    expect(r.get(2)).toContain('data-backup-state="missing"');
    expect(r.get(2)).toContain('Missing');
    expect(r.get(2)).toContain('20261207T115900Z-production-pre-push.sql.gz');
    expect(r.get(4)).toContain('WP Engine backup point of acmeprod before the push');
    expect(r.get(4)).toContain('ID 48213977');
    // The renderer never sends a path: Reveal names the entry and the index.
    expect(html).not.toMatch(/data-backup-reveal="\/data/);
    expect(r.get(1)).toContain('data-backup-reveal="1"');
  });

  it('a Recent Syncs row stays one line: its backups are behind Show Backups, closed', () => {
    const site = { id: 'site_acme', slug: 'acme', name: 'Acme', environments: [{ id: 'env_prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' } }] } as unknown as Site;
    const row: SyncHistoryItem = {
      id: 'sync_1',
      siteId: 'site_acme',
      envId: 'env_prod',
      envName: 'production',
      direction: 'push',
      at: '2026-12-07T12:00:00.000Z',
      status: 'succeeded',
      source: 'navette',
      scope: { files: true, db: true },
      backups: ITEMS.slice(2),
    };
    const plain: SyncHistoryItem = { ...row, id: 'sync_0', at: '2026-12-01T12:00:00.000Z', backups: undefined };
    setState({ history: { site_acme: [row, plain] } });
    const html = renderToStaticMarkup(<RecentSyncs site={site} />);
    expect(html.match(/aria-label="Show Backups"/g)).toHaveLength(1);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-backup-index');
    expect(html).not.toContain('Reveal in Finder');
  });

  it('T168: every sync row has one structure, lines under it or not, so Show Backups keeps keyboard focus as its list opens and closes', () => {
    const site = { id: 'site_acme', slug: 'acme', name: 'Acme', environments: [{ id: 'env_prod', name: 'production', host: { type: 'wpengine', install: 'acmeprod' } }] } as unknown as Site;
    const base: SyncHistoryItem = {
      id: 'sync_ftp',
      siteId: 'site_acme',
      envId: 'env_prod',
      envName: 'production',
      direction: 'push',
      at: '2026-12-07T12:00:00.000Z',
      status: 'succeeded',
      source: 'navette',
      scope: { files: true, db: false },
      backups: ITEMS.slice(1, 2),
    };
    // A row with a line under its head (plain FTP), then an ordinary one: its head alone until Show Backups is pressed.
    const withLine: SyncHistoryItem = { ...base, securityWarnings: [{ code: 'PLAIN_FTP', message: 'Plain FTP: not encrypted' }] };
    const ordinary: SyncHistoryItem = { ...base, id: 'sync_plain', at: '2026-12-01T12:00:00.000Z' };
    setState({ history: { site_acme: [withLine, ordinary] } });
    const html = renderToStaticMarkup(<RecentSyncs site={site} />);
    expect(html).toContain('data-recent-plain-ftp');
    // What comes right before each row's head: the same row element (opening tag) for both, never the previous row's end.
    const heads = [...html.matchAll(/<div[^>]*data-recent-row="sync"/g)].map((m) => html.slice(0, m.index));
    expect(heads).toHaveLength(2);
    const parents = heads.map((before) => /<div[^>]*>$/.exec(before)?.[0]);
    expect(parents[0]).toBeDefined();
    expect(parents[1]).toBe(parents[0]);
  });
});
