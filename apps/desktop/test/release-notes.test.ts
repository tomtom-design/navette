/*
 * Release notes in the app (T88): the bundled CHANGELOG.md parsed (the real file: every released version,
 * Unreleased left out, bullets intact), version order and the What's New range, the launch decision and its
 * settings migration, electron-updater's releaseNotes normalized to plain text (markdown, GitHub's HTML,
 * fullChangelog arrays), the update flow with a fake updater (no network), the Help menu and update menu
 * items, the `releasePage` shell target (fixed repository, a version at most) and the renderer's sheets.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dispatch, ShellTargetSchema } from '../src/main/ipc.js';
import { offersWhatsNew } from '../src/main/launch-mode.js';
import { DEFAULT_SETTINGS, SettingsPatchSchema, SettingsStore } from '../src/main/service/settings.js';
import { RELEASES_URL, releasePageUrl, ShellService } from '../src/main/service/shell.js';
import { UpdateController } from '../src/main/service/updater.js';
import type { UpdaterAdapter, UpdaterEvent } from '../src/main/service/updater.js';
import { hasPriorUse, PRIOR_USE_ENTRIES, WhatsNew } from '../src/main/service/whats-new.js';
import { UPDATE_MENU_IDS, updateMenuItems } from '../src/main/update-menu.js';
import { releaseNotesSheet, updateNotesSheet } from '../src/renderer/src/lib/store.js';
import {
  cleanVersion,
  compareVersions,
  decodeEntities,
  htmlToMarkdown,
  inlineTokens,
  lastSeenAfterDismiss,
  normalizeReleaseNotes,
  parseChangelog,
  parseSections,
  releaseDateLabel,
  RELEASE_NOTES_MAX_VERSIONS,
  versionsInRange,
  whatsNewAtLaunch,
  whatsNewVersions,
} from '../src/shared/release-notes.js';
import type { ReleaseVersion } from '../src/shared/release-notes.js';
import type { MenuCommand } from '../src/shared/types.js';
import type { UpdateStatus } from '../src/shared/updates.js';
import { createTestService, FakeShell } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const CHANGELOG = path.resolve(import.meta.dirname, '..', '..', '..', 'CHANGELOG.md');

const bullets = (v: ReleaseVersion | undefined) => (v?.sections ?? []).flatMap((s) => s.blocks.flatMap((b) => (b.kind === 'bullets' ? b.items : [])));
const titles = (v: ReleaseVersion | undefined) => (v?.sections ?? []).map((s) => s.title);
const rv = (version: string): ReleaseVersion => ({ version, sections: [{ title: 'Fixed', blocks: [{ kind: 'bullets', items: [`fix ${version}`] }] }] });

async function tempDir(prefix = 'navette-t88-'): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

describe('CHANGELOG.md (the real file, as bundled)', () => {
  it('every released version parses, newest first, with its date; [Unreleased] is left out', async () => {
    const text = await readFile(CHANGELOG, 'utf8');
    const versions = parseChangelog(text);
    const headings = [...text.matchAll(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/gm)].map((m) => ({ version: m[1]!, date: m[2]! }));
    expect(headings.length).toBeGreaterThanOrEqual(6);
    expect(versions.map((v) => ({ version: v.version, date: v.date }))).toEqual(headings);
    for (let i = 1; i < versions.length; i++) expect(compareVersions(versions[i - 1]!.version, versions[i]!.version)).toBeGreaterThan(0);
    expect(versions.some((v) => /unreleased/i.test(v.version))).toBe(false);
    // Nothing of the Unreleased section leaks into a version.
    const unreleased = /^## \[Unreleased\]\n([\s\S]*?)^## /m.exec(text)?.[1] ?? '';
    const unreleasedBullets = unreleased.split('\n').filter((l) => l.startsWith('- '));
    const all = versions.flatMap(bullets);
    for (const line of unreleasedBullets) expect(all).not.toContain(line.slice(2).trim());
    expect(versions.every((v) => v.sections.length > 0)).toBe(true);
  });

  it('bullets are intact: one item per `- ` line of its section, text as written (inline markup kept for rendering)', async () => {
    const text = await readFile(CHANGELOG, 'utf8');
    for (const v of parseChangelog(text)) {
      const body = new RegExp(`^## \\[${v.version.replace(/\./g, '\\.')}\\][^\\n]*\\n([\\s\\S]*?)(?=^## |^\\[unreleased\\]:)`, 'm').exec(text)?.[1] ?? '';
      const lines = body.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/\s+/g, ' ').trim());
      expect(bullets(v), v.version).toEqual(lines);
    }
  });

  it('sections and 0.1.0’s introduction, groups, requirements and limitations', async () => {
    const versions = parseChangelog(await readFile(CHANGELOG, 'utf8'));
    const first = versions.find((v) => v.version === '0.1.0');
    expect(titles(first)).toEqual([undefined, 'Added', 'Requirements', 'Known limitations']);
    expect(first?.sections[0]?.blocks.map((b) => b.kind)).toEqual(['paragraph', 'paragraph']);
    const added = first?.sections[1]?.blocks.filter((b) => b.kind === 'subheading').map((b) => (b.kind === 'subheading' ? b.text : ''));
    expect(added).toEqual(['Local sites on DDEV', 'Push and pull', 'Theme deploys with GitHub Actions', 'Hosts and secrets', 'App']);
    expect(titles(versions.find((v) => v.version === '0.1.4'))).toEqual(['Added', 'Fixed']);
    // A blank line between `### Changed` and its bullet (0.1.3).
    expect(bullets(versions.find((v) => v.version === '0.1.3'))).toHaveLength(1);
  });

  it('Keep a Changelog edge cases: continuations, loose items, fences, link definitions, CRLF, non-version headings', () => {
    const md = [
      '# Changelog',
      'Preamble text.',
      '## [Unreleased]',
      '### Added',
      '- not shown',
      '## [v1.2.0-beta.2] – 2026-01-03',
      'Intro line one',
      'continues here.',
      '',
      '### Added',
      '- First item',
      '  wraps onto a second line',
      '* Second item',
      '',
      '  still the second item (loose)',
      '1. Numbered',
      '#### Group',
      '- In a group',
      '',
      '```',
      '- not a bullet: inside a fence',
      '```',
      '---',
      '<!-- a comment -->',
      '## Notes for maintainers',
      '- skipped: not a version',
      '## [1.1.0]',
      '### Fixed',
      '- Old fix',
      '',
      '[1.2.0-beta.2]: https://example.com/compare',
    ].join('\r\n');
    const versions = parseChangelog(md);
    expect(versions.map((v) => [v.version, v.date])).toEqual([
      ['1.2.0-beta.2', '2026-01-03'],
      ['1.1.0', undefined],
    ]);
    expect(versions[0]!.sections).toEqual([
      { blocks: [{ kind: 'paragraph', text: 'Intro line one continues here.' }] },
      {
        title: 'Added',
        blocks: [
          { kind: 'bullets', items: ['First item wraps onto a second line', 'Second item still the second item (loose)', 'Numbered'] },
          { kind: 'subheading', text: 'Group' },
          { kind: 'bullets', items: ['In a group'] },
        ],
      },
    ]);
    expect(bullets(versions[1])).toEqual(['Old fix']);
  });
});

describe('versions and the What’s New range', () => {
  it('semver order, `v` prefixes, prereleases; NaN for anything else', () => {
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1);
    expect(compareVersions('v0.2.0', '0.2.0')).toBe(0);
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBe(-1);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBe(1);
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1);
    expect(compareVersions('1.0', '1.0.0')).toBeNaN();
    expect(compareVersions('Unreleased', '1.0.0')).toBeNaN();
    expect(cleanVersion(' v1.2.3+build.5 ')).toBe('1.2.3');
    expect(cleanVersion('1.2.3; rm -rf')).toBeUndefined();
  });

  it('versions after `from` up to the current one, newest first', () => {
    const all = ['0.1.0', '0.1.1', '0.1.4', '0.1.5', '0.1.6'].map(rv);
    expect(versionsInRange(all, '0.1.1', '0.1.5').map((v) => v.version)).toEqual(['0.1.5', '0.1.4']);
    expect(whatsNewVersions(all, '0.1.5', '0.1.4').map((v) => v.version)).toEqual(['0.1.5']);
    // From an older version than any entry: everything up to the current one.
    expect(whatsNewVersions(all, '0.1.4', '0.0.9').map((v) => v.version)).toEqual(['0.1.4', '0.1.1', '0.1.0']);
    // No `from` (data from before T88): the current version's notes only.
    expect(whatsNewVersions(all, '0.1.5').map((v) => v.version)).toEqual(['0.1.5']);
    // The current version has no entry: nothing (the launch then records it silently).
    expect(whatsNewVersions(all, '0.1.7')).toEqual([]);
    // Same version or a downgrade: empty range.
    expect(whatsNewVersions(all, '0.1.5', '0.1.5')).toEqual([]);
    expect(whatsNewVersions(all, '0.1.4', '0.1.6')).toEqual([]);
  });

  it('launch decision: update, fresh install, data from before T88, same version, downgrade', () => {
    expect(whatsNewAtLaunch({ current: '0.1.6', lastSeen: '0.1.4', priorUse: true })).toEqual({ offer: { kind: 'updated', from: '0.1.4' } });
    expect(whatsNewAtLaunch({ current: '0.1.6', lastSeen: null, priorUse: false })).toEqual({ offer: { kind: 'welcome' }, store: '0.1.6' });
    expect(whatsNewAtLaunch({ current: '0.1.6', lastSeen: null, priorUse: true })).toEqual({ offer: { kind: 'updated' } });
    expect(whatsNewAtLaunch({ current: '0.1.6', lastSeen: '0.1.6', priorUse: true })).toEqual({});
    expect(whatsNewAtLaunch({ current: '0.1.5', lastSeen: '0.1.6', priorUse: true })).toEqual({});
    expect(whatsNewAtLaunch({ current: 'dev', lastSeen: null, priorUse: false })).toEqual({});
    // Dismissing records the running version, never below a newer one seen.
    expect(lastSeenAfterDismiss('0.1.6', '0.1.4')).toBe('0.1.6');
    expect(lastSeenAfterDismiss('0.1.6', null)).toBe('0.1.6');
    expect(lastSeenAfterDismiss('0.1.5', '0.1.6')).toBe('0.1.6');
  });

  it('dates for display', () => {
    expect(releaseDateLabel('2026-12-09')).toBe('December 9, 2026');
    expect(releaseDateLabel('soon')).toBeUndefined();
    expect(releaseDateLabel(undefined)).toBeUndefined();
  });
});

describe('electron-updater releaseNotes → plain text', () => {
  const body = [
    '### Added',
    '- Choose the browser: `navette open` and **Settings**, see [the docs](https://example.com/docs).',
    '',
    '### SHA-256',
    '',
    '```',
    'abc123  Navette-0.2.0-mac-apple-silicon.dmg',
    '```',
  ].join('\n');

  it('a markdown release body (GitHub release = changelog section + checksums): sections and bullets, the fence left out', () => {
    expect(normalizeReleaseNotes(body, { version: 'v0.2.0', date: '2026-12-10T08:00:00.000Z' })).toEqual([
      {
        version: '0.2.0',
        date: '2026-12-10',
        sections: [{ title: 'Added', blocks: [{ kind: 'bullets', items: ['Choose the browser: `navette open` and **Settings**, see [the docs](https://example.com/docs).'] }] }],
      },
    ]);
  });

  it('GitHub’s feed HTML: structure kept, scripts, handlers and preformatted blocks dropped, entities decoded once', () => {
    const html = [
      '<h2>Added</h2>',
      '<ul>',
      '<li>Choose the <code>browser</code> &amp; <strong>more</strong> <a href="javascript:alert(1)" onclick="x()">link</a> &lt;b&gt;not bold&lt;/b&gt; &amp;lt;</li>',
      '<li><p>A loose item</p></li>',
      '<li><img src=x onerror="alert(1)">Image gone</li>',
      '</ul>',
      '<h4>Group</h4>',
      '<p>Para<br>graph</p>',
      '<h3>SHA-256</h3>',
      '<pre><code>abc  Navette.dmg</code></pre>',
      '<script>alert("x")</script><style>body{}</style>',
    ].join('\n');
    const [notes] = normalizeReleaseNotes(html, { version: '0.2.0' });
    expect(notes?.sections).toEqual([
      {
        title: 'Added',
        blocks: [
          { kind: 'bullets', items: ['Choose the `browser` & **more** link <b>not bold</b> &lt;', 'A loose item', 'Image gone'] },
          { kind: 'subheading', text: 'Group' },
          { kind: 'paragraph', text: 'Para graph' },
        ],
      },
    ]);
    // Rendered as text runs: the decoded tags stay characters, never markup.
    expect(inlineTokens(notes!.sections[0]!.blocks[0]!.kind === 'bullets' ? notes!.sections[0]!.blocks[0]!.items[0]! : '')).toEqual([
      { kind: 'text', text: 'Choose the ' },
      { kind: 'code', text: 'browser' },
      { kind: 'text', text: ' & ' },
      { kind: 'strong', text: 'more' },
      { kind: 'text', text: ' link <b>not bold</b> &lt;' },
    ]);
  });

  it('fullChangelog arrays: every release after the running one, newest first; empty and invalid entries left out', () => {
    const notes = normalizeReleaseNotes(
      [
        { version: '0.1.7', note: '### Fixed\n- Seven' },
        { version: 'v0.1.8', note: '<h3>Added</h3><ul><li>Eight</li></ul>' },
        { version: '0.1.9', note: null },
        { version: '0.1.9', note: '' },
        { version: 'latest', note: '- nope' },
        { note: '- no version' },
        'garbage',
      ],
      { version: '0.1.8', date: '2026-12-20T00:00:00Z' },
    );
    expect(notes).toEqual([
      { version: '0.1.8', date: '2026-12-20', sections: [{ title: 'Added', blocks: [{ kind: 'bullets', items: ['Eight'] }] }] },
      { version: '0.1.7', sections: [{ title: 'Fixed', blocks: [{ kind: 'bullets', items: ['Seven'] }] }] },
    ]);
    const many = Array.from({ length: 80 }, (_, i) => ({ version: `1.0.${i}`, note: `- v${i}` }));
    expect(normalizeReleaseNotes(many, { version: '1.0.79' })).toHaveLength(RELEASE_NOTES_MAX_VERSIONS);
  });

  it('nothing usable: null, objects, numbers, an empty body, GitHub’s “No content.” → []', () => {
    for (const input of [null, undefined, 42, { version: '1.0.0' }, '', '   ', '<p></p>']) {
      expect(normalizeReleaseNotes(input, { version: '0.2.0' }), JSON.stringify(input)).toEqual([]);
    }
  });

  it('long input is bounded; entities decode once and never to control characters', () => {
    const huge = `- ${'word '.repeat(60_000)}`;
    const [notes] = normalizeReleaseNotes(huge, { version: '0.2.0' });
    const item = notes?.sections[0]?.blocks[0];
    expect(item?.kind === 'bullets' && item.items[0]!.length).toBeLessThanOrEqual(2_000);
    expect(decodeEntities('&amp;lt; &#60; &#x3C; &#0; &#7; &#x7f; &nbsp;&rsquo;&bogus;')).toBe('&lt; < <     ’&bogus;');
    expect(htmlToMarkdown('<ul><li>a</li></ul><textarea><li>b</li></textarea>')).not.toContain('b');
  });

  it('inline subset: `code`, **bold**, link text only; single * and _ stay as typed', () => {
    expect(inlineTokens('Local *.ddev.site sites and snake_case_names')).toEqual([{ kind: 'text', text: 'Local *.ddev.site sites and snake_case_names' }]);
    expect(inlineTokens('Run `navette wpe suggest <site>`, see [Keep a Changelog](https://keepachangelog.com/) or <https://example.com>.')).toEqual([
      { kind: 'text', text: 'Run ' },
      { kind: 'code', text: 'navette wpe suggest <site>' },
      { kind: 'text', text: ', see Keep a Changelog or https://example.com.' },
    ]);
    expect(inlineTokens('__bold__ and <script>alert(1)</script>')).toEqual([
      { kind: 'strong', text: 'bold' },
      { kind: 'text', text: ' and <script>alert(1)</script>' },
    ]);
  });

  it('parseSections drops empty sections (a release’s checksum heading)', () => {
    expect(parseSections(['### SHA-256', '', '```', 'x', '```'])).toEqual([]);
  });
});

/** Stands in for electron-updater (no network): only what the test emits. */
class FakeUpdater implements UpdaterAdapter {
  private readonly listeners = new Set<(e: UpdaterEvent) => void>();
  checkForUpdates(): Promise<unknown> {
    return Promise.resolve(null);
  }
  quitAndInstall(): void {}
  onEvent(listener: (e: UpdaterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: UpdaterEvent): void {
    for (const l of this.listeners) l(e);
  }
}

describe('update flow (fake updater): the ready state carries the downloaded version’s notes', () => {
  const controller = () => {
    const adapter = new FakeUpdater();
    const lines: string[] = [];
    const c = new UpdateController({ currentVersion: '0.1.6', adapter, runningJobs: () => [], log: (l) => lines.push(l) });
    return { adapter, c, lines };
  };

  it('a GitHub body (string) → notes of that version', () => {
    const { adapter, c } = controller();
    adapter.emit({ type: 'available', version: '0.2.0' });
    adapter.emit({ type: 'downloaded', version: '0.2.0', releaseNotes: '<h3>Fixed</h3><ul><li>Faster <code>pull</code></li></ul>', releaseDate: '2026-12-15T10:00:00Z' });
    expect(c.status().state).toEqual({
      kind: 'ready',
      version: '0.2.0',
      notes: [{ version: '0.2.0', date: '2026-12-15', sections: [{ title: 'Fixed', blocks: [{ kind: 'bullets', items: ['Faster `pull`'] }] }] }],
    });
  });

  it('fullChangelog (array) → every version since the running one; no notes → none (the sheet links to GitHub)', () => {
    const { adapter, c, lines } = controller();
    adapter.emit({ type: 'downloaded', version: '0.1.8', releaseNotes: [{ version: '0.1.7', note: '- seven' }, { version: '0.1.8', note: '- eight' }] });
    const s = c.status().state;
    expect(s.kind === 'ready' && s.notes?.map((n) => n.version)).toEqual(['0.1.8', '0.1.7']);
    adapter.emit({ type: 'downloaded', version: '0.1.9', releaseNotes: null });
    expect(c.status().state).toEqual({ kind: 'ready', version: '0.1.9' });
    expect(lines).toContain('update v0.1.9: no release notes (What’s New links to its GitHub release)');
  });

  it('the app menu: “What’s New in vX.Y.Z…” after Restart to Update once ready (also while a job blocks the restart)', () => {
    const notes = vi.fn();
    const base: UpdateStatus = { currentVersion: '0.1.6', enabled: true, autoCheck: true, state: { kind: 'ready', version: '0.2.0' }, restart: { allowed: false, reason: 'Wait.' } };
    const items = updateMenuItems({ status: base, check: vi.fn(), restart: vi.fn(), notes });
    expect(items.map((i) => i.id)).toEqual([UPDATE_MENU_IDS.check, UPDATE_MENU_IDS.restart, UPDATE_MENU_IDS.notes]);
    expect(items[2]).toMatchObject({ label: 'What’s New in v0.2.0…' });
    expect(items[2]?.enabled).not.toBe(false);
    (items[2]?.click as () => void)();
    expect(notes).toHaveBeenCalledOnce();
    // Not ready, or no handler: no item.
    expect(updateMenuItems({ status: { ...base, state: { kind: 'idle' } }, check: vi.fn(), restart: vi.fn(), notes }).map((i) => i.id)).toEqual([UPDATE_MENU_IDS.check]);
    expect(updateMenuItems({ status: base, check: vi.fn(), restart: vi.fn() }).map((i) => i.id)).not.toContain(UPDATE_MENU_IDS.notes);
  });
});

describe('Help › Release Notes', () => {
  it('a Help menu with Release Notes, which sends release-notes.open', async () => {
    const { buildAppMenu } = await import('../src/main/menu.js');
    const sent: MenuCommand[] = [];
    type Item = { id?: string; label?: string; role?: string; click?: () => void; submenu?: Item[] };
    const template = buildAppMenu((c) => sent.push(c), { isDev: false }) as unknown as Item[];
    const help = template.at(-1);
    expect(help).toMatchObject({ role: 'help', label: 'Help' });
    const item = help?.submenu?.find((i) => i.id === 'release-notes');
    expect(item?.label).toBe('Release Notes');
    item?.click?.();
    expect(sent).toEqual(['release-notes.open']);
  });

  it('the renderer opens it over the window, About or Settings (closing goes back), never over another sheet', () => {
    expect(releaseNotesSheet(undefined)).toEqual({ kind: 'release-notes' });
    expect(releaseNotesSheet({ kind: 'about', back: { kind: 'settings', tab: 'general' } })).toEqual({
      kind: 'release-notes',
      back: { kind: 'about', back: { kind: 'settings', tab: 'general' } },
    });
    expect(releaseNotesSheet({ kind: 'settings', tab: 'hosting' })).toEqual({ kind: 'release-notes', back: { kind: 'settings', tab: 'hosting' } });
    expect(releaseNotesSheet({ kind: 'import' })).toBeUndefined();
    expect(releaseNotesSheet({ kind: 'whats-new', from: '0.1.4' })).toBeUndefined();
    expect(updateNotesSheet(undefined)).toEqual({ kind: 'update-notes' });
    expect(updateNotesSheet({ kind: 'settings', tab: 'general' })).toEqual({ kind: 'update-notes', back: { kind: 'settings', tab: 'general' } });
    expect(updateNotesSheet({ kind: 'sync', siteId: 'site_a', direction: 'push' })).toBeUndefined();
  });
});

describe('releasePage shell target: Navette’s fixed repository, a version at most', () => {
  it('the schema takes no URL, only a plain version', () => {
    for (const ok of [{ kind: 'releasePage' }, { kind: 'releasePage', version: '0.2.0' }, { kind: 'releasePage', version: '1.0.0-beta.2' }]) {
      expect(ShellTargetSchema.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
    }
    for (const bad of [
      { kind: 'releasePage', url: 'https://evil.example/' },
      { kind: 'releasePage', version: 'https://evil.example/' },
      { kind: 'releasePage', version: '0.2.0/../../evil' },
      { kind: 'releasePage', version: 'v0.2.0' },
      { kind: 'releasePage', version: '0.2' },
      { kind: 'releasePage', version: '0.2.0?x=1' },
      { kind: 'releasePage', siteId: 'site_a' },
    ]) {
      expect(ShellTargetSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('main builds exactly the release URL (and refuses anything else even past the schema)', async () => {
    expect(RELEASES_URL).toBe('https://github.com/tomtom-design/navette/releases');
    expect(releasePageUrl('0.2.0')).toBe('https://github.com/tomtom-design/navette/releases/tag/v0.2.0');
    expect(() => releasePageUrl('0.2.0#x')).toThrow(/Not a Navette version/);
    const adapter = new FakeShell();
    const shell = new ShellService(adapter);
    await shell.open({ kind: 'releasePage' }, { editorPreference: 'auto', dataDir: '/unused' });
    await shell.open({ kind: 'releasePage', version: '0.2.0' }, { editorPreference: 'auto', dataDir: '/unused' });
    expect(adapter.calls).toEqual([
      ['openExternal', 'https://github.com/tomtom-design/navette/releases'],
      ['openExternal', 'https://github.com/tomtom-design/navette/releases/tag/v0.2.0'],
    ]);
  });

  it('over IPC: a smuggled URL is refused before main opens anything; app.dismissWhatsNew takes no argument', async () => {
    const { service, shell, fx } = await createTestService();
    expect(await dispatch(service, 'shell.open', [{ kind: 'releasePage', url: 'https://evil.example/' }])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(shell.calls).toEqual([]);
    expect(await dispatch(service, 'shell.open', [{ kind: 'releasePage', version: '0.2.0' }])).toEqual({ ok: true, value: undefined });
    expect(shell.calls).toEqual([['openExternal', 'https://github.com/tomtom-design/navette/releases/tag/v0.2.0']]);
    expect(await dispatch(service, 'app.dismissWhatsNew', ['9.9.9'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(service, 'app.dismissWhatsNew', [])).toEqual({ ok: true, value: undefined });
    // The running version (the test service's), never a renderer-supplied one.
    const file = JSON.parse(await readFile(path.join(fx.dataDir, 'desktop-settings.json'), 'utf8')) as { lastSeenVersion: string };
    expect(file.lastSeenVersion).toBe('0.0.0-test');
    // Not offered in this launch (the test service does not enable it).
    expect((await service.app.info()).whatsNew).toBeUndefined();
  });
});

describe('settings: lastSeenVersion (migration)', () => {
  it('absent from older files or not a version → null; the rest of the file kept; `v` dropped', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'desktop-settings.json');
    expect(DEFAULT_SETTINGS.lastSeenVersion).toBeNull();
    await writeFile(file, JSON.stringify({ theme: 'dark', checkForUpdates: false, notifyBackgroundJobs: false }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', checkForUpdates: false, notifyBackgroundJobs: false, lastSeenVersion: null });
    for (const bad of ['latest', 42, '1.2', '../x', { v: 1 }]) {
      await writeFile(file, JSON.stringify({ theme: 'light', lastSeenVersion: bad }));
      expect(await new SettingsStore(dir).get(), JSON.stringify(bad)).toMatchObject({ theme: 'light', lastSeenVersion: null });
    }
    await writeFile(file, JSON.stringify({ lastSeenVersion: 'v0.1.4' }));
    expect((await new SettingsStore(dir).get()).lastSeenVersion).toBe('0.1.4');
  });

  it('main sets it (no write when unchanged); a renderer patch cannot', async () => {
    const dir = await tempDir();
    const store = new SettingsStore(dir);
    await store.setLastSeenVersion('0.1.6');
    expect(JSON.parse(await readFile(store.filePath, 'utf8'))).toMatchObject({ lastSeenVersion: '0.1.6' });
    await writeFile(store.filePath, '{"marker":true}');
    await store.setLastSeenVersion('0.1.6');
    expect(await readFile(store.filePath, 'utf8')).toBe('{"marker":true}');
    await expect(store.setLastSeenVersion('nope')).rejects.toThrow();
    expect(SettingsPatchSchema.safeParse({ lastSeenVersion: '9.9.9' }).success).toBe(false);
    await expect(store.update({ lastSeenVersion: '9.9.9' } as never)).rejects.toThrow();
  });
});

describe('What’s New at launch (main)', () => {
  const launch = async (opts: { current: string; settings?: Record<string, unknown>; files?: string[]; enabled?: boolean }) => {
    const dir = await tempDir();
    if (opts.settings) await writeFile(path.join(dir, 'desktop-settings.json'), JSON.stringify(opts.settings));
    for (const f of opts.files ?? []) await writeFile(path.join(dir, f), '{}');
    const priorUse = hasPriorUse(dir);
    const settings = new SettingsStore(dir);
    const lines: string[] = [];
    const whatsNew = new WhatsNew({ settings, current: opts.current, enabled: opts.enabled ?? true, priorUse, log: (l) => lines.push(l) });
    const offer = await whatsNew.current();
    const stored = async () => (await new SettingsStore(dir).get()).lastSeenVersion;
    return { dir, whatsNew, offer, stored, lines, priorUse };
  };

  it('after an update: every version since the one seen, recorded only once dismissed', async () => {
    const t = await launch({ current: '0.1.6', settings: { lastSeenVersion: '0.1.4' } });
    expect(t.offer).toEqual({ kind: 'updated', from: '0.1.4' });
    expect(await t.stored()).toBe('0.1.4');
    await t.whatsNew.dismiss();
    expect(await t.stored()).toBe('0.1.6');
    expect(await t.whatsNew.current()).toBeUndefined();
    // The next launch of the same version offers nothing.
    expect((await launch({ current: '0.1.6', settings: { lastSeenVersion: '0.1.6' } })).offer).toBeUndefined();
  });

  it('fresh install: a welcome line only, and the version recorded at once', async () => {
    const t = await launch({ current: '0.1.6' });
    expect(t.priorUse).toBe(false);
    expect(t.offer).toEqual({ kind: 'welcome' });
    expect(await t.stored()).toBe('0.1.6');
    expect(t.lines).toEqual(["what's new: Navette 0.1.6, welcome (from a fresh install)"]);
  });

  it('data from a version before T88 (registry, settings, window state or logs, no version): this version’s notes, once', async () => {
    for (const f of PRIOR_USE_ENTRIES) {
      const dir = await tempDir();
      if (f === 'logs') await mkdir(path.join(dir, 'logs'));
      else await writeFile(path.join(dir, f), '{}');
      expect(hasPriorUse(dir), f).toBe(true);
    }
    const t = await launch({ current: '0.1.6', files: ['sites.json'] });
    expect(t.offer).toEqual({ kind: 'updated' });
    expect(existsSync(path.join(t.dir, 'desktop-settings.json'))).toBe(false);
    await t.whatsNew.dismiss();
    expect(await t.stored()).toBe('0.1.6');
  });

  it('a downgrade offers nothing and keeps the newer version seen, even when dismissed', async () => {
    const t = await launch({ current: '0.1.5', settings: { lastSeenVersion: '0.1.6' } });
    expect(t.offer).toBeUndefined();
    await t.whatsNew.dismiss();
    expect(await t.stored()).toBe('0.1.6');
  });

  it('a disabled launch (background, screenshot) offers and records nothing', async () => {
    const t = await launch({ current: '0.1.6', enabled: false });
    expect(t.offer).toBeUndefined();
    expect(existsSync(path.join(t.dir, 'desktop-settings.json'))).toBe(false);
    const u = await launch({ current: '0.1.6', settings: { lastSeenVersion: '0.1.4' }, enabled: false });
    expect(u.offer).toBeUndefined();
  });

  it('launches a person made offer it; background launches only when the e2e suite asks; screenshot mode never', () => {
    expect(offersWhatsNew({ background: false }, {})).toBe(true);
    expect(offersWhatsNew({ background: true }, {})).toBe(false);
    expect(offersWhatsNew({ background: true }, { NAVETTE_BACKGROUND_WHATS_NEW: '1' })).toBe(true);
    expect(offersWhatsNew({ background: true, screenshotDir: '/tmp/x' }, { NAVETTE_BACKGROUND_WHATS_NEW: '1' })).toBe(false);
  });
});
