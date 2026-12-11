/*
 * Sync safety outcomes in plain words (T81, over engine T62): names this Mac's disk would merge
 * (SYNC_NAME_COLLISION; since T123, engine T122's groups, folders and `resolvable`, and a keep-newest pull's kept
 * and left-out files, CONTRACTS.md#sync-name-collisions), a destination file that could not be backed up
 * (SYNC_BACKUP_FAILED), the changes a sync skipped because they were not (or no longer) what the preview showed
 * (core's structured `skipped` list since T110, CONTRACTS.md#sync-skipped-structured; the "Skipped …" result and
 * history warnings of older entries), and the preview's "remote folder listed empty" warning (local files would be
 * deleted).
 * Pure (type-only imports, and ./ignore-list's pure checks): shared by main, the renderer and the tests.
 */
import type { CollisionFolder, NameCollisionGroup, SkippedFileChange, SyncPlan } from '@navette/core';
import { handIgnoreLine, IGNORE_PATH_MAX, ignorePathFaults, isTopLevelIgnorePath, NAVETTE_IGNORE_FILE } from './ignore-list.js';

/**
 * Core: names on one side that this Mac's disk stores as one file; nothing was changed. Details (T122): `paths`
 * (string[][], kept for older readers), `groups` ({ paths }[]), `folders` (CollisionFolder[]) and `resolvable` (a pull
 * whose every group holds only files: keep-newest resolves it).
 */
export const SYNC_NAME_COLLISION = 'SYNC_NAME_COLLISION';
/** Core: the backup before the sync failed (details `{ path }` when a file is named); nothing was written. */
export const SYNC_BACKUP_FAILED = 'SYNC_BACKUP_FAILED';

type ErrorLike = { code?: string | undefined; details?: Record<string, unknown> | undefined } | undefined;

// ---------------------------------------------------------------------------
// SYNC_NAME_COLLISION
// ---------------------------------------------------------------------------

/** Folders core lists at most (CONTRACTS.md#sync-name-collisions: capped at 200, the shallowest kept). */
export const COLLISION_FOLDERS_MAX = 200;

const isGroup = (g: unknown): g is string[] => Array.isArray(g) && g.length > 1 && g.every((p) => typeof p === 'string' && p.length > 0);

/**
 * The groups of colliding names of a SYNC_NAME_COLLISION (core's `details.paths`, else the `paths` of its
 * `details.groups`); undefined for any other error or bad details.
 */
export function nameCollisionGroups(err: ErrorLike): string[][] | undefined {
  if (err?.code !== SYNC_NAME_COLLISION) return undefined;
  const { paths, groups: objects } = err.details ?? {};
  const raw: unknown[] | undefined = Array.isArray(paths)
    ? paths
    : Array.isArray(objects)
      ? objects.map((g: unknown) => (typeof g === 'object' && g !== null ? (g as { paths?: unknown }).paths : undefined))
      : undefined;
  if (!raw) return undefined;
  const groups = raw.filter(isGroup);
  return groups.length ? groups : undefined;
}

/** A docroot-relative folder as core lists it: relative, no empty, `.` or `..` part, no control character. */
function isRelativeFolder(p: unknown): p is string {
  // eslint-disable-next-line no-control-regex
  return typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** Core's `details.folders` (or a plan's `nameCollisions.folders`), its well-formed entries, at most COLLISION_FOLDERS_MAX. */
export function collisionFoldersOf(value: unknown): CollisionFolder[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (f): f is CollisionFolder =>
        typeof f === 'object' && f !== null && isRelativeFolder((f as CollisionFolder).path) && Number.isInteger((f as CollisionFolder).groups) && (f as CollisionFolder).groups > 0,
    )
    .slice(0, COLLISION_FOLDERS_MAX)
    .map((f) => ({ path: f.path, groups: f.groups }));
}

/**
 * What a group holds (engine T126, CONTRACTS.md#sync-name-collisions "T126 review fixes"): files only (keep-newest
 * resolves it), folders, or both. Core sets it on every group; absent from older cores (read as files).
 */
export type CollisionGroupKind = 'files' | 'folders' | 'mixed';

/** A group holding a folder (`folders` or `mixed`): keep-newest can't resolve it; skipping its names can. */
export interface FolderCollisionGroup {
  paths: string[];
  kind: Exclude<CollisionGroupKind, 'files'>;
}

/** SYNC_NAME_COLLISION as the sync sheet reads it (T123): the groups, the folders holding them, and whether keep-newest resolves it. */
export interface NameCollisionDetails {
  groups: string[][];
  /** The groups holding a folder (core's `kind` `folders` or `mixed`), in core's order. */
  folderGroups: FolderCollisionGroup[];
  /**
   * The folders holding groups of files (their parent and each ancestor, the docroot excluded), sorted by path. Since
   * engine T126: from groups of files only, never a top-level folder.
   */
  folders: CollisionFolder[];
  /** A pull whose every group holds only files: "Keep the Newest of Each" resolves it. */
  resolvable: boolean;
}

