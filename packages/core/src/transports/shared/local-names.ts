/*
 * How the local disk compares file names. APFS as macOS formats it by default is case-insensitive and
 * normalization-insensitive: `Logo.png` and `logo.png`, or an accented name in NFC and in NFD, are ONE file
 * there, while SFTP/FTP servers are taken as byte-exact (case-sensitive) and can hold both.
 *
 * The rules are detected per volume (cached by device id), never assumed, and without writing in the
 * docroot: existing names first, else a probe file next to it (see detectLocalNameRules).
 * When the local side is insensitive, the SFTP/FTP file trees compare names on folded keys (nameFold):
 * a source/destination pair that maps to one local file is one entry (updated in place, never added and
 * then deleted), and names on one side that fold to the same key refuse the sync (SYNC_NAME_COLLISION,
 * nameCollisionError), unless a pull asks `keep-newest` (contract sync-name-collisions) and every such
 * group holds only files: each group then keeps its newest file (keepNewest) and the others are left out.
 * A pull also leaves out every other spelling of a path the sync's rules exclude (excludedSpellings, T126).
 *
 * Folding (documented choice): NFC when the disk is normalization-insensitive, then `toLowerCase()` (and
 * NFC again) when it is case-insensitive. It is close to, not identical with, APFS's own case folding: a
 * few characters fold differently (sharp s, Greek final sigma...), which can only make a pair look distinct
 * that APFS would merge; such names are vanishingly rare in WordPress trees.
 *
 * This file is ASCII on purpose: accented test names are built with String.fromCharCode, so no editor can
 * re-normalize them.
 */
import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { CollisionFolder, NameCollisionGroup } from '../types.js';
import type { EntryKind, ExcludedEntry, Manifest } from './tree.js';

export interface LocalNameRules {
  /** `A` and `a` are the same name. */
  caseInsensitive: boolean;
  /** NFC and NFD spellings of a name are the same name. */
  normalizationInsensitive: boolean;
}

/** Fallback when nothing can tell (see detectLocalNameRules): the macOS default, the conservative side here. */
const MACOS_DEFAULT: LocalNameRules = { caseInsensitive: true, normalizationInsensitive: true };

/** e acute (NFC) and its NFD spelling (e + combining acute). */
const E_ACUTE = String.fromCharCode(0xe9);
const E_ACUTE_NFD = `e${String.fromCharCode(0x301)}`;

/** Detected rules by device id (st_dev); only answers that did not fall back to the default. */
const byVolume = new Map<number, LocalNameRules>();

/** `name` with its ASCII letters' case swapped (undefined when it has none). */
function caseSwapped(name: string): string | undefined {
  if (!/[A-Za-z]/.test(name)) return undefined;
  return name.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
}

/** `name` in its other Unicode normalization form (undefined when NFC and NFD spell it the same). */
function otherForm(name: string): string | undefined {
  const nfd = name.normalize('NFD');
  if (nfd !== name) return nfd;
  const nfc = name.normalize('NFC');
  return nfc !== name ? nfc : undefined;
}

/**
 * Whether `alt` names the same entry as `name` in `dir` (same dev + inode): true = insensitive, false =
 * sensitive (missing, or another entry), undefined = `name` itself is gone (cannot tell).
 */
async function sameEntry(dir: string, name: string, alt: string): Promise<boolean | undefined> {
  const [a, b] = await Promise.all([lstat(path.join(dir, name)).catch(() => undefined), lstat(path.join(dir, alt)).catch(() => undefined)]);
  if (!a) return undefined;
  return b !== undefined && b.dev === a.dev && b.ino === a.ino;
}

interface Undecided {
  caseInsensitive?: boolean | undefined;
  normalizationInsensitive?: boolean | undefined;
}

/** What existing names decide: `dir` itself (looked up in its parent, same volume only), then its entries. Read-only. */
async function fromExistingNames(dir: string, dev: number): Promise<Undecided> {
  const out: Undecided = {};
  const parent = path.dirname(dir);
  const candidates: Array<{ dir: string; name: string }> = [];
  if (parent !== dir && (await stat(parent).catch(() => undefined))?.dev === dev) candidates.push({ dir: parent, name: path.basename(dir) });
  for (const name of await readdir(dir).catch(() => [] as string[])) candidates.push({ dir, name });
  for (const c of candidates) {
    if (out.caseInsensitive === undefined) {
      const alt = caseSwapped(c.name);
      if (alt !== undefined) out.caseInsensitive = await sameEntry(c.dir, c.name, alt);
    }
    if (out.normalizationInsensitive === undefined) {
      const alt = otherForm(c.name);
      if (alt !== undefined) out.normalizationInsensitive = await sameEntry(c.dir, c.name, alt);
    }
    if (out.caseInsensitive !== undefined && out.normalizationInsensitive !== undefined) break;
  }
  return out;
}

