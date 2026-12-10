/*
 * WP Admin (T74, CONTRACTS.md#admin-login): which URL a WP Admin click opens. On a running site set up in Navette
 * (DDEV), with Settings › General › "Log in to WP Admin automatically" on or a "Log In As…" user, a one-time login
 * URL from core (`/?navette_login=<token>`); otherwise /wp-admin/ as before T74. A login URL that cannot be had
 * falls back to /wp-admin/ with the plain reason, for a quiet note. Pure: no Electron, no I/O of its own.
 *
 * The token is a secret: the URL is never logged, recorded or sent to the renderer. `redactLoginToken` masks it in
 * anything that might show it (a background launch's record of opens, error messages). One exposure is accepted
 * (T117): in a chosen browser, the URL is an argument of `/usr/bin/open -b <bundle id>`, so the token is briefly in
 * that process's argv (single use, 60 s, local DDEV hosts only; see main/index.ts).
 */
import { ADMIN_LOGIN_PARAM, REDACTED } from '@navette/core';
import type { RuntimeSiteStatus, Site } from '@navette/core';
import type { SiteSetupState } from '../../shared/adopt.js';
import type { AdminLoginBackend } from './backends.js';

const TOKEN_RE = new RegExp(`([?&]${ADMIN_LOGIN_PARAM}=)([^&#\\s"'<>]*)`, 'g');

/** `text` with the value of every `navette_login=` query parameter replaced by `***`. */
export function redactLoginToken(text: string): string {
  return text.replace(TOKEN_RE, `$1${REDACTED}`);
}

/** The login token values in `text` (for core's exec `redact` option: masked in its command lines and errors). */
export function loginTokens(text: string): string[] {
  return [...text.matchAll(TOKEN_RE)].map((m) => m[2]!).filter((t) => t.length > 0);
}

/** What a WP Admin click opens. */
export type WpAdminOpen =
  | { kind: 'login'; url: string }
  /** `reason`: why it did not log in, for the note; absent when it was not asked to (setting off, site stopped or not set up). */
  | { kind: 'plain'; url: string; reason?: string };

export interface WpAdminRequest {
  /** The site as the UI sees it (the demo's simulated setup overlays it). */
  site: Site;
  status?: RuntimeSiteStatus;
  setup?: SiteSetupState;
  /** Settings › General › "Log in to WP Admin automatically". */
  autoLogin: boolean;
  /** Log In As…: a login main listed. Asks for a login URL whatever the setting. */
  user?: string;
  /** Absent: no login URL can be had (tests, an engine without it). */
  backend?: AdminLoginBackend;
  /** The URL is one of the site's hosts (ShellService.checkUrl): its normalised form; throws otherwise. */
  checkUrl: (url: string) => string;
}

/** `<site URL>/wp-admin/`: the running site's URL, else its local URL (as Open Site). */
export function wpAdminPlainUrl(site: Site, status?: RuntimeSiteStatus): string {
  return new URL('/wp-admin/', status?.url ?? site.localUrl).toString();
}

/** A site that core can mint a login URL for: Navette's DDEV project, set up and running. */
export function canLogInDirectly(site: Site, status: RuntimeSiteStatus | undefined, setup: SiteSetupState | undefined): boolean {
  return site.runtime.provider === 'ddev' && setup === 'set-up' && status?.state === 'running';
}

export async function resolveWpAdmin(req: WpAdminRequest): Promise<WpAdminOpen> {
  const { site, status, user } = req;
  const plain = wpAdminPlainUrl(site, status);
  if (!user && !req.autoLogin) return { kind: 'plain', url: plain };
  if (!canLogInDirectly(site, status, req.setup)) {
    // WP Admin on a stopped site, or one not set up in Navette: /wp-admin/, as before T74, without a word.
    if (!user) return { kind: 'plain', url: plain };
    const why = status?.state !== 'running' ? `${site.name} is not running: start it first.` : `${site.name} is not set up to run in DDEV with Navette.`;
    return { kind: 'plain', url: plain, reason: why };
  }
  if (!req.backend) return { kind: 'plain', url: plain, reason: 'Logging in by itself is not available here.' };
  try {
    const { url } = await req.backend.loginUrl(site, user ? { user } : {});
    return { kind: 'login', url: req.checkUrl(url) };
  } catch (err) {
    return { kind: 'plain', url: plain, reason: fallbackReason(err) };
  }
}

const UNAVAILABLE_PREFIX_RE = /^WP Admin login is not available for [^:]+: /;

/** Core's message as a plain sentence for the note (its "not available for <slug>:" prefix dropped), token-free. */
export function fallbackReason(err: unknown): string {
  const raw = redactLoginToken(err instanceof Error ? err.message : String(err)).trim();
  if (!raw) return 'WordPress could not log you in by itself.';
  const text = raw.replace(UNAVAILABLE_PREFIX_RE, '');
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  const bounded = sentence.length > 300 ? `${sentence.slice(0, 299)}…` : sentence;
  return /[.!?…]$/.test(bounded) ? bounded : `${bounded}.`;
}
