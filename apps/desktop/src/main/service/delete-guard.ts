/*
 * Delete Site safety rules (T72), pure: the caller resolves every path (realpath) and reads DDEV's project
 * list; these functions only compare. The job (delete-site.ts) checks them before any change, and the DDEV
 * rules again right before `ddev delete`. A refusal names its rule; nothing here touches the disk.
 */
import path from 'node:path';

/** One rule that refuses a delete. */
export interface GuardRefusal {
  rule: FolderRule | DdevRule;
  message: string;
}

export type FolderRule =
  | 'not-absolute'
  | 'not-normalized'
  | 'symlink'
  | 'filesystem-root'
  | 'home'
  | 'user-folder'
  | 'system'
  | 'navette-data'
  | 'sites-folder'
  | 'local-data'
  | 'local-site'
  | 'copied-from'
  | 'other-site';

export type DdevRule = 'ddev-not-navette' | 'ddev-name-elsewhere' | 'ddev-other-project' | 'ddev-describe-missing' | 'ddev-describe-mismatch';

/** Everything the folder rules compare. Every path absolute and already resolved (realpath) by the caller. */
export interface FolderGuardInput {
  /** The site's root as the registry stores it. */
  root: string;
  /** realpath(root): the folder that would go to the Trash. */
  realRoot: string;
  /** The root itself (its last component) is a symbolic link. */
  rootIsSymlink: boolean;
  home: string;
  /** Navette's data dir (registry, backups, sync history, logs). */
  dataDir: string;
  /** Navette's sites folder (Settings), when it exists. */
  sitesRoot?: string;
  /** Local's app data dir (sites.json…). */
  localDataDir?: string;
  /** Local's site folders (every `path` of Local's sites.json) and Local's default sites folder. */
  localSites: readonly string[];
  /** The Local folder this site was copied from (`importedFrom.localRoot`, shown as "Copied from"). */
  copiedFrom?: string;
  /** The other registry sites. */
  otherSites: ReadonlyArray<{ name: string; root: string }>;
}

/** Folders of the home folder that are never a site's own folder (the folder itself; inside them is fine unless listed below). */
export const HOME_FOLDERS = [
  'Desktop',
  'Documents',
  'Downloads',
  'Library',
  'Movies',
  'Music',
  'Pictures',
  'Public',
  'Sites',
  'Applications',
  'Developer',
  'LocalSites',
  'Local Sites',
] as const;

/** Home folders nothing inside of which is ever trashed (macOS data, the Trash itself, SSH, DDEV's own config). */
export const HOME_NO_GO = ['Library', '.Trash', '.ssh', '.ddev'] as const;

/** System folders nothing inside of which is ever trashed. */
export const SYSTEM_DIRS = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/opt', '/cores', '/dev'] as const;

/** `child` is `parent` or inside it (both absolute and normalized). */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** One folder is the other or holds it. */
export function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

const refuse = (rule: FolderRule | DdevRule, message: string): GuardRefusal => ({ rule, message });

/**
 * Whether `realRoot` may go to the Trash: it must be the site's own folder, and neither hold nor sit inside
 * anything else Navette knows about. Undefined: allowed.
 */
