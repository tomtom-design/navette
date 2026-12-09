/*
 * The URL shown for an environment when `env.url` is empty (T55): the card and the Edit Environment
 * sheet must agree on what they show and why, so this is the one place that decides it.
 *
 * Priority (criterion 4): saved `env.url` > the WP Engine API's primary domain of the install >
 * Local's import hint > the `<install>.wpenginepowered.com` guess. A saved `env.url` that a sync stored
 * (T56: the remote home, `urlSource: 'sync'`) keeps its source: "Read from the server at the last sync".
 * Everything past `env.url` is read-only context the caller gathers once (never per render, never a
 * network call from here) and hands in; this function stays pure.
 */
import { ftpHostOf } from './ftp.js';
import type { Environment, EnvironmentHints } from './types.js';

/** Where an inferred URL came from. `explicit`: typed by the user (or an SFTP / FTP host's required public URL). */
export type SiteUrlSource = 'explicit' | 'last-sync' | 'wpe-primary-domain' | 'local' | 'wpe-install';

export interface SiteUrlInfo {
  /** `''` when nothing is known (source is then `null`). */
  url: string;
  source: SiteUrlSource | null;
}

/** Read-only context `siteUrlOf` uses past `env.url`: the caller gathers it, this function never fetches it. */
export interface SiteUrlContext {
  /** Local's import hint for this environment (read-only, from Local's data). */
  hints?: EnvironmentHints;
  /**
   * This environment's WP Engine install's primary domain, when the WP Engine API is configured and
   * lists it. The caller fetches installs once (e.g. per site opened, like `sites.hints`) and caches
   * them; a missing or failed lookup is simply `undefined` here (skip this source silently).
   */
  wpePrimaryDomain?: string;
}

/** The one-line note shown under a prefilled, non-explicit URL (Edit Environment sheet, card tooltip). */
export const SITE_URL_SOURCE_NOTE: Record<Exclude<SiteUrlSource, 'explicit'>, string> = {
  'last-sync': 'Read from the server at the last sync',
  'wpe-primary-domain': 'Primary domain from the WP Engine API',
  local: 'From Local',
  'wpe-install': 'From the WP Engine install name',
};

/**
 * The URL for an environment and why, in priority order: `env.url` (`last-sync` when a sync stored it,
 * T56), the WP Engine API's primary domain of the install, Local's import hint, the WP Engine install's
 * default domain, else (SFTP, FTP) the host's required public URL.
 */
export function siteUrlOf(env: Environment, ctx: SiteUrlContext = {}): SiteUrlInfo {
  if (env.url) return { url: env.url, source: env.urlSource === 'sync' ? 'last-sync' : 'explicit' };
  if (env.host.type === 'wpengine' && ctx.wpePrimaryDomain) return { url: `https://${ctx.wpePrimaryDomain}`, source: 'wpe-primary-domain' };
  if (ctx.hints?.urlHint) return { url: ctx.hints.urlHint, source: 'local' };
  if (env.host.type === 'wpengine' && env.host.install) return { url: `https://${env.host.install}.wpenginepowered.com`, source: 'wpe-install' };
  if (env.host.type === 'sftp') return { url: env.host.publicUrl, source: 'explicit' };
  const ftp = ftpHostOf(env.host);
  if (ftp) return { url: ftp.publicUrl, source: 'explicit' };
  return { url: '', source: null };
}

/** Subtle styling for an inferred (non-explicit) URL: muted tone, tooltip naming the source. */
export function isInferredSiteUrl(source: SiteUrlSource | null): boolean {
  return source !== null && source !== 'explicit';
}

/** The note's text for an inferred source, or `undefined` for `explicit` / `null` (nothing to say). */
export function siteUrlSourceNote(source: SiteUrlSource | null): string | undefined {
  return source && isInferredSiteUrl(source) ? SITE_URL_SOURCE_NOTE[source as Exclude<SiteUrlSource, 'explicit'>] : undefined;
}

export interface SiteUrlPrefill {
  /** `env.url` as it stands, or the same URL the card would show while it's empty (`''` if neither). */
  url: string;
  /** The one-line note for `url`, absent for an explicit value or when nothing is known. */
  note?: string;
}

/** Edit Environment sheet: the Site URL field's initial value and note, computed once when it opens. */
export function siteUrlPrefill(env: Environment, ctx: SiteUrlContext = {}): SiteUrlPrefill {
  const info = siteUrlOf(env, ctx);
  return { url: info.url, note: siteUrlSourceNote(info.source) };
}

/**
 * Edit Environment's Save: the `url` part of the environment patch. Only a changed value is sent: the
 * registry drops `urlSource` from any patch that contains `url` (T56), so resending a URL a sync stored
 * would relabel it as typed. A field the user emptied clears the stored URL (`url: undefined`); a
 * prefilled guess saved as is gets stored (T55), since it differs from the empty stored value.
 * `initial`: the field's value when the sheet opened. Left as it was while a URL got stored meanwhile (a
 * sync ended with the sheet open), the stored URL stays: a stale guess never replaces it.
 */
export function siteUrlPatch(stored: string | undefined, field: string, initial?: string): { url?: string | undefined } {
  const next = field || undefined;
  if (next === (stored || undefined)) return {};
  if (stored && initial !== undefined && field === initial) return {};
  return { url: next };
}
