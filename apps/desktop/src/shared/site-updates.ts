/*
 * Updates report view (T78; engine T77, CONTRACTS.md#updates-report): the table, the status texts and the
 * summaries the renderer shows for core's UpdatesReport. Pure and type-only on core: shared by main (tests,
 * the service) and the renderer. Read-only by design: nothing here (nor in the UI built on it) updates
 * anything; the user updates in WP Admin or with WP-CLI.
 *
 * Table: rows are WordPress core, then the plugins, then the themes found at any location; columns are
 * Local, then the site's environments (production, staging, development, then the others by name), labelled with
 * their current display name from the registry ("Production", as the cards and the sync sheet show it). A row
 * `differs` when the locations that listed it do not all have the same version (or one lacks it); a cell is
 * `behind` when its version is older than the newest one installed elsewhere; `update` is the newer version
 * WordPress offers there. Environments removed since the check come last, under the report's name and
 * "(removed)"; environments added since then get an `unchecked` column.
 */
import type { UpdatesLocation, UpdatesPlugin, UpdatesReport, UpdatesTheme } from '@navette/core';
import type { SiteSetupState } from './adopt.js';
import type { Site } from './types.js';

export type { UpdatesLocation, UpdatesPlugin, UpdatesReport, UpdatesTheme } from '@navette/core';

/** Core's UPDATES_JOB_KIND (test/site-updates.test.ts checks they match): saved logs, Activity, the quit guard. */
export const SITE_UPDATES_JOB_KIND = 'site.updates';

/** SFTP / FTP environments (core's NO_SHELL). */
export const UPDATES_NO_SHELL_TEXT = 'No shell on this host: Navette can’t list versions here';
/** A local site that is not running (core's SITE_NOT_RUNNING): it is never started for a check. */
export const UPDATES_NOT_RUNNING_TEXT = 'Start the site to check';
/** A Local import not set up in Navette yet: its local copy does not exist, so nothing runs it. */
export const UPDATES_NOT_SET_UP_TEXT = 'Set the site up in Navette to check';
/** An environment added since the last check. */
export const UPDATES_UNCHECKED_TEXT = 'Not checked yet';
/** The promise the UI makes (sheet footer, empty states). */
export const UPDATES_READ_ONLY_TEXT = 'Read-only: Navette lists versions and never updates anything. Update in WP Admin or with WP-CLI.';

/** A column's state: core's location status, or `unchecked` (an environment the report does not have). */
export type UpdatesColumnStatus = UpdatesLocation['status'] | 'unchecked';

export interface UpdatesColumn {
  /** `local`, or the environment id. */
  key: string;
  /** `Local`, or the environment's display name (`Staging (removed)` for one removed since the check). */
  label: string;
  status: UpdatesColumnStatus;
  /** The plain reason when the status is not `ok` (also on an `ok` location's partial error, if any). */
  reason?: string;
  /** Short badge text when the status is not `ok` ("No shell", "Not running", "Timed out", "Error", "Not checked"). */
  badge?: string;
  /** Items with an update offered at this location. */
  updates: number;
  /** The location listed its plugins and themes (an `ok` location; a timeout may have core only). */
  listed: boolean;
}

export type UpdatesItemKind = 'core' | 'plugin' | 'theme';

export interface UpdatesCell {
  /** `installed`; `missing`: the location listed its plugins / themes and this one is not there; `unknown`: no list. */
  state: 'installed' | 'missing' | 'unknown';
  version?: string;
  /** The newer version WordPress offers at this location. */
  update?: string;
  /** Plugin / theme status at this location (core's), when it is not the usual one (active plugin, inactive theme). */
  note?: string;
  /** Installed, and older than the newest version installed at another location. */
  behind?: boolean;
}

export interface UpdatesRow {
  kind: UpdatesItemKind;
  /** Slug (`wordpress` for core). */
  name: string;
  title: string;
  /** One per column, same order. */
  cells: UpdatesCell[];
  /** Some location offers an update. */
  hasUpdate: boolean;
  /** The locations that listed it disagree (another version, or not installed). */
  differs: boolean;
}

export interface UpdatesTable {
  columns: UpdatesColumn[];
  core: UpdatesRow | undefined;
  plugins: UpdatesRow[];
  themes: UpdatesRow[];
}

