/*
 * Release notes (T88): the CHANGELOG.md bundled at build time (Keep a Changelog) and electron-updater's
 * `releaseNotes` (a GitHub release body: markdown, or the HTML of GitHub's releases feed), both parsed into
 * versions, sections and bullets of plain text. Rendering keeps a tiny inline subset (`code`, **bold**,
 * link text without its URL): nothing is ever rendered as HTML. Version order, the What's New range and
 * the launch decision live here too.
 *
 * Pure and dependency-free (erasable TypeScript): shared by main (update notes, launch decision), the
 * renderer (sheets), the unit tests and the e2e suite.
 */

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export type ReleaseBlock =
  | { kind: 'paragraph'; text: string }
  /** `#### Local sites on DDEV`: a group inside a section. */
  | { kind: 'subheading'; text: string }
  | { kind: 'bullets'; items: string[] };

export interface ReleaseSection {
  /** `### Added`, `### Fixed`…; absent for the text before the first one (a version's introduction). */
  title?: string;
  blocks: ReleaseBlock[];
}

export interface ReleaseVersion {
  /** `0.1.5` (never with a `v`). */
  version: string;
  /** `YYYY-MM-DD`, when the heading (or the update) gives one. */
  date?: string;
  sections: ReleaseSection[];
}

/** Bounds of what is parsed from the updater (a release body is a few KB): longer input is cut. */
export const RELEASE_NOTES_MAX_CHARS = 100_000;
export const RELEASE_NOTES_MAX_VERSIONS = 30;
/** One paragraph or bullet, at most (longer ones end with …). */
const MAX_TEXT = 2_000;

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

const VERSION_RE = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** `1.2.3`, `v1.2.3`, `1.2.3-beta.1` (semver; build metadata ignored). */
export function isVersion(v: string): boolean {
  return VERSION_RE.test(v);
}

/** `v1.2.3` → `1.2.3`; undefined when it is not a version. */
export function cleanVersion(v: string): string | undefined {
  const t = v.trim();
  if (!VERSION_RE.test(t)) return undefined;
  return (t.startsWith('v') ? t.slice(1) : t).replace(/\+.*$/, '');
}

function prereleaseCompare(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return Math.sign(d);
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Semver order: negative when a < b, 0 when equal, positive when a > b; NaN when either is not a version. */
export function compareVersions(a: string, b: string): number {
  const ma = VERSION_RE.exec(a.trim());
  const mb = VERSION_RE.exec(b.trim());
  if (!ma || !mb) return Number.NaN;
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d !== 0) return Math.sign(d);
  }
  return prereleaseCompare(ma[4], mb[4]);
}

/** Newest first (invalid versions dropped). */
export function newestFirst(versions: readonly ReleaseVersion[]): ReleaseVersion[] {
  return versions.filter((v) => isVersion(v.version)).sort((a, b) => compareVersions(b.version, a.version));
}

/** The versions after `after` up to `upTo` included (after < v ≤ upTo), newest first. */
export function versionsInRange(versions: readonly ReleaseVersion[], after: string, upTo: string): ReleaseVersion[] {
  return newestFirst(versions).filter((v) => compareVersions(v.version, after) > 0 && compareVersions(v.version, upTo) <= 0);
}

// ---------------------------------------------------------------------------
// What's New at launch
// ---------------------------------------------------------------------------

/**
 * What the first launch of a version offers (main decides once per launch: AppInfo.whatsNew).
 * - `updated`: "What's New in Navette <current>", every version after `from` up to the current one;
 *   without `from` (data from a version that did not record it yet), the current version's notes only.
 * - `welcome`: a fresh install: one short welcome line, never the full sheet.
 */
export type WhatsNewOffer = { kind: 'updated'; from?: string } | { kind: 'welcome' };

export interface WhatsNewLaunchInput {
  /** The running version. */
  current: string;
  /** Settings' lastSeenVersion (null: never recorded). */
  lastSeen: string | null;
  /** The data dir shows an earlier launch (settings, registry, window state or job logs): not a fresh install. */
  priorUse: boolean;
}

