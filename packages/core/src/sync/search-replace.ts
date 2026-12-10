/*
 * Search-replace pairs between two copies of a site (serialization-safe `wp search-replace`, applied
 * IN ORDER; wpSearchReplacePasses turns them into WP-CLI invocations).
 *
 * For each URL mapping (home, siteurl when it differs, and the source's verified www alias when given
 * as `homeAlias`) we emit:
 *   1. the other scheme(s) of the source host → destination URL (`http://src` → `https://dst`), so
 *      every link ends up on the destination's scheme;
 *   2. JSON-escaped (`https:\/\/src`) and URL-encoded (`https%3A%2F%2Fsrc`) equivalents;
 *   3. protocol-relative `//src` → `//dst` (also covers the same-scheme `https://src` → `https://dst`).
 * plus the absolute filesystem path (ABSPATH) when it differs, plain and JSON-escaped.
 *
 * `homeAlias` (see `SiteLocation`) lets a pull cover content on either `www.<host>` or the bare `<host>`
 * when they are the same site (the source's verified www alias): both forms get every variant above,
 * the home and siteurl paths on the alias host mapped to the same destinations as on `home`. Mappings are sorted longest-source-first, so `www.<host>`
 * is always replaced before the shorter `<host>` (else `<host>` would match inside `www.<host>` first
 * and leave a stray `www.` in front of the destination host — see the "longer host wins" test).
 *
 * URL pairs are host-boundary pairs (`boundary: 'host'`): `//acme.com` rewrites `//acme.com/x`,
 * `//acme.com:8443`, `//acme.com"`, `//acme.com\/` or a value ending in `//acme.com`, never
 * `//acme.community`, `//acme.com.au` or `//acme.com-staging.x` (and never `//sub.acme.com`).
 *
 * When a destination string contains a later source string (e.g. `example.com` → `example.com.local`),
 * running the pairs one after the other would replace twice. In that case the pairs are rewritten into
 * two phases through unique placeholder tokens (`from → token`, then `token → to`).
 */
import { NavetteError } from '../errors.js';

export interface SearchReplacePair {
  from: string;
  to: string;
  /**
   * `'host'`: replace `from` only where it ends at a host/path boundary, i.e. where it is NOT followed by
   * a letter, digit, `-`, `_`, or a `.` + one of those (see HOST_BOUNDARY_LOOKAHEAD). Absent: plain
   * substring replacement. Consecutive boundary pairs are applied as one batch in which a pair never
   * matches text written by an earlier pair of the batch (see wpSearchReplacePasses).
   */
  boundary?: 'host';
}

/** One `wp search-replace <search> <replace>` invocation. */
export interface WpSearchReplacePass {
  /** A literal string, or a PCRE pattern without delimiters when `regex`. */
  search: string;
  /** A literal string, or a preg_replace replacement template when `regex`. */
  replace: string;
  /** Run with `--regex` (WP-CLI's default `chr(1)` delimiter, no flags). */
  regex: boolean;
  /** Short description for logs. */
  label: string;
}

/**
 * Negative lookahead (PCRE and JS syntax) closing a host-boundary match: the next character must not
 * continue a host name or path segment, directly or after a dot.
 */
export const HOST_BOUNDARY_LOOKAHEAD = '(?!\\.?[A-Za-z0-9_-])';

export interface SiteLocation {
  /** `home` URL. */
  home: string;
  /** `siteurl` (WordPress address) when it differs from home. */
  siteUrl?: string;
  /** ABSPATH as seen by PHP, e.g. `/sites/acme` or `/var/www/html`. */
  absPath?: string;
  /**
   * Another host for the same site as `home`: its verified www alias (`www.<host>` vs `<host>`, see
   * `publicUrlRelation` in transports/shared/remote-checks.ts). Content may reference either host
   * interchangeably (e.g. a WordPress `home` on `www.acme.com` with some content still linking the bare
   * `acme.com`, or vice versa): pairs are added mapping this host too, in every variant `home` gets. Only
   * its host is used: `home` (and `siteUrl` when it differs) are mapped again on that host, each with its
   * own path and destination (the alias URL's path may be the WordPress directory, not the home's). Only
   * honoured on `from` (the alias is a source-side ambiguity; the
   * destination is always `home`/`siteUrl`, never guessed). The caller must have already verified the
   * relation itself — sync/engine.ts only sets this from the DB bridge's `www-alias` site check — an
   * unverified guess (always trying `www.<host>` or the bare host) could rewrite content to point at a
   * host that was never confirmed to be this site.
   */
  homeAlias?: string;
}

export interface BuildPairsOptions {
  /** Placeholder nonce (tests); random by default. */
  nonce?: string;
}

interface ParsedUrl {
  scheme: 'http' | 'https';
  /** host[:port][/path], no trailing slash. */
  rest: string;
}

export function parseSiteUrl(url: string): ParsedUrl {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new NavetteError('SYNC_BAD_URL', `Invalid site URL "${url}"`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new NavetteError('SYNC_BAD_URL', `Site URL must be http(s): "${url}"`);
  }
  const pathPart = u.pathname.replace(/\/+$/, '');
  return { scheme: u.protocol === 'https:' ? 'https' : 'http', rest: `${u.host}${pathPart}` };
}