const KINDS: ReadonlySet<string> = new Set<CollisionGroupKind>(['files', 'folders', 'mixed']);

/** Core's `kind` of each group, by its members (`details.groups`); absent ones are left out. */
function groupKinds(value: unknown): Map<string, CollisionGroupKind> {
  const out = new Map<string, CollisionGroupKind>();
  if (!Array.isArray(value)) return out;
  for (const g of value as unknown[]) {
    if (typeof g !== 'object' || g === null) continue;
    const { paths, kind } = g as { paths?: unknown; kind?: unknown };
    if (isGroup(paths) && typeof kind === 'string' && KINDS.has(kind)) out.set(JSON.stringify(paths), kind as CollisionGroupKind);
  }
  return out;
}

/** The details of a SYNC_NAME_COLLISION; undefined for any other error, or without groups. */
export function nameCollisionDetails(err: ErrorLike): NameCollisionDetails | undefined {
  const groups = nameCollisionGroups(err);
  if (!groups) return undefined;
  const kinds = groupKinds(err?.details?.groups);
  const folderGroups = groups.flatMap((paths): FolderCollisionGroup[] => {
    const kind = kinds.get(JSON.stringify(paths));
    return kind === 'folders' || kind === 'mixed' ? [{ paths, kind }] : [];
  });
  return { groups, folderGroups, folders: collisionFoldersOf(err?.details?.folders), resolvable: err?.details?.resolvable === true };
}

/** One choice of Skip a Folder…: what the list shows, what is added to the ignore list, and why it is offered. */
export interface SkipOption {
  /** As listed: a folder with its trailing slash, or a colliding set's names under their parent ("…/acme/Fonts / fonts"). */
  label: string;
  /**
   * What `sync.ignoreAdd` gets, one call each, so the set is left out under each spelling whatever the transport (as
   * the CLI's hints): `<folder>/` for a folder holding sets of files; for a set of folders (`folders`) each spelling as
   * a folder rule (`<name>/`); for a set of a folder and a file (`mixed`: core doesn't say which is the folder) each
   * spelling as is, no folder slash, so the rule matches either.
   */
  rules: string[];
  /** "all 3 sets", "2 of 3 sets", "the folder itself", "the folder and the file". */
  note: string;
  /**
   * T127: a colliding set at the top of the site folder (`WP-Content / wp-content`): every later pull and push would
   * leave it out with everything in it. The chooser warns and asks for a confirmation, sent to main as `topLevel`.
   */
  topLevel?: true;
}

type SkipSource = Pick<NameCollisionDetails, 'groups' | 'folderGroups' | 'folders'>;

/** Every option the details give, usable or not (skipOptions keeps those core can write). */
function allSkipOptions(d: SkipSource): SkipOption[] {
  const filesTotal = d.groups.length - d.folderGroups.length;
  const folders = d.folders
    .filter((f) => f.path.includes('/'))
    .map((f): SkipOption => ({ label: `${f.path}/`, rules: [`${f.path}/`], note: folderSetsText(f, filesTotal) }));
  const own = d.folderGroups.map((g): SkipOption => {
    const v = collisionGroupView(g.paths);
    // Core groups names of one folder: all at the top, or none.
    const top = g.paths.every((p) => isTopLevelIgnorePath(p)) ? { topLevel: true as const } : {};
    return g.kind === 'folders'
      ? { label: `${v.folder}${v.text}`, rules: g.paths.map((p) => `${p}/`), note: 'the folder itself', ...top }
      : { label: `${v.folder}${v.text}`, rules: [...g.paths], note: 'the folder and the file', ...top };
  });
  return [...folders, ...own];
}

/**
 * T129: why Skip a Folder… can't offer an option: one of its rules breaks core's IGNORE_PATH_INVALID rules or main's
 * length limit (ignorePathFaults). Most telling first: `control` (a control character), `special-space` (a name ending
 * with whitespace other than a plain space), `other` (any other refusal; core's paths never hold one), `wildcard`
 * (`* ? [ \`), `too-long` (over IGNORE_PATH_MAX). Only the last two can be written into .navette-ignore by hand.
 */
export type UnusableSkipReason = 'control' | 'special-space' | 'other' | 'wildcard' | 'too-long';

/** T127/T129: an option left out of skipOptions, and why. */
export interface UnusableSkipOption {
  /** As skipOptions would list it. */
  label: string;
  reason: UnusableSkipReason;
  /** A colliding set's own names (`…/Scans / scans`), not a folder holding sets of files. */
  names?: true;
  /** At the top of the site folder (SkipOption.topLevel): renaming on the server is the way, never a hand edit. */
  topLevel?: true;
  /**
   * `wildcard` and `too-long`: the lines that leave out exactly its rules when typed into .navette-ignore by hand
   * (handIgnoreLine); absent when a rule has no such line.
   */
  lines?: string[];
}

