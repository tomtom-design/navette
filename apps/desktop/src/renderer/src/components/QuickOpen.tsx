import { Activity, ArrowDownToLine, ArrowUpFromLine, CornerDownLeft, Download, Gauge, Globe, Play, Search, Settings, Square, Star, StarOff } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { compareQuickOpenSites } from '../../../shared/favorites';
import { openShell, openSync, openWpAdmin, selectSite, setFavorite, siteUrl, toggleRuntime } from '../lib/actions';
import { hostOf } from '../lib/format';
import { getState, setState, useStore } from '../lib/store';
import { QuickOpenSiteIcon } from './SiteIcon';
import { cx, Kbd } from './ui';

interface Item {
  id: string;
  icon?: LucideIcon;
  title: string;
  subtitle?: string;
  dot?: 'running' | 'stopped';
  /** Site rows: their site (its icon, T58). */
  siteId?: string;
  /** A favorite site (small star after its name). */
  favorite?: boolean;
  hint?: string;
  run: () => void;
}

const NO_FAVORITES: string[] = [];

function score(text: string, q: string): number {
  const t = text.toLowerCase();
  if (!q) return 1;
  if (t.startsWith(q)) return 3;
  if (t.split(/[\s-]+/).some((w) => w.startsWith(q))) return 2;
  if (t.includes(q)) return 1;
  // subsequence match (e.g. "atnd" → "ateliernord")
  let i = 0;
  for (const ch of t) if (ch === q[i]) i++;
  return i === q.length ? 0.5 : 0;
}

