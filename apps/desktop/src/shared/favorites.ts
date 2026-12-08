/*
 * Favorite sites (T47): a desktop preference, site ids in desktop-settings.json (never in core's
 * registry). Pure helpers shared by main (settings, pruning) and the renderer (sidebar sections,
 * Quick Open order). Type-only imports: safe in the renderer bundle.
 */
import type { SetupStateMap } from './adopt.js';
import type { RuntimeSiteStatus, Site } from './types.js';

/** At most this many favorites (bounds the settings file; every favorite is a registered site anyway). */
export const MAX_FAVORITES = 1000;

/** The app's site name order (sites.list sorts the same way). */
export function compareSiteNames(a: Pick<Site, 'name'>, b: Pick<Site, 'name'>): number {
  return a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' });
}

/** `ids` with `siteId` added (last) or removed; the same array when nothing changes. */
export function withFavorite(ids: readonly string[], siteId: string, favorite: boolean): readonly string[] {
  const has = ids.includes(siteId);
  if (has === favorite) return ids;
  return favorite ? [...ids, siteId] : ids.filter((id) => id !== siteId);
}

/** `ids` without the sites no longer in the registry (order kept); the same array when none is gone. */
export function pruneFavorites(ids: readonly string[], known: ReadonlySet<string>): readonly string[] {
  return ids.every((id) => known.has(id)) ? ids : ids.filter((id) => known.has(id));
}

/** Sidebar search: name, slug or WP Engine install name. */
export function siteMatches(site: Site, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    site.name.toLowerCase().includes(needle) ||
    site.slug.includes(needle) ||
    site.environments.some((e) => e.host.type === 'wpengine' && !!e.host.install?.includes(needle))
  );
}

export interface SidebarSections {
  /** Favorite sites, alphabetical (ids of removed sites are ignored). */
  favorites: Site[];
  running: Site[];
  /** Set up, not running. */
  rest: Site[];
  /** Local sites not copied yet (they cannot start before the setup). */
  notSetUp: Site[];
}

/**
 * The sidebar's sections, top to bottom, over the sites matching `search`: Favorites first, then
 * Running, Sites and Not Set Up. A favorite is listed once, under Favorites. Other sections keep the
 * order of `sites` (sites.list: by name).
 */
export function sidebarSections(
  sites: readonly Site[],
  opts: { favorites: readonly string[]; statuses: Record<string, RuntimeSiteStatus | undefined>; setup: SetupStateMap; search: string },
): SidebarSections {
  const favoriteIds = new Set(opts.favorites);
  const matching = sites.filter((s) => siteMatches(s, opts.search));
  const favorites = matching.filter((s) => favoriteIds.has(s.id)).sort(compareSiteNames);
  const others = matching.filter((s) => !favoriteIds.has(s.id));
  const isNotSetUp = (s: Site) => opts.setup[s.id] !== undefined && opts.setup[s.id] !== 'set-up';
  const notSetUp = others.filter(isNotSetUp);
  const ready = others.filter((s) => !isNotSetUp(s));
  return {
    favorites,
    running: ready.filter((s) => opts.statuses[s.id]?.state === 'running'),
    rest: ready.filter((s) => opts.statuses[s.id]?.state !== 'running'),
    notSetUp,
  };
}

/** What Quick Open ranks a matching site by. */
export interface QuickOpenRank {
  favorite: boolean;
  /** Match quality (higher is better). */
  score: number;
  running: boolean;
  title: string;
}

/** Quick Open order among matching sites: favorites first, then match quality, running sites, name. */
export function compareQuickOpenSites(a: QuickOpenRank, b: QuickOpenRank): number {
  return (
    Number(b.favorite) - Number(a.favorite) ||
    b.score - a.score ||
    Number(b.running) - Number(a.running) ||
    compareSiteNames({ name: a.title }, { name: b.title })
  );
}
