/**
 * CHANGELOG.md in Keep a Changelog 1.1.0 form: entries from commit subjects, the release section
 * inserted under `## [Unreleased]` (hand-written notes used verbatim, or generated from commits
 * when Unreleased is empty), compare links at the bottom, section extraction for notes.
 */

export const REPO_URL = 'https://github.com/tomtom-design/navette';

export const CHANGELOG_SKELETON = `# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
`;

export type Kind = 'Changed' | 'Fixed';

export interface Entry {
  /** The bullet line, `- ...`. */
  bullet: string;
  kind: Kind;
  /** `T<n>` when the subject was a ticket commit. */
  ticket?: string;
}

/** Commit subjects (git log order) to changelog entries, oldest first. */
export function entriesFromSubjects(subjects: string[]): Entry[] {
  const entries: Entry[] = [];
  for (const raw of [...subjects].reverse()) {
    const subject = raw.trim();
    if (subject === '' || subject.startsWith('Release v')) continue;
    const m = /^(T\d+):\s*(.+)$/.exec(subject);
    const title = m ? m[2]!.trim() : subject;
    const kind: Kind = /^fix(es|ed)?\b/i.test(title) ? 'Fixed' : 'Changed';
    const entry: Entry = m ? { bullet: `- ${title} (${m[1]})`, kind, ticket: m[1] } : { bullet: `- ${subject}`, kind };
    if (entries.some((e) => e.bullet === entry.bullet)) continue;
    entries.push(entry);
  }
  return entries;
}

const GROUP_ORDER = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security'];
const LINK_DEF_RE = /^\[([^\]]+)\]:\s*\S/;

interface Group {
  /** null: items written directly under the heading, before any `###`. */
  name: string | null;
  /** Each item is one or more lines (a bullet and its continuation lines). */
  items: string[][];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function headingRe(label: string): RegExp {
  return new RegExp(`^##\\s+\\[${escapeRe(label)}\\]`, 'i');
}

/** Split the trailing block of link reference definitions (and blank lines) off the body. */
function splitLinkDefs(lines: string[]): { body: string[]; defs: string[] } {
  let i = lines.length;
  while (i > 0 && (lines[i - 1]!.trim() === '' || LINK_DEF_RE.test(lines[i - 1]!))) i--;
  return { body: lines.slice(0, i), defs: lines.slice(i).filter((l) => LINK_DEF_RE.test(l)) };
}

function renderGroups(groups: Group[]): string[] {
  const named = groups.filter((g) => g.name !== null && g.items.length > 0);
  named.sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a.name!);
    const ib = GROUP_ORDER.indexOf(b.name!);
    return (ia < 0 ? GROUP_ORDER.length : ia) - (ib < 0 ? GROUP_ORDER.length : ib);
  });
  const out: string[] = [];
  const loose = groups.find((g) => g.name === null);
  if (loose && loose.items.length > 0) out.push(...loose.items.flat(), '');
  for (const g of named) out.push(`### ${g.name}`, '', ...g.items.flat(), '');
  return out;
}

export interface InsertOptions {
  version: string;
  /** YYYY-MM-DD */
  date: string;
  /** Previous release version without "v", or null for the first release. */
  previous: string | null;
  entries: Entry[];
}

/**
 * True when the `## [Unreleased]` section — up to the next `## ` heading, or up to the trailing
 * link-reference block when there is no next heading — has at least one non-blank line.
 */