/**
 * The launch decision: what to offer, and the version to record right away (a fresh install records
 * the current one at once; an update records it when What's New is dismissed). Same version or a
 * downgrade: nothing, and the newer version seen stays recorded.
 */
export function whatsNewAtLaunch(input: WhatsNewLaunchInput): { offer?: WhatsNewOffer; store?: string } {
  const current = cleanVersion(input.current);
  if (!current) return {};
  if (input.lastSeen === null || !isVersion(input.lastSeen)) {
    return input.priorUse ? { offer: { kind: 'updated' } } : { offer: { kind: 'welcome' }, store: current };
  }
  return compareVersions(current, input.lastSeen) > 0 ? { offer: { kind: 'updated', from: cleanVersion(input.lastSeen)! } } : {};
}

/** The version recorded once What's New is dismissed: the current one, unless a newer one was seen (downgrade). */
export function lastSeenAfterDismiss(current: string, lastSeen: string | null): string {
  return lastSeen !== null && compareVersions(lastSeen, current) > 0 ? lastSeen : current;
}

/** The versions What's New lists for an `updated` offer (newest first). */
export function whatsNewVersions(versions: readonly ReleaseVersion[], current: string, from?: string): ReleaseVersion[] {
  if (from === undefined) return newestFirst(versions).filter((v) => compareVersions(v.version, current) === 0);
  return versionsInRange(versions, from, current);
}

// ---------------------------------------------------------------------------
// Markdown subset → sections
// ---------------------------------------------------------------------------

