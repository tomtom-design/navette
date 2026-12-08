/*
 * WP Engine environment suggestions: which installs of the WP Engine API's list probably belong to a
 * site that has no WP Engine environment yet (typically a Local site imported without Local's WP Engine
 * connection). Pure and offline: callers fetch the installs once (`client.listInstalls()`) and pass them
 * in. Suggestions are never applied automatically: the user picks one (see `wpeEnvironmentFromSuggestion`).
 */
import { WPE_INSTALL_RE } from '../types/common.js';
import type { Environment, Site } from '../types/site.js';
import { newId } from '../util/ids.js';
import type { WpeEnvironmentName, WpeInstall } from './client.js';

export type WpeSuggestConfidence = 'high' | 'medium' | 'low';
export type WpeSuggestMatch = 'name' | 'name-prefix' | 'domain' | 'sibling';

export interface WpeSuggestSite {
  slug: string;
  name: string;
  /** Local's `<name>.local` domain (or the DDEV hostname for sites not imported from Local). */
  localDomain?: string;
  /** Other known hostnames or URLs: DB home URL, Local log URL hints, environment URLs. */
  domains?: string[];
}

export interface WpeEnvironmentSuggestion {
  install: string;
  installId: string;
  environment: WpeEnvironmentName;
  /** The install's primaryDomain. */
  domain?: string;
  confidence: WpeSuggestConfidence;
  match: WpeSuggestMatch;
  reason: string;
}

export interface WpeSiteSuggestion {
  wpeSiteId: string | null;
  siteName?: string;
  confidence: WpeSuggestConfidence;
  /** Plain sentence. */
  reason: string;
  /** At most one install per environment, ordered production, staging, development. */
  environments: WpeEnvironmentSuggestion[];
}

const RANK: Record<WpeSuggestConfidence, number> = { high: 3, medium: 2, low: 1 };
const BY_RANK: Record<number, WpeSuggestConfidence> = { 3: 'high', 2: 'medium', 1: 'low' };
const MATCH_ORDER: Record<WpeSuggestMatch, number> = { name: 0, domain: 1, 'name-prefix': 2, sibling: 3 };
const ENV_ORDER: readonly WpeEnvironmentName[] = ['production', 'staging', 'development'];
/** Install name suffixes naming the environment (`staging` before `stg`: longest first). */
const SUFFIXES: ReadonlyArray<readonly [string, WpeEnvironmentName]> = [
  ['staging', 'staging'],
  ['prod', 'production'],
  ['stg', 'staging'],
  ['dev', 'development'],
];
/** Shortest install name accepted as a truncated slug/name (WP Engine names are capped at 14 chars). */
const MIN_PREFIX = 6;
/** WP Engine's default hostnames: their first label is the install name, not domain evidence. */
const WPE_DEFAULT_HOST_RE = /\.(?:wpengine|wpenginepowered)\.com$/;

interface Evidence {
  match: Exclude<WpeSuggestMatch, 'sibling'>;
  confidence: Exclude<WpeSuggestConfidence, 'low'>;
  reason: string;
}

interface Candidate {
  install: WpeInstall;
  environment: WpeEnvironmentName;
  evidence: Evidence[];
}

interface MatchContext {
  targets: Array<{ label: 'slug' | 'name'; value: string }>;
  domains: Set<string>;
  localDomain: string | undefined;
  localLabel: string | undefined;
}

/**
 * Rank the WP Engine sites whose installs probably belong to `site`, best first; `[]` when nothing
 * matches. One entry per WP Engine site (installs of different WP Engine sites are never mixed).
 */