function unusableReason(rules: readonly string[]): UnusableSkipReason | undefined {
  const faults = new Set(rules.flatMap(ignorePathFaults));
  if (faults.size === 0) return undefined;
  if (faults.has('control')) return 'control';
  if (faults.has('special-space')) return 'special-space';
  if ([...faults].some((f) => f !== 'wildcard' && f !== 'too-long')) return 'other';
  return faults.has('wildcard') ? 'wildcard' : 'too-long';
}

/**
 * What Skip a Folder… offers (T123 over engine T126, CONTRACTS.md#sync-name-collisions): each folder holding groups of
 * files (core's `folders`; a top-level folder such as wp-content is never offered for those, even by an older core),
 * then each group holding a folder, as its own names (every spelling), never its parent; such a group at the top of
 * the site folder is marked `topLevel` (T127). Never an option core would refuse to write (T127: unusableSkipOptions).
 */
export function skipOptions(d: SkipSource): SkipOption[] {
  return allSkipOptions(d).filter((o) => unusableReason(o.rules) === undefined);
}

/** T127: the options left out of skipOptions because core can't write them; T129: with the reason and any hand-written lines. */
export function unusableSkipOptions(d: SkipSource): UnusableSkipOption[] {
  return allSkipOptions(d).flatMap((o): UnusableSkipOption[] => {
    const reason = unusableReason(o.rules);
    if (!reason) return [];
    const lines = o.rules.map(handIgnoreLine).filter((l) => l !== undefined);
    return [
      {
        label: o.label,
        reason,
        // A colliding set has two spellings or more; a folder of sets, one rule.
        ...(o.rules.length > 1 ? { names: true as const } : {}),
        ...(o.topLevel ? { topLevel: true as const } : {}),
        ...((reason === 'wildcard' || reason === 'too-long') && lines.length === o.rules.length ? { lines } : {}),
      },
    ];
  });
}

/** Most options the hint names one by one (the rest are counted). */
const UNUSABLE_SHOWN_MAX = 3;

// eslint-disable-next-line no-control-regex
const CONTROL_SHOWN = /[\u0000-\u001f\u007f]/g;

/** Why, in plain words ("its path holds …" / "their names end …"): a wildcard or control character may be in a parent folder. */
function unusableWhy(o: UnusableSkipOption): string {
  const [its, name, path, holds, ends, is] = o.names ? ['their', 'names', 'paths', 'hold', 'end', 'are'] : ['its', 'name', 'path', 'holds', 'ends', 'is'];
  switch (o.reason) {
    case 'control':
      return `${its} ${path} ${holds} a control character (such as a line break)`;
    case 'special-space':
      return `${its} ${name} ${ends} with a special space (such as a no-break space), which a line of ${NAVETTE_IGNORE_FILE} drops`;
    case 'wildcard':
      return `${its} ${path} ${holds} * ? [ or \\`;
    case 'too-long':
      return `${its} ${path} ${is} longer than ${IGNORE_PATH_MAX.toLocaleString('en-US')} characters`;
    default:
      return `${o.names ? 'they are not plain paths' : 'it is not a plain path'} inside the site folder`;
  }
}

/**
 * What to do instead, and any hand-edit line(s) to show as data (T130: kept out of the sentence, so the renderer can
 * give each its own selectable element instead of folding it into running text). A hand edit of .navette-ignore only
 * where core reads the line as exactly these paths (`lines`), never at the top of the site folder (every later pull
 * and push would leave it out); else rename on the server.
 */
function unusableWhat(o: UnusableSkipOption): { text: string; lines?: string[] } {
  const rename = o.names ? 'Rename one of them on the server, then preview again.' : 'Rename it on the server, then preview again.';
  if (o.topLevel) return { text: `${o.names ? 'They are' : 'It is'} at the top of the site folder: ${rename.charAt(0).toLowerCase()}${rename.slice(1)}` };
  if (!o.lines) return { text: rename };
  const them = o.names ? 'them' : 'it';
  // Too long but nothing to escape: the path as is, after a slash (the line would only repeat the long name).
  if (o.reason === 'too-long' && o.lines.every((l) => !l.includes('\\'))) {
    return { text: `To skip ${them}, add ${o.names ? 'each path' : 'its path'} to ${NAVETTE_IGNORE_FILE} in the site folder yourself, as a line that starts with /.` };
  }
  const where = `${NAVETTE_IGNORE_FILE} in the site folder`;
  return o.lines.length === 1
    ? { text: `To skip ${them}, add this line to ${where}:`, lines: [o.lines[0]!] }
    : { text: `To skip ${them}, add these lines to ${where}:`, lines: o.lines };
}

