import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHANGELOG_SKELETON,
  REPO_URL,
  entriesFromSubjects,
  extractSection,
  insertRelease,
  isoDate,
  releaseNotes,
} from '../src/changelog.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('entriesFromSubjects', () => {
  it('turns ticket subjects into "- <title> (T<n>)", oldest first, and classifies fixes', () => {
    // git log order: newest first
    const entries = entriesFromSubjects([
      'Release v0.1.0',
      'Tweak docs wording',
      'T4: Fixes the sync banner',
      'T3: Fixture cleanup',
      'T2: Fix bar',
      'fixed: typo in README',
      'T1: Add foo',
      '',
    ]);
    expect(entries).toEqual([
      { bullet: '- Add foo (T1)', kind: 'Changed', ticket: 'T1' },
      { bullet: '- fixed: typo in README', kind: 'Fixed' },
      { bullet: '- Fix bar (T2)', kind: 'Fixed', ticket: 'T2' },
      { bullet: '- Fixture cleanup (T3)', kind: 'Changed', ticket: 'T3' },
      { bullet: '- Fixes the sync banner (T4)', kind: 'Fixed', ticket: 'T4' },
      { bullet: '- Tweak docs wording', kind: 'Changed' },
    ]);
  });

  it('skips release commits and exact duplicates', () => {
    expect(entriesFromSubjects(['Release v1.0.0', 'Release v0.9.0-rc.1', 'T1: Add foo', 'T1: Add foo'])).toHaveLength(1);
  });
});

describe('insertRelease', () => {
  const entries = entriesFromSubjects(['Tweak docs wording', 'T3: Add baz', 'T2: Fix bar']);

  it('creates the changelog for the first release, with a releases/tag link', () => {
    const out = insertRelease(null, { version: '0.1.0', date: '2026-12-08', previous: null, entries });
    expect(out).toBe(
      `${CHANGELOG_SKELETON}
## [0.1.0] - 2026-12-08

### Changed

- Add baz (T3)
- Tweak docs wording

### Fixed

- Fix bar (T2)

[unreleased]: ${REPO_URL}/compare/v0.1.0...HEAD
[0.1.0]: ${REPO_URL}/releases/tag/v0.1.0
`,
    );
  });

  it('inserts below Unreleased with a compare link, keeping older sections and links', () => {
    const first = insertRelease(null, { version: '0.1.0', date: '2026-12-01', previous: null, entries: entriesFromSubjects(['T1: Add foo']) });
    const out = insertRelease(first, { version: '0.2.0', date: '2026-12-08', previous: '0.1.0', entries });
    const lines = out.split('\n');
    const at = (s: string) => lines.indexOf(s);
    expect(at('## [Unreleased]')).toBeLessThan(at('## [0.2.0] - 2026-12-08'));
    expect(at('## [0.2.0] - 2026-12-08')).toBeLessThan(at('## [0.1.0] - 2026-12-01'));
    expect(out.endsWith(
      `[unreleased]: ${REPO_URL}/compare/v0.2.0...HEAD\n[0.2.0]: ${REPO_URL}/compare/v0.1.0...v0.2.0\n[0.1.0]: ${REPO_URL}/releases/tag/v0.1.0\n`,
    )).toBe(true);
    expect(out.match(/^\[unreleased\]:/gm)).toHaveLength(1);
    expect(extractSection(out, '0.1.0')).toBe('### Changed\n\n- Add foo (T1)');
  });

  it('moves Unreleased items into the release, de-duplicated by (T<n>), and leaves Unreleased empty', () => {
    const before = `${CHANGELOG_SKELETON}
### Added

- New sites list, written by hand (T3)
- A hand-written note
  that spans two lines

### Fixed

- Fix bar for real (T2)
`;
    const out = insertRelease(before, { version: '0.2.0', date: '2026-12-08', previous: '0.1.0', entries });
    expect(out).toContain('## [Unreleased]\n\n## [0.2.0] - 2026-12-08\n');
    expect(extractSection(out, '0.2.0')).toBe(
      [
        '### Added',
        '',
        '- New sites list, written by hand (T3)',
        '- A hand-written note',
        '  that spans two lines',
        '',
        '### Changed',
        '',
        '- Tweak docs wording',
        '',
        '### Fixed',
        '',
        '- Fix bar for real (T2)',
      ].join('\n'),
    );
    expect(out).not.toContain('- Add baz (T3)');
    expect(out).not.toContain('- Fix bar (T2)');
  });

  it('adds an Unreleased heading when the file has none', () => {
    const out = insertRelease('# Changelog\n\nSome intro.\n', { version: '1.0.0', date: '2026-12-08', previous: null, entries });
    expect(out.startsWith('# Changelog\n\nSome intro.\n\n## [Unreleased]\n\n## [1.0.0] - 2026-12-08\n')).toBe(true);
  });

  it('refuses a version that already has a section', () => {
    const once = insertRelease(null, { version: '0.1.0', date: '2026-12-08', previous: null, entries });
    expect(() => insertRelease(once, { version: '0.1.0', date: '2026-12-09', previous: null, entries })).toThrow(/already has a section/);
  });
});

describe('extractSection / releaseNotes', () => {
  it('returns the section body only, or null', () => {
    const text = `# Changelog\n\n## [Unreleased]\n\n## [1.0.0-rc.1] - 2026-12-08\n\n### Fixed\n\n- Fix bar (T2)\n\n[unreleased]: x\n[1.0.0-rc.1]: y\n`;
    expect(extractSection(text, '1.0.0-rc.1')).toBe('### Fixed\n\n- Fix bar (T2)');
    expect(extractSection(text, '1.0.0')).toBeNull();
    expect(extractSection(text, 'Unreleased')).toBe('');
  });

  it('appends the checksums as a fenced block', () => {
    const notes = releaseNotes('### Fixed\n\n- Fix bar (T2)', ['abc  Navette-1.0.0-arm64.dmg', 'def  latest-mac.yml']);
    expect(notes).toBe('### Fixed\n\n- Fix bar (T2)\n\n### SHA-256\n\n```\nabc  Navette-1.0.0-arm64.dmg\ndef  latest-mac.yml\n```\n');
  });
});

describe('repo CHANGELOG.md', () => {
  it('is the skeleton until the first release', () => {
    const text = readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    expect(text.startsWith(CHANGELOG_SKELETON.trimEnd())).toBe(true);
  });
});

describe('isoDate', () => {
  it('formats the local date', () => {
    expect(isoDate(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