/**
 * A probe file in `dir`'s parent (outside the docroot, so a leftover is never synced), on the same volume
 * only, looked up under a case-swapped and an NFD spelling. Undefined when it cannot run there.
 */
async function probeNextTo(dir: string, dev: number): Promise<LocalNameRules | undefined> {
  const parent = path.dirname(dir);
  if (parent === dir || (await stat(parent).catch(() => undefined))?.dev !== dev) return undefined;
  const stem = `.navette-names-${randomBytes(4).toString('hex')}-`;
  const name = `${stem}X${E_ACUTE}`;
  const fh = await open(path.join(parent, name), 'wx', 0o600).catch(() => undefined);
  if (!fh) return undefined;
  try {
    await fh.close();
    const ci = await sameEntry(parent, name, `${stem}x${E_ACUTE}`);
    const ni = await sameEntry(parent, name, `${stem}X${E_ACUTE_NFD}`);
    return ci === undefined || ni === undefined ? undefined : { caseInsensitive: ci, normalizationInsensitive: ni };
  } finally {
    await unlink(path.join(parent, name)).catch(() => undefined);
  }
}

/**
 * Detect the name rules of the volume holding `dir` (the local docroot) without writing in it: an existing
 * name at or under `dir` with an ASCII letter is looked up case-swapped, one that NFC and NFD spell
 * differently in its other form (same dev + inode = insensitive). What no existing name decides comes from
 * a probe file in the parent directory (same volume), else the macOS default. `source`: `names` (read
 * only), `probe` (the parent probe was needed), `default` (the macOS default was used: not cached).
 */
export async function detectLocalNameRules(dir: string): Promise<{ rules: LocalNameRules; source: 'names' | 'probe' | 'default' }> {
  const { dev } = await stat(dir);
  const found = await fromExistingNames(dir, dev);
  if (found.caseInsensitive !== undefined && found.normalizationInsensitive !== undefined) {
    return { rules: { caseInsensitive: found.caseInsensitive, normalizationInsensitive: found.normalizationInsensitive }, source: 'names' };
  }
  const probed = await probeNextTo(dir, dev);
  const rest = probed ?? MACOS_DEFAULT;
  return {
    rules: {
      caseInsensitive: found.caseInsensitive ?? rest.caseInsensitive,
      normalizationInsensitive: found.normalizationInsensitive ?? rest.normalizationInsensitive,
    },
    source: probed ? 'probe' : 'default',
  };
}

/**
 * Name rules of the volume holding `dir` (an existing directory: the local docroot), detected once per
 * volume (cached by device id) without writing in `dir`. An answer that needed the macOS default is not
 * cached; an error also gives the default.
 */
export async function localNameRules(dir: string): Promise<LocalNameRules> {
  try {
    const { dev } = await stat(dir);
    const cached = byVolume.get(dev);
    if (cached) return cached;
    const { rules, source } = await detectLocalNameRules(dir);
    if (source === 'default') return rules;
    const raced = byVolume.get(dev);
    if (raced) return raced;
    byVolume.set(dev, rules);
    return rules;
  } catch {
    return MACOS_DEFAULT;
  }
}

/** The folding key of the local disk's rules, or undefined when names compare byte for byte. */
export function nameFold(rules: LocalNameRules): ((p: string) => string) | undefined {
  const { caseInsensitive: ci, normalizationInsensitive: ni } = rules;
  if (!ci && !ni) return undefined;
  if (!ci) return (p) => p.normalize('NFC');
  return ni ? (p) => p.normalize('NFC').toLowerCase().normalize('NFC') : (p) => p.toLowerCase();
}

/** Paths in UTF-8 byte order (JS `<` compares UTF-16 code units, which differs above U+FFFF). */
export function utf8Order(a: string, b: string): number {
  return a === b ? 0 : Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/**
 * Paths of a manifest that fold to the same key, by group (each sorted, groups by first path, in UTF-8
 * byte order). Only the topmost clash is listed: `Images/a` and `images/a` are not repeated when `Images`
 * and `images` clash.
 */
export function nameCollisions(manifest: Manifest, fold: (p: string) => string): string[][] {
  const groups = new Map<string, string[]>();
  for (const p of manifest.keys()) {
    const k = fold(p);
    const g = groups.get(k);
    if (g) g.push(p);
    else groups.set(k, [p]);
  }
  const out: string[][] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    // Members under different (clashing) parents are covered by their parents' group.
    if (g.some((p) => parentOf(p) !== parentOf(g[0]!))) continue;
    out.push(g.sort(utf8Order));
  }
  return out.sort((a, b) => utf8Order(a[0]!, b[0]!));
}

