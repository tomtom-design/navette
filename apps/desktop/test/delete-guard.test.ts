/*
 * Delete Site safety rules (T72, src/main/service/delete-guard.ts): every folder rule and every DDEV rule
 * refuses on its own, and a plain site folder passes. Pure: synthetic paths, nothing on disk.
 */
import { describe, expect, it } from 'vitest';
import { checkDdevProject, checkTrashFolder, HOME_FOLDERS, isInside, overlaps } from '../src/main/service/delete-guard.js';
import type { DdevGuardInput, FolderGuardInput } from '../src/main/service/delete-guard.js';

const HOME = '/Users/demo';
const ROOT = `${HOME}/Sites/Navette/atelier-nord`;

function folder(patch: Partial<FolderGuardInput> = {}): FolderGuardInput {
  return {
    root: ROOT,
    realRoot: ROOT,
    rootIsSymlink: false,
    home: HOME,
    dataDir: `${HOME}/Library/Application Support/Navette`,
    sitesRoot: `${HOME}/Sites/Navette`,
    localDataDir: `${HOME}/Library/Application Support/Local`,
    localSites: [`${HOME}/Local Sites`, `${HOME}/Local Sites/atelier-nord`, `${HOME}/Local Sites/harbor-bakery`],
    copiedFrom: `${HOME}/Local Sites/atelier-nord`,
    otherSites: [{ name: 'Harbor Bakery', root: `${HOME}/Sites/Navette/harbor-bakery` }],
    ...patch,
  };
}

const rule = (input: FolderGuardInput) => checkTrashFolder(input)?.rule;