export function QuickOpen() {
  const sites = useStore((s) => s.sites);
  const statuses = useStore((s) => s.statuses);
  const selectedId = useStore((s) => s.selectedSiteId);
  const favoriteIds = useStore((s) => s.settings?.favoriteSites ?? NO_FAVORITES);
  const [query, setQuery] = useState(() => getState().quickQuery ?? '');
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => setState({ quickOpen: false, quickQuery: undefined });

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const favorites = new Set(favoriteIds);
    // Favorites first among the matching sites, then match quality, running sites, name.
    const siteItems: Array<Item & { s: number }> = sites
      .map((site) => {
        const running = statuses[site.id]?.state === 'running';
        return {
          id: `site:${site.id}`,
          siteId: site.id,
          title: site.name,
          subtitle: hostOf(site.localUrl),
          dot: running ? ('running' as const) : ('stopped' as const),
          favorite: favorites.has(site.id),
          hint: site.id === selectedId ? 'Current' : undefined,
          run: () => selectSite(site.id),
          s: Math.max(score(site.name, q), score(site.slug, q) * 0.9),
        };
      })
      .filter((i) => i.s > 0)
      .sort((a, b) =>
        compareQuickOpenSites({ favorite: a.favorite, score: a.s, running: a.dot === 'running', title: a.title }, { favorite: b.favorite, score: b.s, running: b.dot === 'running', title: b.title }),
      );

    const current = sites.find((s) => s.id === selectedId);
    const commands: Item[] = [];
    if (current) {
      const running = statuses[current.id]?.state === 'running';
      const favorite = favorites.has(current.id);
      commands.push(
        { id: 'cmd:toggle', icon: running ? Square : Play, title: `${running ? 'Stop' : 'Start'} ${current.name}`, hint: '⌘R', run: () => void toggleRuntime(current.id) },
        { id: 'cmd:pull', icon: ArrowDownToLine, title: `Pull into ${current.name}…`, hint: '⇧⌘P', run: () => openSync(current.id, 'pull') },
        { id: 'cmd:push', icon: ArrowUpFromLine, title: `Push ${current.name}…`, hint: '⇧⌘U', run: () => openSync(current.id, 'push') },
      );
      if (running) {
        commands.push({
          id: 'cmd:open',
          icon: Globe,
          title: `Open ${current.name} in Browser`,
          hint: '⌘O',
          run: () => {
            const u = siteUrl(current.id);
            if (u) void openShell({ kind: 'url', siteId: current.id, url: u });
          },
        });
        // T74: main builds the URL (a one-time login on a site set up in Navette, else /wp-admin/).
        commands.push({ id: 'cmd:wp-admin', icon: Gauge, title: `Open ${current.name}’s WP Admin`, hint: '⇧⌘A', run: () => void openWpAdmin(current.id) });
      }
      commands.push({
        id: 'cmd:favorite',
        icon: favorite ? StarOff : Star,
        title: favorite ? `Remove ${current.name} from Favorites` : `Add ${current.name} to Favorites`,
        hint: '⌘D',
        run: () => void setFavorite(current.id, !favorite),
      });
    }
    commands.push(
      { id: 'cmd:import', icon: Download, title: 'Import from Local…', hint: '⇧⌘I', run: () => setState({ sheet: { kind: 'import' } }) },
      { id: 'cmd:activity', icon: Activity, title: 'Show Activity', hint: '⌘J', run: () => setState((s) => ({ activity: { ...s.activity, open: true } })) },
      { id: 'cmd:settings', icon: Settings, title: 'Settings…', hint: '⌘,', run: () => setState({ sheet: { kind: 'settings' } }) },
    );
    const q2 = query.trim().toLowerCase();
    const cmdItems = commands.filter((c) => !q2 || score(c.title, q2) > 0);
    return { sites: siteItems.slice(0, q ? 12 : 8), commands: cmdItems.slice(0, q ? 4 : 6) };
  }, [sites, statuses, selectedId, favoriteIds, query]);

  const flat = [...items.sites, ...items.commands];
  const active = Math.min(index, Math.max(0, flat.length - 1));

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  const row = (item: Item, i: number) => {
    const Icon = item.icon;
    return (
      <button
        key={item.id}
        data-index={i}
        onMouseMove={() => setIndex(i)}
        onClick={() => choose(item)}
        className={cx('flex h-[38px] w-full items-center gap-3 rounded-[7px] px-3 text-left', i === active ? 'bg-selection text-white' : '')}
      >
        {item.dot && item.siteId ? (
          <QuickOpenSiteIcon siteId={item.siteId} dot={item.dot} active={i === active} />
        ) : Icon ? (
          <Icon className={cx('size-[17px]', i === active ? 'text-white' : 'text-fg-2')} strokeWidth={1.8} />
        ) : null}
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-[14px]">{item.title}</span>
          {item.favorite && (
            <Star aria-label="Favorite" role="img" className={cx('size-3 shrink-0', i === active ? 'fill-white text-white' : 'fill-yellow-dot text-yellow')} strokeWidth={1.8} />
          )}
        </span>
        {item.subtitle && <span className={cx('truncate text-[12px]', i === active ? 'text-white/70' : 'text-fg-3')}>{item.subtitle}</span>}
        {item.hint && <span className={cx('shrink-0 text-[11.5px]', i === active ? 'text-white/80' : 'text-fg-3')}>{item.hint}</span>}
      </button>
    );
  };

  return (
    <div className="anim-fade fixed inset-0 z-50 flex justify-center bg-black/10 pt-[14vh] dark:bg-black/30" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div data-quick-open className="anim-sheet flex h-fit max-h-[62vh] w-[620px] flex-col overflow-hidden rounded-[14px] border border-card-border bg-bg/95 shadow-[var(--sheet-shadow)] backdrop-blur-xl">
        <div className="flex h-[54px] shrink-0 items-center gap-3 border-b border-sep px-4">
          <Search className="size-5 text-fg-3" strokeWidth={2} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIndex((i) => Math.min(flat.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                choose(flat[active]);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                close();
              }
            }}
            placeholder="Jump to a site or run a command"
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent text-[18px] text-fg placeholder:text-fg-3 focus-visible:outline-none"
          />
          <Kbd>esc</Kbd>
        </div>
        <div ref={listRef} className="scroll-thin min-h-0 overflow-y-auto p-1.5">
          {items.sites.length > 0 && <GroupLabel>Sites</GroupLabel>}
          {items.sites.map((it, i) => row(it, i))}
          {items.commands.length > 0 && <GroupLabel>Commands</GroupLabel>}
          {items.commands.map((it, i) => row(it, items.sites.length + i))}
          {flat.length === 0 && <div className="px-3 py-6 text-center text-[13px] text-fg-3">No results for “{query}”</div>}
        </div>
        <div className="flex h-[30px] shrink-0 items-center gap-3 border-t border-sep px-3.5 text-[11px] text-fg-3">
          <span className="inline-flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> navigate
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>
              <CornerDownLeft className="size-2.5" strokeWidth={2.5} />
            </Kbd>{' '}
            open
          </span>
        </div>
      </div>
    </div>
  );
}

function GroupLabel({ children }: { children: string }) {
  return <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-fg-3">{children}</div>;
}