/** `<a>` newer than `<b>` (dot-separated numeric parts; a missing part counts as 0, other text as 0): core's rule. */
export function compareWpVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.split(/[.+-]/).map((p) => Number.parseInt(p, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** An environment's display name, as its card and the sync sheet show it: `production` → `Production`. */
export function envDisplayName(name: string): string {
  return name ? name[0]!.toUpperCase() + name.slice(1) : name;
}

/** Environment order of the site page (production, staging, development, then the others by name). */
const ENV_ORDER = ['production', 'staging', 'development'];
function envRank(name: string): number {
  const i = ENV_ORDER.indexOf(name);
  return i === -1 ? ENV_ORDER.length : i;
}

function firstLine(text: string, max = 200): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The plain reason a location shows instead of versions (undefined for `ok`). `setup`: the site's setup state,
 * to tell a Local import not set up yet from a stopped site.
 */
export function locationReason(location: Pick<UpdatesLocation, 'status' | 'error' | 'location'>, setup?: SiteSetupState): string | undefined {
  const code = location.error?.code;
  const message = location.error?.message ? firstLine(location.error.message) : undefined;
  switch (location.status) {
    case 'ok':
      return message;
    case 'unavailable':
      if (code === 'NO_SHELL') return UPDATES_NO_SHELL_TEXT;
      if (code === 'SITE_NOT_RUNNING') return location.location === 'local' && setup !== undefined && setup !== 'set-up' ? UPDATES_NOT_SET_UP_TEXT : UPDATES_NOT_RUNNING_TEXT;
      return message ?? 'Not available here';
    case 'timeout':
      return message ?? 'No answer in time';
    case 'error':
      if (code === 'SYNC_NEEDS_INSTALL') return 'Set its WP Engine install name first';
      if (code === 'NOT_WORDPRESS' || code === 'REMOTE_NOT_WORDPRESS') return 'No WordPress found in its root';
      if (code === 'WP_CLI_MISSING') return 'WP-CLI isn’t installed on this host';
      return message ?? 'The check failed';
  }
}

/** The short badge of a column that has no versions to show. */
export function columnBadge(status: UpdatesColumnStatus, code?: string): string | undefined {
  switch (status) {
    case 'ok':
      return undefined;
    case 'unavailable':
      return code === 'NO_SHELL' ? 'No shell' : code === 'SITE_NOT_RUNNING' ? 'Not running' : 'Unavailable';
    case 'timeout':
      return 'Timed out';
    case 'error':
      return 'Error';
    case 'unchecked':
      return 'Not checked';
  }
}

function itemUpdates(l: UpdatesLocation): number {
  return (l.core?.update ? 1 : 0) + (l.plugins?.filter((p) => p.update).length ?? 0) + (l.themes?.filter((t) => t.update).length ?? 0);
}

interface LocatedColumn {
  column: UpdatesColumn;
  location: UpdatesLocation | undefined;
}

/** Local first, then the site's environments in page order (current names), then the locations of removed ones. */
function locatedColumns(report: UpdatesReport, site: Pick<Site, 'environments'> | undefined, setup?: SiteSetupState): LocatedColumn[] {
  const byKey = new Map<string, UpdatesLocation>();
  for (const l of report.locations) byKey.set(l.location === 'local' ? 'local' : l.location.envId, l);
  const column = (key: string, label: string, l: UpdatesLocation | undefined): LocatedColumn => {
    if (!l) return { column: { key, label, status: 'unchecked', reason: UPDATES_UNCHECKED_TEXT, badge: columnBadge('unchecked'), updates: 0, listed: false }, location: undefined };
    const reason = locationReason(l, setup);
    const badge = columnBadge(l.status, l.error?.code);
    return {
      column: { key, label, status: l.status, ...(reason ? { reason } : {}), ...(badge ? { badge } : {}), updates: itemUpdates(l), listed: !!l.plugins && !!l.themes },
      location: l,
    };
  };
  const reported = report.locations.flatMap((l) => (l.location === 'local' ? [] : [l.location]));
  const envs = site
    ? [
        ...[...site.environments]
          .sort((a, b) => envRank(a.name) - envRank(b.name) || a.name.localeCompare(b.name))
          .map((e) => ({ id: e.id, label: envDisplayName(e.name) })),
        // Removed since the check: the report's name (the registry no longer has one).
        ...reported.filter((l) => !site.environments.some((e) => e.id === l.envId)).map((l) => ({ id: l.envId, label: `${envDisplayName(l.envName)} (removed)` })),
      ]
    : reported.map((l) => ({ id: l.envId, label: envDisplayName(l.envName) }));
  return [column('local', 'Local', byKey.get('local')), ...envs.map((e) => column(e.id, e.label, byKey.get(e.id)))];
}

const PLUGIN_NOTES: Partial<Record<UpdatesPlugin['status'], string>> = { inactive: 'inactive', 'must-use': 'must-use', dropin: 'drop-in' };
const THEME_NOTES: Partial<Record<UpdatesTheme['status'], string>> = { active: 'active', parent: 'parent theme' };

type Listed = { name: string; title?: string; version: string; update?: string; note?: string };

function itemRows(kind: 'plugin' | 'theme', cols: LocatedColumn[]): UpdatesRow[] {
  const lists = cols.map(({ location }): Listed[] | undefined => {
    if (!location) return undefined;
    if (kind === 'plugin') return location.plugins?.map((p) => ({ ...p, ...(PLUGIN_NOTES[p.status] ? { note: PLUGIN_NOTES[p.status] } : {}) }));
    return location.themes?.map((t) => ({ ...t, ...(THEME_NOTES[t.status] ? { note: THEME_NOTES[t.status] } : {}) }));
  });
  const names = new Map<string, string>();
  for (const list of lists) for (const item of list ?? []) if (!names.has(item.name) || (item.title && names.get(item.name) === item.name)) names.set(item.name, item.title || item.name);
  const rows = [...names].map(([name, title]) =>
    finishRow(
      kind,
      name,
      title,
      lists.map((list): UpdatesCell => {
        if (!list) return { state: 'unknown' };
        const item = list.find((i) => i.name === name);
        if (!item) return { state: 'missing' };
        return { state: 'installed', version: item.version, ...(item.update ? { update: item.update } : {}), ...(item.note ? { note: item.note } : {}) };
      }),
    ),
  );
  return rows.sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name));
}