/** `host[:port]` of a ParsedUrl `rest`. */
const hostOf = (rest: string): string => rest.split('/', 1)[0]!;
/** `/path` of a ParsedUrl `rest` ('' at the root). */
const pathOf = (rest: string): string => rest.slice(hostOf(rest).length);

const jsonEscape = (s: string): string => s.replace(/\//g, '\\/');
const urlEncode = (s: string): string => encodeURIComponent(s);

function urlPairs(from: ParsedUrl, to: ParsedUrl): SearchReplacePair[] {
  if (from.scheme === to.scheme && from.rest === to.rest) return [];
  const other = to.scheme === 'https' ? 'http' : 'https';
  const pairs: SearchReplacePair[] = [
    // 1. the source host on the other scheme → destination URL (same scheme is covered by `//` below)
    { from: `${other}://${from.rest}`, to: `${to.scheme}://${to.rest}` },
    { from: `${other}:${jsonEscape(`//${from.rest}`)}`, to: `${to.scheme}:${jsonEscape(`//${to.rest}`)}` },
    { from: `${other}${urlEncode(`://${from.rest}`)}`, to: `${to.scheme}${urlEncode(`://${to.rest}`)}` },
  ];
  if (from.rest !== to.rest) {
    // 2. protocol-relative forms, which also cover same-scheme absolute URLs
    pairs.push({ from: `//${from.rest}`, to: `//${to.rest}` });
    pairs.push({ from: jsonEscape(`//${from.rest}`), to: jsonEscape(`//${to.rest}`) });
    pairs.push({ from: urlEncode(`//${from.rest}`), to: urlEncode(`//${to.rest}`) });
  }
  return pairs.map((p) => ({ ...p, boundary: 'host' as const }));
}

function pathPairs(from: string | undefined, to: string | undefined): SearchReplacePair[] {
  if (!from || !to) return [];
  const f = from.replace(/\/+$/, '');
  const t = to.replace(/\/+$/, '');
  // Never replace "/" or very short paths: far too broad.
  if (f === t || f.length < 4 || !f.startsWith('/')) return [];
  const pairs = [{ from: f, to: t }];
  if (f.includes('/')) pairs.push({ from: jsonEscape(f), to: jsonEscape(t) });
  return pairs;
}

/**
 * Pairs that turn content of `from` (source site) into content for `to` (destination site).
 * Order matters: apply them one after the other, in array order.
 */
export function buildSearchReplacePairs(
  from: SiteLocation,
  to: SiteLocation,
  opts: BuildPairsOptions = {},
): SearchReplacePair[] {
  const mappings: Array<{ from: ParsedUrl; to: ParsedUrl }> = [{ from: parseSiteUrl(from.home), to: parseSiteUrl(to.home) }];
  if (from.siteUrl && to.siteUrl) {
    const fs = parseSiteUrl(from.siteUrl);
    const ts = parseSiteUrl(to.siteUrl);
    const home = mappings[0]!;
    if (fs.rest !== home.from.rest || ts.rest !== home.to.rest || fs.scheme !== home.from.scheme || ts.scheme !== home.to.scheme) {
      mappings.push({ from: fs, to: ts });
    }
  }
  if (from.homeAlias) {
    // Only the alias HOST is taken: each existing mapping (home, and siteurl when it differs) gets the same
    // mapping on the alias host, with its own path. The alias URL's path is not the home's when WordPress
    // lives in its own directory (public URL https://example.com/wp, home https://www.example.com).
    const aliasHost = hostOf(parseSiteUrl(from.homeAlias).rest);
    for (const m of [...mappings]) {
      const rest = aliasHost + pathOf(m.from.rest);
      // Same source as an existing mapping already (nothing to add).
      if (!mappings.some((x) => x.from.rest === rest)) mappings.push({ from: { scheme: m.from.scheme, rest }, to: m.to });
    }
  }
  // Most specific (longest) source first: `//src/wp` must win over `//src`, and `//www.src` over `//src`
  // (host-boundary matching would otherwise let the shorter host's pass fire first and leave `www.` on
  // the destination — see wpSearchReplacePasses, which runs a mapping's pairs in this array order).
  mappings.sort((a, b) => b.from.rest.length - a.from.rest.length);

  const raw: SearchReplacePair[] = [];
  for (const m of mappings) raw.push(...urlPairs(m.from, m.to));
  raw.push(...pathPairs(from.absPath, to.absPath));

  const seen = new Set<string>();
  const pairs = raw.filter((p) => p.from !== p.to && !seen.has(p.from) && (seen.add(p.from), true));
  return needsTwoPhase(pairs) ? twoPhase(pairs, opts.nonce ?? randomNonce()) : pairs;
}

/** True when applying the pairs in order could replace already-replaced text. */
export function needsTwoPhase(pairs: readonly SearchReplacePair[]): boolean {
  for (let i = 0; i < pairs.length; i++) {
    for (let j = i + 1; j < pairs.length; j++) {
      if (pairs[i]!.to.includes(pairs[j]!.from)) return true;
    }
  }
  return false;
}

export const PLACEHOLDER_PREFIX = '__NAVETTE_SR_';

function twoPhase(pairs: SearchReplacePair[], nonce: string): SearchReplacePair[] {
  const tokens = pairs.map((_, i) => `${PLACEHOLDER_PREFIX}${nonce}_${i}__`);
  // Phase 1 keeps each pair's boundary; phase 2 swaps the unique tokens back, plain.
  return [...pairs.map((p, i) => ({ ...p, to: tokens[i]! })), ...pairs.map((p, i) => ({ from: tokens[i]!, to: p.to }))];
}

function randomNonce(): string {
  return Math.random().toString(36).slice(2, 8);
}

/** Literal text inside a PCRE / JS pattern (same escapes in both; `/` needs none with WP-CLI's chr(1) delimiter). */
const escapeRegex = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

const pairLabel = (p: SearchReplacePair): string => `"${p.from}" -> "${p.to}"`;

/**
 * The `wp search-replace` invocations that apply `pairs` in order.
 *
 * A plain pair is one literal pass. A run of consecutive `boundary: 'host'` pairs becomes:
 *   1. ONE regex pass that appends `marker` to every boundary-safe occurrence of any `from` of the run
 *      (`(?:from1|from2|…)` in pair order, then HOST_BOUNDARY_LOOKAHEAD; replacement `${0}marker`);
 *   2. one literal pass per pair, in order: `from + marker` → `to`;
 *   3. a literal pass deleting any marker left over (none expected).
 * WP-CLI's regex mode skips its SQL `LIKE` prefilter and loads every row of every text column into PHP,
 * so one regex scan plus prefiltered literal passes is far cheaper than a regex pass per pair. Both
 * modes unserialize and reserialize PHP data, so serialized lengths stay valid. Within a run, list the
 * most specific `from` first (longer path before shorter), as buildSearchReplacePairs does.
 */
export function wpSearchReplacePasses(pairs: readonly SearchReplacePair[], opts: { marker?: string } = {}): WpSearchReplacePass[] {
  const marker = opts.marker ?? `${PLACEHOLDER_PREFIX}${randomNonce()}_B__`;
  const passes: WpSearchReplacePass[] = [];
  let run: SearchReplacePair[] = [];
  const flushRun = (): void => {
    if (!run.length) return;
    const branches = [...new Set(run.map((p) => escapeRegex(p.from)))];
    const search = `(?:${branches.join('|')})${HOST_BOUNDARY_LOOKAHEAD}`;
    passes.push({ search, replace: `\${0}${marker}`, regex: true, label: `--regex "${search}" (mark host-boundary matches)` });
    for (const p of run) passes.push({ search: p.from + marker, replace: p.to, regex: false, label: `${pairLabel(p)} (host boundary)` });
    passes.push({ search: marker, replace: '', regex: false, label: 'leftover host-boundary markers' });
    run = [];
  };
  for (const p of pairs) {
    if (p.from === '' || p.from === p.to) continue;
    if (p.boundary === 'host') {
      // chr(1) is WP-CLI's regex delimiter; URLs never contain control characters anyway.
      if ([...p.from].some((c) => c.charCodeAt(0) < 0x20)) {
        throw new NavetteError('SYNC_BAD_PAIR', `Control character in search-replace source ${JSON.stringify(p.from)}`);
      }
      run.push(p);
      continue;
    }
    flushRun();
    passes.push({ search: p.from, replace: p.to, regex: false, label: pairLabel(p) });
  }
  flushRun();
  return passes;
}

/** preg_replace's replacement template (`\n`, `$n`, `${n}`; n is one or two digits) applied to a JS match. */
function phpReplacement(template: string, groups: readonly (string | undefined)[]): string {
  return template.replace(/\\(\d\d?)|\$(\d\d?)|\$\{(\d\d?)\}/g, (_m, a?: string, b?: string, c?: string) => groups[Number(a ?? b ?? c)] ?? '');
}

/** Run passes the way WP-CLI does on one string value (str_replace, or preg_replace without flags). */
function applyWpPasses(text: string, passes: readonly WpSearchReplacePass[]): string {
  return passes.reduce(
    (acc, p) =>
      p.regex
        ? acc.replace(new RegExp(p.search, 'g'), (...m: unknown[]) => {
            const groups = m.slice(0, m.findIndex((x) => typeof x === 'number')) as (string | undefined)[];
            return phpReplacement(p.replace, groups);
          })
        : acc.split(p.search).join(p.replace),
    text,
  );
}

/** Simulate `wp search-replace` of `pairs` on a plain string (tests, previews). */
export function applyPairs(text: string, pairs: readonly SearchReplacePair[]): string {
  let marker = `${PLACEHOLDER_PREFIX}${randomNonce()}_B__`;
  while (text.includes(marker)) marker = `${PLACEHOLDER_PREFIX}${randomNonce()}_B__`;
  return applyWpPasses(text, wpSearchReplacePasses(pairs, { marker }));
}