/** What the members of a group are (NameCollisionGroup.kind). */
export type NameCollisionKind = NonNullable<NameCollisionGroup['kind']>;

/** `files` when no member is a folder of `manifest` (files, symlinks), `folders` when every one is, else `mixed`. */
export function collisionKind(paths: readonly string[], manifest: Manifest): NameCollisionKind {
  const dirs = paths.filter((p) => manifest.get(p)?.kind === 'dir').length;
  return dirs === 0 ? 'files' : dirs === paths.length ? 'folders' : 'mixed';
}

/** The groups of nameCollisions as NameCollisionGroup (`paths` and `kind`, from `manifest`). */
export function collisionGroups(groups: ReadonlyArray<readonly string[]>, manifest: Manifest): NameCollisionGroup[] {
  return groups.map((g) => ({ paths: [...g], kind: collisionKind(g, manifest) }));
}

/**
 * A pull onto a name-insensitive disk (T126, contract sync-name-collisions): the entries of `manifests` that
 * are the same name on this Mac as a path the sync's rules excluded (`excluded`, from both walks: ignore
 * files, default excludes, path selection), i.e. another spelling of it (or the same name, as another kind
 * of entry than the rule matched). Only the topmost such entries, sorted by path (UTF-8 byte order), each
 * shown with a trailing `/` for a folder and with the excluded path it folds to. Left out with everything
 * below them, they are never added, updated or deleted: otherwise remote `docs/a` next to an excluded `Docs/`
 * would be an "add" that lands in the local `Docs/a`, with no backup.
 */
export function excludedSpellings(
  excluded: readonly ExcludedEntry[],
  manifests: readonly Manifest[],
  fold: (p: string) => string,
): Array<{ path: string; shown: string; excluded: string }> {
  if (excluded.length === 0) return [];
  const shown = (p: string, kind: EntryKind | undefined): string => (kind === 'dir' ? `${p}/` : p);
  const byKey = new Map<string, string>();
  for (const e of [...excluded].sort((x, y) => utf8Order(x.path, y.path))) {
    const k = fold(e.path);
    if (!byKey.has(k)) byKey.set(k, shown(e.path, e.kind));
  }
  const found = new Map<string, { shown: string; excluded: string }>();
  for (const m of manifests) {
    for (const [p, e] of m) {
      if (found.has(p)) continue;
      const ex = byKey.get(fold(p));
      if (ex !== undefined) found.set(p, { shown: shown(p, e.kind), excluded: ex });
    }
  }
  const below = (p: string): boolean => {
    for (let q = parentOf(p); q !== ''; q = parentOf(q)) if (found.has(q)) return true;
    return false;
  };
  return [...found.keys()]
    .filter((p) => !below(p))
    .sort(utf8Order)
    .map((p) => ({ path: p, ...found.get(p)! }));
}

/** Most folders listed for collision groups (CollisionFolder; the shallowest are kept). */
export const COLLISION_FOLDERS_MAX = 200;

/**
 * The folders holding groups of files (`kind: 'files'`; a group holding a folder is resolved by leaving out
 * that folder, never its parent): each group's parent and every ancestor, with the number of groups at or
 * below it, sorted by path (UTF-8 byte order). Neither the docroot nor a top-level folder (no `/`, e.g.
 * `wp-content`: leaving it out would skip almost the whole site). At most COLLISION_FOLDERS_MAX: the
 * shallowest are kept.
 */
export function collisionFolders(groups: ReadonlyArray<Pick<NameCollisionGroup, 'paths' | 'kind'>>): CollisionFolder[] {
  const counts = new Map<string, number>();
  for (const g of groups) {
    if (g.kind !== 'files') continue;
    for (let q = parentOf(g.paths[0] ?? ''); q.includes('/'); q = parentOf(q)) counts.set(q, (counts.get(q) ?? 0) + 1);
  }
  const depth = (p: string): number => p.split('/').length;
  return [...counts]
    .map(([path, n]) => ({ path, groups: n }))
    .sort((a, b) => depth(a.path) - depth(b.path) || utf8Order(a.path, b.path))
    .slice(0, COLLISION_FOLDERS_MAX)
    .sort((a, b) => utf8Order(a.path, b.path));
}

/** Whether every member of every group is a regular file of `manifest`: what `keep-newest` can resolve. */
export function collisionsResolvable(groups: ReadonlyArray<readonly string[]>, manifest: Manifest): boolean {
  return groups.every((g) => g.every((p) => manifest.get(p)?.kind === 'file'));
}

