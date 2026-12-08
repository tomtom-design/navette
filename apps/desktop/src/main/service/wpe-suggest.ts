/*
 * WP Engine environment suggestions in main (T49): the renderer only sends a choice (a WP Engine site id
 * and install names); environments are built here, from the suggestions main computed, never from what
 * the renderer sent. Pure: the service fetches the installs and keeps the import plan.
 */
import { NavetteError, plannedEnvironmentFromSuggestion, wpeEnvironmentFromSuggestion } from '@navette/core';
import type { Environment, LocalImportPlan, LocalImportPlanItem, Site, WpeSiteSuggestion } from '@navette/core';
import { matchSuggestion, siteCardSuggestion, wantsWpeSuggestions } from '../../shared/wpe-suggest.js';
import type { ImportWpeChoice, WpeSuggestionChoice } from '../../shared/wpe-suggest.js';

/**
 * The plan's selected items, each chosen suggestion appended to its environments (core's
 * plannedEnvironmentFromSuggestion: origin `wpe-api`; production protected once created). A choice must
 * name installs this plan offered for that item (selected, created, no environment from Local): anything
 * else is refused before anything is written.
 */
export function selectedImportItems(plan: LocalImportPlan, selectedIds: readonly string[], choices: readonly ImportWpeChoice[] = []): LocalImportPlanItem[] {
  const wanted = new Set(selectedIds);
  const chosen = new Map<string, ReturnType<typeof matchSuggestion>>();
  for (const choice of choices) {
    const item = plan.items.find((i) => i.localSiteId === choice.localSiteId);
    const offered = item && wanted.has(item.localSiteId) && wantsWpeSuggestions(item) && !chosen.has(item.localSiteId);
    const match = offered ? matchSuggestion(item.wpeSuggestions, choice) : undefined;
    if (!match) {
      throw new NavetteError(
        'IMPORT_SUGGESTION_UNKNOWN',
        `${item?.localName ?? 'A site'}: these WP Engine installs were not suggested for it in this import. Rescan and choose again.`,
      );
    }
    chosen.set(choice.localSiteId, match);
  }
  return plan.items
    .filter((i) => wanted.has(i.localSiteId))
    .map((item) => {
      const match = chosen.get(item.localSiteId);
      if (!match) return item;
      const added = match.environments.map((e) => plannedEnvironmentFromSuggestion(e, match.suggestion.wpeSiteId));
      return { ...item, environments: [...item.environments, ...added] };
    });
}

/** Suggestions are for sites without environments (the site page card shows only then). */
export function assertNoEnvironments(site: Site): void {
  if (site.environments.length > 0) {
    throw new NavetteError('WPE_SUGGEST_HAS_ENVIRONMENTS', `${site.name} already has environments: add more with Add Environment.`);
  }
}

/**
 * The environments "Found on WP Engine › Add" creates: the chosen installs of the site page card's
 * suggestion as computed now (top match, high or medium, not a tie), WP Engine environments named after
 * their WP Engine environment, production protected (core's wpeEnvironmentFromSuggestion).
 */
export function suggestedEnvironments(site: Site, suggestions: readonly WpeSiteSuggestion[], choice: WpeSuggestionChoice): Environment[] {
  assertNoEnvironments(site);
  const card = siteCardSuggestion(suggestions);
  const match = card ? matchSuggestion([{ ...card.suggestion, environments: card.environments }], choice) : undefined;
  if (!match) {
    throw new NavetteError('WPE_SUGGESTION_UNAVAILABLE', `WP Engine no longer suggests these installs for ${site.name}. Check again, or use Add Environment.`);
  }
  return match.environments.map((e) => wpeEnvironmentFromSuggestion(e, match.suggestion.wpeSiteId));
}