/** T129/T130: one block of the "Not listed" hint: its sentence, and any suggested .navette-ignore line(s) to show as data. */
export interface UnusableSkipHintBlock {
  /** The sentence, rendered as plain text (never holds a suggested line: those are `lines`, each its own element). */
  text: string;
  /**
   * T130: the suggested .navette-ignore line(s) `text` points to (unusableWhat), kept out of the sentence so the
   * renderer gives each its own selectable monospace element (runs of spaces, and a trailing escaped space, stay as
   * typed and copyable); absent when `text` ends in a rename instead.
   */
  lines?: string[];
}

export type UnusableSkipHint = UnusableSkipHintBlock[];

/**
 * T127: the blocks under Skip a Folder… when some folders could not be listed; undefined when none. T129: each with
 * its real reason, at most UNUSABLE_SHOWN_MAX then how many more. T130: a hand edit's suggested line(s) are their own
 * `lines` on the block, not folded into `text` (unusableWhat). Control characters are shown as "\ufffd".
 */
export function unusableSkipHint(options: readonly UnusableSkipOption[]): UnusableSkipHint | undefined {
  if (options.length === 0) return undefined;
  const label = (o: UnusableSkipOption) => o.label.replace(CONTROL_SHOWN, '\ufffd');
  const block = (text: string, what: { text: string; lines?: string[] }): UnusableSkipHintBlock => ({
    text: `${text} ${what.text}`,
    ...(what.lines ? { lines: what.lines } : {}),
  });
  if (options.length === 1) {
    const o = options[0]!;
    return [block(`Not listed: ${label(o)}, which Navette can’t add to ${NAVETTE_IGNORE_FILE}: ${unusableWhy(o)}.`, unusableWhat(o))];
  }
  const shown = options.slice(0, UNUSABLE_SHOWN_MAX).map((o) => block(`${label(o)}: ${unusableWhy(o)}.`, unusableWhat(o)));
  const more = options.length - shown.length;
  return [
    { text: `Not listed: ${options.length.toLocaleString('en-US')} folders Navette can’t add to ${NAVETTE_IGNORE_FILE}.` },
    ...shown,
    ...(more > 0 ? [{ text: `…and ${more.toLocaleString('en-US')} more.` }] : []),
  ];
}

/** One group as the list shows it: the folder its names share ('' at the root), then the names ("Logo.png / logo.png"). */
export interface CollisionGroupView {
  /** "wp-content/uploads/2025/03/" (with its trailing slash), '' at the root or when the names are in different folders. */
  folder: string;
  names: string[];
  /** "Logo.png / logo.png". */
  text: string;
  /** The names look the same: only their accents are encoded differently (NFC / NFD). */
  encodingOnly?: true;
}

const parentOf = (p: string) => (p.lastIndexOf('/') >= 0 ? p.slice(0, p.lastIndexOf('/') + 1) : '');

/** Names that differ only by how their accents are encoded: identical once normalized, so they look the same. */
function encodingOnly(names: readonly string[]): boolean {
  return names.length > 1 && new Set(names).size === names.length && new Set(names.map((x) => x.normalize('NFC'))).size === 1;
}

export function collisionGroupView(group: readonly string[]): CollisionGroupView {
  const folder = parentOf(group[0] ?? '');
  // Core groups names of one folder (a clash between folders is listed as the folders' own group).
  const shared = group.every((p) => parentOf(p) === folder);
  const names = shared ? group.map((p) => p.slice(folder.length)) : [...group];
  return { folder: shared ? folder : '', names, text: names.join(' / '), ...(encodingOnly(names) ? { encodingOnly: true as const } : {}) };
}

/** A group a keep-newest pull resolved (T123): the file kept, the ones left out, by name under their shared folder. */
export interface KeptCollisionView {
  /** Shared folder with its trailing slash; '' at the root or when the names are in different folders. */
  folder: string;
  /** The kept file's name (its full path when the folder is ''). */
  kept: string;
  /** The left-out names, in core's order. */
  leftOut: string[];
  /** The full paths: kept first, then the left-out ones. */
  paths: string[];
  encodingOnly?: true;
  /**
   * T127: its files have the same time: core kept the first by name (UTF-8 byte order), not a newer one. T129: from the
   * group's `tie` (engine T128), else core's tie lines (keptSameTimeFallback).
   */
  sameTime?: true;
}

/**
 * A plan's `files.nameCollisions` groups as the preview lists them; groups without a kept file are left out.
 * A set is marked `sameTime` when its group carries `tie` (engine T128), or for a plan without it when one of its
 * left-out paths is in `sameTime` (keptSameTimeFallback: core's tie lines).
 */
