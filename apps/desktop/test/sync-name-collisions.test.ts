/*
 * Name collisions on pull (T123, over engine T122, CONTRACTS.md#sync-name-collisions): SYNC_NAME_COLLISION's groups,
 * folders and `resolvable` in the sync problem (one sentence for the cause, nothing on the server changes), a
 * keep-newest preview's kept and left-out files, the left-out files in the result and Recent Syncs, and the site's
 * ignore list (`.navette-ignore`): the IPC (site id + a relative path, never absolute), main's checks, the demo's
 * in-memory list honoured by its previews, and the real backend over core on a scratch docroot.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compileFilters, gitignoreLineToRule } from '@navette/core';
import type { NameCollisionGroup, Site, SkippedFileChange, SyncPlan, SyncResult } from '@navette/core';
import { afterAll, describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { rendererJobError } from '../src/main/service/sftp.js';
import { CoreSyncBackend } from '../src/main/service/real/sync.js';
import { DEMO_SYNC_SCENARIO_ENV, demoCollisionCandidates, demoCollisionFolders, excludedSpellingWarning } from '../src/main/service/demo/sync.js';
import { handIgnoreLine, ignoreErrorText, ignorePathProblem, isTopLevelIgnorePath, normalizeIgnoreInput, topLevelIgnoreWarning } from '../src/shared/ignore-list.js';
import {
  collisionFoldersOf,
  collisionGroupView,
  folderSetsText,
  isLeftOutWarning,
  KEEP_NEWEST_NOTE,
  keptCollisionsSummary,
  keptCollisionsView,
  keptSameTimeFallback,
  keptTieNote,
  leftOutNotListed,
  nameCollisionDetails,
  sameTimeLeftOut,
  skipOptions,
  unusableSkipHint,
  unusableSkipOptions,
  skippedGroupsOf,
  syncSafetyDetails,
  syncSkippedGroups,
} from '../src/shared/sync-safety.js';
import { alwaysExcludedPatterns, describeSyncResult, planWarnings, syncProblem } from '../src/shared/sync-view.js';
import type { NavetteService } from '../src/shared/types.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const GF = 'wp-content/uploads/gravity_forms/1-5f2c9a/2025/03';
const NFD = 'Lettre-présentation.pdf';
const NFC = 'Lettre-présentation.pdf';

const groups = [
  ['wp-content/uploads/2025/03/Logo.png', 'wp-content/uploads/2025/03/logo.png'],
  [`${GF}/CV.pdf`, `${GF}/cv.pdf`],
];
// An older core (before engine T126) could list a top-level folder: never offered.
const folders = [
  { path: 'wp-content', groups: 2 },
  { path: 'wp-content/uploads', groups: 2 },
  { path: 'wp-content/uploads/gravity_forms', groups: 1 },
];
const details = { paths: groups, groups: groups.map((paths) => ({ paths })), folders, resolvable: true };

describe('SYNC_NAME_COLLISION details (engine T122)', () => {
  it('groups from details.paths, else from details.groups; folders and resolvable validated', () => {
    expect(nameCollisionDetails({ code: 'SYNC_NAME_COLLISION', details })).toEqual({ groups, folderGroups: [], folders, resolvable: true });
    // An older core (paths only): no folders, not resolvable.
    expect(nameCollisionDetails({ code: 'SYNC_NAME_COLLISION', details: { paths: groups } })).toEqual({ groups, folderGroups: [], folders: [], resolvable: false });
    // Only `groups`: their paths.
    expect(nameCollisionDetails({ code: 'SYNC_NAME_COLLISION', details: { groups: details.groups, resolvable: 'yes' } })).toEqual({
      groups,
      folderGroups: [],
      folders: [],
      resolvable: false,
    });
    expect(nameCollisionDetails({ code: 'SYNC_BACKUP_FAILED', details })).toBeUndefined();
    // Bad folders are dropped: absolute, `..`, empty, a control character, a count that is not a positive integer.
    expect(
      collisionFoldersOf([
        { path: '/etc', groups: 1 },
        { path: 'a/../b', groups: 1 },
        { path: '', groups: 1 },
        { path: 'a\nb', groups: 1 },
        { path: 'ok', groups: 0 },
        { path: 'ok', groups: 1.5 },
        { path: 'wp-content', groups: 2, extra: true },
        'wp-content',
      ]),
    ).toEqual([{ path: 'wp-content', groups: 2 }]);
    expect(collisionFoldersOf(Array.from({ length: 250 }, (_, i) => ({ path: `f${i}`, groups: 1 })))).toHaveLength(200);
  });

  it('main passes the renderer paths, groups (with core’s kind), folders and resolvable, nothing else', () => {
    expect(syncSafetyDetails({ code: 'SYNC_NAME_COLLISION', details: { ...details, secret: 'x' } })).toEqual(details);
    const kinds = { ...details, groups: [{ paths: groups[0], kind: 'files', x: 1 }, { paths: groups[1], kind: 'bogus' }] };
    expect(syncSafetyDetails({ code: 'SYNC_NAME_COLLISION', details: kinds })).toEqual({ ...details, groups: [{ paths: groups[0], kind: 'files' }, { paths: groups[1] }] });
    const err = rendererJobError({ name: 'NavetteError', code: 'SYNC_NAME_COLLISION', message: 'm', details: { ...details, secret: 'x' } }, 'SYNC_PLAN_FAILED', 'Could not build the preview');
    expect(err.details).toEqual(details);
  });

  it('the problem: the cause in one sentence, nothing on the server changes, the fix offered; groups and folders', () => {
    const pull = syncProblem('SYNC_NAME_COLLISION', 'sftp', { direction: 'pull', details });
    expect(pull).toEqual({
      title: 'Some names would overwrite each other on this Mac',
      fix: 'These names differ only by upper/lower case or accents, and this Mac’s disk stores each set as one file. Nothing was changed. Keep the newest of each, or skip their folder for this site: either way, nothing on the server changes.',
      collisions: groups,
      skipOptions: [
        { label: 'wp-content/uploads/', rules: ['wp-content/uploads/'], note: 'all 2 sets' },
        { label: 'wp-content/uploads/gravity_forms/', rules: ['wp-content/uploads/gravity_forms/'], note: '1 of 2 sets' },
      ],
      resolvable: true,
    });
    // A push, or a group holding a folder: keep-newest can't resolve it.
    const push = syncProblem('SYNC_NAME_COLLISION', 'sftp', { direction: 'push', details: { ...details, resolvable: false } });
    expect(push?.fix).toBe(
      'These names differ only by upper/lower case or accents, and this Mac’s disk stores each set as one file. Nothing was changed. Skip their folder for this site (nothing on the server changes), or rename one of each set on the server, then preview again.',
    );
    expect(push?.resolvable).toBeUndefined();
    expect(push?.skipOptions).toHaveLength(2);
  });

  it('Skip a Folder… (engine T126): folders of file groups, never top-level; a colliding set itself, every spelling, never its parent', () => {
    const fonts = ['wp-content/themes/acme/Fonts', 'wp-content/themes/acme/fonts'];
    const docs = ['wp-content/uploads/Docs', 'wp-content/uploads/docs'];
    const err = {
      code: 'SYNC_NAME_COLLISION',
      details: {
        paths: [groups[1], fonts, docs],
        groups: [
          { paths: groups[1], kind: 'files' },
          { paths: fonts, kind: 'folders' },
          { paths: docs, kind: 'mixed' },
        ],
        folders: [
          { path: 'wp-content', groups: 1 },
          { path: 'wp-content/uploads/gravity_forms', groups: 1 },
        ],
        resolvable: false,
      },
    };
    const d = nameCollisionDetails(err)!;
    expect(d.folderGroups).toEqual([
      { paths: fonts, kind: 'folders' },
      { paths: docs, kind: 'mixed' },
    ]);
    // A set of folders: each spelling as a folder rule. A folder and a file (`mixed`, core doesn't say which is which):
    // each spelling as is, no folder slash, so the rule matches either (as the CLI's hints).
    expect(skipOptions(d)).toEqual([
      { label: 'wp-content/uploads/gravity_forms/', rules: ['wp-content/uploads/gravity_forms/'], note: '1 set' },
      { label: 'wp-content/themes/acme/Fonts / fonts', rules: ['wp-content/themes/acme/Fonts/', 'wp-content/themes/acme/fonts/'], note: 'the folder itself' },
      { label: 'wp-content/uploads/Docs / docs', rules: docs, note: 'the folder and the file' },
    ]);
    // Without kind (an older core), every group reads as files: its folders only.
    expect(skipOptions(nameCollisionDetails({ code: 'SYNC_NAME_COLLISION', details: { ...err.details, groups: undefined } })!)).toHaveLength(1);
  });

  it('T127: a colliding top-level folder (wp-content) is offered marked top-level: every later pull and push would leave it out', () => {
    const top = ['WP-Content', 'wp-content'];
    const mixed = ['Backup', 'backup'];
    const d = nameCollisionDetails({
      code: 'SYNC_NAME_COLLISION',
      details: {
        paths: [top, mixed, groups[1]],
        groups: [
          { paths: top, kind: 'folders' },
          { paths: mixed, kind: 'mixed' },
          { paths: groups[1], kind: 'files' },
        ],
        folders: [{ path: 'wp-content/uploads/gravity_forms', groups: 1 }],
        resolvable: false,
      },
    })!;
    expect(skipOptions(d)).toEqual([
      { label: 'wp-content/uploads/gravity_forms/', rules: ['wp-content/uploads/gravity_forms/'], note: '1 set' },
      { label: 'WP-Content / wp-content', rules: ['WP-Content/', 'wp-content/'], note: 'the folder itself', topLevel: true },
      { label: 'Backup / backup', rules: ['Backup', 'backup'], note: 'the folder and the file', topLevel: true },
    ]);
    expect(topLevelIgnoreWarning('WP-Content / wp-content', true)).toBe(
      'WP-Content / wp-content is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it. Renaming or removing the stray folder on the server is better.',
    );
    expect(topLevelIgnoreWarning('backups/', false)).toBe('backups/ is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it.');
    expect(['wp-content/', 'wp-content', 'debug.log'].map(isTopLevelIgnorePath)).toEqual([true, true, true]);
    expect(['wp-content/uploads/', 'wp-content/x', ''].map(isTopLevelIgnorePath)).toEqual([false, false, false]);
  });

  it('T127: a folder whose name core refuses (* ? [ \\ or a trailing special space) is not offered; the sheet says why in plain words', () => {
    const odd = 'wp-content/uploads/gallery[old]';
    const nbsp = ['wp-content/uploads/Scans\u00a0', 'wp-content/uploads/scans\u00a0'];
    const d = nameCollisionDetails({
      code: 'SYNC_NAME_COLLISION',
      details: {
        paths: [[`${odd}/Photo.jpg`, `${odd}/photo.jpg`], ['wp-content/uploads/Star*', 'wp-content/uploads/star*'], nbsp],
        groups: [
          { paths: [`${odd}/Photo.jpg`, `${odd}/photo.jpg`], kind: 'files' },
          { paths: ['wp-content/uploads/Star*', 'wp-content/uploads/star*'], kind: 'folders' },
          { paths: nbsp, kind: 'mixed' },
        ],
        folders: [
          { path: 'wp-content/uploads', groups: 1 },
          { path: odd, groups: 1 },
        ],
        resolvable: false,
      },
    })!;
    expect(skipOptions(d).map((o) => o.label)).toEqual(['wp-content/uploads/']);
    // T129: each with its real reason, and the lines a hand edit adds only where core reads them as exactly these paths.
    expect(unusableSkipOptions(d)).toEqual([
      { label: `${odd}/`, reason: 'wildcard', lines: ['/wp-content/uploads/gallery\\[old]/'] },
      { label: 'wp-content/uploads/Star* / star*', reason: 'wildcard', names: true, lines: ['/wp-content/uploads/Star\\*/', '/wp-content/uploads/star\\*/'] },
      { label: 'wp-content/uploads/Scans\u00a0 / scans\u00a0', reason: 'special-space', names: true },
    ]);
    expect(unusableSkipHint([])).toBeUndefined();
    const problem = syncProblem('SYNC_NAME_COLLISION', 'sftp', { direction: 'pull', details: d && { paths: d.groups, groups: [], folders: d.folders, resolvable: false } });
    expect(problem?.skipOptions?.map((o) => o.label)).toEqual(['wp-content/uploads/']);
    expect(problem?.skipHint).toEqual([
      {
        text: `Not listed: ${odd}/, which Navette can’t add to .navette-ignore: its path holds * ? [ or \\. To skip it, add this line to .navette-ignore in the site folder:`,
        lines: ['/wp-content/uploads/gallery\\[old]/'],
      },
    ]);
  });

  describe('T129: the "Not listed" hint gives each folder’s real reason, and a hand edit only where core can honour it', () => {
    const unusable = (groups: Array<{ paths: string[]; kind: 'files' | 'folders' | 'mixed' }>, folders: Array<{ path: string; groups: number }> = []) =>
      unusableSkipOptions(nameCollisionDetails({ code: 'SYNC_NAME_COLLISION', details: { paths: groups.map((g) => g.paths), groups, folders, resolvable: false } })!);
    const filesIn = (folder: string) => ({ paths: [`${folder}/Photo.jpg`, `${folder}/photo.jpg`], kind: 'files' as const });
    /** Advice to write .navette-ignore by hand, in any wording. */
    const HAND_EDIT = /\.navette-ignore in the site folder|edit \.navette-ignore|add (?:this|these|its|each)/;
    /** All of a hint's block text, joined (T130: the suggested lines are data on `lines`, not in `text`). */
    const hintText = (hint: ReturnType<typeof unusableSkipHint>) => hint!.map((b) => b.text).join('\n');

    it('a wildcard character (* ? [ \\): the exact line(s) to add, escaped as core and rsync read them', () => {
      const star = unusable([{ paths: ['wp-content/uploads/Star*', 'wp-content/uploads/star*'], kind: 'folders' }]);
      expect(unusableSkipHint(star)).toEqual([
        {
          text: 'Not listed: wp-content/uploads/Star* / star*, which Navette can’t add to .navette-ignore: their paths hold * ? [ or \\. To skip them, add these lines to .navette-ignore in the site folder:',
          lines: ['/wp-content/uploads/Star\\*/', '/wp-content/uploads/star\\*/'],
        },
      ]);
      // A backslash alone (no * ? [): rsync reads the pattern literally, so the line keeps it as is.
      const slash = 'wp-content/uploads/a\\b';
      expect(unusable([filesIn(slash)], [{ path: slash, groups: 1 }])).toEqual([{ label: `${slash}/`, reason: 'wildcard', lines: [`/${slash}/`] }]);
      // A folder and a file whose names end with plain spaces: escaped, as the file would drop them.
      expect(unusable([{ paths: ['wp-content/Old? ', 'wp-content/old? '], kind: 'mixed' }])[0]!.lines).toEqual(['/wp-content/Old\\?\\ ', '/wp-content/old\\?\\ ']);
      // A backslash before a space: the file reads "\\ " as a space, so no line can say it; rename on the server.
      const both = unusable([{ paths: ['wp-content/A\\ b*', 'wp-content/a\\ b*'], kind: 'folders' }]);
      expect(both).toEqual([{ label: 'wp-content/A\\ b* / a\\ b*', reason: 'wildcard', names: true }]);
      expect(unusableSkipHint(both)).toEqual([{ text: 'Not listed: wp-content/A\\ b* / a\\ b*, which Navette can’t add to .navette-ignore: their paths hold * ? [ or \\. Rename one of them on the server, then preview again.' }]);
    });

    it('a special space at the end of a name: a line of .navette-ignore drops it, so renaming on the server is the way', () => {
      const nbsp = unusable([{ paths: ['wp-content/uploads/Scans\u00a0', 'wp-content/uploads/scans\u00a0'], kind: 'mixed' }]);
      const hint = unusableSkipHint(nbsp)!;
      expect(hint).toEqual([{ text: 'Not listed: wp-content/uploads/Scans\u00a0 / scans\u00a0, which Navette can’t add to .navette-ignore: their names end with a special space (such as a no-break space), which a line of .navette-ignore drops. Rename one of them on the server, then preview again.' }]);
      expect(hintText(hint)).not.toMatch(HAND_EDIT);
    });

    it('a control character: never a hand edit; the name is shown without it', () => {
      // (A folder of sets whose path holds one is not even read from core's details: collisionFoldersOf.)
      const scans = ['wp-content/uploads/Scan\u0007s', 'wp-content/uploads/scan\u0007s'];
      const ctl = unusable([{ paths: scans, kind: 'folders' }]);
      expect(ctl).toEqual([{ label: 'wp-content/uploads/Scan\u0007s / scan\u0007s', reason: 'control', names: true }]);
      const hint = unusableSkipHint(ctl)!;
      expect(hint).toEqual([{ text: 'Not listed: wp-content/uploads/Scan\ufffds / scan\ufffds, which Navette can’t add to .navette-ignore: their paths hold a control character (such as a line break). Rename one of them on the server, then preview again.' }]);
      expect(hintText(hint)).not.toMatch(HAND_EDIT);
      // With a wildcard too: the control character decides (no line can hold it).
      expect(unusable([{ paths: scans.map((p) => `${p}*`), kind: 'folders' }])[0]).toMatchObject({ reason: 'control' });
      expect(unusable([{ paths: scans.map((p) => `${p}*`), kind: 'folders' }])[0]!.lines).toBeUndefined();
    });

    it('too long (over 1,024 characters): core reads a longer line, so adding it by hand works', () => {
      const deep = `wp-content/uploads/${'deep/'.repeat(205)}x`;
      expect(`${deep}/`.length).toBeGreaterThan(1024);
      const long = unusable([filesIn(deep)], [{ path: deep, groups: 1 }]);
      expect(long).toEqual([{ label: `${deep}/`, reason: 'too-long', lines: [`/${deep}/`] }]);
      expect(unusableSkipHint(long)).toEqual([{ text: `Not listed: ${deep}/, which Navette can’t add to .navette-ignore: its path is longer than 1,024 characters. To skip it, add its path to .navette-ignore in the site folder yourself, as a line that starts with /.` }]);
    });

    it('a set at the top of the site folder: renaming on the server, never a hand edit that would leave it out everywhere', () => {
      const top = unusable([{ paths: ['Backup*', 'backup*'], kind: 'mixed' }]);
      expect(top).toEqual([{ label: 'Backup* / backup*', reason: 'wildcard', names: true, topLevel: true, lines: ['/Backup\\*', '/backup\\*'] }]);
      const hint = unusableSkipHint(top)!;
      expect(hint).toEqual([{ text: 'Not listed: Backup* / backup*, which Navette can’t add to .navette-ignore: their paths hold * ? [ or \\. They are at the top of the site folder: rename one of them on the server, then preview again.' }]);
      expect(hintText(hint)).not.toMatch(HAND_EDIT);
    });

    it('several: one line each, with its own reason; past three, how many more', () => {
      const many = unusable(
        [
          filesIn('wp-content/uploads/gallery[old]'),
          { paths: ['wp-content/uploads/Scan\u0007s', 'wp-content/uploads/scan\u0007s'], kind: 'folders' },
          { paths: ['wp-content/Scans\u00a0', 'wp-content/scans\u00a0'], kind: 'mixed' },
        ],
        [{ path: 'wp-content/uploads/gallery[old]', groups: 1 }],
      );
      expect(many.map((o) => o.reason)).toEqual(['wildcard', 'control', 'special-space']);
      expect(unusableSkipHint(many)).toEqual([
        { text: 'Not listed: 3 folders Navette can’t add to .navette-ignore.' },
        {
          text: 'wp-content/uploads/gallery[old]/: its path holds * ? [ or \\. To skip it, add this line to .navette-ignore in the site folder:',
          lines: ['/wp-content/uploads/gallery\\[old]/'],
        },
        { text: 'wp-content/uploads/Scan\ufffds / scan\ufffds: their paths hold a control character (such as a line break). Rename one of them on the server, then preview again.' },
        { text: 'wp-content/Scans\u00a0 / scans\u00a0: their names end with a special space (such as a no-break space), which a line of .navette-ignore drops. Rename one of them on the server, then preview again.' },
      ]);
      const five = [...many, { label: 'a*/', reason: 'wildcard' as const, lines: ['/a\\*/'] }, { label: 'b*/', reason: 'wildcard' as const, lines: ['/b\\*/'] }];
      const blocks = unusableSkipHint(five)!;
      expect(blocks[0]).toEqual({ text: 'Not listed: 5 folders Navette can’t add to .navette-ignore.' });
      expect(blocks).toHaveLength(5);
      expect(blocks[4]).toEqual({ text: '…and 2 more.' });
    });
  });

  it('a group’s names in full; names that differ only by accent encoding say so', () => {
    expect(collisionGroupView([`${GF}/${NFD}`, `${GF}/${NFC}`])).toEqual({ folder: `${GF}/`, names: [NFD, NFC], text: `${NFD} / ${NFC}`, encodingOnly: true });
    expect(collisionGroupView(groups[1]!).encodingOnly).toBeUndefined();
  });

  it('folders in words: all, some, one', () => {
    expect(folderSetsText({ groups: 3 }, 3)).toBe('all 3 sets');
    expect(folderSetsText({ groups: 2 }, 3)).toBe('2 of 3 sets');
    expect(folderSetsText({ groups: 1 }, 1)).toBe('1 set');
  });
});

