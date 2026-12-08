import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isNotFound } from '../../util/fs.js';

/*
 * Minimal, read-only extraction of the database constants from a wp-config.php.
 * It is NOT a PHP interpreter: it strips comments, understands single/double-quoted literals and
 * `define()` calls, and reports anything else (getenv(), concatenation, variables) as unresolved.
 */

export type WpConfigValue = { kind: 'literal'; value: string } | { kind: 'dynamic'; expr: string };

export interface WpConfigInfo {
  /** Path that was parsed, if any. */
  file: string | undefined;
  constants: Record<string, WpConfigValue>;
  tablePrefix: string | undefined;
}

export interface WpDbSettings {
  dbName: string;
  dbUser: string;
  dbPassword: string;
  /** Where each value came from. */
  source: 'wp-config' | 'default';
  warnings: string[];
}

/** Characters we accept in a database name that is later interpolated into SQL / PHP / argv. */
export const SAFE_DB_NAME_RE = /^[A-Za-z0-9_]{1,64}$/;

/** Remove `//`, `#` and block comments outside of string literals. Keeps string contents intact. */
export function stripPhpComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === "'" || c === '"') {
      const start = i;
      i++;
      while (i < n && src[i] !== c) i += src[i] === '\\' ? 2 : 1;
      i++;
      out += src.slice(start, i);
    } else if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '#' && next !== '[') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Parse one PHP string literal starting at `s[0]`. Returns undefined if not a plain literal. */
function readLiteral(s: string): { value: string; length: number } | undefined {
  const q = s[0];
  if (q !== "'" && q !== '"') return undefined;
  let value = '';
  let i = 1;
  while (i < s.length) {
    const c = s[i]!;
    if (c === q) return { value, length: i + 1 };
    if (c === '\\') {
      const e = s[i + 1];
      if (e === undefined) return undefined;
      if (q === "'") {
        value += e === '\\' || e === "'" ? e : '\\' + e;
      } else if (e === '\\' || e === '"' || e === '$') value += e;
      else if (e === 'n') value += '\n';
      else if (e === 't') value += '\t';
      else if (e === 'r') value += '\r';
      else value += '\\' + e;
      i += 2;
      continue;
    }
    // Interpolation in double quotes is dynamic.
    if (q === '"' && (c === '$' || (c === '{' && s[i + 1] === '$'))) return undefined;
    value += c;
    i++;
  }
  return undefined;
}

/** Split `define(<name>, <expr>)` arguments at the top-level comma / closing paren. */
function readExpression(s: string): { expr: string; length: number } {
  let depth = 0;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "'" || c === '"') {
      i++;
      while (i < s.length && s[i] !== c) i += s[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') {
      if (depth === 0) break;
      depth--;
    } else if (c === ',' && depth === 0) break;
    else if (c === ';' && depth === 0) break;
    i++;
  }
  return { expr: s.slice(0, i).trim(), length: i };
}

export function parseWpConfig(source: string, file?: string): WpConfigInfo {
  const code = stripPhpComments(source);
  const constants: Record<string, WpConfigValue> = {};
  const defineRe = /\bdefine\s*\(\s*(['"])([A-Z0-9_]+)\1\s*,\s*/g;
  for (const m of code.matchAll(defineRe)) {
    const name = m[2]!;
    // First definition wins, like PHP.
    if (name in constants) continue;
    const rest = code.slice(m.index + m[0].length);
    const lit = readLiteral(rest);
    const { expr } = readExpression(rest);
    if (lit && /^\s*[,)]/.test(rest.slice(lit.length))) constants[name] = { kind: 'literal', value: lit.value };
    else constants[name] = { kind: 'dynamic', expr };
  }
  let tablePrefix: string | undefined;
  const prefix = /\$table_prefix\s*=\s*/.exec(code);
  if (prefix) {
    const lit = readLiteral(code.slice(prefix.index + prefix[0].length));
    if (lit) tablePrefix = lit.value;
  }
  return { file, constants, tablePrefix };
}

/** Find and parse `wp-config.php` (docroot, then the parent dir like WordPress does). */
export async function readWpConfig(docroot: string): Promise<WpConfigInfo> {
  for (const file of [path.join(docroot, 'wp-config.php'), path.join(path.dirname(docroot), 'wp-config.php')]) {
    try {
      return parseWpConfig(await readFile(file, 'utf8'), file);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }
  return { file: undefined, constants: {}, tablePrefix: undefined };
}

/** DB name / user / password the prepend should expose, with warnings for anything unusable. */
export function resolveDbSettings(info: WpConfigInfo, fallbackDbName = 'db'): WpDbSettings {
  const warnings: string[] = [];
  const pick = (name: string): string | undefined => {
    const c = info.constants[name];
    if (!c) return undefined;
    if (c.kind === 'literal') return c.value;
    warnings.push(`${name} in wp-config.php is not a plain string (${c.expr.slice(0, 60)}); using the default`);
    return undefined;
  };
  let dbName = pick('DB_NAME');
  if (dbName !== undefined && !SAFE_DB_NAME_RE.test(dbName)) {
    warnings.push(`DB_NAME "${dbName}" has unsupported characters; using "${fallbackDbName}"`);
    dbName = undefined;
  }
  const found = dbName !== undefined;
  if (!found && !info.file) warnings.push('no wp-config.php found; using the default database name');
  return {
    dbName: dbName ?? fallbackDbName,
    // DDEV's db container always has root/root; the credentials in wp-config.php are for Local.
    dbUser: 'root',
    dbPassword: 'root',
    source: found ? 'wp-config' : 'default',
    warnings,
  };
}