export function suggestWpeEnvironments(site: WpeSuggestSite, installs: readonly WpeInstall[]): WpeSiteSuggestion[] {
  const ctx = matchContext(site);

  const groups = new Map<string, Candidate[]>();
  for (const install of installs) {
    if (!WPE_INSTALL_RE.test(install.name)) continue; // unusable for SSH anyway
    const environment = install.environment ?? splitSuffix(normalizeName(install.name)).environment;
    if (!environment) continue; // environment unknown: left out
    const key = install.siteId ? `site:${install.siteId}` : `install:${install.id}`;
    const members = groups.get(key) ?? [];
    members.push({ install, environment, evidence: evidenceFor(install, ctx) });
    groups.set(key, members);
  }

  const ranked: Array<{ suggestion: WpeSiteSuggestion; top: number; strength: number }> = [];
  for (const members of groups.values()) {
    const anchors = members.filter((m) => m.evidence.length > 0);
    if (anchors.length === 0) continue;
    const top = Math.max(...anchors.map(bestRank));
    const strength = anchors.reduce((sum, a) => sum + a.evidence.reduce((s, e) => s + RANK[e.confidence], 0), 0);
    const anchor = [...anchors].sort(
      (a, b) =>
        bestRank(b) - bestRank(a) ||
        MATCH_ORDER[bestEvidence(a).match] - MATCH_ORDER[bestEvidence(b).match] ||
        a.install.name.localeCompare(b.install.name),
    )[0]!;
    const groupConfidence = BY_RANK[top]!;

    const entries = members.map((m) => toEntry(m, anchor, top));
    const environments: WpeEnvironmentSuggestion[] = [];
    for (const env of ENV_ORDER) {
      const same = entries
        .filter((e) => e.environment === env)
        .sort(
          (a, b) =>
            RANK[b.confidence] - RANK[a.confidence] ||
            MATCH_ORDER[a.match] - MATCH_ORDER[b.match] ||
            a.install.localeCompare(b.install),
        );
      const kept = same[0];
      if (!kept) continue;
      if (same.length > 1) {
        kept.confidence = 'low';
        kept.reason += `; this WP Engine site has other ${env} installs (${same
          .slice(1)
          .map((e) => e.install)
          .join(', ')}): check before adding`;
      }
      environments.push(kept);
    }

    const siteName = members.map((m) => m.install.siteName).find((n) => n);
    const suggestion: WpeSiteSuggestion = {
      wpeSiteId: anchor.install.siteId,
      ...(siteName ? { siteName } : {}),
      confidence: groupConfidence,
      reason: `${bestEvidence(anchor).reason} (install ${anchor.install.name})`,
      environments,
    };
    ranked.push({ suggestion, top, strength });
  }

  ranked.sort(
    (a, b) =>
      b.top - a.top ||
      b.strength - a.strength ||
      b.suggestion.environments.length - a.suggestion.environments.length ||
      groupLabel(a.suggestion).localeCompare(groupLabel(b.suggestion)),
  );

  const [first, second] = ranked;
  if (first && second && first.top === second.top && first.strength === second.strength) {
    // Ambiguous: several WP Engine sites match equally well, so nothing is preselected.
    for (const { suggestion } of ranked) {
      suggestion.confidence = 'low';
      suggestion.reason += '; another WP Engine site matches just as well';
      for (const e of suggestion.environments) e.confidence = 'low';
    }
  }
  return ranked.map((r) => r.suggestion);
}

/** Suggestion input from a registry site: slug, name, Local domain and the URLs/hostnames its environments know. */
export function wpeSuggestSiteFromSite(site: Site): WpeSuggestSite {
  const localDomain = site.importedFrom?.localDomain ?? hostOf(site.localUrl);
  const domains = new Set<string>();
  for (const env of site.environments) {
    if (env.url) domains.add(env.url);
    if (env.host.type === 'sftp' || env.host.type === 'ftp') {
      domains.add(env.host.publicUrl);
      domains.add(env.host.host);
    } else if (env.host.type === 'ssh') {
      domains.add(env.host.host);
    }
  }
  return {
    slug: site.slug,
    name: site.name,
    ...(localDomain ? { localDomain } : {}),
    ...(domains.size > 0 ? { domains: [...domains] } : {}),
  };
}

/**
 * The `wpengine` environment a chosen suggestion stands for (same defaults as Local import and
 * new-site: fresh id, named after the WP Engine environment, protected when production).
 */
