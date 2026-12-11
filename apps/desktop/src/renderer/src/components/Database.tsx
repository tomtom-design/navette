/*
 * The site page's Database card and Import Database…'s confirmation (T147). The card mirrors the Site menu's Export
 * Database…, Import Database… and Take Snapshot; main shows the panels and keeps the paths. The confirmation is an
 * alert over the window, like a macOS alert sheet: it names the site and the file, and Cancel is the default. T173: it
 * says what core's import does: `ddev import-db --no-drop` runs the file, so the tables it holds replace the same tables
 * and the others stay (packages/core/src/runtime/ddev/target.ts importInto).
 */
import { Camera, Database, FileDown, FileUp } from 'lucide-react';
import { useEffect } from 'react';
import type { DatabaseImportChoice } from '../../../shared/database';
import type { Site } from '../../../shared/types';
import { activeDatabaseJob, confirmDatabaseImport, databaseBlockerOf, exportDatabase, importDatabase, takeSnapshot } from '../lib/actions';
import { bytes } from '../lib/format';
import { setState, useStore } from '../lib/store';
import { Button, cx, Group, SheetAlert, Spinner } from './ui';

const engineName = (site: Site) => `${site.runtime.database.type === 'mysql' ? 'MySQL' : 'MariaDB'} ${site.runtime.database.version}`;

/** Export, import or snapshot the site's local database; its progress while one of them runs. */
export function DatabaseCard({ site }: { site: Site }) {
  const status = useStore((s) => s.statuses[site.id]);
  const setupState = useStore((s) => s.setup[site.id]);
  const job = useStore((s) => activeDatabaseJob(s, site.id));
  const blocker = useStore((s) => databaseBlockerOf(s, site.id));
  const running = status?.state === 'running';
  const notSetUp = setupState !== undefined && setupState !== 'set-up';
  const progress = job?.progress;
  const detail = job
    ? [job.status === 'queued' ? 'Waiting for the site’s other job' : (progress?.message ?? 'Working…'), progress?.total && progress.unit === 'tables' ? `${progress.current} of ${progress.total}` : undefined]
        .filter(Boolean)
        .join(' · ')
    : notSetUp
      ? `${engineName(site)} · Available once the site is set up in Navette`
      : running
        ? `${engineName(site)}${status?.dbHostPort ? ` · 127.0.0.1:${status.dbHostPort}` : ''}`
        : `${engineName(site)} · The site starts first when it’s stopped`;
  return (
    <Group className="mt-2 flex items-center gap-3 px-3 py-2.5">
      <div
        data-database-card={job ? 'busy' : blocker ? 'blocked' : 'ready'}
        className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent"
      >
        {job ? <Spinner className="size-[18px] text-accent" /> : <Database className="size-[18px]" strokeWidth={1.8} />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold">{job ? `${job.title}…` : 'Database'}</div>
        <div className={cx('truncate text-[11.5px] text-fg-2')}>{detail}</div>
      </div>
      {/* Wrappers: a disabled button shows no tooltip. */}
      <span title={blocker ?? 'Export the database to a .sql or .sql.gz file'} className="inline-flex">
        <Button icon={FileDown} disabled={!!blocker} onClick={() => void exportDatabase(site.id)} data-db-action="export">
          Export…
        </Button>
      </span>
      <span title={blocker ?? 'Import a .sql or .sql.gz file: its tables replace the same tables (a snapshot is taken first)'} className="inline-flex">
        <Button icon={FileUp} disabled={!!blocker} onClick={() => void importDatabase(site.id)} data-db-action="import">
          Import…
        </Button>
      </span>
      <span title={blocker ?? 'Save a snapshot you can restore with ddev snapshot restore'} className="inline-flex">
        <Button icon={Camera} disabled={!!blocker} onClick={() => void takeSnapshot(site.id)} data-db-action="snapshot">
          Take Snapshot
        </Button>
      </span>
    </Group>
  );
}

/** Import Database…'s confirmation: the site and the file named; Import replaces the file's tables (snapshot first). */
export function DatabaseImportAlert({ siteId, choice }: { siteId: string; choice: DatabaseImportChoice }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const running = useStore((s) => s.statuses[siteId]?.state === 'running');
  const cancel = () => setState({ sheet: undefined });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setState({ sheet: undefined });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const name = site?.name ?? 'the site';
  return (
    <div className="fixed inset-0 z-40" data-db-import-alert>
      <SheetAlert
        title={`Import into ${name}’s database?`}
        message={
          <>
            <span className="font-medium text-fg">{choice.fileName}</span> ({bytes(choice.bytes)}) replaces the tables it contains in {name}’s local
            database; tables that aren’t in the file are kept.{' '}
            {running ? '' : `${name} starts first. `}Navette takes a snapshot before importing, and restores it if the import fails.
          </>
        }
        confirmLabel="Import"
        cancelLabel="Cancel"
        onCancel={cancel}
        onConfirm={() => void confirmDatabaseImport(siteId, choice.id)}
      />
    </div>
  );
}
