import { homedir } from 'node:os';
import path from 'node:path';

/** Expand a leading `~` / `~/` to the user's home directory. */
export function expandHome(p: string, home: string = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

/** Replace the home directory prefix with `~` (for display only). */
export function tildify(p: string, home: string = homedir()): string {
  if (p === home) return '~';
  if (p.startsWith(home + path.sep)) return '~' + p.slice(home.length);
  return p;
}

/** True if `child` is `parent` or inside it (both resolved). */
export function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