function finishRow(kind: UpdatesItemKind, name: string, title: string, cells: UpdatesCell[]): UpdatesRow {
  const known = cells.filter((c) => c.state !== 'unknown');
  const values = new Set(known.map((c) => (c.state === 'installed' ? `v:${c.version ?? ''}` : 'missing')));
  const differs = values.size > 1;
  const versions = known.flatMap((c) => (c.state === 'installed' && c.version ? [c.version] : []));
  const newest = versions.reduce<string | undefined>((max, v) => (max === undefined || compareWpVersions(v, max) > 0 ? v : max), undefined);
  const out = cells.map((c) => (differs && newest && c.state === 'installed' && c.version && compareWpVersions(c.version, newest) < 0 ? { ...c, behind: true } : c));
  return { kind, name, title, cells: out, hasUpdate: out.some((c) => !!c.update), differs };
}

/** The table of a report (see the file comment). `site`: its current environments (columns and their order). */
export function updatesTable(report: UpdatesReport, site?: Pick<Site, 'environments'>, setup?: SiteSetupState): UpdatesTable {
  const cols = locatedColumns(report, site, setup);
  const hasCore = cols.some((c) => c.location?.core);
  const core = hasCore
    ? finishRow(
        'core',
        'wordpress',
        'WordPress',
        cols.map(({ location }): UpdatesCell => {
          if (!location?.core) return { state: 'unknown' };
          return { state: 'installed', version: location.core.version, ...(location.core.update ? { update: location.core.update } : {}) };
        }),
      )
    : undefined;
  return { columns: cols.map((c) => c.column), core, plugins: itemRows('plugin', cols), themes: itemRows('theme', cols) };
}

/** Rows to show: every row, or only those with an update or a difference (`attention`). */
export function visibleRows(rows: readonly UpdatesRow[], filter: 'all' | 'attention'): UpdatesRow[] {
  return filter === 'all' ? [...rows] : rows.filter((r) => r.hasUpdate || r.differs);
}

export interface UpdatesSummary {
  /** WordPress itself has an update at some location. */
  core: boolean;
  /** Distinct plugins / themes with an update at some location. */
  plugins: number;
  themes: number;
  /** core (0 or 1) + plugins + themes. */
  total: number;
  /** Rows whose versions differ between locations. */
  differing: number;
  columns: UpdatesColumn[];
  /** Columns with at least one update, by label. */
  withUpdates: string[];
  /** No column could list anything (every location unavailable, failed or timed out before core). */
  nothingListed: boolean;
}