describe('a keep-newest preview (engine T122)', () => {
  const kept: NameCollisionGroup[] = [
    { paths: groups[0]!, kept: groups[0]![1]! },
    { paths: groups[1]!, kept: groups[1]![0]! },
    { paths: ['README.md', 'readme.md'] }, // no kept: not listed
  ];

  it('each group: its folder, the kept name, the left-out names, full paths kept first', () => {
    expect(keptCollisionsView(kept)).toEqual([
      { folder: 'wp-content/uploads/2025/03/', kept: 'logo.png', leftOut: ['Logo.png'], paths: [groups[0]![1], groups[0]![0]] },
      { folder: `${GF}/`, kept: 'CV.pdf', leftOut: ['cv.pdf'], paths: groups[1] },
    ]);
    expect(keptCollisionsView(undefined)).toEqual([]);
  });

  it('core’s "Left out …" warnings go to the preview’s own section, not the warning list', () => {
    expect(isLeftOutWarning(`Left out ${groups[1]![1]}: same name as ${groups[1]![0]} on this Mac, which is newer`)).toBe(true);
    // A tie (same time, kept by name order) is not "newer": it stays among the warnings (T127).
    expect(isLeftOutWarning('Left out a: same name as A on this Mac, which has the same time and comes first by name')).toBe(false);
    expect(isLeftOutWarning('…and 12 more')).toBe(true);
    expect(isLeftOutWarning('3 file(s) will be DELETED on the local site')).toBe(false);
    const plan = {
      direction: 'pull',
      env: { name: 'staging', protected: false },
      warnings: [`Left out ${groups[1]![1]}: same name as ${groups[1]![0]} on this Mac, which is newer`, '…and 12 more', '2 file(s) will be DELETED on the local site'],
      files: { nameCollisions: { groups: kept, folders } },
    } as unknown as SyncPlan;
    expect(planWarnings(plan).map((w) => w.message)).toEqual(['2 file(s) will be DELETED on the local site']);
    // Without nameCollisions the lines stay (an older core, never in practice).
    expect(planWarnings({ ...plan, files: {} } as unknown as SyncPlan)).toHaveLength(3);
  });

  it('T127: a same-time tie is never called the newest: core’s tie line stays in the warnings, the set says it was kept by name', () => {
    const newer = `Left out ${groups[0]![0]}: same name as ${groups[0]![1]} on this Mac, which is newer`;
    const tie = `Left out ${groups[1]![1]}: same name as ${groups[1]![0]} on this Mac, which has the same time and comes first by name`;
    expect(sameTimeLeftOut([newer, tie, '…and 12 more', '2 file(s) will be DELETED on the local site'])).toEqual(new Set([groups[1]![1]]));
    expect(sameTimeLeftOut([])).toEqual(new Set());
    const views = keptCollisionsView(kept, sameTimeLeftOut([newer, tie]));
    expect(views[0]!.sameTime).toBeUndefined();
    expect(views[1]).toEqual({ folder: `${GF}/`, kept: 'CV.pdf', leftOut: ['cv.pdf'], paths: groups[1], sameTime: true });
    // The section's line and note: the rule in full, never "newest" alone once a tie is known.
    expect(keptCollisionsSummary(2, 0)).toBe('2 sets · newest of each kept');
    expect(keptCollisionsSummary(3, 1)).toBe('3 sets · newest of each kept (same time: the first by name)');
    expect(keptCollisionsSummary(1, 0)).toBe('1 set · newest of each kept');
    expect(KEEP_NEWEST_NOTE).toBe(
      'These names differ only by upper/lower case or accents, so each set is one file on this Mac. The pull keeps the newest of each (same time: the first by name) and leaves the others out. Nothing on the server changes.',
    );
    const plan = {
      direction: 'pull',
      env: { name: 'staging', protected: false },
      warnings: [newer, tie, '…and 12 more'],
      files: { nameCollisions: { groups: kept, folders } },
    } as unknown as SyncPlan;
    // T129: core's "…and N more" after the tie line it lists, in plain words.
    expect(planWarnings(plan).map((w) => w.message)).toEqual([tie, '12 more left-out files are not listed here: the Same name on this Mac section lists every set.']);
  });

  describe('T129: same-time ties from the plan’s groups (engine T128), core’s lines only for a plan without them', () => {
    // 60 sets, one left-out file each: core's lines name the first 50, then "…and 10 more". Ties at 3 and 55.
    const sets = Array.from({ length: 60 }, (_, i) => [`wp-content/uploads/s${i}/A.jpg`, `wp-content/uploads/s${i}/a.jpg`]);
    const ties = new Set([3, 55]);
    const line = (i: number) =>
      `Left out ${sets[i]![1]}: same name as ${sets[i]![0]} on this Mac, ${ties.has(i) ? 'which has the same time and comes first by name' : 'which is newer'}`;
    const lines = [...sets.slice(0, 50).map((_, i) => line(i)), '…and 10 more'];
    const structured: NameCollisionGroup[] = sets.map((paths, i) => ({ paths, kind: 'files', kept: paths[0]!, ...(ties.has(i) ? { tie: true as const } : {}) }));
    const older: NameCollisionGroup[] = structured.map(({ paths, kind, kept }) => ({ paths, kind, kept }));
    const planOf = (groups: NameCollisionGroup[], warnings = lines) =>
      ({ direction: 'pull', env: { name: 'staging', protected: false }, warnings, files: { nameCollisions: { groups, folders: [] } } }) as unknown as SyncPlan;
    const marked = (groups: NameCollisionGroup[], warnings = lines) =>
      keptCollisionsView(groups, keptSameTimeFallback(groups, warnings)).flatMap((v, i) => (v.sameTime ? [i] : []));

    it('every tie is marked from the groups, the one past core’s 50 lines included; the summary says the rule', () => {
      expect(marked(structured)).toEqual([3, 55]);
      expect(marked(structured, [])).toEqual([3, 55]);
      // Lines say nothing more once the groups carry ties (a stray tie line does not mark a set the groups don't).
      expect(keptSameTimeFallback(structured, [...lines, line(10).replace('which is newer', 'which has the same time and comes first by name')])).toEqual(new Set());
      expect(keptCollisionsSummary(60, marked(structured).length)).toBe('60 sets · newest of each kept (same time: the first by name)');
      // Only past the 50 lines: still marked, still said.
      const late = structured.map((g, i) => (i === 3 ? { paths: g.paths, kind: g.kind, kept: g.kept } : g));
      expect(marked(late, lines.map((l) => l.replace('which has the same time and comes first by name', 'which is newer')))).toEqual([55]);
    });

    it('an older plan (no tie on its groups): core’s tie lines, so a tie past the 50 lines can’t be marked, and the section says so', () => {
      expect(marked(older)).toEqual([3]);
      expect(keptTieNote(older, lines)).toBe('Past the first 50 left-out files, a set whose files have the same time may not be marked.');
      // Never for a plan with ties on its groups, nor without core's "…and N more", nor without a tie line (no plan with
      // ties on its groups has one: nothing to say).
      expect(keptTieNote(structured, lines)).toBeUndefined();
      expect(keptTieNote(older, lines.slice(0, 50))).toBeUndefined();
      expect(keptTieNote(older, lines.map((l) => l.replace('which has the same time and comes first by name', 'which is newer')))).toBeUndefined();
    });

    it('the notices: core’s tie lines, then how many more left-out files they don’t list; never core’s bare "…and N more"', () => {
      expect(leftOutNotListed(lines)).toBe(10);
      expect(leftOutNotListed(lines.slice(0, 50))).toBe(0);
      const messages = planWarnings(planOf(structured)).map((w) => w.message);
      expect(messages).toEqual([line(3), '10 more left-out files are not listed here: the Same name on this Mac section lists every set.']);
      // No tie line listed: nothing is listed there, so nothing to add (the section lists every set).
      const noTieLine = lines.map((l) => l.replace('which has the same time and comes first by name', 'which is newer'));
      expect(planWarnings(planOf(structured, noTieLine)).map((w) => w.message)).toEqual([]);
      expect(planWarnings(planOf(structured, [...lines.slice(0, 50), '…and 1 more'])).map((w) => w.message)).toEqual([
        line(3),
        '1 more left-out file is not listed here: the Same name on this Mac section lists every set.',
      ]);
    });
  });

  it('"Always excluded" leaves the site’s own ignore list out (listed apart)', () => {
    const files = {
      filters: [
        { type: 'exclude', pattern: '/wp-config.php', source: 'default' },
        { type: 'exclude', pattern: '/wp-content/uploads/gravity_forms/', source: '.navette-ignore' },
        { type: 'exclude', pattern: '*.log', source: '.wpe-pull-ignore' },
        { type: 'include', pattern: '/wp-content/***' },
      ],
    } as unknown as NonNullable<SyncPlan['files']>;
    expect(alwaysExcludedPatterns(files)).toEqual(['/wp-config.php', '*.log']);
  });
});