export function keptCollisionsView(groups: readonly NameCollisionGroup[] | undefined, sameTime: ReadonlySet<string> = new Set()): KeptCollisionView[] {
  return (groups ?? []).flatMap((g): KeptCollisionView[] => {
    if (!g.kept || !g.paths.includes(g.kept) || g.paths.length < 2) return [];
    const v = collisionGroupView(g.paths);
    const name = (p: string) => p.slice(v.folder.length);
    const others = g.paths.filter((p) => p !== g.kept);
    return [
      {
        folder: v.folder,
        kept: name(g.kept),
        leftOut: others.map(name),
        paths: [g.kept, ...others],
        ...(v.encodingOnly ? { encodingOnly: true as const } : {}),
        ...(g.tie === true || others.some((p) => sameTime.has(p)) ? { sameTime: true as const } : {}),
      },
    ];
  });
}

/** T127: what a keep-newest pull does with each set, as the preview says it (a tie is kept by name, not by age). */
export const KEEP_NEWEST_NOTE =
  'These names differ only by upper/lower case or accents, so each set is one file on this Mac. The pull keeps the newest of each (same time: the first by name) and leaves the others out. Nothing on the server changes.';

/** T127: under a set whose files have the same time. */
export const SAME_TIME_NOTE = 'Same time on the server: the first by name is kept.';

/** The preview section's line: "3 sets · newest of each kept", and the tie rule once a set is a tie (T127). */
export function keptCollisionsSummary(sets: number, sameTimeSets: number): string {
  return `${n(sets, 'set', 'sets')} · newest of each kept${sameTimeSets > 0 ? ' (same time: the first by name)' : ''}`;
}

/** How many of the groups a folder holds, in words: "all 3 sets", "2 of 3 sets", "1 set" (when there is one). */
export function folderSetsText(folder: Pick<CollisionFolder, 'groups'>, total: number): string {
  if (total <= 1) return '1 set';
  return folder.groups >= total ? `all ${total.toLocaleString('en-US')} sets` : `${folder.groups.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} sets`;
}

// ---------------------------------------------------------------------------
// SYNC_BACKUP_FAILED
// ---------------------------------------------------------------------------

/** The file a SYNC_BACKUP_FAILED could not back up (core's `details.path`); undefined without one (database dump, WP Engine backup point). */
export function backupFailedPath(err: ErrorLike): string | undefined {
  if (err?.code !== SYNC_BACKUP_FAILED) return undefined;
  const p = err.details?.path;
  return typeof p === 'string' && p.trim() ? p : undefined;
}

/** SYNC_NAME_COLLISION's details as main passes them to the renderer (validated, nothing else). */
export interface NameCollisionErrorDetails {
  paths: string[][];
  groups: Array<{ paths: string[]; kind?: CollisionGroupKind }>;
  folders: CollisionFolder[];
  resolvable: boolean;
}

/**
 * The details of a safety refusal the renderer shows (main passes a failed preview's details only when allowed):
 * SYNC_NAME_COLLISION's `paths`, `groups`, `folders` and `resolvable` (T123), SYNC_BACKUP_FAILED's `path`;
 * undefined for anything else.
 */
export function syncSafetyDetails(err: ErrorLike): NameCollisionErrorDetails | { path: string } | undefined {
  const collisions = nameCollisionDetails(err);
  if (collisions) {
    const kinds = groupKinds(err?.details?.groups);
    const groups = collisions.groups.map((paths) => {
      const kind = kinds.get(JSON.stringify(paths));
      return kind ? { paths, kind } : { paths };
    });
    return { paths: collisions.groups, groups, folders: collisions.folders, resolvable: collisions.resolvable };
  }
  const path = backupFailedPath(err);
  return path ? { path } : undefined;
}

// ---------------------------------------------------------------------------
// Changes the sync skipped (core's skippedWarnings, sync/engine.ts)
// ---------------------------------------------------------------------------

/**
 * Why core skipped a change: `unplanned` not in the preview; `changed` / `gone` since the preview; `exists` the
 * destination has something the preview did not (never backed up); `new-file` a new file the destination has now
 * (core's `exists` for an add or update); `blocked` a deletion held back because a write of the same sync was
 * skipped (SSH; structured list only); `name-collision` a file a keep-newest pull left out because another
 * spelling of its name was kept (T122/T123; structured list only); `unchanged` an update the destination already had.
 */
export type SkippedReason = 'unplanned' | 'changed' | 'gone' | 'exists' | 'new-file' | 'blocked' | 'name-collision' | 'unchanged';

/** Display order of the groups ("not in the preview" first, "already up to date" last). */
const SKIPPED_ORDER: readonly SkippedReason[] = ['unplanned', 'changed', 'gone', 'exists', 'new-file', 'blocked', 'name-collision', 'unchanged'];