describe('delete guard: the folder that goes to the Trash', () => {
  it('a site folder of its own passes (siblings of other sites and of Local sites are fine)', () => {
    expect(checkTrashFolder(folder())).toBeUndefined();
    expect(checkTrashFolder(folder({ realRoot: '/private/tmp/scratch/navette-e2e-del-x', root: '/tmp/scratch/navette-e2e-del-x' }))).toBeUndefined();
  });

  it('not-absolute and not-normalized: only a plain absolute path', () => {
    expect(rule(folder({ root: 'Sites/atelier-nord' }))).toBe('not-absolute');
    expect(rule(folder({ root: `${HOME}/Sites/Navette/../Navette/atelier-nord` }))).toBe('not-normalized');
    expect(rule(folder({ root: `${ROOT}/` }))).toBe('not-normalized');
  });

  it('symlink: the root itself must be a real folder', () => {
    expect(rule(folder({ rootIsSymlink: true }))).toBe('symlink');
  });

  it('filesystem-root: / and a volume', () => {
    expect(rule(folder({ root: '/', realRoot: '/' }))).toBe('filesystem-root');
    expect(rule(folder({ root: '/Volumes/Work', realRoot: '/Volumes/Work' }))).toBe('filesystem-root');
    expect(rule(folder({ root: '/Volumes', realRoot: '/Volumes' }))).toBe('filesystem-root');
  });

  it('home: the home folder or any folder holding it', () => {
    expect(rule(folder({ root: HOME, realRoot: HOME }))).toBe('home');
    expect(rule(folder({ root: '/Users', realRoot: '/Users' }))).toBe('home');
  });

  it('user-folder: a standard folder of home itself, and anything inside ~/Library, ~/.Trash, ~/.ssh, ~/.ddev', () => {
    for (const name of HOME_FOLDERS) {
      const p = `${HOME}/${name}`;
      expect(rule(folder({ root: p, realRoot: p, sitesRoot: undefined, localSites: [] })), name).toBe('user-folder');
    }
    for (const p of [`${HOME}/Library/Caches/x`, `${HOME}/.Trash/old-site`, `${HOME}/.ssh/x`, `${HOME}/.ddev/commands`]) {
      expect(rule(folder({ root: p, realRoot: p })), p).toBe('user-folder');
    }
    // A folder inside Documents is a folder like any other.
    expect(rule(folder({ root: `${HOME}/Documents/sites/acme`, realRoot: `${HOME}/Documents/sites/acme` }))).toBeUndefined();
  });

  it('system: inside a system folder', () => {
    for (const p of ['/System/Library/x', '/Library/WebServer/Documents', '/Applications/Navette.app', '/usr/local/sites/x', '/private/etc/x', '/opt/homebrew/var/www']) {
      expect(rule(folder({ root: p, realRoot: p })), p).toBe('system');
    }
  });

  it('navette-data: inside Navette’s data folder, or holding it', () => {
    const data = `${HOME}/scratch/navette-data`;
    expect(rule(folder({ dataDir: data, root: `${data}/sites/x`, realRoot: `${data}/sites/x` }))).toBe('navette-data');
    expect(rule(folder({ dataDir: `${ROOT}/data` }))).toBe('navette-data');
  });

  it('sites-folder: Navette’s sites folder itself, or a folder holding it', () => {
    expect(rule(folder({ root: `${HOME}/Sites/Navette`, realRoot: `${HOME}/Sites/Navette` }))).toBe('sites-folder');
    expect(rule(folder({ sitesRoot: `${ROOT}/all-sites` }))).toBe('sites-folder');
  });

  it('local-data: overlapping Local’s data folder', () => {
    expect(rule(folder({ localDataDir: `${ROOT}/Local` }))).toBe('local-data');
  });

  it('copied-from: the Local site it was copied from (the frozen backup), either way', () => {
    expect(rule(folder({ copiedFrom: ROOT, localSites: [] }))).toBe('copied-from');
    expect(rule(folder({ copiedFrom: `${ROOT}/app`, localSites: [] }))).toBe('copied-from');
    expect(rule(folder({ copiedFrom: `${HOME}/Sites/Navette`, sitesRoot: undefined, localSites: [] }))).toBe('copied-from');
  });

  it('local-site: inside a Local site or Local’s default sites folder, or holding one', () => {
    expect(rule(folder({ copiedFrom: undefined, root: `${HOME}/Local Sites/harbor-bakery`, realRoot: `${HOME}/Local Sites/harbor-bakery` }))).toBe('local-site');
    expect(rule(folder({ copiedFrom: undefined, root: `${HOME}/Local Sites/new`, realRoot: `${HOME}/Local Sites/new` }))).toBe('local-site');
    expect(rule(folder({ copiedFrom: undefined, localSites: [`${ROOT}/old-local-site`] }))).toBe('local-site');
  });

  it('other-site: inside another registry site, or holding one', () => {
    expect(rule(folder({ otherSites: [{ name: 'Parent', root: `${HOME}/Sites/Navette` }], sitesRoot: undefined }))).toBe('other-site');
    expect(rule(folder({ otherSites: [{ name: 'Nested', root: `${ROOT}/nested` }] }))).toBe('other-site');
    expect(checkTrashFolder(folder({ otherSites: [{ name: 'Nested', root: `${ROOT}/nested` }] }))?.message).toContain('Nested');
  });

  it('the realpath is what counts: a root reached through a symlinked parent that resolves into Local is refused', () => {
    expect(rule(folder({ root: `${HOME}/link/site`, realRoot: `${HOME}/Local Sites/harbor-bakery`, copiedFrom: undefined }))).toBe('local-site');
  });

  it('isInside / overlaps compare whole path components', () => {
    expect(isInside('/a/b', '/a')).toBe(true);
    expect(isInside('/a', '/a')).toBe(true);
    expect(isInside('/ab', '/a')).toBe(false);
    expect(overlaps('/a', '/a/b')).toBe(true);
    expect(overlaps('/a/c', '/a/b')).toBe(false);
  });

  it('isInside: a folder whose name only starts with two dots (“..old”) is inside; a real “..” segment is not (T101)', () => {
    expect(isInside('/s/a/..old/x', '/s/a')).toBe(true);
    expect(isInside('/s/a/..', '/s/a')).toBe(false);
    expect(isInside('/s/..a', '/s/a')).toBe(false);
    expect(isInside('/s', '/s/a')).toBe(false);
    expect(overlaps('/s/a', '/s/a/..archive/b')).toBe(true);
  });

  it('the rules see through a “..name” folder: another site, a Local site or ~/Library inside one is still refused (T101)', () => {
    expect(rule(folder({ otherSites: [{ name: 'Archived', root: `${ROOT}/..archive/b` }] }))).toBe('other-site');
    expect(rule(folder({ copiedFrom: undefined, localSites: [`${ROOT}/..old/local-site`] }))).toBe('local-site');
    const lib = `${HOME}/Library/..x/site`;
    expect(rule(folder({ root: lib, realRoot: lib }))).toBe('user-folder');
    const opt = '/opt/..x/site';
    expect(rule(folder({ root: opt, realRoot: opt }))).toBe('system');
  });

  it('copied-from: another site’s “Copied from” folder (its frozen Local backup) is refused too, either way (T101)', () => {
    const other = { name: 'Harbor Bakery', root: `${HOME}/Sites/Navette/harbor-bakery` };
    // The folder holds it…
    const holds = checkTrashFolder(folder({ otherSites: [{ ...other, copiedFrom: `${ROOT}/old-local` }] }));
    expect(holds?.rule).toBe('copied-from');
    expect(holds?.message).toContain('Harbor Bakery');
    // …is it…
    expect(rule(folder({ copiedFrom: undefined, localSites: [], otherSites: [{ ...other, copiedFrom: ROOT }] }))).toBe('copied-from');
    // …or sits inside it.
    expect(rule(folder({ sitesRoot: undefined, localSites: [], otherSites: [{ ...other, copiedFrom: `${HOME}/Sites/Navette` }] }))).toBe('copied-from');
    // A sibling is fine.
    expect(checkTrashFolder(folder({ otherSites: [{ ...other, copiedFrom: `${HOME}/Sites/Navette/harbor-old` }] }))).toBeUndefined();
  });
});