describe('left-out files in the result and Recent Syncs', () => {
  const skipped: SkippedFileChange[] = [
    { path: groups[1]![1]!, action: 'add', kind: 'file', reason: 'name-collision', kept: groups[1]![0]! },
    { path: groups[0]![0]!, action: 'update', kind: 'file', reason: 'name-collision', kept: groups[0]![1]! },
    { path: 'wp-content/uploads/x.png', action: 'add', kind: 'file', reason: 'unplanned' },
  ];

  it('one group with each left-out file and the kept one, after the other reasons', () => {
    const g = skippedGroupsOf(skipped);
    expect(g.map((x) => x.reason)).toEqual(['unplanned', 'name-collision']);
    expect(g[1]).toEqual({
      reason: 'name-collision',
      count: 2,
      items: [
        { action: 'add', path: groups[1]![1], kept: groups[1]![0] },
        { action: 'update', path: groups[0]![0], kept: groups[0]![1] },
      ],
      title: '2 files left out (same name as a kept file on this Mac)',
      hint: 'Their names differ only by upper/lower case or accents, so each is one file on this Mac: the newest of each was kept (same time: the first by name). Nothing on the server changed.',
    });
    // A `kept` on another reason is not shown.
    expect(skippedGroupsOf([{ ...skipped[2]!, kept: 'x' }])[0]!.items).toEqual([{ action: 'add', path: 'wp-content/uploads/x.png' }]);
    expect(syncSkippedGroups({ skipped })).toEqual(g);
  });

  it('the Activity line says them apart from skipped changes', () => {
    const r = {
      direction: 'pull',
      files: { counts: { add: 4, update: 1, delete: 0, dirsAdded: 0, dirsDeleted: 0 }, bytes: 1 },
      verification: { ok: true, checks: [] },
      warnings: [],
      skipped,
    } as unknown as SyncResult;
    expect(describeSyncResult(r, 'staging')).toBe('Pulled 5 files from staging · 1 change skipped · 2 files left out (same name on this Mac)');
  });
});