export interface SkippedItem {
  /** What the sync would have done (absent for new files: always an add). */
  action?: 'add' | 'update' | 'delete';
  path: string;
  /** `name-collision`: the file kept in its place (another spelling of the same name). */
  kept?: string;
}

export interface SkippedGroup {
  reason: SkippedReason;
  /** All the changes of this reason (core lists at most 20 of them in the warning, every one in its structured list). */
  count: number;
  /** The ones core listed (from the structured list: all of them, up to SKIPPED_ITEMS_MAX). */
  items: SkippedItem[];
  /** "3 changes skipped (not in the preview)". */
  title: string;
  /** What to do about them, when anything. */
  hint?: string;
}

/** Items shown before "and N more" (the list is expandable to what core listed). */
export const SKIPPED_SHOWN = 8;
/** Items a group keeps from core's structured list (main sends them to the renderer with each history entry). */
export const SKIPPED_ITEMS_MAX = 500;

const VERB = { adding: 'add', updating: 'update', deleting: 'delete' } as const;
const MORE = /, … \((\d+) more in the job log\)$/;

/** Core's list: "adding a, updating b, … (N more in the job log)" (`changes`) or "a, b" (bare paths). */
function parseList(text: string, changes: boolean): { items: SkippedItem[]; more: number } {
  const m = MORE.exec(text);
  const more = m ? Number(m[1]) : 0;
  const body = m ? text.slice(0, m.index) : text;
  if (!changes) return { items: body.split(', ').filter(Boolean).map((path) => ({ path })), more };
  // A path may hold ", ": split only before the next verb.
  const items = body.split(/, (?=(?:adding|updating|deleting) )/).flatMap((part): SkippedItem[] => {
    const v = /^(adding|updating|deleting) (.+)$/s.exec(part);
    return v ? [{ action: VERB[v[1] as keyof typeof VERB], path: v[2]! }] : [];
  });
  return { items, more };
}

const n = (count: number, one: string, many: string) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

const PREVIEW_AGAIN = 'Preview again to include them.';

function titleOf(reason: SkippedReason, count: number): Pick<SkippedGroup, 'title' | 'hint'> {
  switch (reason) {
    case 'unplanned':
      return { title: `${n(count, 'change', 'changes')} skipped (not in the preview)`, hint: `These files changed after the preview, so nothing was done to them. ${PREVIEW_AGAIN}` };
    case 'changed':
      return { title: `${n(count, 'change', 'changes')} skipped (changed since the preview)`, hint: PREVIEW_AGAIN };
    case 'gone':
      return { title: `${n(count, 'change', 'changes')} skipped (file gone since the preview)` };
    case 'exists':
      return { title: `${n(count, 'change', 'changes')} skipped (the destination changed since the preview)`, hint: 'Never backed up, so never overwritten. Preview again to include them.' };
    case 'new-file':
      return { title: `${n(count, 'new file', 'new files')} skipped (already on the destination)`, hint: 'Never backed up, so never overwritten. Preview again to replace them.' };
    case 'blocked':
      return {
        title: `${n(count, 'deletion', 'deletions')} held back (the source changed during the sync)`,
        hint: 'A file this sync would have written was skipped, so deleting these could lose the only copy of a renamed file. Run the sync again once the source has settled.',
      };
    case 'name-collision':
      return {
        title: `${n(count, 'file', 'files')} left out (same name as a kept file on this Mac)`,
        hint: 'Their names differ only by upper/lower case or accents, so each is one file on this Mac: the newest of each was kept (same time: the first by name). Nothing on the server changed.',
      };
    case 'unchanged':
      return { title: `${n(count, 'update', 'updates')} skipped (already up to date)` };
  }
}

function group(reason: SkippedReason, count: number | undefined, list: string, changes: boolean): SkippedGroup {
  const { items, more } = parseList(list, changes);
  return { reason, count: count ?? items.length + more, items, ...titleOf(reason, count ?? items.length + more) };
}

/** One of core's "Skipped …" result / history warnings as a group; undefined for any other warning. */
export function parseSkippedWarning(message: string): SkippedGroup | undefined {
  let m = /^Skipped (\d+) change\(s\) not in the preview \(the files changed since; preview again to include them\): (.+)$/s.exec(message);
  if (m) return group('unplanned', Number(m[1]), m[2]!, true);
  m = /^Skipped (\d+) previewed change\(s\) that changed since the preview \(preview again to include them\): (.+)$/s.exec(message);
  if (m) return group('changed', Number(m[1]), m[2]!, true);
  m = /^Skipped (\d+) change\(s\) whose file is gone since the preview: (.+)$/s.exec(message);
  if (m) return group('gone', Number(m[1]), m[2]!, true);
  m = /^Skipped (\d+) previewed update\(s\) that .+? already had \(same size and time, nothing transferred\): (.+)$/s.exec(message);
  if (m) return group('unchanged', Number(m[1]), m[2]!, true);
  m = /^Skipped (.+): previewed as a new file, but .+ has it now and it was never backed up \(preview again to replace it\)$/s.exec(message);
  if (m) return group('new-file', undefined, m[1]!, false);
  m = /^Skipped (.+): .+? has something there that the preview did not have, never backed up \(preview again\)$/s.exec(message);
  if (m) return group('exists', undefined, m[1]!, true);
  return undefined;
}

