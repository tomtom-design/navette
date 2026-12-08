/**
 * Version bump: the root package.json and every workspace package.json matched by
 * pnpm-workspace.yaml (`dir/*` and `dir` patterns only).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** The `packages:` list of pnpm-workspace.yaml (a line scan, no yaml dependency). */
export function workspacePatterns(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const start = lines.findIndex((l) => /^packages:\s*(#.*)?$/.test(l));
  if (start < 0) return [];
  const patterns: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const m = /^\s+-\s+(.+?)\s*(#.*)?$/.exec(line);
    if (!m) break;
    patterns.push(m[1]!.replace(/^(['"])(.*)\1$/, '$2'));
  }
  return patterns;
}

/**
 * Repo-relative package.json paths: root first, then each workspace package in pattern order
 * (directories sorted). Throws on a pattern other than `dir/*` or `dir`.
 */
export function packageJsonFiles(repoRoot: string): string[] {
  const files = ['package.json'];
  const wsFile = path.join(repoRoot, 'pnpm-workspace.yaml');
  if (!existsSync(wsFile)) return files;
  for (const pattern of workspacePatterns(readFileSync(wsFile, 'utf8'))) {
    const clean = pattern.replace(/\/+$/, '');
    let dirs: string[];
    if (/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/\*$/.test(clean)) {
      const parent = clean.slice(0, -2);
      const abs = path.join(repoRoot, parent);
      dirs = existsSync(abs)
        ? readdirSync(abs)
            .filter((d) => !d.startsWith('.') && statSync(path.join(abs, d)).isDirectory())
            .sort()
            .map((d) => `${parent}/${d}`)
        : [];
    } else if (/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(clean) && !clean.split('/').includes('..')) {
      dirs = [clean];
    } else {
      throw new Error(`pnpm-workspace.yaml: unsupported package pattern "${pattern}" (only "dir/*" and "dir")`);
    }
    for (const d of dirs) {
      const rel = `${d}/package.json`;
      if (existsSync(path.join(repoRoot, rel)) && !files.includes(rel)) files.push(rel);
    }
  }
  return files;
}

export function readVersion(jsonText: string): string | undefined {
  const obj = JSON.parse(jsonText) as Record<string, unknown>;
  return typeof obj.version === 'string' ? obj.version : undefined;
}

/**
 * Set `version`, keeping key order (a missing version goes right after "private", else after
 * "name", else first). Output: 2-space JSON with a trailing newline.
 */
export function setVersion(jsonText: string, version: string): string {
  const obj = JSON.parse(jsonText) as Record<string, unknown>;
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('package.json is not an object');
  let result: Record<string, unknown>;
  if ('version' in obj) {
    result = { ...obj, version };
  } else {
    const keys = Object.keys(obj);
    const anchor = keys.includes('private') ? 'private' : keys.includes('name') ? 'name' : null;
    result = {};
    if (anchor === null) result.version = version;
    for (const k of keys) {
      result[k] = obj[k];
      if (k === anchor) result.version = version;
    }
  }
  return JSON.stringify(result, null, 2) + '\n';
}
