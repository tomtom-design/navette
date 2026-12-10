/*
 * Updates report views (T78, engine T77): WordPress core, plugin and theme versions of the local site and each
 * environment, with what WordPress offers. Read-only by design: no button here updates anything (update in WP Admin
 * or with WP-CLI). Opening any of them reads main's cached report only; Check Now / Refresh queues the read-only
 * check job (`site.updates`), with its progress and Cancel. Table model and wording: src/shared/site-updates.ts.
 *
 *  - UpdatesSection: the site page's summary (one pill per location) and its buttons.
 *  - SiteUpdatesSheet: the table, rows × locations, versions that differ and updates highlighted.
 *  - UpdatesOverviewSheet: All Sites › Site Updates, the sites whose cached report has updates.
 */
import { ChevronLeft, ChevronRight, CircleArrowUp, FileText, RotateCw, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cellText,
  columnPillText,
  SITE_UPDATES_JOB_KIND,
  UPDATES_READ_ONLY_TEXT,
  updatesDetail,
  updatesHeadline,
  updatesOverview,
  updatesSummary,
  updatesTable,
  visibleRows,
} from '../../../shared/site-updates';
import type { UpdatesCell, UpdatesColumn, UpdatesRow, UpdatesSummary } from '../../../shared/site-updates';
import type { JobSnapshot, Site } from '../../../shared/types';
import { checkSiteUpdates, loadSiteUpdates, loadUpdatesOverview, openJobLog, openSiteUpdates } from '../lib/actions';
import { api, errorMessage } from '../lib/api';
import { plural, relativeTime } from '../lib/format';
import { activeJobForSite, setState, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { SiteAvatar } from './SiteIcon';
import { Button, CloseButton, cx, Group, IconButton, SectionTitle, Segmented, Sheet, SheetFooter, Spinner } from './ui';

/** The site's check under way (queued or running), if any. */
function useUpdatesJob(siteId: string): JobSnapshot | undefined {
  return useStore((s) => activeJobForSite(s, siteId, SITE_UPDATES_JOB_KIND));
}

/** "Checking 2 of 4 locations… (production done)". */
function progressText(job: JobSnapshot): string {
  if (job.status === 'queued') return 'Waiting for the site’s other job to finish…';
  const p = job.progress;
  if (!p?.total) return 'Checking…';
  return `Checked ${p.current} of ${plural(p.total, 'location')}${p.message ? ` (${p.message})` : ''}…`;
}

function cancelJob(job: JobSnapshot): void {
  void api.jobs.cancel(job.id).catch(() => undefined);
}

const PILL_TONES: Record<string, string> = {
  updates: 'bg-accent-soft text-accent',
  current: 'bg-green-soft text-green',
  unavailable: 'bg-fill text-fg-2',
  unchecked: 'bg-fill text-fg-2',
  timeout: 'bg-orange-soft text-orange',
  error: 'bg-red-soft text-red',
};

function pillTone(c: UpdatesColumn): string {
  if (c.status === 'ok') return PILL_TONES[c.updates ? 'updates' : 'current']!;
  return PILL_TONES[c.status]!;
}

/** One location on the site page: "Local · 3 updates", "production · No shell" (the reason in the tooltip). */
function LocationPill({ column }: { column: UpdatesColumn }) {
  return (
    <span
      data-location={column.key}
      data-location-status={column.status}
      title={column.reason ? `${column.label}: ${column.reason}` : undefined}
      className={cx('inline-flex h-[22px] items-center gap-1.5 rounded-full px-2 text-[11.5px] font-medium', pillTone(column))}
    >
      <span className="text-fg">{column.label}</span>
      <span>{columnPillText(column)}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Site page section
// ---------------------------------------------------------------------------

export function UpdatesSection({ site }: { site: Site }) {
  const report = useStore((s) => s.siteUpdates[site.id]);
  const setupState = useStore((s) => s.setup[site.id]);
  const job = useUpdatesJob(site.id);
  useEffect(() => {
    void loadSiteUpdates(site.id);
  }, [site.id]);
  const summary = useMemo(() => (report ? updatesSummary(report, site, setupState) : undefined), [report, site, setupState]);

  const headline = job ? 'Checking for updates…' : report === undefined ? 'Updates' : report === null ? 'Not checked yet' : updatesHeadline(summary!);
  const detail = job
    ? progressText(job)
    : report === undefined
      ? 'Reading the last check…'
      : report === null
        ? 'Lists the WordPress, plugin and theme versions of Local and each environment, and their updates. Read-only.'
        : [`Checked ${relativeTime(report.generatedAt)}`, updatesDetail(summary!)].filter(Boolean).join(' · ');

  return (
    <div className="mt-8" data-updates-section={job ? 'checking' : report === undefined ? 'loading' : report === null ? 'never' : 'ready'}>
      <SectionTitle
        action={
          job ? (
            <Button variant="ghost" size="sm" icon={X} onClick={() => cancelJob(job)}>
              Cancel
            </Button>
          ) : (
            <Button variant="ghost" size="sm" icon={RotateCw} onClick={() => void checkSiteUpdates(site.id)} title="Ask WP-CLI again, on Local and each environment (read-only)">
              Check Now
            </Button>
          )
        }
      >
        Updates
      </SectionTitle>
      <Group>
        <div className="flex items-center gap-3.5 px-4 py-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
            {job ? <Spinner className="size-[18px] text-accent" /> : <CircleArrowUp className="size-[18px]" strokeWidth={1.8} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold">{headline}</div>
            <div className="truncate text-[12px] text-fg-2" title={detail}>
              {detail}
            </div>
          </div>
          {report ? (
            <Button onClick={() => openSiteUpdates(site.id)}>Show Updates…</Button>
          ) : report === null && !job ? (
            <Button onClick={() => void checkSiteUpdates(site.id)}>Check for Updates</Button>
          ) : null}
        </div>
        {summary && (
          <div className="flex flex-wrap gap-1.5 border-t border-sep px-4 py-2.5" data-updates-locations>
            {summary.columns.map((c) => (
              <LocationPill key={c.key} column={c} />
            ))}
          </div>
        )}
      </Group>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Site sheet: the table
// ---------------------------------------------------------------------------

/** The newest saved log of a check of this site (T70): a job still in the store, else a saved header (by site name). */
function useLastCheckLog(siteId: string): string | undefined {
  return useStore((s) => {
    const fromJobs = Object.values(s.jobs)
      .filter((j) => j.kind === SITE_UPDATES_JOB_KIND && j.meta?.siteId === siteId && s.jobLogs[j.id])
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (fromJobs) return fromJobs.id;
    const name = s.sites.find((x) => x.id === siteId)?.name;
    if (!name) return undefined;
    return Object.values(s.jobLogs)
      .filter((h) => h.kind === SITE_UPDATES_JOB_KIND && h.site === name)
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]?.jobId;
  });
}

export function SiteUpdatesSheet({ siteId, back }: { siteId: string; back?: { kind: 'updates-overview' } }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const report = useStore((s) => s.siteUpdates[siteId]);
  const setupState = useStore((s) => s.setup[siteId]);
  const job = useUpdatesJob(siteId);
  const logJobId = useLastCheckLog(siteId);
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const close = useCallback(() => setState({ sheet: back }), [back]);
  useEffect(() => {
    void loadSiteUpdates(siteId);
  }, [siteId]);
  const table = useMemo(() => (report && site ? updatesTable(report, site, setupState) : undefined), [report, site, setupState]);
  const summary = useMemo(() => (report && site ? updatesSummary(report, site, setupState) : undefined), [report, site, setupState]);

  if (!site) return null;
  const sub = job ? progressText(job) : report ? `Checked ${relativeTime(report.generatedAt)}` : report === null ? 'Not checked yet' : 'Reading the last check…';

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['site-updates']} width={880} label={`Updates · ${site.name}`}>
      <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 pt-4 pb-4">
        {back && <IconButton icon={ChevronLeft} label="All Sites" onClick={close} />}
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
          <CircleArrowUp className="size-[18px]" strokeWidth={1.9} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] leading-tight font-semibold">Updates</div>
          <div className="truncate text-[12.5px] text-fg-2" data-updates-checked={report ? report.generatedAt : ''}>
            {site.name} · {sub}
          </div>
        </div>
        {job ? (
          <Button icon={X} onClick={() => cancelJob(job)}>
            Cancel
          </Button>
        ) : (
          <Button icon={RotateCw} onClick={() => void checkSiteUpdates(siteId)} title="Ask WP-CLI again, on Local and each environment (read-only)">
            Refresh
          </Button>
        )}
        <CloseButton onClick={() => setState({ sheet: undefined })} />
      </div>

      <div className="scroll-thin min-h-[180px] flex-1 overflow-auto" data-updates-table={job ? 'checking' : report === undefined ? 'loading' : report === null ? 'never' : 'ready'}>
        {report === undefined ? (
          <div className="flex items-center gap-2.5 px-5 py-6 text-[13px] text-fg-2">
            <Spinner className="size-4" />
            Reading the last check…
          </div>
        ) : report === null || !table || !summary ? (
          <div className="flex flex-col items-center gap-2 px-8 py-10 text-center">
            <CircleArrowUp className="size-6 text-fg-3" strokeWidth={1.7} />
            <div className="text-[13px] font-medium">{job ? 'Checking for updates…' : 'Not checked yet'}</div>
            <div className="max-w-[420px] text-[12.5px] text-fg-2">
              Navette asks WP-CLI for the WordPress, plugin and theme versions of {site.name}’s local copy (while it runs) and of each environment with a
              shell, and what WordPress offers. Nothing is updated.
            </div>
          </div>
        ) : (
          <div className="px-5 pt-3 pb-4">
            <div className="mb-3 flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold">{updatesHeadline(summary)}</div>
                {updatesDetail(summary) && <div className="text-[12px] text-fg-2">{updatesDetail(summary)}</div>}
              </div>
              {!summary.nothingListed && (
                <Segmented
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { value: 'all', label: 'All' },
                    { value: 'attention', label: 'Updates and Differences' },
                  ]}
                />
              )}
            </div>
            <UpdatesTableView table={table} filter={filter} />
          </div>
        )}
      </div>

      <SheetFooter left={<Legend />}>
        {logJobId && (
          <Button icon={FileText} onClick={() => openJobLog(logJobId)} title="The last check’s saved log">
            Show Log
          </Button>
        )}
        <Button variant="primary" onClick={() => setState({ sheet: undefined })} data-autofocus>
          Done
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

function Legend() {
  return (
    <span className="flex items-center gap-3 truncate" title={UPDATES_READ_ONLY_TEXT}>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2 rounded-full bg-accent" /> Update available
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2 rounded-full bg-orange-dot" /> Older than elsewhere
      </span>
      <span className="truncate">Read-only: nothing is updated from here.</span>
    </span>
  );
}

function UpdatesTableView({ table, filter }: { table: ReturnType<typeof updatesTable>; filter: 'all' | 'attention' }) {
  const groups: Array<{ key: string; label: string; rows: UpdatesRow[]; total: number }> = [
    { key: 'core', label: 'Core', rows: table.core ? visibleRows([table.core], filter) : [], total: table.core ? 1 : 0 },
    { key: 'plugins', label: 'Plugins', rows: visibleRows(table.plugins, filter), total: table.plugins.length },
    { key: 'themes', label: 'Themes', rows: visibleRows(table.themes, filter), total: table.themes.length },
  ];
  const span = table.columns.length + 1;
  return (
    <div className="overflow-x-auto rounded-[10px] border border-card-border bg-card shadow-[var(--card-shadow)]">
      <table className="w-full border-separate border-spacing-0 text-[12.5px]" data-updates-grid>
        <thead>
          <tr>
            <th className="sticky top-0 left-0 z-20 w-[220px] min-w-[200px] border-b border-sep bg-card px-3 py-2 text-left align-bottom text-[11.5px] font-semibold text-fg-2">Name</th>
            {table.columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                data-location={c.key}
                data-location-status={c.status}
                className="sticky top-0 z-10 min-w-[128px] border-b border-l border-sep bg-card px-3 py-2 text-left align-top font-normal"
              >
                <div className="text-[12.5px] font-semibold">{c.label}</div>
                <ColumnStatus column={c} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <GroupRows key={g.key} label={g.label} total={g.total} rows={g.rows} columns={table.columns} span={span} filtered={filter === 'attention'} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The status cell under a location's name: its updates, or why it shows no versions (the plain reason). */
function ColumnStatus({ column: c }: { column: UpdatesColumn }) {
  if (c.status === 'ok') {
    return <div className={cx('mt-0.5 text-[11.5px] font-medium', c.updates ? 'text-accent' : 'text-green')}>{columnPillText(c)}</div>;
  }
  return (
    <div className="mt-1" data-location-reason>
      <span className={cx('inline-flex h-[17px] items-center rounded-full px-1.5 text-[10.5px] font-semibold', pillTone(c))}>{c.badge}</span>
      {c.reason && <div className="mt-1 text-[11.5px] leading-snug whitespace-normal text-fg-2">{c.reason}</div>}
    </div>
  );
}

function GroupRows({ label, total, rows, columns, span, filtered }: { label: string; total: number; rows: UpdatesRow[]; columns: UpdatesColumn[]; span: number; filtered: boolean }) {
  if (total === 0) return null;
  return (
    <>
      <tr>
        <th colSpan={span} scope="colgroup" className="border-b border-sep bg-group px-3 py-1.5 text-left text-[11.5px] font-semibold text-fg-2">
          {label}
          {total > 1 && <span className="ml-1 font-normal text-fg-3">{filtered && rows.length !== total ? `${rows.length} of ${total}` : total}</span>}
        </th>
      </tr>
      {rows.length === 0 ? (
        <tr>
          <td colSpan={span} className="border-b border-sep px-3 py-2 text-[12px] text-fg-3">
            Same versions everywhere, no update.
          </td>
        </tr>
      ) : (
        rows.map((row) => (
          <tr key={`${row.kind}:${row.name}`} className="group" data-updates-row={row.name} data-differs={row.differs || undefined} data-has-update={row.hasUpdate || undefined}>
            <th scope="row" className="sticky left-0 z-[5] border-b border-sep bg-card px-3 py-1.5 text-left font-normal group-hover:bg-fill">
              <div className="truncate text-[12.5px] font-medium" title={row.title}>
                {row.title}
              </div>
              {row.title !== row.name && row.kind !== 'core' && <div className="truncate font-mono text-[11px] text-fg-3">{row.name}</div>}
            </th>
            {row.cells.map((cell, i) => (
              <VersionCell key={columns[i]!.key} cell={cell} column={columns[i]!} row={row} />
            ))}
          </tr>
        ))
      )}
    </>
  );
}

function cellTitle(cell: UpdatesCell, column: UpdatesColumn, row: UpdatesRow): string | undefined {
  if (cell.state === 'unknown') return column.reason ? `${column.label}: ${column.reason}` : undefined;
  if (cell.state === 'missing') return `${row.title} isn’t installed on ${column.label}`;
  const parts = [`${row.title} ${cell.version || '(no version)'} on ${column.label}`];
  if (cell.update) parts.push(`${cell.update} available`);
  if (cell.behind) parts.push('older than on another location');
  if (cell.note) parts.push(cell.note);
  return parts.join(' · ');
}

function VersionCell({ cell, column, row }: { cell: UpdatesCell; column: UpdatesColumn; row: UpdatesRow }) {
  return (
    <td
      className={cx('border-b border-l border-sep px-3 py-1.5 align-top group-hover:bg-fill', cell.update && 'bg-accent-soft/70')}
      title={cellTitle(cell, column, row)}
      data-cell={cellText(cell) || undefined}
      data-behind={cell.behind || undefined}
    >
      {cell.state === 'unknown' ? null : cell.state === 'missing' ? (
        <span className="text-fg-3">—</span>
      ) : (
        <>
          <span className="inline-flex flex-wrap items-baseline gap-x-1 font-mono text-[12px]">
            <span className={cx(cell.behind ? 'font-semibold text-orange' : cell.note === 'inactive' ? 'text-fg-2' : 'text-fg', !cell.version && 'font-sans text-fg-3 italic')}>
              {cell.version || 'no version'}
            </span>
            {cell.update && (
              <span className="font-semibold text-accent">
                <span className="font-sans">→</span> {cell.update}
              </span>
            )}
          </span>
          {cell.note && <div className="text-[11px] text-fg-3">{cell.note}</div>}
        </>
      )}
    </td>
  );
}

// ---------------------------------------------------------------------------
// All Sites › Site Updates
// ---------------------------------------------------------------------------

export function UpdatesOverviewSheet() {
  const sites = useStore((s) => s.sites);
  const reports = useStore((s) => s.siteUpdates);
  const setup = useStore((s) => s.setup);
  const [load, setLoad] = useState<{ phase: 'loading' } | { phase: 'ready' } | { phase: 'error'; message: string }>({ phase: 'loading' });
  const close = useCallback(() => setState({ sheet: undefined }), []);
  useEffect(() => {
    let current = true;
    loadUpdatesOverview().then(
      () => current && setLoad({ phase: 'ready' }),
      (err: unknown) => current && setLoad({ phase: 'error', message: errorMessage(err) }),
    );
    return () => {
      current = false;
    };
  }, []);
  const overview = useMemo(() => {
    const known: Record<string, NonNullable<(typeof reports)[string]>> = {};
    for (const [id, r] of Object.entries(reports)) if (r) known[id] = r;
    return updatesOverview(sites, known, setup);
  }, [sites, reports, setup]);

  const footer = [
    overview.upToDate ? `${plural(overview.upToDate, 'site')} up to date` : undefined,
    overview.notListed ? `${plural(overview.notListed, 'site')} could not be checked` : undefined,
    overview.unchecked ? `${plural(overview.unchecked, 'site')} never checked` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['updates-overview']} width={620} label="Site Updates">
      <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 pt-4 pb-4">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
          <CircleArrowUp className="size-[18px]" strokeWidth={1.9} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] leading-tight font-semibold">Site Updates</div>
          <div className="truncate text-[12.5px] text-fg-2">All sites · From each site’s last check</div>
        </div>
        <CloseButton onClick={close} />
      </div>

      <div className="scroll-thin min-h-[150px] flex-1 overflow-y-auto px-5 py-4" data-updates-overview={load.phase === 'ready' && overview.pending.length === 0 ? 'empty' : load.phase}>
        {load.phase === 'loading' ? (
          <div className="flex items-center gap-2.5 py-6 text-[13px] text-fg-2">
            <Spinner className="size-4" />
            Reading each site’s last check…
          </div>
        ) : load.phase === 'error' ? (
          <div className="py-6 text-[13px] text-red">{load.message}</div>
        ) : overview.pending.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center">
            <CircleArrowUp className="size-6 text-fg-3" strokeWidth={1.7} />
            <div className="text-[13px] font-medium">No pending updates</div>
            <div className="max-w-[380px] text-[12.5px] text-fg-2">
              No site’s last check found an update. Check a site from its page (Updates › Check Now) to see its versions.
            </div>
          </div>
        ) : (
          <Group>
            {overview.pending.map(({ site, report, summary }) => (
              <OverviewRow key={site.id} site={site} generatedAt={report.generatedAt} summary={summary} />
            ))}
          </Group>
        )}
      </div>

      <SheetFooter left={footer || undefined}>
        <Button variant="primary" onClick={close} data-autofocus>
          Done
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

function OverviewRow({ site, generatedAt, summary }: { site: Site; generatedAt: string; summary: UpdatesSummary }) {
  const counts = [...(summary.core ? ['WordPress'] : []), ...(summary.plugins ? [plural(summary.plugins, 'plugin')] : []), ...(summary.themes ? [plural(summary.themes, 'theme')] : [])];
  return (
    <button
      type="button"
      data-updates-site={site.id}
      aria-label={`${site.name}: ${plural(summary.total, 'update')}`}
      title={`Show ${site.name}’s updates`}
      onClick={() => openSiteUpdates(site.id)}
      className="flex w-full items-center gap-3 border-b border-sep px-3.5 py-2.5 text-left last:border-b-0 hover:bg-fill focus-visible:bg-fill focus-visible:outline-none"
    >
      <SiteAvatar site={site} size={30} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{site.name}</span>
          <span className="shrink-0 text-[11.5px] text-fg-3">Checked {relativeTime(generatedAt)}</span>
        </span>
        <span className="block truncate text-[12px] text-fg-2" title={`On ${summary.withUpdates.join(', ')}`}>
          {counts.join(', ')} · on {summary.withUpdates.join(', ')}
        </span>
      </span>
      <span className="inline-flex h-[20px] min-w-[20px] items-center justify-center rounded-full bg-accent px-1.5 text-[11.5px] font-semibold text-white tabular-nums">
        {summary.total}
      </span>
      <ChevronRight className="size-4 shrink-0 text-fg-3" strokeWidth={2} />
    </button>
  );
}
