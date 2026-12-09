/*
 * "Find on WP Engine…" (New Site, Add/Edit Environment, T60): the WP Engine API's installs as one
 * searchable list, and what picking one fills in. Pure: main lists the installs once (reused for a few
 * minutes, see service.ts), the renderer orders, filters and fills locally, never one API call per keystroke.
 */
import { SITE_URL_SOURCE_NOTE } from './site-url.js';
import type { Environment, WpeInstallChoice } from './types.js';

export type WpeEnvironmentName = NonNullable<WpeInstallChoice['environment']>;

const WPE_ENVIRONMENTS: readonly WpeEnvironmentName[] = ['production', 'staging', 'development'];

/** The site an environment is added to or edited on (Add/Edit Environment). New Site has none. */
export interface InstallListContext {
  environments: readonly Environment[];
  /** The environment being edited: its own install is neither "already added" nor "linked". */
  envId?: string;
  /** The form's environment name: this site's install for it is the best match. */
  envName?: string;
}

export interface InstallRow {
  install: WpeInstallChoice;
  /** Belongs to this site's WP Engine site (listed first). */
  ownSite: boolean;
  /** Name of another environment of this site that already uses it: shown, but not offered. */
  addedAs?: string;
  /** This site's install for the form's environment name, not added yet (one row at most). */
  best: boolean;
  /** Another site's environment that uses it (main's `usedBy`): information only. */
  linkedTo?: string;
}

const wpeHostOf = (e: Environment) => (e.host.type === 'wpengine' ? e.host : undefined);

/** WP Engine site ids of this site: its environments' own, plus those of the installs they already use. */
function ownSiteIds(installs: readonly WpeInstallChoice[], ctx: InstallListContext): Set<string> {
  const ids = new Set<string>();
  const used = new Set<string>();
  for (const e of ctx.environments) {
    const h = wpeHostOf(e);
    if (h?.wpeSiteId) ids.add(h.wpeSiteId);
    if (h?.install) used.add(h.install);
  }
  for (const i of installs) if (i.siteId && used.has(i.name)) ids.add(i.siteId);
  return ids;
}

/**
 * The list as shown: this site's WP Engine site first, then every other install, each group in main's
 * order (WP Engine site, then production, staging, development). Installs another environment of this
 * site uses are marked `addedAs`; without a context (New Site) nothing is marked or moved.
 */
export function installRows(installs: readonly WpeInstallChoice[], ctx?: InstallListContext): InstallRow[] {
  if (!ctx) return installs.map((install) => ({ install, ownSite: false, best: false, ...(install.usedBy ? { linkedTo: install.usedBy } : {}) }));
  const own = ownSiteIds(installs, ctx);
  const addedBy = new Map<string, string>();
  let current: string | undefined;
  for (const e of ctx.environments) {
    const install = wpeHostOf(e)?.install;
    if (!install) continue;
    if (e.id === ctx.envId) current = install;
    else if (!addedBy.has(install)) addedBy.set(install, e.name);
  }
  const wanted = WPE_ENVIRONMENTS.find((n) => n === ctx.envName);
  let bestTaken = false;
  const rows = installs.map((install): InstallRow => {
    const ownSite = !!install.siteId && own.has(install.siteId);
    const addedAs = addedBy.get(install.name);
    const best = !bestTaken && ownSite && !addedAs && !!wanted && install.environment === wanted;
    if (best) bestTaken = true;
    const mine = addedAs !== undefined || install.name === current;
    return { install, ownSite, best, ...(addedAs ? { addedAs } : {}), ...(install.usedBy && !mine ? { linkedTo: install.usedBy } : {}) };
  });
  return [...rows.filter((r) => r.ownSite), ...rows.filter((r) => !r.ownSite)];
}

/** Rows whose install name, WP Engine site name or primary domain contains the query (case-insensitive). */
export function filterInstallRows(rows: readonly InstallRow[], query: string): InstallRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter(({ install: i }) => [i.name, i.siteName ?? '', i.primaryDomain ?? ''].some((v) => v.toLowerCase().includes(q)));
}

/** Rows that can be picked (not already added to this site). */
export const pickable = (r: InstallRow): boolean => !r.addedAs;

/** The Add/Edit Environment form, as far as picking an install may change it. */
export interface InstallForm {
  wpeSiteId?: string;
  wpeAccountId?: string;
  /** No name chosen yet: empty, or still the default Add Environment preselected (never one the user picked or typed). */
  nameOpen: boolean;
  /** The Site URL may be replaced: empty, or a prefill or earlier pick the user hasn't edited (never a URL they typed or saved). */
  urlOpen: boolean;
}

export interface InstallFill {
  install: string;
  wpeSiteId?: string;
  wpeAccountId?: string;
  /** Only when the name was open, the API knows the install's environment and no other environment has that name. */
  name?: WpeEnvironmentName;
  /** Only when the URL was open and the API lists a primary domain; `note` is T55's source note. */
  url?: { value: string; note: string };
}

/**
 * What picking `pick` fills in. The install and its WP Engine site always; the account id when it is
 * known for that WP Engine site (the API's install list has none: it comes from this site's
 * environments, else it is dropped when the WP Engine site changes); the name and the Site URL only
 * when the user hasn't set them. Everything stays editable afterwards.
 */
export function installFill(pick: WpeInstallChoice, form: InstallForm, ctx?: InstallListContext): InstallFill {
  const envs = ctx?.environments ?? [];
  let refs: Pick<InstallFill, 'wpeSiteId' | 'wpeAccountId'>;
  if (!pick.siteId) refs = { ...(form.wpeSiteId ? { wpeSiteId: form.wpeSiteId } : {}), ...(form.wpeAccountId ? { wpeAccountId: form.wpeAccountId } : {}) };
  else {
    const account =
      pick.siteId === form.wpeSiteId && form.wpeAccountId
        ? form.wpeAccountId
        : envs.map(wpeHostOf).find((h) => !!h?.wpeAccountId && h.wpeSiteId === pick.siteId)?.wpeAccountId;
    refs = { wpeSiteId: pick.siteId, ...(account ? { wpeAccountId: account } : {}) };
  }
  const taken = new Set(envs.filter((e) => e.id !== ctx?.envId).map((e) => e.name));
  const name = form.nameOpen && pick.environment && !taken.has(pick.environment) ? pick.environment : undefined;
  const url = form.urlOpen && pick.primaryDomain ? { value: `https://${pick.primaryDomain}`, note: SITE_URL_SOURCE_NOTE['wpe-primary-domain'] } : undefined;
  return { install: pick.name, ...refs, ...(name ? { name } : {}), ...(url ? { url } : {}) };
}