export function checkTrashFolder(input: FolderGuardInput): GuardRefusal | undefined {
  const { root, realRoot, home } = input;
  const shown = realRoot;
  if (!path.isAbsolute(root) || !path.isAbsolute(realRoot)) return refuse('not-absolute', `The site folder ${root} is not an absolute path.`);
  if (path.resolve(root) !== root) return refuse('not-normalized', `The site folder ${root} is not a plain path (it holds “..”, “.” or a trailing slash).`);
  if (input.rootIsSymlink) return refuse('symlink', `The site folder ${root} is a symbolic link: Navette only trashes a real folder.`);
  if (realRoot === path.parse(realRoot).root || /^\/Volumes\/[^/]+$/.test(realRoot) || realRoot === '/Volumes') {
    return refuse('filesystem-root', `${shown} is the top of a disk.`);
  }
  if (isInside(home, realRoot)) return refuse('home', realRoot === home ? `${shown} is your home folder.` : `${shown} holds your home folder.`);
  for (const name of HOME_FOLDERS) {
    if (realRoot === path.join(home, name)) return refuse('user-folder', `${shown} is a folder of your home folder, not a site’s own folder.`);
  }
  for (const name of HOME_NO_GO) {
    if (isInside(realRoot, path.join(home, name))) return refuse('user-folder', `${shown} is inside ~/${name}.`);
  }
  for (const dir of SYSTEM_DIRS) {
    if (isInside(realRoot, dir)) return refuse('system', `${shown} is inside ${dir}, a system folder.`);
  }
  if (overlaps(realRoot, input.dataDir)) return refuse('navette-data', `${shown} ${isInside(realRoot, input.dataDir) ? 'is inside' : 'holds'} Navette’s data folder (backups, sync history).`);
  if (input.sitesRoot && isInside(input.sitesRoot, realRoot)) {
    return refuse('sites-folder', `${shown} ${realRoot === input.sitesRoot ? 'is' : 'holds'} Navette’s sites folder, not one site’s folder.`);
  }
  if (input.localDataDir && overlaps(realRoot, input.localDataDir)) return refuse('local-data', `${shown} overlaps Local’s data folder.`);
  if (input.copiedFrom && overlaps(realRoot, input.copiedFrom)) {
    return refuse('copied-from', `${shown} overlaps ${input.copiedFrom}, the Local site it was copied from (kept untouched as a backup).`);
  }
  for (const local of input.localSites) {
    if (overlaps(realRoot, local)) return refuse('local-site', `${shown} ${isInside(realRoot, local) ? 'is inside' : 'holds'} ${local}, a folder of Local.`);
  }
  for (const other of input.otherSites) {
    if (overlaps(realRoot, other.root)) {
      return refuse('other-site', `${shown} ${isInside(realRoot, other.root) ? 'is inside' : 'holds'} the folder of ${other.name} (${other.root}).`);
    }
  }
  return undefined;
}

/** A DDEV project as `ddev list` / `ddev describe` report it, its approot resolved (realpath) by the caller. */
export interface DdevProjectRef {
  name: string;
  approot: string;
  status?: string;
}

export interface DdevGuardInput {
  /** realpath of the site's root. */
  realRoot: string;
  /** The project name Navette gives the site (core's projectName(slug)). */
  expectedName: string;
  /** `.ddev/navette.json` is in the folder: the project is Navette's. */
  navetteProject: boolean;
  /** Every project `ddev list` knows. */
  listed: readonly DdevProjectRef[];
  /** `ddev describe` run in the site folder (the project every `ddev` command there acts on). */
  described?: DdevProjectRef;
  /** Before `ddev delete` and the export: the describe answer is required. */
  requireDescribed: boolean;
}

/**
 * Whether the DDEV project every `ddev` command run in the site folder acts on is this site's own: named
 * after the site, its approot the site folder, and no other project shares either. Undefined: it is.
 */
export function checkDdevProject(input: DdevGuardInput): GuardRefusal | undefined {
  const { realRoot, expectedName } = input;
  if (!input.navetteProject) return refuse('ddev-not-navette', `${realRoot} holds no DDEV project written by Navette (.ddev/navette.json).`);
  const elsewhere = input.listed.find((p) => p.name === expectedName && p.approot !== realRoot);
  if (elsewhere) return refuse('ddev-name-elsewhere', `DDEV’s project “${expectedName}” belongs to ${elsewhere.approot}, not ${realRoot}.`);
  const other = input.listed.find((p) => p.approot === realRoot && p.name !== expectedName);
  if (other) return refuse('ddev-other-project', `DDEV knows ${realRoot} as project “${other.name}”, not “${expectedName}”.`);
  const d = input.described;
  if (!d) return input.requireDescribed ? refuse('ddev-describe-missing', `DDEV did not describe the project in ${realRoot}.`) : undefined;
  if (d.name !== expectedName || d.approot !== realRoot) {
    return refuse('ddev-describe-mismatch', `In ${realRoot}, DDEV acts on project “${d.name}” at ${d.approot}, not “${expectedName}” at ${realRoot}.`);
  }
  return undefined;
}