/**
 * The changes a sync skipped from core's "Skipped …" warnings (entries written before T110 have no structured
 * list), one group per reason, "not in the preview" first; [] when it skipped none.
 */
export function skippedChanges(warnings: readonly string[] | undefined): SkippedGroup[] {
  return (warnings ?? []).flatMap((w) => parseSkippedWarning(w) ?? []).sort(byReason);
}

const byReason = (a: SkippedGroup, b: SkippedGroup) => SKIPPED_ORDER.indexOf(a.reason) - SKIPPED_ORDER.indexOf(b.reason);

const ACTIONS: ReadonlySet<string> = new Set(['add', 'update', 'delete']);
const CORE_REASONS: ReadonlySet<string> = new Set<SkippedFileChange['reason']>(['unplanned', 'exists', 'gone', 'changed', 'unchanged', 'blocked', 'name-collision']);

/** Core's structured list (SyncResult / SyncHistoryEntry `skipped`), its well-formed entries; undefined when absent (an older entry). */
export function structuredSkipped(value: unknown): SkippedFileChange[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (s): s is SkippedFileChange =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as SkippedFileChange).path === 'string' &&
      (s as SkippedFileChange).path.length > 0 &&
      ACTIONS.has((s as SkippedFileChange).action) &&
      CORE_REASONS.has((s as SkippedFileChange).reason),
  );
}

/** Core's reason as a group: its `exists` for an add or update is a new file the destination has now. */
function reasonOf(s: SkippedFileChange): SkippedReason {
  return s.reason === 'exists' && s.action !== 'delete' ? 'new-file' : s.reason;
}

/** The groups of core's structured list (T110): every change, in plain words per reason. */
export function skippedGroupsOf(list: readonly SkippedFileChange[]): SkippedGroup[] {
  const by = new Map<SkippedReason, SkippedFileChange[]>();
  for (const s of list) {
    const reason = reasonOf(s);
    const group = by.get(reason);
    if (group) group.push(s);
    else by.set(reason, [s]);
  }
  return [...by.entries()]
    .map(([reason, changes]): SkippedGroup => {
      // New files are always adds: the row says "New" (as the warnings' bare paths do). A left-out name says what was kept.
      const items = changes.slice(0, SKIPPED_ITEMS_MAX).map((s): SkippedItem => {
        if (reason === 'new-file') return { path: s.path };
        const kept = reason === 'name-collision' && typeof s.kept === 'string' && s.kept ? { kept: s.kept } : {};
        return { action: s.action, path: s.path, ...kept };
      });
      return { reason, count: changes.length, items, ...titleOf(reason, changes.length) };
    })
    .sort(byReason);
}

/**
 * What a finished pull or push (its result or history entry) skipped: core's structured `skipped` when the
 * entry has it (T110), else its "Skipped …" warnings (older entries); [] when it skipped none.
 */
export function syncSkippedGroups(entry: { skipped?: unknown; warnings?: readonly string[] | undefined }): SkippedGroup[] {
  const list = structuredSkipped(entry.skipped);
  return list ? skippedGroupsOf(list) : skippedChanges(entry.warnings);
}

/** How many changes were skipped in all. */
export function skippedCount(groups: readonly SkippedGroup[]): number {
  return groups.reduce((sum, g) => sum + g.count, 0);
}

/** The list a group shows: at most `shown` items (all core listed when expanded), then "and N more". */
export function skippedList(g: SkippedGroup, shown: number = SKIPPED_SHOWN): { items: SkippedItem[]; more: number } {
  const items = g.items.slice(0, Math.max(0, shown));
  return { items, more: Math.max(0, g.count - items.length) };
}

/** Core's tie line (engine T122): the kept file has the same time, so core kept the first by name. */
const SAME_TIME_LEFT_OUT = /^Left out (.+): same name as .+ on this Mac, which has the same time and comes first by name$/s;

/**
 * Core's plan warning for each file a keep-newest pull leaves out because the kept one is newer ("Left out <path>:
 * same name as <kept> on this Mac, which is newer"), and its "…and N more" after 50: the preview lists them in its own
 * section (T123). A tie ("…which has the same time and comes first by name") is not one: it stays among the
 * warnings, so a pick by name order is never shown as the newest (T127); after tie lines, "…and N more" is said in
 * plain words (T129: leftOutNotListedText).
 */
