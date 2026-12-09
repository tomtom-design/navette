/*
 * How the local disk compares file names. APFS as macOS formats it by default is case-insensitive and
 * normalization-insensitive: `Logo.png` and `logo.png`, or an accented name in NFC and in NFD, are ONE file
 * there, while SFTP/FTP servers are taken as byte-exact (case-sensitive) and can hold both.
 *
 * The rules are detected per volume (cached by device id), never assumed, and without writing in the
 * docroot: existing names first, else a probe file next to it (see detectLocalNameRules).
 * When the local side is insensitive, the SFTP/FTP file trees compare names on folded keys (nameFold):
 * a source/destination pair that maps to one local file is one entry (updated in place, never added and
 * then deleted), and names on one side that fold to the same key refuse the sync (SYNC_NAME_COLLISION).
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
import type { Manifest } from './tree.js';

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

const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/**
 * Paths of a manifest that fold to the same key, by group (each sorted, groups by first path). Only the
 * topmost clash is listed: `Images/a` and `images/a` are not repeated when `Images` and `images` clash.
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
    out.push(g.sort(byPath));
  }
  return out.sort((a, b) => byPath(a[0]!, b[0]!));
}

const SHOWN = 10;

/**
 * SYNC_NAME_COLLISION (details `{ paths: string[][] }`) when either manifest holds names the local disk
 * would store as one file; `labels` name the sides for the message.
 */
export function assertNoNameCollisions(sides: Array<{ manifest: Manifest; label: string }>, fold: (p: string) => string): void {
  const found = sides.map((s) => ({ label: s.label, groups: nameCollisions(s.manifest, fold) })).filter((s) => s.groups.length > 0);
  if (found.length === 0) return;
  const paths = found.flatMap((s) => s.groups);
  const where = found.map((s) => s.label).join(' and ');
  const listed = paths
    .slice(0, SHOWN)
    .map((g) => g.join(' / '))
    .join('; ');
  throw new NavetteError(
    'SYNC_NAME_COLLISION',
    `${where} has ${paths.length} set(s) of names that differ only by upper/lower case or accent encoding, which the local disk stores as one file: ${listed}${paths.length > SHOWN ? '; ...' : ''}. Nothing was changed: rename or exclude them, then preview again`,
    { details: { paths } },
  );
}