export function hasUnreleasedNotes(changelog: string | null): boolean {
  if (changelog === null) return false;
  const { body } = splitLinkDefs(changelog.replace(/\r\n/g, '\n').split('\n'));
  const u = body.findIndex((l) => headingRe('Unreleased').test(l));
  if (u < 0) return false;
  let next = body.findIndex((l, i) => i > u && /^##\s/.test(l));
  if (next < 0) next = body.length;
  return body.slice(u + 1, next).some((l) => l.trim() !== '');
}

/**
 * Insert `## [<v>] - <date>` right below `## [Unreleased]`.
 *
 * When Unreleased has hand-written notes, they move into the new section byte-for-byte (only the
 * leading and trailing blank lines are trimmed; `opts.entries` is ignored). When Unreleased is
 * empty, the new section is generated from `opts.entries` instead, grouped under `### Changed` /
 * `### Fixed`. Either way, Unreleased is left empty and the compare links at the bottom are
 * updated.
 */
export function insertRelease(changelog: string | null, opts: InsertOptions): string {
  const text = changelog === null || changelog.trim() === '' ? CHANGELOG_SKELETON : changelog;
  const { body, defs } = splitLinkDefs(text.replace(/\r\n/g, '\n').split('\n'));
  if (body.some((l) => headingRe(opts.version).test(l))) {
    throw new Error(`CHANGELOG.md already has a section for ${opts.version}`);
  }

  let u = body.findIndex((l) => headingRe('Unreleased').test(l));
  if (u < 0) {
    // No Unreleased heading: add one before the first release section (or at the end).
    const firstSection = body.findIndex((l) => /^##\s/.test(l));
    let at = firstSection < 0 ? body.length : firstSection;
    if (at > 0 && body[at - 1]!.trim() !== '') body.splice(at++, 0, '');
    body.splice(at, 0, '## [Unreleased]', '');
    u = at;
  }
  let next = body.findIndex((l, i) => i > u && /^##\s/.test(l));
  if (next < 0) next = body.length;

  const unreleasedLines = body.slice(u + 1, next);
  let sectionBody: string[];
  if (unreleasedLines.some((l) => l.trim() !== '')) {
    // Hand-written notes: move them in byte-for-byte, trimming only the outer blank lines.
    let start = 0;
    let end = unreleasedLines.length;
    while (start < end && unreleasedLines[start]!.trim() === '') start++;
    while (end > start && unreleasedLines[end - 1]!.trim() === '') end--;
    sectionBody = [...unreleasedLines.slice(start, end), '']; // blank line before the next section
  } else {
    // Nothing hand-written: generate the section from the commit entries.
    const groups: Group[] = [];
    for (const e of opts.entries) {
      let g = groups.find((x) => x.name === e.kind);
      if (!g) {
        g = { name: e.kind, items: [] };
        groups.push(g);
      }
      g.items.push([e.bullet]);
    }
    sectionBody = renderGroups(groups);
  }

  const section = [`## [${opts.version}] - ${opts.date}`, '', ...sectionBody];
  const head = body.slice(0, u);
  const rest = body.slice(next);
  const lines = [...head, body[u]!, '', ...section, ...rest];
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();

  const label = (l: string) => LINK_DEF_RE.exec(l)![1]!.toLowerCase();
  const keptDefs = defs.filter((l) => label(l) !== 'unreleased' && label(l) !== opts.version.toLowerCase());
  const newDefs = [
    `[unreleased]: ${REPO_URL}/compare/v${opts.version}...HEAD`,
    opts.previous === null
      ? `[${opts.version}]: ${REPO_URL}/releases/tag/v${opts.version}`
      : `[${opts.version}]: ${REPO_URL}/compare/v${opts.previous}...v${opts.version}`,
    ...keptDefs,
  ];
  return [...lines, '', ...newDefs].join('\n') + '\n';
}

/** Body of the `## [<v>]` section (heading excluded, trimmed), or null if there is none. */
export function extractSection(changelog: string, version: string): string | null {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => headingRe(version).test(l));
  if (start < 0) return null;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line) || LINK_DEF_RE.test(line)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** Release notes: the changelog section plus the SHA-256 lines in a fenced block. */
export function releaseNotes(section: string, checksumLines: string[]): string {
  const parts: string[] = [];
  if (section.trim() !== '') parts.push(section.trim());
  if (checksumLines.length > 0) parts.push(['### SHA-256', '', '```', ...checksumLines, '```'].join('\n'));
  return parts.join('\n\n') + '\n';
}

/** Local calendar date, YYYY-MM-DD. */
export function isoDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