describe('ignore list paths', () => {
  it('core’s IGNORE_PATH_INVALID rules in plain words; relative paths and folders pass', () => {
    expect(ignorePathProblem('wp-content/uploads/gravity_forms/')).toBeUndefined();
    expect(ignorePathProblem('wp-content/cache')).toBeUndefined();
    expect(ignorePathProblem('')).toMatch(/Type a path/);
    expect(ignorePathProblem('/Users/someone/site')).toMatch(/relative to the site folder/);
    expect(ignorePathProblem('wp-content/../../etc')).toMatch(/“\.\.”/);
    expect(ignorePathProblem('./wp-content')).toMatch(/“\.\.”|“\.”/);
    expect(ignorePathProblem('a//b')).toBeDefined();
    expect(ignorePathProblem('a\nb')).toMatch(/line break/);
    expect(ignorePathProblem('*.log')).toMatch(/edit \.navette-ignore/);
    expect(ignorePathProblem('a'.repeat(1025))).toMatch(/too long/);
    // T127: core also refuses a name ending with whitespace other than a plain space (its line would not read back).
    expect(ignorePathProblem('wp-content/Scans\u00a0')).toMatch(/special space/);
    // T129: never sent to edit the file by hand for it: a line of .navette-ignore drops that space.
    expect(ignorePathProblem('wp-content/Scans\u00a0')).not.toMatch(/edit \.navette-ignore/);
    expect(ignorePathProblem('wp-content/Scans\u2003')).toMatch(/special space/);
    expect(ignorePathProblem('wp-content/Scans\u00a0/')).toBeUndefined();
    expect(ignorePathProblem('wp-content/Scans ')).toBeUndefined();
    expect(ignorePathProblem('wp-content/Scans\u00a0 ')).toBeUndefined();
  });

  it('T129: a hand-written line (handIgnoreLine) leaves out exactly its path, as core reads the file and rsync matches', () => {
    // A path, and a near one the line must not leave out (what the line would also match unescaped, or read wrongly).
    const cases: Array<[string, string]> = [
      ['wp-content/uploads/gallery[old]/', 'wp-content/uploads/galleryo/'],
      ['wp-content/uploads/Star*/', 'wp-content/uploads/Starry/'],
      ['wp-content/Old? ', 'wp-content/Olds '],
      ['wp-content/Old? ', 'wp-content/Old?'],
      ['wp-content/a\\b/', 'wp-content/ab/'],
      ['wp-content/a\\*b', 'wp-content/a\\xb'],
      ['wp-content/a**b/c/', 'wp-content/axb/c/'],
      [`wp-content/${'deep/'.repeat(205)}x/`, `wp-content/${'deep/'.repeat(205)}y/`],
    ];
    const bare = (p: string) => p.replace(/\/$/, '');
    for (const [p, near] of cases) {
      const line = handIgnoreLine(p);
      expect(line, p).toBeDefined();
      const rule = gitignoreLineToRule(line!);
      expect(rule, line).toBeDefined();
      const m = compileFilters([rule!]);
      for (const dir of p.endsWith('/') ? [true] : [true, false]) {
        expect(m.excluded(bare(p), dir), line).toBe(true);
        expect(m.excluded(bare(near), dir), `${line} ${near}`).toBe(false);
      }
    }
    // No line can say these: a control character, a special space at the end, a backslash before a space.
    for (const p of ['a\u0007b/', 'a\nb', 'Scans\u00a0', 'a\\ b*/']) expect(handIgnoreLine(p), JSON.stringify(p)).toBeUndefined();
  });

  it('T127: a refusal from main is a plain sentence, never the raw IPC or zod string', () => {
    const raw = { code: 'INVALID_INPUT', message: 'sync.ignoreAdd: ✖ Wildcards (* ? [ \\) can’t be added here: edit .navette-ignore in the site folder for patterns.\n  → at [1]' };
    const text = ignoreErrorText(raw, 'wp-content/uploads/gallery[old]/');
    expect(text).toBe('Wildcards (* ? [ \\) can’t be added here: edit .navette-ignore in the site folder for patterns.');
    // A path the renderer finds fine (main refused something else in the arguments): still a sentence.
    for (const t of [ignoreErrorText(raw, 'wp-content/x/'), ignoreErrorText({ code: 'INVALID_INPUT', message: 'sync.ignoreAdd: ✖ Invalid input → at [2]' }, 'wp-content/x/')]) {
      expect(t).toBe('Navette can’t write “wp-content/x/” to .navette-ignore. Edit the file in the site folder instead.');
    }
    // Core's and main's own refusals are sentences already.
    expect(ignoreErrorText({ code: 'IGNORE_PATH_INVALID', message: '"a" is not a path inside Acme’s folder' }, 'a')).toBe('"a" is not a path inside Acme’s folder');
    expect(ignoreErrorText({ code: 'IGNORE_TOP_LEVEL', message: 'm' }, 'wp-content/')).toBe('m');
    expect(ignoreErrorText(new Error('disk full'), 'a/')).toBe('disk full');
    for (const t of [text, ignoreErrorText(raw, 'wp-content/x/')]) expect(t).not.toMatch(/sync\.ignoreAdd|✖|→ at/);
  });

  it('typed paths: trimmed, a leading ./ or / dropped', () => {
    expect(normalizeIgnoreInput('  /wp-content/cache/ ')).toBe('wp-content/cache/');
    expect(normalizeIgnoreInput('./wp-content')).toBe('wp-content');
  });

  it('over IPC: a site id and a relative path; absolute, `..`, wildcards and extra arguments are refused before main', async () => {
    const calls: unknown[][] = [];
    const service = { sync: { ignoreAdd: (...a: unknown[]) => (calls.push(a), Promise.resolve('ok')), ignoreRemove: (...a: unknown[]) => (calls.push(a), Promise.resolve('ok')) } } as unknown as NavetteService;
    for (const bad of [['site_a', '/etc/hosts'], ['site_a', 'a/../../b'], ['site_a', '*.log'], ['site_a', ''], ['site_a', 'a\u0000b'], ['../x', 'a'], ['site_a', 'a', 'b'], ['site_a', 42]]) {
      const r = await dispatch(service, 'sync.ignoreAdd', bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    }
    expect((await dispatch(service, 'sync.ignoreRemove', ['site_a', '/x'])).ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect(await dispatch(service, 'sync.ignoreAdd', ['site_a', 'wp-content/uploads/gravity_forms/'])).toEqual({ ok: true, value: 'ok' });
    expect(calls).toEqual([['site_a', 'wp-content/uploads/gravity_forms/', undefined]]);
    // T127: a top-level path may carry the acknowledgement { topLevel: true }; nothing else.
    for (const bad of [{ topLevel: false }, { topLevel: 'yes' }, { topLevel: true, extra: 1 }, 'topLevel']) {
      expect((await dispatch(service, 'sync.ignoreAdd', ['site_a', 'wp-content/', bad])).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(await dispatch(service, 'sync.ignoreAdd', ['site_a', 'wp-content/', { topLevel: true }])).toEqual({ ok: true, value: 'ok' });
    expect(calls[1]).toEqual(['site_a', 'wp-content/', { topLevel: true }]);
  });
});

describe('demo: name-collision with groups, folders and keep-newest; the in-memory ignore list', () => {
  const sites = (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])];
  const service = () => createTestService({ sites, running: ['site_acme'], syncEnv: { [DEMO_SYNC_SCENARIO_ENV]: 'name-collision' } });
  const pull = { siteId: 'site_acme', envId: 'env_stg', direction: 'pull' as const };
  type Err = { code?: string; message: string; details?: Record<string, unknown> };
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e as Err,
    );

  it('refuse (the default): core’s message, groups of files only, their folders, resolvable', async () => {
    const t = await service();
    const err = await failure(t.service.sync.plan({ ...pull, files: { paths: [] } }));
    expect(err?.code).toBe('SYNC_NAME_COLLISION');
    expect(err?.message).toBe(
      `acmestg@acmestg.ssh.wpengine.net has 3 set(s) of names that differ only by case or accent: wp-content/uploads/2025/03/Logo.png / wp-content/uploads/2025/03/logo.png; ${GF}/CV.pdf / ${GF}/cv.pdf; ${GF}/${NFD} / ${GF}/${NFC}. Each set is one file on this Mac, so nothing changed on either side. Keep the newest of each, or exclude the folder, then preview again`,
    );
    // Each group with core's kind (engine T126).
    expect((err?.details?.groups as NameCollisionGroup[]).map((g) => g.kind)).toEqual(['files', 'files', 'files']);
    const d = nameCollisionDetails(err);
    expect(d?.resolvable).toBe(true);
    expect(d?.groups.map((g) => collisionGroupView(g).text)).toEqual(['Logo.png / logo.png', 'CV.pdf / cv.pdf', `${NFD} / ${NFC}`]);
    expect(d?.folderGroups).toEqual([]);
    // Engine T126: never a top-level folder.
    expect(d?.folders).toEqual([
      { path: 'wp-content/uploads', groups: 3 },
      { path: 'wp-content/uploads/2025', groups: 1 },
      { path: 'wp-content/uploads/2025/03', groups: 1 },
      { path: 'wp-content/uploads/gravity_forms', groups: 2 },
      { path: 'wp-content/uploads/gravity_forms/1-5f2c9a', groups: 2 },
      { path: 'wp-content/uploads/gravity_forms/1-5f2c9a/2025', groups: 2 },
      { path: GF, groups: 2 },
    ]);
    // Themes only: a folder group (Fonts / fonts) keep-newest can't resolve.
    const themes = await failure(t.service.sync.plan({ ...pull, files: { paths: ['wp-content/themes'], collisions: 'keep-newest' } }));
    const fonts = ['wp-content/themes/acme/Fonts', 'wp-content/themes/acme/fonts'];
    expect(nameCollisionDetails(themes)).toEqual({ groups: [fonts], folderGroups: [{ paths: fonts, kind: 'folders' }], folders: [], resolvable: false });
    expect(themes?.details?.groups).toEqual([{ paths: fonts, kind: 'folders' }]);
    // Skip a Folder… offers the colliding folder itself (both spellings, as folders), never wp-content/themes/acme.
    expect(syncProblem('SYNC_NAME_COLLISION', 'sftp', { direction: 'pull', details: themes?.details })?.skipOptions).toEqual([
      { label: 'wp-content/themes/acme/Fonts / fonts', rules: fonts.map((p) => `${p}/`), note: 'the folder itself' },
    ]);
    // A push always refuses: nothing to choose on this Mac.
    const push = await failure(t.service.sync.plan({ ...pull, direction: 'push', files: { paths: [], collisions: 'keep-newest' } }));
    expect(nameCollisionDetails(push)?.resolvable).toBe(false);
  });

  it('keep-newest: the plan keeps the newest of each, leaves the others out (warnings, skipped); the run reports them', async () => {
    const t = await service();
    const plan = await t.service.sync.plan({ ...pull, files: { paths: [], collisions: 'keep-newest' } });
    // Core's groups (engine T126): each with its kind, files only here.
    expect(plan.files?.nameCollisions?.groups).toEqual([
      { paths: ['wp-content/uploads/2025/03/Logo.png', 'wp-content/uploads/2025/03/logo.png'], kind: 'files', kept: 'wp-content/uploads/2025/03/logo.png' },
      // Same time on the server: kept by name order, and the plan says so (engine T128, T129: demo parity).
      { paths: [`${GF}/CV.pdf`, `${GF}/cv.pdf`], kind: 'files', kept: `${GF}/CV.pdf`, tie: true },
      { paths: [`${GF}/${NFD}`, `${GF}/${NFC}`], kind: 'files', kept: `${GF}/${NFC}` },
    ]);
    expect(plan.files?.nameCollisions?.folders).toHaveLength(7);
    expect(plan.files?.skipped).toEqual([
      { path: 'wp-content/uploads/2025/03/Logo.png', action: 'update', kind: 'file', reason: 'name-collision', kept: 'wp-content/uploads/2025/03/logo.png' },
      { path: `${GF}/cv.pdf`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${GF}/CV.pdf` },
      { path: `${GF}/${NFD}`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${GF}/${NFC}` },
    ]);
    // Core's line per left-out file: "which is newer", or for a tie (CV.pdf / cv.pdf, same time) the first by name (T127).
    const tie = `Left out ${GF}/cv.pdf: same name as ${GF}/CV.pdf on this Mac, which has the same time and comes first by name`;
    expect(plan.warnings).toContain('Left out wp-content/uploads/2025/03/Logo.png: same name as wp-content/uploads/2025/03/logo.png on this Mac, which is newer');
    expect(plan.warnings).toContain(tie);
    expect(sameTimeLeftOut(plan.warnings)).toEqual(new Set([`${GF}/cv.pdf`]));
    // The kept files are in the list; the left-out ones are not.
    const listed = plan.files!.entries.map((e) => e.path);
    expect(listed).toEqual(expect.arrayContaining(['wp-content/uploads/2025/03/logo.png', `${GF}/CV.pdf`, `${GF}/${NFC}`]));
    expect(listed).not.toContain(`${GF}/cv.pdf`);
    // The newer ones are in the preview's own section; the tie stays visible among the warnings.
    expect(planWarnings(plan).flatMap((w) => (w.message.startsWith('Left out') ? [w.message] : []))).toEqual([tie]);

    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('succeeded');
    const result = snap.result as SyncResult;
    expect(result.skipped?.filter((s) => s.reason === 'name-collision')).toHaveLength(3);
    expect(t.service.hub.events(job.id).some((e) => e.type === 'log' && e.message === `Left out ${GF}/cv.pdf: same name as ${GF}/CV.pdf on this Mac, which is kept`)).toBe(true);
    const [row] = await t.service.sync.history('site_acme');
    expect(row?.skipped?.find((g) => g.reason === 'name-collision')?.items[1]).toEqual({ action: 'add', path: `${GF}/cv.pdf`, kept: `${GF}/CV.pdf` });
  });

  it('Skip a Folder…: the folder joins the site’s ignore list; the next preview has neither its groups nor its files', async () => {
    const t = await service();
    expect(await t.service.sync.ignoreList('site_acme')).toEqual({ exists: false, entries: [] });
    const added = await t.service.sync.ignoreAdd('site_acme', 'wp-content/uploads/gravity_forms/');
    expect(added).toEqual({
      added: true,
      line: '/wp-content/uploads/gravity_forms/',
      list: { exists: true, entries: [{ line: 1, text: '/wp-content/uploads/gravity_forms/', path: 'wp-content/uploads/gravity_forms/' }] },
    });
    // The same folder again (or without its slash): nothing added.
    expect((await t.service.sync.ignoreAdd('site_acme', 'wp-content/uploads/gravity_forms/')).added).toBe(false);
    const err = await failure(t.service.sync.plan({ ...pull, files: { paths: [] } }));
    expect(nameCollisionDetails(err)?.groups).toEqual([['wp-content/uploads/2025/03/Logo.png', 'wp-content/uploads/2025/03/logo.png']]);
    // The plan's filters carry the rule (source .navette-ignore), and its files under the folder are left out.
    await t.service.sync.ignoreAdd('site_acme', 'wp-content/uploads/2025/03/');
    const plan = await t.service.sync.plan({ ...pull, files: { paths: [] } });
    expect(plan.files?.ignoreFiles).toEqual(['.navette-ignore']);
    expect(plan.files?.filters).toEqual(expect.arrayContaining([{ type: 'exclude', pattern: '/wp-content/uploads/gravity_forms/', source: '.navette-ignore' }]));
    expect(alwaysExcludedPatterns(plan.files!)).not.toContain('/wp-content/uploads/gravity_forms/');
    expect(plan.files?.entries.some((e) => e.path.startsWith('wp-content/uploads/gravity_forms/') || e.path.startsWith('wp-content/uploads/2025/03/'))).toBe(false);
    // Remove: back to the collision.
    expect(await t.service.sync.ignoreRemove('site_acme', 'wp-content/uploads/2025/03')).toMatchObject({ removed: true, list: { entries: [{ path: 'wp-content/uploads/gravity_forms/' }] } });
    expect(nameCollisionDetails(await failure(t.service.sync.plan({ ...pull, files: { paths: [] } })))?.groups).toHaveLength(1);
    expect((await t.service.sync.ignoreRemove('site_acme', 'wp-content/nothing')).removed).toBe(false);
    // Patterns are refused (edit the file for those), with core's code.
    await expect(t.service.sync.ignoreAdd('site_acme', '*.log')).rejects.toMatchObject({ code: 'IGNORE_PATH_INVALID' });
  });

  it('T127: a top-level path needs its acknowledgement: refused in plain words without it, added with it', async () => {
    const t = await service();
    for (const p of ['wp-content/', 'WP-Content', 'debug.log']) {
      await expect(t.service.sync.ignoreAdd('site_acme', p)).rejects.toMatchObject({
        code: 'IGNORE_TOP_LEVEL',
        message: `${p} is at the top of the site folder: every later pull and push of this site would leave it out, with everything in it. Navette adds it only once you confirm that.`,
      });
    }
    expect(await t.service.sync.ignoreList('site_acme')).toEqual({ exists: false, entries: [] });
    expect((await t.service.sync.ignoreAdd('site_acme', 'WP-Content/', { topLevel: true })).line).toBe('/WP-Content/');
    // Deeper paths need none; removing needs none.
    expect((await t.service.sync.ignoreAdd('site_acme', 'wp-content/cache/')).added).toBe(true);
    expect((await t.service.sync.ignoreRemove('site_acme', 'WP-Content/')).removed).toBe(true);
  });

  it('Skip a Folder… on a set of folders: both spellings as folder rules; the next preview no longer finds it', async () => {
    const t = await service();
    const themes = { ...pull, files: { paths: ['wp-content/themes'] } };
    const err = await failure(t.service.sync.plan(themes));
    const [option] = syncProblem('SYNC_NAME_COLLISION', 'ssh', { direction: 'pull', details: err?.details })?.skipOptions ?? [];
    expect(option?.rules).toEqual(['wp-content/themes/acme/Fonts/', 'wp-content/themes/acme/fonts/']);
    for (const rule of option!.rules) await t.service.sync.ignoreAdd('site_acme', rule);
    const plan = await t.service.sync.plan(themes);
    expect(plan.files?.nameCollisions).toBeUndefined();
    expect(plan.files?.filters).toEqual(expect.arrayContaining([{ type: 'exclude', pattern: '/wp-content/themes/acme/Fonts/', source: '.navette-ignore' }]));
  });

  it('SFTP/FTP pull (engine T126): an ignored name leaves its other spellings out too, with core’s WARN; never over SSH', async () => {
    const sftp: Site['environments'][number] = {
      id: 'env_sftp',
      name: 'shared host',
      host: { type: 'sftp', host: 'files.acme.invalid', user: 'acme', root: '/var/www/acme', secretRef: 'keychain:navette.sftp/acme@files.acme.invalid:22', publicUrl: 'https://acme.example' },
    };
    const t = await createTestService({
      sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg'), sftp])],
      running: ['site_acme'],
      syncEnv: { [DEMO_SYNC_SCENARIO_ENV]: 'name-collision' },
    });
    await t.service.sync.ignoreAdd('site_acme', 'wp-content/uploads/2025/03/Logo.png');
    await t.service.sync.ignoreAdd('site_acme', 'wp-content/themes/acme/Fonts/');
    const warnsOf = async (envId: string, paths: string[]) => {
      const before = new Set((await t.service.jobs.list()).map((j) => j.id));
      await failure(t.service.sync.plan({ ...pull, envId, files: { paths } }));
      const job = (await t.service.jobs.list()).find((j) => j.kind === 'sync.plan' && !before.has(j.id));
      return t.service.hub.events(job!.id).flatMap((e) => (e.type === 'log' && / is the same name on this Mac as the excluded /.test(e.message) ? [e.message] : []));
    };
    expect(await warnsOf('env_sftp', [])).toEqual(['wp-content/uploads/2025/03/logo.png is the same name on this Mac as the excluded wp-content/uploads/2025/03/Logo.png: left out']);
    // A folder: shown with its slash, as core does.
    expect(await warnsOf('env_sftp', ['wp-content/themes'])).toEqual(['wp-content/themes/acme/fonts/ is the same name on this Mac as the excluded wp-content/themes/acme/Fonts/: left out']);
    // SSH/WP Engine: rsync sends it as an update under the local spelling (backed up): no such warning.
    expect(await warnsOf('env_stg', [])).toEqual([]);
  });

  it('a Local import not set up yet: Local’s folder is never written', async () => {
    const t = await createTestService({
      sites: (fx) => [{ ...sites(fx)[0]!, importedFrom: { tool: 'local', localSiteId: fx.local.acme, localDomain: 'acme.local' } }],
      setup: { site_acme: 'not-set-up' },
    });
    await expect(t.service.sync.ignoreAdd('site_acme', 'wp-content/cache/')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await expect(t.service.sync.ignoreList('site_acme')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
    await expect(t.service.sync.ignoreRemove('site_acme', 'wp-content/cache/')).rejects.toMatchObject({ code: 'SITE_NOT_SET_UP' });
  });
});

describe('the demo’s copies of core (engine T122/T126)', () => {
  it('collisionFolders: groups of files only, never the docroot nor a top-level folder, the shallowest 200', () => {
    const forms = 'wp-content/uploads/gravity_forms';
    expect(
      demoCollisionFolders([
        { paths: ['wp-content/Plugins', 'wp-content/plugins'], kind: 'folders' },
        { paths: [`${forms}/Docs`, `${forms}/docs`], kind: 'mixed' },
        { paths: [`${forms}/CV.pdf`, `${forms}/cv.pdf`], kind: 'files' },
        { paths: ['Readme.txt', 'readme.txt'], kind: 'files' },
        { paths: ['wp-content/Readme.txt', 'wp-content/readme.txt'], kind: 'files' },
      ]),
    ).toEqual([
      { path: 'wp-content/uploads', groups: 1 },
      { path: forms, groups: 1 },
    ]);
    const many = Array.from({ length: 150 }, (_, i) => ({ paths: [`up/f${String(i).padStart(3, '0')}/sub/A`, `up/f${String(i).padStart(3, '0')}/sub/a`], kind: 'files' as const }));
    const folders = demoCollisionFolders(many);
    expect(folders).toHaveLength(200);
    expect(folders.filter((f) => f.path.split('/').length === 2)).toHaveLength(150);
  });

  it('T127: a demo set whose files have the same time keeps the first by name (UTF-8 byte order), as core', () => {
    const all = demoCollisionCandidates({ slug: 'acme' } as Site, []);
    const ties = all.filter((g) => g.sameTime);
    expect(ties.map((g) => g.paths)).toEqual([[`${GF}/CV.pdf`, `${GF}/cv.pdf`]]);
    for (const g of ties) expect(g.newest).toBe(g.paths[0]);
  });

  it('core’s wording, word for word (drift guard on core’s source)', async () => {
    const source = async (file: string) => readFile(new URL(`../../../packages/core/src/${file}`, import.meta.url), 'utf8');
    const names = await source('transports/shared/local-names.ts');
    // SYNC_NAME_COLLISION (the demo's message is checked in full above).
    expect(names).toContain("set(s) of names that differ only by case or accent: ${listed}${paths.length > SHOWN ? '; ...' : ''}. Each set is one file on this Mac, so nothing changed on either side. ${fix}`");
    expect(names).toContain("'Keep the newest of each, or exclude the folder, then preview again'");
    expect(names).toContain("'Exclude the folder (or rename them on the server), then preview again'");
    // The plan's and the run's "Left out …" lines (the demo's are checked in full above).
    const engine = await source('sync/engine.ts');
    expect(engine).toContain("`Left out ${s.path}: same name as ${s.kept ?? 'another file'} on this Mac, ${sameTime.has(s.path) ? 'which has the same time and comes first by name' : 'which is newer'}`");
    expect(engine).toContain("`Left out ${s.path}: same name as ${s.kept ?? 'another file'} on this Mac, which is kept`");
    // T129: its cap, as the demo's and the preview's (leftOutNotListed); the groups' tie (engine T128).
    expect(engine).toContain('const LEFT_OUT_WARNINGS = 50;');
    expect(engine).toContain('if (skipped.length > LEFT_OUT_WARNINGS) out.push(`…and ${skipped.length - LEFT_OUT_WARNINGS} more`);');
    expect(names).toContain('...(g.some((p) => p !== kept && mtimeOf(p) === mtimeOf(kept)) ? { tie: true as const } : {})');
    // The WARN for another spelling of an excluded name (SFTP/FTP pulls).
    const bridged = await source('transports/shared/bridged-transport.ts');
    expect(bridged).toContain('ctx.warn(`${o.shown} is the same name on this Mac as the excluded ${o.excluded}: left out`)');
    expect(excludedSpellingWarning('a/docs/', 'a/Docs/')).toBe('a/docs/ is the same name on this Mac as the excluded a/Docs/: left out');
  });
});

describe('real backend: core’s .navette-ignore helpers on a scratch docroot', () => {
  it('T127: the sheet refuses (ignorePathProblem) exactly the paths core refuses (IGNORE_PATH_INVALID)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-ignore-rules-'));
    try {
      const docroot = path.join(dir, 'public');
      await mkdir(docroot, { recursive: true });
      const backend = new CoreSyncBackend({ dataDir: path.join(dir, 'data'), localTarget: () => ({}) as never });
      const site = { id: 'site_x', docroot } as Site;
      const cases = [
        'wp-content/uploads/a/',
        'wp-content/uploads/gallery[old]/',
        'a*',
        'a?b',
        'a\\b',
        'Scans\u00a0',
        'Scans\u00a0/',
        'Scans ',
        'Scans\u00a0 ',
        'Scans\u2003',
        'Scans\u3000',
        'a//b',
        './a',
        'a/../b',
        'a\u0007b',
        'Lettre-pre\u0301sentation/',
        'a b/c d',
      ];
      for (const p of cases) {
        const core = await backend.ignoreAdd(site, p).then(
          () => 'ok',
          (e: { code?: string }) => e.code,
        );
        expect(core === 'IGNORE_PATH_INVALID', JSON.stringify(p)).toBe(ignorePathProblem(p) !== undefined);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  let base: string | undefined;
  afterAll(async () => {
    if (base) await rm(base, { recursive: true, force: true });
  });

  it('adds, lists and removes anchored paths; comments stay; no absolute path in the view', async () => {
    base = await mkdtemp(path.join(tmpdir(), 'navette-ignore-'));
    const docroot = path.join(base, 'site', 'public');
    await mkdir(docroot, { recursive: true });
    await writeFile(path.join(docroot, '.navette-ignore'), '# kept comment\n*.log\n');
    const backend = new CoreSyncBackend({ dataDir: path.join(base, 'data'), localTarget: () => ({}) as never });
    const site = { id: 'site_x', docroot } as Site;
    expect(await backend.ignoreAdd(site, 'wp-content/uploads/gravity_forms/')).toEqual({ added: true, line: '/wp-content/uploads/gravity_forms/' });
    expect(await readFile(path.join(docroot, '.navette-ignore'), 'utf8')).toBe('# kept comment\n*.log\n/wp-content/uploads/gravity_forms/\n');
    const list = await backend.ignoreList(site);
    expect(list).toEqual({
      exists: true,
      entries: [
        { line: 2, text: '*.log' },
        { line: 3, text: '/wp-content/uploads/gravity_forms/', path: 'wp-content/uploads/gravity_forms/' },
      ],
    });
    expect(JSON.stringify(list)).not.toContain(base);
    expect(await backend.ignoreRemove(site, 'wp-content/uploads/gravity_forms')).toEqual({ removed: true });
    expect(await readFile(path.join(docroot, '.navette-ignore'), 'utf8')).toBe('# kept comment\n*.log\n');
  });
});
