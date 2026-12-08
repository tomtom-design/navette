/*
 * WP Engine environment suggestions (T49, core T48): which installs of the WP Engine API probably
 * belong to a site that has no environment yet. Main fetches the installs and computes the
 * suggestions (core's suggestWpeEnvironments); the renderer shows them and sends back a choice (a WP
 * Engine site id and install names), which main checks against the suggestions it computed. Pure
 * helpers shared by both sides; type-only imports: safe in the renderer bundle.
 */
import type { LocalImportPlan, LocalImportPlanItem, WpeEnvironmentSuggestion, WpeSiteSuggestion } from '@navette/core';

export type { WpeEnvironmentSuggestion, WpeSiteSuggestion } from '@navette/core';

/** The quiet line shown where suggestions would be when the WP Engine API is not connected. */
export const WPE_SUGGEST_HINT = 'Connect the WP Engine API in Settings › Hosting to get suggestions.';

/** Whether main could ask the WP Engine API. `failed`: code + message only (sanitized in main), never blocking. */
export type WpeSuggestStatus = { state: 'ok' } | { state: 'not-configured' } | { state: 'failed'; code: string; message: string };

/** `wpengine.suggest`: suggestions for a site with no environment, best first (`[]` for a site that has some). */
export interface WpeSiteSuggestionsView {
  siteId: string;
  status: WpeSuggestStatus;
  suggestions: WpeSiteSuggestion[];
}

/** Installs the user chose from one suggestion (one WP Engine site: installs of different sites are never mixed). */
export interface WpeSuggestionChoice {
  wpeSiteId: string | null;
  /** Install names, at most one per environment. */
  installs: string[];
}

/** `import.applyLocal`: the installs chosen for one Local site of the plan. */
export interface ImportWpeChoice extends WpeSuggestionChoice {
  localSiteId: string;
}

/** `import.wpeSuggestions`: the plan again, its items without environments now carrying `wpeSuggestions`. */
export interface ImportWpeSuggestions {
  status: WpeSuggestStatus;
  /** Absent when the API could not be asked (not connected, failed) or no item needed suggestions. */
  plan?: LocalImportPlan;
}

/** At most one install per environment (production, staging, development). */
export const MAX_SUGGESTED_INSTALLS = 3;

export const WPE_ENV_LABEL: Record<WpeEnvironmentSuggestion['environment'], string> = {
  production: 'Production',
  staging: 'Staging',
  development: 'Development',
};

export const CONFIDENCE_LABEL: Record<WpeSiteSuggestion['confidence'], string> = {
  high: 'Strong match',
  medium: 'Possible match',
  low: 'Unsure',
};

/** An import item that may get suggestions: created, with no environment from Local's data. */
export function wantsWpeSuggestions(item: Pick<LocalImportPlanItem, 'action' | 'environments'>): boolean {
  return item.action === 'create' && item.environments.length === 0;
}

/** True when `choice` names installs of `suggestion` (same WP Engine site, every install offered by it). */
export function choiceIsFrom(choice: WpeSuggestionChoice | undefined, suggestion: WpeSiteSuggestion): boolean {
  return (
    !!choice &&
    choice.installs.length > 0 &&
    choice.wpeSiteId === suggestion.wpeSiteId &&
    choice.installs.every((install) => suggestion.environments.some((e) => e.install === install))
  );
}

/**
 * The environments of an offered suggestion a choice names, in the suggestion's order; undefined when
 * the choice is not exactly offered (unknown site or install, a repeat, empty, too many).
 */
export function matchSuggestion(
  suggestions: readonly WpeSiteSuggestion[] | undefined,
  choice: WpeSuggestionChoice,
): { suggestion: WpeSiteSuggestion; environments: WpeEnvironmentSuggestion[] } | undefined {
  const installs = choice.installs;
  if (installs.length === 0 || installs.length > MAX_SUGGESTED_INSTALLS || new Set(installs).size !== installs.length) return undefined;
  const suggestion = suggestions?.find((s) => choiceIsFrom(choice, s));
  if (!suggestion) return undefined;
  return { suggestion, environments: suggestion.environments.filter((e) => installs.includes(e.install)) };
}

