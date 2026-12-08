import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { SearchReplacePair } from '../../sync/search-replace.js';
import { isPathInside } from '../../util/paths.js';

/** Where DDEV mounts the project root inside the web container. */
export const CONTAINER_ROOT = '/var/www/html';

/** Host dir (relative to the site root) for temp files shared with the container. */
export const TMP_DIR_REL = path.join('.ddev', 'navette-tmp');

/** Docroot relative to the project root, in the form DDEV expects (posix, no leading ./). */
export function relativeDocroot(root: string, docroot: string): string {
  if (!isPathInside(docroot, root)) {
    throw new NavetteError('RUNTIME_DOCROOT_OUTSIDE', `docroot ${docroot} is not inside the site root ${root}`);
  }
  const rel = path.relative(path.resolve(root), path.resolve(docroot));
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

/** Host path under the site root -> path inside the web container. */
export function toContainerPath(root: string, hostPath: string): string {
  if (!isPathInside(hostPath, root)) {
    throw new NavetteError('RUNTIME_PATH_NOT_MOUNTED', `${hostPath} is outside ${root}: not visible in the DDEV container`);
  }
  const rel = path.relative(path.resolve(root), path.resolve(hostPath));
  return rel === '' ? CONTAINER_ROOT : path.posix.join(CONTAINER_ROOT, ...rel.split(path.sep));
}

/** Path inside the web container -> host path. */
export function toHostPath(root: string, containerPath: string): string {
  const norm = path.posix.normalize(containerPath);
  if (norm !== CONTAINER_ROOT && !norm.startsWith(CONTAINER_ROOT + '/')) {
    throw new NavetteError('RUNTIME_PATH_NOT_MOUNTED', `${containerPath} is not under ${CONTAINER_ROOT}`);
  }
  return path.join(root, ...norm.slice(CONTAINER_ROOT.length).split('/').filter(Boolean));
}

/** The DDEV project name for a site: the slug itself, so URLs are `<slug>.ddev.site`. */
export function projectName(slug: string): string {
  return slug;
}

/**
 * Search-replace pairs to run on every site's DB when the DDEV router's HTTPS port changes
 * (e.g. 8443 -> 443 once Local is retired). Port 443 is written without a port.
 * Pairs cover plain and JSON-escaped URLs, at a host boundary (`:84430` or `acme.ddev.site.x` never match).
 */
export function routerPortChangeReplacements(
  oldPort: number,
  newPort: number,
  slug: string,
): SearchReplacePair[] {
  if (oldPort === newPort) return [];
  const host = `${slug}.ddev.site`;
  const withPort = (p: number): string => (p === 443 ? host : `${host}:${p}`);
  const esc = (s: string): string => s.replace(/\//g, '\\/');
  const from = `${withPort(oldPort)}`;
  const to = `${withPort(newPort)}`;
  return [
    { from: `https://${from}`, to: `https://${to}` },
    { from: esc(`https://${from}`), to: esc(`https://${to}`) },
    { from: `//${from}`, to: `//${to}` },
    { from: esc(`//${from}`), to: esc(`//${to}`) },
  ].map((p) => ({ ...p, boundary: 'host' as const }));
}