const FENCE_RE = /^\s{0,3}(```|~~~)/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET_RE = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+(.*)$/;
const RULE_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const LINK_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*\S/;
const COMMENT_RE = /^\s*<!--.*-->\s*$/;

function clip(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
}

/**
 * Lines of a version's body (or a whole release body) → sections. `###` and higher-level headings start a
 * section, `####` and deeper are subheadings; `- ` / `* ` / `1.` bullets with their continuation lines;
 * other text joins into paragraphs. Fenced code (a release's checksums), rules, link definitions and HTML
 * comments are left out; empty sections are dropped.
 */
export function parseSections(lines: readonly string[]): ReleaseSection[] {
  const sections: ReleaseSection[] = [{ blocks: [] }];
  let paragraph: string[] = [];
  let items: string[] | undefined;
  /** The last bullet still takes continuation lines (no blank line since). */
  let itemOpen = false;
  let afterBlank = false;
  let inFence = false;
  const section = () => sections[sections.length - 1]!;
  const flushParagraph = () => {
    const text = clip(paragraph.join(' '));
    if (text) section().blocks.push({ kind: 'paragraph', text });
    paragraph = [];
  };
  const flushList = () => {
    const kept = (items ?? []).map(clip).filter(Boolean);
    if (kept.length) section().blocks.push({ kind: 'bullets', items: kept });
    items = undefined;
    itemOpen = false;
  };
  const flush = () => {
    flushParagraph();
    flushList();
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (FENCE_RE.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.trim() === '') {
      flushParagraph();
      itemOpen = false;
      afterBlank = true;
      continue;
    }
    const blank = afterBlank;
    afterBlank = false;
    if (RULE_RE.test(line) || LINK_DEF_RE.test(line) || COMMENT_RE.test(line)) {
      flush();
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      const text = clip(heading[2]!);
      if (heading[1]!.length <= 3) sections.push({ title: text, blocks: [] });
      else if (text) section().blocks.push({ kind: 'subheading', text });
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      flushParagraph();
      items ??= [];
      items.push(bullet[2]!);
      itemOpen = true;
      continue;
    }
    // A bullet's continuation: right below it, or indented below a blank line (a loose list item).
    if (items && (itemOpen || (blank && /^\s{2,}/.test(line)))) {
      items[items.length - 1] = `${items[items.length - 1]!} ${line.trim()}`;
      itemOpen = true;
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flush();
  return sections.filter((s) => s.blocks.length > 0);
}

const VERSION_HEADING_RE = /^##\s+\[?\s*([^\]\s]+?)\s*\]?(?:\s*[-–—]\s*(\d{4}-\d{2}-\d{2}))?\s*$/;

/**
 * CHANGELOG.md (Keep a Changelog: `## [x.y.z] - YYYY-MM-DD`, `### Added`…, `- ` bullets) → its released
 * versions, newest first. `[Unreleased]` and any heading that is not a version are skipped with their
 * text, as are the title, the preamble and the link definitions.
 */
export function parseChangelog(markdown: string): ReleaseVersion[] {
  const out: ReleaseVersion[] = [];
  let current: { version: string; date?: string; lines: string[] } | undefined;
  let skipping = true;
  const close = () => {
    if (current) out.push({ version: current.version, ...(current.date ? { date: current.date } : {}), sections: parseSections(current.lines) });
    current = undefined;
  };
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^##\s/.test(line)) {
      close();
      const m = VERSION_HEADING_RE.exec(line.trim());
      const version = m ? cleanVersion(m[1]!) : undefined;
      skipping = !version;
      if (version) current = { version, ...(m?.[2] ? { date: m[2] } : {}), lines: [] };
      continue;
    }
    if (/^#\s/.test(line)) {
      close();
      skipping = true;
      continue;
    }
    if (!skipping) current?.lines.push(line);
  }
  close();
  return newestFirst(out);
}

// ---------------------------------------------------------------------------
// electron-updater's releaseNotes
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  rarr: '→',
  larr: '←',
  times: '×',
  middot: '·',
  bull: '•',
};

/** HTML character references → text, in one pass (`&amp;lt;` stays `&lt;`). Control characters are dropped. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' || ref[1] === 'X' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      if (code < 0x20 && code !== 0x09 && code !== 0x0a) return '';
      if (code >= 0x7f && code < 0xa0) return '';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

const HTML_RE = /<\/?(?:p|ul|ol|li|h[1-6]|br|div|pre|code|strong|em|b|i|a|span|img|table|blockquote)\b[^>]*>/i;

/** Looks like HTML (GitHub's releases feed renders the body), not markdown. */
export function looksLikeHtml(text: string): boolean {
  return HTML_RE.test(text);
}

/**
 * HTML of a release body → the markdown subset parseSections reads, as plain text: headings, list items,
 * paragraphs and line breaks keep their structure, `<code>` and `<strong>` become `code` and **bold**,
 * links keep their text only, scripts, styles and preformatted blocks are dropped, every other tag is
 * removed and character references are decoded last (decoded `<` and `>` stay text).
 */
export function htmlToMarkdown(html: string): string {
  let s = html.replace(/\r\n?/g, '\n');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|template|iframe|object|svg|math|noscript|textarea|select)\b[\s\S]*?<\/\1\s*>/gi, '');
  s = s.replace(/<(script|style|template|iframe|object|svg|math|noscript|textarea|select)\b[^>]*\/?>/gi, '');
  s = s.replace(/<pre\b[\s\S]*?<\/pre\s*>/gi, '\n\n');
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, text: string) => `\n\n${Number(level) <= 3 ? '###' : '####'} ${text.replace(/\s+/g, ' ')}\n\n`);
  // Loose list items wrap their text in <p>: the bullet keeps it.
  s = s.replace(/<li\b[^>]*>\s*<p\b[^>]*>/gi, '<li>').replace(/<\/p>\s*<\/li\s*>/gi, '</li>');
  s = s.replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/li\s*>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?(?:p|div|ul|ol|blockquote|table|thead|tbody|tr|section|article|details|summary|hr|dl|dd|dt)\b[^>]*>/gi, '\n\n');
  s = s.replace(/<(code|kbd|tt|samp)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _tag: string, text: string) => `\`${text.replace(/<[^>]*>/g, '').replace(/`/g, '')}\``);
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _tag: string, text: string) => `**${text}**`);
  // Every other tag goes; a stray `<` (truncated input) stays text, as do the decoded `&lt;` and `&gt;`.
  s = s.replace(/<[^>]*>/g, '');
  return decodeEntities(s);
}