function ddev(patch: Partial<DdevGuardInput> = {}): DdevGuardInput {
  return {
    realRoot: ROOT,
    expectedName: 'atelier-nord',
    navetteProject: true,
    listed: [
      { name: 'atelier-nord', approot: ROOT },
      { name: 'harbor-bakery', approot: `${HOME}/Sites/Navette/harbor-bakery` },
    ],
    described: { name: 'atelier-nord', approot: ROOT },
    requireDescribed: true,
    ...patch,
  };
}

describe('delete guard: the DDEV project that gets removed', () => {
  it('this site’s own project passes; not listed yet passes before the start', () => {
    expect(checkDdevProject(ddev())).toBeUndefined();
    expect(checkDdevProject(ddev({ listed: [], described: undefined, requireDescribed: false }))).toBeUndefined();
  });

  it('ddev-not-navette: no .ddev/navette.json in the folder', () => {
    expect(checkDdevProject(ddev({ navetteProject: false }))?.rule).toBe('ddev-not-navette');
  });

  it('ddev-name-elsewhere: the project name belongs to another folder', () => {
    expect(checkDdevProject(ddev({ listed: [{ name: 'atelier-nord', approot: `${HOME}/Local Sites/atelier-nord` }] }))?.rule).toBe('ddev-name-elsewhere');
  });

  it('ddev-other-project: DDEV knows the folder under another name', () => {
    expect(checkDdevProject(ddev({ listed: [{ name: 'client-site', approot: ROOT }] }))?.rule).toBe('ddev-other-project');
  });

  it('ddev-nested-project: another listed project inside the site folder (its files would go to the Trash with it) (T101)', () => {
    const nested = { name: 'styleguide', approot: `${ROOT}/tools/styleguide` };
    const r = checkDdevProject(ddev({ listed: [...ddev().listed, nested] }));
    expect(r?.rule).toBe('ddev-nested-project');
    expect(r?.message).toContain('styleguide');
    expect(r?.message).toContain(`${ROOT}/tools/styleguide`);
    // Before the start (not described yet) too; a sibling project is fine.
    expect(checkDdevProject(ddev({ listed: [nested], described: undefined, requireDescribed: false }))?.rule).toBe('ddev-nested-project');
    expect(checkDdevProject(ddev({ listed: [...ddev().listed, { name: 'sibling', approot: `${ROOT}-old` }] }))).toBeUndefined();
  });

  it('ddev-describe-missing / mismatch: `ddev` in the folder must act on this project', () => {
    expect(checkDdevProject(ddev({ described: undefined }))?.rule).toBe('ddev-describe-missing');
    expect(checkDdevProject(ddev({ described: { name: 'atelier-nord', approot: `${HOME}/Sites/Navette` } }))?.rule).toBe('ddev-describe-mismatch');
    expect(checkDdevProject(ddev({ described: { name: 'parent-project', approot: ROOT } }))?.rule).toBe('ddev-describe-mismatch');
  });
});