/**
 * What the import preselects for an item: the top suggestion's high-confidence installs when it is a
 * high-confidence match. Medium and low (a tie makes every entry low) preselect nothing.
 */
export function preselectedWpeChoice(suggestions: readonly WpeSiteSuggestion[] | undefined): WpeSuggestionChoice | undefined {
  const top = suggestions?.[0];
  if (!top || top.confidence !== 'high') return undefined;
  const installs = top.environments.filter((e) => e.confidence === 'high').map((e) => e.install);
  return installs.length ? { wpeSiteId: top.wpeSiteId, installs } : undefined;
}

/** Preselected choices of a plan, by Local site id. */
export function initialImportChoices(plan: Pick<LocalImportPlan, 'items'>): Record<string, WpeSuggestionChoice> {
  const out: Record<string, WpeSuggestionChoice> = {};
  for (const item of plan.items) {
    if (!wantsWpeSuggestions(item)) continue;
    const choice = preselectedWpeChoice(item.wpeSuggestions);
    if (choice) out[item.localSiteId] = choice;
  }
  return out;
}

/**
 * Check or uncheck one install of a suggestion. Checking an install of another WP Engine site replaces
 * the current choice; unchecking the last one leaves no choice (undefined).
 */
export function toggleWpeChoice(
  current: WpeSuggestionChoice | undefined,
  suggestion: WpeSiteSuggestion,
  install: string,
  on: boolean,
): WpeSuggestionChoice | undefined {
  if (!suggestion.environments.some((e) => e.install === install)) return current;
  const same = choiceIsFrom(current, suggestion);
  const kept = same ? current!.installs.filter((i) => i !== install) : [];
  const installs = on ? [...kept, install] : kept;
  // Suggestion order (production, staging, development), whatever the click order.
  const ordered = suggestion.environments.map((e) => e.install).filter((i) => installs.includes(i));
  if (ordered.length === 0) return same || !current ? undefined : current;
  return { wpeSiteId: suggestion.wpeSiteId, installs: ordered };
}

/**
 * The site page's "Found on WP Engine" card: the top suggestion when it is a high or medium match (a
 * tie makes every entry low: nothing then), with its environments that are not low themselves.
 */
export function siteCardSuggestion(
  suggestions: readonly WpeSiteSuggestion[] | undefined,
): { suggestion: WpeSiteSuggestion; environments: WpeEnvironmentSuggestion[] } | undefined {
  const top = suggestions?.[0];
  if (!top || top.confidence === 'low') return undefined;
  const environments = top.environments.filter((e) => e.confidence !== 'low');
  return environments.length ? { suggestion: top, environments } : undefined;
}

/** What the site page shows under "No remote environment yet". */
export type WpeSuggestionCard =
  | { kind: 'none' }
  | { kind: 'card'; suggestion: WpeSiteSuggestion; environments: WpeEnvironmentSuggestion[] }
  | { kind: 'hint' }
  | { kind: 'failed'; code: string; message: string };

/**
 * The site page's suggestion row: only for a site with no environment that was not dismissed; the card
 * for a high or medium top match, the Settings hint when the API is not connected, a quiet line when it
 * failed; nothing while loading or for low matches.
 */
export function wpeSuggestionCard(
  site: { id: string; environments: readonly unknown[] },
  view: WpeSiteSuggestionsView | undefined,
  dismissed: readonly string[] | undefined,
): WpeSuggestionCard {
  if (site.environments.length > 0 || dismissed?.includes(site.id) || !view || view.siteId !== site.id) return { kind: 'none' };
  if (view.status.state === 'not-configured') return { kind: 'hint' };
  if (view.status.state === 'failed') return { kind: 'failed', code: view.status.code, message: view.status.message };
  const card = siteCardSuggestion(view.suggestions);
  return card ? { kind: 'card', ...card } : { kind: 'none' };
}

/** "fermelavoie (Production), fermelavoiestg (Staging)". */
export function describeSuggestedInstalls(environments: readonly Pick<WpeEnvironmentSuggestion, 'install' | 'environment'>[]): string {
  return environments.map((e) => `${e.install} (${WPE_ENV_LABEL[e.environment]})`).join(', ');
}
