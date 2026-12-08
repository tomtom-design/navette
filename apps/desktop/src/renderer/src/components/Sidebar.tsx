import { Activity, Download, Play, Plus, Search, Settings, Square, X } from 'lucide-react';
import { useId, useMemo, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { sidebarSections } from '../../../shared/favorites';
import { activeSiteJobs, runtimeToggle, runtimeToggleName, runtimeToggleTitle } from '../../../shared/site-jobs';
import type { RuntimeToggle } from '../../../shared/site-jobs';
import type { Site } from '../../../shared/types';
import { openNewSite, selectSite, showSiteMenu, toggleRuntime } from '../lib/actions';
import { activeJobForSite, isActive, isBackgroundJob, setState, useStore } from '../lib/store';
import type { State } from '../lib/store';
import { cx, IconButton, Kbd, Spinner, StatusDot } from './ui';
import { UpdatePill } from './Updates';

const NO_FAVORITES: string[] = [];

export function Sidebar() {
  const sites = useStore((s) => s.sites);
  const statuses = useStore((s) => s.statuses);
  const setup = useStore((s) => s.setup);
  const jobs = useStore((s) => s.jobs);
  const search = useStore((s) => s.search);
  const selected = useStore((s) => s.selectedSiteId);
  const activityOpen = useStore((s) => s.activity.open);
  const favoriteIds = useStore((s) => s.settings?.favoriteSites ?? NO_FAVORITES);
  const runningJobs = useMemo(() => Object.values(jobs).filter((j) => isActive(j) && !isBackgroundJob(j)).length, [jobs]);
  const listRef = useRef<HTMLDivElement>(null);

  // Favorites first (alphabetical), then Running, Sites and Not Set Up (Local sites not copied yet: they cannot start before the setup).
  const { favorites, running, rest, notSetUp } = useMemo(
    () => sidebarSections(sites, { favorites: favoriteIds, statuses, setup, search }),
    [sites, favoriteIds, statuses, setup, search],
  );
  const ordered = [...favorites, ...running, ...rest, ...notSetUp];
  const isNotSetUp = (site: Site) => setup[site.id] !== undefined && setup[site.id] !== 'set-up';

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const idx = ordered.findIndex((s) => s.id === selected);
    const next = ordered[Math.min(ordered.length - 1, Math.max(0, idx + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) {
      selectSite(next.id);
      listRef.current?.querySelector<HTMLElement>(`[data-site="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  };

  return (
    <aside className="sidebar-surface flex h-full w-[250px] shrink-0 flex-col">
      {/* Title bar: traffic lights on the left, New Site on the right (buttons are no-drag). */}
      <div className="drag flex h-[52px] shrink-0 items-center justify-end px-2.5">
        <IconButton icon={Plus} label="New Site… (⌘N)" onClick={() => openNewSite()} data-new-site />
      </div>
      <div className="px-3 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-fg-3" strokeWidth={2.2} />
          <input
            value={search}
            onChange={(e) => setState({ search: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setState({ search: '' });
              if (e.key === 'ArrowDown') listRef.current?.focus();
            }}
            placeholder="Search"
            spellCheck={false}
            className="h-[26px] w-full rounded-[7px] bg-fill pr-7 pl-7 text-[13px] text-fg placeholder:text-fg-3 focus:bg-raised focus:shadow-[0_0_0_3px_var(--accent-soft),0_0_0_1px_var(--accent)] dark:focus:bg-fill"
          />
          {search ? (
            <button className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full p-0.5 text-fg-3 hover:text-fg-2" onClick={() => setState({ search: '' })} aria-label="Clear search">
              <X className="size-3" strokeWidth={2.5} />
            </button>
          ) : (
            <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 opacity-80">
              <Kbd>⌘K</Kbd>
            </span>
          )}
        </div>
      </div>

      <div ref={listRef} tabIndex={0} onKeyDown={onKeyDown} className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 focus:outline-none">
        <Section label="Favorites" sites={favorites} selected={selected} notSetUp={isNotSetUp} />
        <Section label="Running" sites={running} selected={selected} />
        <Section
          label={search ? 'Results' : favorites.length || running.length || notSetUp.length ? 'Sites' : 'All Sites'}
          sites={rest}
          selected={selected}
        />
        <Section label="Not Set Up" sites={notSetUp} selected={selected} notSetUp={() => true} />
        {ordered.length === 0 && sites.length > 0 && <div className="px-2.5 py-2 text-[12px] text-fg-3">No site matches “{search}”.</div>}
        {sites.length === 0 && <div className="px-2.5 py-2 text-[12px] text-fg-3">No sites yet.</div>}
      </div>

      <UpdatePill />
      <div className="flex shrink-0 items-center gap-1 border-t border-sep px-2.5 py-2">
        <button
          onClick={() => setState({ sheet: { kind: 'import' } })}
          className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[6px] px-2 text-[13px] text-fg-2 hover:bg-fill hover:text-fg"
        >
          <Download className="size-[15px] shrink-0" strokeWidth={1.9} />
          <span className="truncate">Import from Local</span>
        </button>
        <div className="relative">
          <IconButton icon={Activity} label="Activity (⌘J)" active={activityOpen} onClick={() => setState((s) => ({ activity: { ...s.activity, open: !s.activity.open } }))} />
          {runningJobs > 0 && (
            <span className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-accent px-1 text-[9.5px] font-bold text-white">
              {runningJobs}
            </span>
          )}
        </div>
        <IconButton icon={Settings} label="Settings (⌘,)" onClick={() => setState({ sheet: { kind: 'settings' } })} />
      </div>
    </aside>
  );
}

/** A titled group of rows (hidden when empty); its accessible name is the title, without the count. */
function Section({ label, sites, selected, notSetUp }: { label: string; sites: Site[]; selected: string | undefined; notSetUp?: (site: Site) => boolean }) {
  const id = useId();
  if (sites.length === 0) return null;
  return (
    <div role="group" aria-labelledby={id} data-sidebar-section={label}>
      <div className="flex items-center justify-between px-2.5 pt-3 pb-1 text-[11px] font-semibold text-fg-3">
        <span id={id}>{label}</span>
        <span className="tabular font-medium">{sites.length}</span>
      </div>
      {sites.map((site) => (
        <SiteRow key={site.id} site={site} selected={site.id === selected} notSetUp={notSetUp?.(site)} />
      ))}
    </div>
  );
}

function rowState(s: State, site: Site): 'running' | 'stopped' | 'busy' | 'error' {
  if (activeJobForSite(s, site.id, 'runtime.') || activeJobForSite(s, site.id, 'site.adopt') || activeJobForSite(s, site.id, 'site.runtime')) return 'busy';
  const st = s.statuses[site.id]?.state;
  if (st === 'running') return 'running';
  if (st === 'unhealthy') return 'error';
  return 'stopped';
}

/**
 * Revealed on hover and on keyboard focus within the row (T57): the row's Start/Stop button, and
 * screenshot mode's staged hover (`data-hover`, a hidden window has no pointer).
 */
const REVEAL = 'group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100 group-data-hover/row:opacity-100';
/** The badge it covers meanwhile. */
const COVER = 'group-hover/row:opacity-0 group-has-focus-visible/row:opacity-0 group-data-hover/row:opacity-0';

function SiteRow({ site, selected, notSetUp }: { site: Site; selected: boolean; notSetUp?: boolean }) {
  const state = useStore((s) => rowState(s, site));
  const syncing = useStore((s) => !!activeJobForSite(s, site.id, 'sync.'));
  const jobs = useStore((s) => s.jobs);
  const runtime = useStore((s) => s.statuses[site.id]?.state);
  const setupState = useStore((s) => s.setup[site.id]);
  const shotHover = useStore((s) => s.shotHoverSiteId === site.id);
  const toggle = useMemo(
    () => runtimeToggle({ setup: setupState, state: runtime, jobs: activeSiteJobs(Object.values(jobs), site.id) }),
    [jobs, runtime, setupState, site.id],
  );
  const needsAttention = site.environments.some((e) => e.host.type === 'wpengine' && !e.host.install);
  return (
    // A row is the site button plus its own Start/Stop button (siblings: a button never nests in another).
    <div
      data-site-row={site.id}
      data-hover={shotHover ? '' : undefined}
      className="group/row relative"
      // Right click (or VoiceOver's VO-⇧-M): Start/Stop and Add to / Remove from Favorites, a native menu built in main. Keyboard: ⌘R, ⌘D, the header, Quick Open.
      onContextMenu={(e) => {
        e.preventDefault();
        showSiteMenu(site.id);
      }}
    >
      <button
        data-site={site.id}
        onClick={() => selectSite(site.id)}
        onDoubleClick={() => selectSite(site.id)}
        className={cx(
          'flex h-[30px] w-full items-center gap-2.5 rounded-[6px] pr-1.5 pl-2.5 text-left',
          selected ? 'bg-selection text-white' : 'group-hover/row:bg-fill group-data-hover/row:bg-fill',
        )}
      >
        <StatusDot state={state} className={cx(selected && state === 'stopped' && 'border-white/70', selected && state === 'running' && 'shadow-none')} />
        <span className={cx('min-w-0 flex-1 truncate text-[13px]', notSetUp && !selected && 'text-fg-2')} title={notSetUp ? `${site.name} · not set up in Navette yet` : undefined}>
          {site.name}
        </span>
        {/* Fixed slot at the right edge: the badge, covered by the Start/Stop button when it shows (nothing moves). */}
        <span
          className={cx(
            '-ml-1 flex size-5 shrink-0 items-center justify-center transition-opacity duration-100',
            toggle.kind === 'busy' ? 'opacity-0' : toggle.kind !== 'none' && COVER,
          )}
        >
          {syncing && <span className={cx('size-1.5 rounded-full', selected ? 'bg-white' : 'bg-accent', 'dot-pulse')} title="Syncing" />}
          {needsAttention && !syncing && (
            <span className={cx('text-[10px] font-semibold', selected ? 'text-white/80' : 'text-orange')} title="An environment needs its WP Engine install name">
              ●
            </span>
          )}
        </span>
      </button>
      {toggle.kind !== 'none' && <RowRuntimeButton site={site} toggle={toggle} selected={selected} />}
    </div>
  );
}

/**
 * Start (stopped) or Stop (running) at the row's right edge: the header button's action and job
 * (toggleRuntime). Shown on hover and keyboard focus, always while the site starts or stops
 * (spinner); disabled, with the job in its tooltip, while another job holds the site.
 */
function RowRuntimeButton({ site, toggle, selected }: { site: Site; toggle: Exclude<RuntimeToggle, { kind: 'none' }>; selected: boolean }) {
  const busy = toggle.kind === 'busy';
  const blocked = toggle.kind !== 'busy' && !!toggle.blockedBy;
  const Icon = toggle.kind === 'stop' ? Square : Play;
  return (
    <button
      type="button"
      data-site-runtime={toggle.kind}
      aria-label={runtimeToggleName(toggle, site.name)}
      title={runtimeToggleTitle(toggle, site.name)}
      disabled={busy || blocked}
      // Never selects the row (a sibling of the row button; stopped here too for any handler above).
      onClick={(e) => {
        e.stopPropagation();
        void toggleRuntime(site.id);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={cx(
        'absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-[5px] transition-[opacity,background-color] duration-100',
        busy ? 'opacity-100' : cx('opacity-0 focus-visible:opacity-100', REVEAL),
        // On the selection's blue, the accent focus ring would not show: a white one.
        selected
          ? 'text-white focus-visible:outline-white/70 enabled:hover:bg-white/20 enabled:active:bg-white/30'
          : 'text-fg-2 enabled:hover:bg-fill-strong enabled:hover:text-fg enabled:active:bg-fill-strong',
      )}
    >
      {busy ? (
        <Spinner className={cx('size-3', selected ? 'text-white' : 'text-fg-2')} />
      ) : (
        <Icon className={cx(toggle.kind === 'stop' ? 'size-[10px]' : 'ml-px size-[11px]', blocked && 'opacity-40')} fill="currentColor" strokeWidth={0} />
      )}
    </button>
  );
}