/** A release body (markdown or HTML) → its sections. */
export function parseReleaseBody(body: string): ReleaseSection[] {
  const text = body.length > RELEASE_NOTES_MAX_CHARS ? body.slice(0, RELEASE_NOTES_MAX_CHARS) : body;
  const markdown = looksLikeHtml(text) ? htmlToMarkdown(text) : text;
  return parseSections(markdown.replace(/\r\n?/g, '\n').split('\n'));
}

function isoDay(date: unknown): string | undefined {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : undefined;
}

/**
 * electron-updater's `releaseNotes` for the downloaded `version`: a string (the release body; GitHub's
 * feed gives its HTML), an array of `{ version, note }` (`fullChangelog`: every release after the running
 * one), or null. Newest first; versions without notes are left out; [] when nothing usable.
 */
export function normalizeReleaseNotes(input: unknown, opts: { version: string; date?: unknown }): ReleaseVersion[] {
  const date = isoDay(opts.date);
  if (typeof input === 'string') {
    const version = cleanVersion(opts.version);
    const sections = parseReleaseBody(input);
    return version && sections.length ? [{ version, ...(date ? { date } : {}), sections }] : [];
  }
  if (!Array.isArray(input)) return [];
  const out: ReleaseVersion[] = [];
  const seen = new Set<string>();
  for (const entry of input.slice(0, RELEASE_NOTES_MAX_VERSIONS * 2)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { version: raw, note } = entry as { version?: unknown; note?: unknown };
    const version = typeof raw === 'string' ? cleanVersion(raw) : undefined;
    if (!version || seen.has(version) || typeof note !== 'string') continue;
    const sections = parseReleaseBody(note);
    if (!sections.length) continue;
    seen.add(version);
    out.push({ version, ...(date && version === cleanVersion(opts.version) ? { date } : {}), sections });
  }
  return newestFirst(out).slice(0, RELEASE_NOTES_MAX_VERSIONS);
}

// ---------------------------------------------------------------------------
// Inline text
// ---------------------------------------------------------------------------

export type InlineToken = { kind: 'text' | 'code' | 'strong'; text: string };

const INLINE_RE = /`([^`\n]+)`|\*\*(?=\S)([^*\n]+?)\*\*|__(?=\S)([^_\n]+?)__|!?\[([^\]\n]+)\]\([^)\s]*(?:\s+"[^"\n]*")?\)|<(https?:\/\/[^>\s]+)>/g;

/**
 * One paragraph or bullet → text runs: `code`, **bold** (or __bold__), and plain text. A link keeps its text
 * (`[text](url)` → text, `<https://…>` → the address as text): nothing here is ever a live link or HTML.
 * Single `*` and `_` stay as typed (`*.ddev.site`).
 */
export function inlineTokens(text: string): InlineToken[] {
  const out: InlineToken[] = [];
  const push = (kind: InlineToken['kind'], value: string) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (kind === 'text' && last?.kind === 'text') last.text += value;
    else out.push({ kind, text: value });
  };
  let at = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    push('text', text.slice(at, m.index));
    if (m[1] !== undefined) push('code', m[1]);
    else if (m[2] !== undefined || m[3] !== undefined) push('strong', (m[2] ?? m[3])!);
    else push('text', (m[4] ?? m[5])!);
    at = m.index + m[0].length;
  }
  push('text', text.slice(at));
  return out;
}

/** A version's date for display (`2026-12-09` → `December 9, 2026`), or undefined. */
export function releaseDateLabel(date: string | undefined): string | undefined {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const t = Date.parse(`${date}T12:00:00Z`);
  if (Number.isNaN(t)) return undefined;
  return new Date(t).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