export function isLeftOutWarning(message: string): boolean {
  return /^Left out .+: same name as .+ on this Mac, which is newer$/s.test(message) || /^…and \d+ more$/.test(message);
}

/**
 * T127: the left-out paths core kept another file for by name order, from its tie lines (its first 50 "Left out …"
 * lines only). Since T129 only for a plan whose groups carry no `tie` (keptSameTimeFallback).
 */
export function sameTimeLeftOut(warnings: readonly string[]): Set<string> {
  return new Set(warnings.flatMap((w) => SAME_TIME_LEFT_OUT.exec(w)?.[1] ?? []));
}

/** Core's "Left out …" lines per plan (engine.ts LEFT_OUT_WARNINGS); then one "…and N more". */
const LEFT_OUT_LINES = 50;

/** T129: core's "…and N more" after its "Left out …" lines: the left-out files they don't name (0 without it). */
export function leftOutNotListed(warnings: readonly string[]): number {
  for (const w of warnings) {
    const m = /^…and (\d+) more$/.exec(w);
    if (m) return Number(m[1]);
  }
  return 0;
}

/** T129: in the notices, in place of core's "…and N more", after the tie lines they list (the section lists every set). */
export function leftOutNotListedText(more: number): string {
  return `${n(more, 'more left-out file is', 'more left-out files are')} not listed here: the Same name on this Mac section lists every set.`;
}

/** T129: whether the plan's groups say which sets are ties (engine T128): then core's tie lines add nothing. */
const groupsCarryTies = (groups: readonly NameCollisionGroup[]): boolean => groups.some((g) => g.tie === true);

/**
 * T129: the left-out paths to mark from core's tie lines (sameTimeLeftOut), only for a plan whose groups carry no `tie`
 * (an older core); empty otherwise, the groups say it (keptCollisionsView).
 */
export function keptSameTimeFallback(groups: readonly NameCollisionGroup[], warnings: readonly string[]): Set<string> {
  return groupsCarryTies(groups) ? new Set() : sameTimeLeftOut(warnings);
}

/**
 * T129: under the sets of a plan whose ties come from core's lines (no `tie` on its groups, a tie line among them) when
 * core stopped after its first 50: a tie past them can't be marked. Undefined otherwise.
 */
export function keptTieNote(groups: readonly NameCollisionGroup[], warnings: readonly string[]): string | undefined {
  if (groupsCarryTies(groups) || sameTimeLeftOut(warnings).size === 0 || leftOutNotListed(warnings) === 0) return undefined;
  return `Past the first ${LEFT_OUT_LINES} left-out files, a set whose files have the same time may not be marked.`;
}

// ---------------------------------------------------------------------------
// The preview's "remote folder listed empty" warning
// ---------------------------------------------------------------------------

export interface ListedEmptyFolder {
  /** Relative folder ('' for the remote root). */
  path: string;
  /** Local files under it that the sync would delete. */
  deletes: number;
}

/** Core's "Remote folder <path> was listed empty: N local file(s) under it will be DELETED" (or the root's); undefined otherwise. */
export function parseListedEmpty(message: string): ListedEmptyFolder | undefined {
  const folder = /^Remote folder (.+) was listed empty: (\d+) local file\(s\) under it will be DELETED$/s.exec(message);
  if (folder) return { path: folder[1]!, deletes: Number(folder[2]) };
  const root = /^The remote root was listed empty: (\d+) local file\(s\) will be DELETED$/.exec(message);
  return root ? { path: '', deletes: Number(root[1]) } : undefined;
}

export function isListedEmptyWarning(message: string): boolean {
  return parseListedEmpty(message) !== undefined;
}

/** The preview's callout at the top (instead of a line among the warnings): local files would be deleted. */
export interface ListedEmptyView {
  title: string;
  detail: string;
  folders: ListedEmptyFolder[];
  /** Local files that would be deleted under those folders. */
  deletes: number;
}

/** The callout of a plan whose source folder(s) the server listed empty; undefined when it has none. */
export function listedEmptyView(plan: Pick<SyncPlan, 'warnings'>): ListedEmptyView | undefined {
  const folders = plan.warnings.flatMap((w) => parseListedEmpty(w) ?? []);
  if (folders.length === 0) return undefined;
  const deletes = folders.reduce((sum, f) => sum + f.deletes, 0);
  const what = folders.length > 1 ? `${folders.length} folders` : folders[0]!.path || 'the whole site';
  return {
    title: `The server listed ${what} as empty: ${n(deletes, 'local file', 'local files')} would be deleted`,
    detail:
      'An empty listing is usually a server glitch (a timeout or a permission problem), not a folder that was emptied. Check the folder on the server and preview again, or turn off Delete extraneous files to keep your files.',
    folders,
    deletes,
  };
}
