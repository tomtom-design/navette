/*
 * Local hostnames of a DDEV site. The DDEV project name is always the slug (`<slug>.ddev.site`);
 * another hostname is an alias DDEV also serves, and `site.localUrl` is the canonical URL.
 *
 * - `<x>.ddev.site`: public wildcard DNS resolves it to 127.0.0.1, no hosts-file entry (config:
 *   `additional_hostnames: [x]`, DDEV appends the TLD).
 * - any other FQDN (e.g. `acme.test`): needs a `127.0.0.1` line in /etc/hosts (config:
 *   `additional_fqdns: [acme.test]`); Navette adds it through DDEV's `ddev-hostname` helper.
 * - never `.local` (mDNS: macOS resolves it over Bonjour, with multi-second lookups).
 */
import type { Site } from '../../types/index.js';
import { projectName } from './paths.js';

export const DDEV_SITE_TLD = 'ddev.site';

/** One DNS label: lowercase letters, digits, inner dashes, 1-63 chars. */
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
/** At least two labels; the last one (TLD) has 2+ chars and starts with a letter (so never an IP address). */
const HOSTNAME_RE = new RegExp(`^(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$`);

export type HostnameCheck = { ok: true; hostname: string } | { ok: false; reason: string };

/**
 * Strict validation of a local hostname (lowercase FQDN, `[a-z0-9.-]` only): it is written into
 * `.ddev/config.yaml` and, outside ddev.site, passed to the hosts-file helper run as root.
 * Input is trimmed and lowercased first; nothing is ever escaped, invalid input is refused.
 */
export function checkLocalHostname(input: string): HostnameCheck {
  const hostname = input.trim().toLowerCase();
  if (hostname === '') return { ok: false, reason: 'the hostname is empty' };
  if (hostname.length > 253) return { ok: false, reason: 'the hostname is longer than 253 characters' };
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(hostname) || hostname.includes('/')) {
    return { ok: false, reason: `"${input}" is a URL: give only the hostname (e.g. acme.test)` };
  }
  if (!HOSTNAME_RE.test(hostname)) {
    return {
      ok: false,
      reason: `"${input}" is not a valid hostname: use lowercase letters, digits, dashes and dots, with at least one dot (e.g. acme.test or acme.ddev.site)`,
    };
  }
  if (hostname === 'local' || hostname.endsWith('.local')) {
    return { ok: false, reason: '.local hostnames are reserved for mDNS (Bonjour) and resolve slowly on macOS: use .test or .ddev.site' };
  }
  if (hostname === DDEV_SITE_TLD) return { ok: false, reason: 'ddev.site itself is not a site hostname: use <name>.ddev.site' };
  return { ok: true, hostname };
}

/** `x.ddev.site` (any depth): resolved by public DNS, no hosts-file entry needed. */
export function isDdevSiteHostname(hostname: string): boolean {
  return hostname.endsWith(`.${DDEV_SITE_TLD}`);
}

/** The hostname DDEV always serves a site at (`<slug>.ddev.site`). */
export function defaultLocalHostname(slug: string): string {
  return `${projectName(slug)}.${DDEV_SITE_TLD}`;
}

export interface LocalHostnameConfig {
  /** `additional_hostnames:` (DDEV appends `.ddev.site`). */
  additionalHostnames: string[];
  /** `additional_fqdns:` (full names, need a hosts-file entry). */
  additionalFqdns: string[];
}

/**
 * DDEV hostname settings for `site.localUrl`: none for the default `<slug>.ddev.site`; an invalid
 * or `.local` hostname (never written by Navette) is ignored rather than written to the config.
 */
export function localHostnameConfig(site: Pick<Site, 'slug' | 'localUrl'>): LocalHostnameConfig {
  const none: LocalHostnameConfig = { additionalHostnames: [], additionalFqdns: [] };
  let host: string;
  try {
    host = new URL(site.localUrl).hostname;
  } catch {
    return none;
  }
  const check = checkLocalHostname(host);
  if (!check.ok || check.hostname === defaultLocalHostname(site.slug)) return none;
  if (isDdevSiteHostname(check.hostname)) {
    return { additionalHostnames: [check.hostname.slice(0, -(DDEV_SITE_TLD.length + 1))], additionalFqdns: [] };
  }
  return { additionalHostnames: [], additionalFqdns: [check.hostname] };
}