export function wpeEnvironmentFromSuggestion(s: WpeEnvironmentSuggestion, wpeSiteId: string | null): Environment {
  return {
    id: newId('env'),
    name: s.environment,
    host: { type: 'wpengine', install: s.install, ...(wpeSiteId ? { wpeSiteId } : {}) },
    protected: s.environment === 'production',
  };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function matchContext(site: WpeSuggestSite): MatchContext {
  const targets: MatchContext['targets'] = [];
  for (const [label, raw] of [
    ['slug', site.slug],
    ['name', site.name],
  ] as const) {
    const value = normalizeName(raw);
    if (value && !targets.some((t) => t.value === value)) targets.push({ label, value });
  }
  const domains = new Set<string>();
  for (const d of site.domains ?? []) {
    const host = hostOf(d);
    if (host) domains.add(host);
  }
  const localDomain = site.localDomain ? hostOf(site.localDomain) : undefined;
  const localLabel = localDomain ? normalizeName(localDomain.split('.')[0]!) || undefined : undefined;
  return { targets, domains, localDomain, localLabel };
}

function evidenceFor(install: WpeInstall, ctx: MatchContext): Evidence[] {
  const out: Evidence[] = [];
  const name = normalizeName(install.name);
  const { base, suffix } = splitSuffix(name);

  const exact = ctx.targets.find((t) => t.value === name || (suffix !== undefined && t.value === base));
  if (exact) {
    out.push({
      match: 'name',
      confidence: 'high',
      reason:
        exact.value === name
          ? `Install name matches the site ${exact.label}`
          : `Install name matches the site ${exact.label} with the "${suffix}" suffix`,
    });
  } else {
    const prefixes = [...new Set([base, name])].filter((p) => p.length >= MIN_PREFIX);
    const prefix = ctx.targets.find((t) => prefixes.some((p) => t.value.length > p.length && t.value.startsWith(p)));
    if (prefix) {
      out.push({
        match: 'name-prefix',
        confidence: 'medium',
        reason: `Install name is the start of the site ${prefix.label}, as WP Engine cuts install names at 14 characters`,
      });
    }
  }

  const primary = install.primaryDomain ? hostOf(install.primaryDomain) : undefined;
  if (primary) {
    if (ctx.domains.has(primary)) {
      out.push({ match: 'domain', confidence: 'high', reason: `Primary domain ${primary} matches the site's domain` });
    } else if (
      ctx.localLabel &&
      !WPE_DEFAULT_HOST_RE.test(primary) &&
      normalizeName(primary.split('.')[0]!) === ctx.localLabel
    ) {
      out.push({
        match: 'domain',
        confidence: 'medium',
        reason: `Primary domain ${primary} has the same name as the local domain ${ctx.localDomain}`,
      });
    }
  }
  return out;
}

function toEntry(m: Candidate, anchor: Candidate, top: number): WpeEnvironmentSuggestion {
  const base = {
    install: m.install.name,
    installId: m.install.id,
    environment: m.environment,
    ...(m.install.primaryDomain ? { domain: m.install.primaryDomain } : {}),
  };
  const own = m.evidence.length > 0 ? bestEvidence(m) : undefined;
  const ownReason = m.evidence.map((e, i) => (i === 0 ? e.reason : lowerFirst(e.reason))).join('; ');
  if (own && RANK[own.confidence] >= top) return { ...base, confidence: own.confidence, match: own.match, reason: ownReason };
  // Not matched on its own (or more weakly than the anchor): it belongs to the anchor's WP Engine site.
  return {
    ...base,
    confidence: BY_RANK[top]!,
    match: 'sibling',
    reason: `Same WP Engine site as ${anchor.install.name}` + (ownReason ? `; ${lowerFirst(ownReason)}` : ''),
  };
}

function bestEvidence(c: Candidate): Evidence {
  return [...c.evidence].sort((a, b) => RANK[b.confidence] - RANK[a.confidence] || MATCH_ORDER[a.match] - MATCH_ORDER[b.match])[0]!;
}

function bestRank(c: Candidate): number {
  return Math.max(...c.evidence.map((e) => RANK[e.confidence]));
}

function groupLabel(s: WpeSiteSuggestion): string {
  return s.siteName ?? s.environments[0]?.install ?? '';
}

/** Lowercase, letters and digits only (accents folded): "Harbor Bakery!" → "harborbakery". */
function normalizeName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** "acmestg" → base "acme", suffix "stg", staging. Names without a known suffix are returned whole. */
function splitSuffix(name: string): { base: string; suffix?: string; environment?: WpeEnvironmentName } {
  for (const [suffix, environment] of SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      return { base: name.slice(0, -suffix.length), suffix, environment };
    }
  }
  return { base: name };
}

/** Hostname of a URL or bare hostname, lowercase, without `www.`, port or trailing dot. */
function hostOf(value: string): string | undefined {
  let s = value.trim().toLowerCase();
  if (!s) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname;
    } catch {
      return undefined;
    }
  } else {
    s = s.replace(/^\/\//, '').split(/[/?#]/)[0]!.replace(/:\d+$/, '');
  }
  s = s.replace(/\.$/, '').replace(/^www\./, '');
  return s || undefined;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