export function updatesSummary(report: UpdatesReport, site?: Pick<Site, 'environments'>, setup?: SiteSetupState): UpdatesSummary {
  const table = updatesTable(report, site, setup);
  const plugins = table.plugins.filter((r) => r.hasUpdate).length;
  const themes = table.themes.filter((r) => r.hasUpdate).length;
  const core = !!table.core?.hasUpdate;
  const all = [...(table.core ? [table.core] : []), ...table.plugins, ...table.themes];
  return {
    core,
    plugins,
    themes,
    total: (core ? 1 : 0) + plugins + themes,
    differing: all.filter((r) => r.differs).length,
    columns: table.columns,
    withUpdates: table.columns.filter((c) => c.updates > 0).map((c) => c.label),
    nothingListed: !table.core && table.plugins.length === 0 && table.themes.length === 0,
  };
}

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

/** `a`, `a and b`, `a, b and c`. */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`;
}

/** "WordPress and 3 plugins have updates", "1 theme has an update", "Everything is up to date". */
export function updatesHeadline(s: Pick<UpdatesSummary, 'core' | 'plugins' | 'themes' | 'total' | 'nothingListed'>): string {
  if (s.total === 0) return s.nothingListed ? 'No location could be checked' : 'Everything is up to date';
  const parts = [...(s.core ? ['WordPress'] : []), ...(s.plugins ? [plural(s.plugins, 'plugin')] : []), ...(s.themes ? [plural(s.themes, 'theme')] : [])];
  return `${listText(parts)} ${s.total === 1 ? 'has an update' : 'have updates'}`;
}

/** "On Local and production · 2 differ between locations" (empty when there is nothing to add). */
export function updatesDetail(s: Pick<UpdatesSummary, 'withUpdates' | 'differing'>): string {
  const parts = [
    ...(s.withUpdates.length ? [`On ${listText(s.withUpdates)}`] : []),
    ...(s.differing ? [`${s.differing === 1 ? '1 item differs' : `${s.differing} items differ`} between locations`] : []),
  ];
  return parts.join(' · ');
}

/** A column's pill on the site page: "3 updates", "Up to date", or its badge. */
export function columnPillText(c: Pick<UpdatesColumn, 'status' | 'updates' | 'badge'>): string {
  if (c.status !== 'ok') return c.badge ?? '';
  return c.updates ? plural(c.updates, 'update') : 'Up to date';
}

/** A cell as text (tests, tooltips): "6.8.3 → 6.9.1", "1.2.0", "Not installed", "". */
export function cellText(cell: UpdatesCell): string {
  if (cell.state === 'missing') return 'Not installed';
  if (cell.state === 'unknown') return '';
  const v = cell.version || 'no version';
  return cell.update ? `${v} → ${cell.update}` : v;
}

/** The All Sites › Updates overview: sites with updates in their cached report, by name; and how many are not listed. */
export interface UpdatesOverview {
  pending: Array<{ site: Site; report: UpdatesReport; summary: UpdatesSummary }>;
  /** Checked sites with nothing to update. */
  upToDate: number;
  /** Sites whose last check could list nothing (every location unavailable, failed or timed out). */
  notListed: number;
  /** Sites never checked (no cached report). */
  unchecked: number;
}

export function updatesOverview(sites: readonly Site[], reports: Readonly<Record<string, UpdatesReport>>, setup: Readonly<Record<string, SiteSetupState>> = {}): UpdatesOverview {
  const out: UpdatesOverview = { pending: [], upToDate: 0, notListed: 0, unchecked: 0 };
  for (const site of sites) {
    const report = reports[site.id];
    if (!report) {
      out.unchecked++;
      continue;
    }
    const summary = updatesSummary(report, site, setup[site.id]);
    if (summary.total > 0) out.pending.push({ site, report, summary });
    else if (summary.nothingListed) out.notListed++;
    else out.upToDate++;
  }
  out.pending.sort((a, b) => a.site.name.localeCompare(b.site.name, 'fr', { sensitivity: 'base' }));
  return out;
}

/** A job result that looks like a report (the renderer takes a finished check's result as the new cached report). */
export function isUpdatesReport(value: unknown): value is UpdatesReport {
  if (!value || typeof value !== 'object') return false;
  const v = value as { generatedAt?: unknown; locations?: unknown };
  return typeof v.generatedAt === 'string' && Array.isArray(v.locations);
}