/** Groups resolved for a `keep-newest` pull: each left-out path with the kept file in its place. */
export interface CollisionResolution {
  groups: NameCollisionGroup[];
  /** Left-out path -> its kept file; `sameTime`: the kept file has the same time (kept by name order). */
  leftOut: Map<string, { kept: string; sameTime: boolean }>;
}

/**
 * `keep-newest`: each group (members sorted in UTF-8 byte order, all files: collisionsResolvable) keeps the
 * member with the newest `mtimeOf`; a tie goes to the first path.
 */
export function keepNewest(groups: ReadonlyArray<readonly string[]>, mtimeOf: (p: string) => number): CollisionResolution {
  const out: CollisionResolution = { groups: [], leftOut: new Map() };
  for (const g of groups) {
    let kept = g[0]!;
    for (const p of g) if (mtimeOf(p) > mtimeOf(kept)) kept = p;
    out.groups.push({ paths: [...g], kind: 'files', kept, ...(g.some((p) => p !== kept && mtimeOf(p) === mtimeOf(kept)) ? { tie: true as const } : {}) });
    for (const p of g) if (p !== kept) out.leftOut.set(p, { kept, sameTime: mtimeOf(p) === mtimeOf(kept) });
  }
  return out;
}

/** Whether two lists of groups are the same groups (same members, same `kept`). */
export function sameNameCollisions(a: readonly NameCollisionGroup[], b: readonly NameCollisionGroup[]): boolean {
  const key = (gs: readonly NameCollisionGroup[]): string =>
    JSON.stringify(gs.map((g) => [[...g.paths].sort(utf8Order), g.kept ?? null]).sort((x, y) => utf8Order(x[0]![0] ?? '', y[0]![0] ?? '')));
  return key(a) === key(b);
}

/**
 * The resolution a planned apply uses: the groups found now must be the plan's (`planned`, same members);
 * each keeps the plan's `kept`, whatever the times say now. Undefined when the groups differ.
 */
export function plannedResolution(groups: ReadonlyArray<readonly string[]>, planned: readonly NameCollisionGroup[]): CollisionResolution | undefined {
  const byMembers = new Map(planned.map((g) => [JSON.stringify([...g.paths].sort(utf8Order)), g.kept]));
  if (byMembers.size !== groups.length) return undefined;
  const out: CollisionResolution = { groups: [], leftOut: new Map() };
  for (const g of groups) {
    const kept = byMembers.get(JSON.stringify(g));
    if (kept === undefined || !g.includes(kept)) return undefined;
    out.groups.push({ paths: [...g], kind: 'files', kept });
    for (const p of g) if (p !== kept) out.leftOut.set(p, { kept, sameTime: false });
  }
  return out;
}

const SHOWN = 10;

/**
 * SYNC_NAME_COLLISION for the groups found on each side (`label` names the side in the message, `manifest`
 * is the side's listing, for each group's kind). Details: `paths` (the groups' members, for older readers),
 * `groups` (with `kind`, no `kept`), `folders` (collisionFolders: from groups of files only) and
 * `resolvable` (a pull where every group holds only files: `keep-newest` would resolve it).
 */
export function nameCollisionError(sides: ReadonlyArray<{ label: string; groups: string[][]; manifest: Manifest }>, resolvable: boolean): NavetteError {
  const found = sides.filter((s) => s.groups.length > 0);
  const paths = found.flatMap((s) => s.groups);
  const groups = found.flatMap((s) => collisionGroups(s.groups, s.manifest));
  const where = found.map((s) => s.label).join(' and ');
  const listed = paths
    .slice(0, SHOWN)
    .map((g) => g.join(' / '))
    .join('; ');
  const fix = resolvable
    ? 'Keep the newest of each, or exclude the folder, then preview again'
    : 'Exclude the folder (or rename them on the server), then preview again';
  return new NavetteError(
    'SYNC_NAME_COLLISION',
    `${where} has ${paths.length} set(s) of names that differ only by case or accent: ${listed}${paths.length > SHOWN ? '; ...' : ''}. Each set is one file on this Mac, so nothing changed on either side. ${fix}`,
    { details: { paths, groups, folders: collisionFolders(groups), resolvable } },
  );
}

/**
 * SYNC_NAME_COLLISION (nameCollisionError, `resolvable` false unless given) when either manifest holds
 * names the local disk would store as one file; `labels` name the sides for the message.
 */
export function assertNoNameCollisions(sides: Array<{ manifest: Manifest; label: string }>, fold: (p: string) => string, opts: { resolvable?: boolean } = {}): void {
  const found = sides.map((s) => ({ label: s.label, groups: nameCollisions(s.manifest, fold), manifest: s.manifest })).filter((s) => s.groups.length > 0);
  if (found.length === 0) return;
  throw nameCollisionError(found, opts.resolvable === true);
}
