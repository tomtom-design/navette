/*
 * rsync include/exclude semantics in TypeScript, so the SFTP and FTP manifest walks select exactly the files
 * an rsync run with the same `--include=` / `--exclude=` list would (sync/ignore.ts builds the list).
 *
 * Port of rsync 3.x exclude.c `rule_matches()` + lib/wildmatch.c:
 *   - rules are checked in order, the first match wins; no match = included;
 *   - a trailing `/` makes a rule match directories only;
 *   - a pattern with no `/` and no `**` matches the last path component only;
 *   - a leading `/` anchors the pattern at the transfer root; other patterns with a `/` match the
 *     last N path components (N = slashes + 1); unanchored `**` patterns may start after any `/`;
 *   - `*` and `?` never match `/`, `**` matches anything, `dir/***` matches `dir` and its contents,
 *     `[...]` classes (never matching `/`), `\` escapes the next character;
 *   - an excluded directory is not descended into (its contents are neither sent nor deleted).
 */
import type { FilterRule } from '../types.js';

export interface CompiledRule {
  type: FilterRule['type'];
  /** Pattern without its trailing `/` (as rsync stores it). */
  pattern: string;
  dirOnly: boolean;
  slashCount: number;
  wild: boolean;
  wild2: boolean;
  wild2Prefix: boolean;
  wild3Suffix: boolean;
  source?: string;
}

export function compileRule(rule: FilterRule): CompiledRule {
  let pattern = rule.pattern;
  let dirOnly = false;
  if (pattern.length > 1 && pattern.endsWith('/')) {
    pattern = pattern.slice(0, -1);
    dirOnly = true;
  }
  const slashCount = [...pattern].filter((c) => c === '/').length;
  const wild = /[*?[]/.test(pattern);
  const star2 = wild ? pattern.indexOf('**') : -1;
  const wild2 = star2 !== -1;
  const out: CompiledRule = {
    type: rule.type,
    pattern,
    dirOnly,
    slashCount,
    wild,
    wild2,
    wild2Prefix: star2 === 0,
    wild3Suffix: wild2 && pattern.length >= 3 && pattern.endsWith('***'),
  };
  if (rule.source !== undefined) out.source = rule.source;
  return out;
}

/** True when `rule` matches `relPath` (relative to the transfer root, `/`-separated, no leading `/`). */
export function ruleMatches(rule: CompiledRule, relPath: string, isDir: boolean): boolean {
  if (relPath === '') return false;
  let name = relPath;
  if (rule.slashCount === 0 && !rule.wild2) {
    const i = name.lastIndexOf('/');
    if (i !== -1) name = name.slice(i + 1);
  }
  let pattern = rule.pattern;
  let anchored = false;
  if (pattern.startsWith('/')) {
    anchored = true;
    pattern = pattern.slice(1);
  }
  let slashHandling: number;
  if (!anchored && rule.slashCount > 0 && !rule.wild2) slashHandling = rule.slashCount + 1;
  else if (!anchored && !rule.wild2Prefix && rule.wild2) slashHandling = -1;
  else slashHandling = 0;

  let text = name;
  if (isDir) {
    // rsync appends "/" so that a trailing "/***" also matches the directory itself.
    if (rule.wild3Suffix) text += '/';
  } else if (rule.dirOnly) {
    return false;
  }

  if (rule.wild) return wildmatchWhere(pattern, text, slashHandling);
  if (anchored) return text === pattern;
  // Literal, unanchored: match at the end of the path on a component boundary.
  return text === pattern || (text.length > pattern.length && text.endsWith(pattern) && text[text.length - pattern.length - 1] === '/');
}

/** rsync `wildmatch_array()` with its `where` argument (> 0: last N elements, -1: after any `/`, 0: start). */
function wildmatchWhere(pattern: string, text: string, where: number): boolean {
  if (where > 0) {
    const start = trailingElementsStart(text, where);
    if (start === undefined) return false;
    return wildmatch(pattern, text.slice(start));
  }
  if (wildmatch(pattern, text)) return true;
  if (where < 0) {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '/' && wildmatch(pattern, text.slice(i + 1))) return true;
    }
  }
  return false;
}

/** Start index of the last `count` path elements, or undefined if the path has fewer elements. */
function trailingElementsStart(text: string, count: number): number | undefined {
  let n = count;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === '/' && --n === 0) return i + 1;
  }
  return n === 1 ? 0 : undefined;
}

/** rsync's wildmatch: `*` (no `/`), `**` (anything), `?`, `[...]` (never `/`), `\` escapes. */
export function wildmatch(pattern: string, text: string): boolean {
  return doWild([...pattern], 0, [...text], 0);
}

function doWild(p: string[], pi: number, t: string[], ti: number): boolean {
  for (; pi < p.length; pi++, ti++) {
    let pc = p[pi]!;
    const tc = t[ti];
    if (tc === undefined && pc !== '*') return false;
    switch (pc) {
      case '\\':
        // Literal match with the next pattern character.
        pc = p[++pi] ?? '\\';
        if (tc !== pc) return false;
        break;
      case '?':
        if (tc === '/') return false;
        break;
      case '*': {
        let special = false;
        if (p[pi + 1] === '*') {
          while (p[pi + 1] === '*') pi++;
          special = true;
        }
        pi++;
        if (pi >= p.length) {
          // Trailing star: `*` must not cross a `/`, `**` matches the rest.
          return special || !t.slice(ti).includes('/');
        }
        for (; ; ti++) {
          if (doWild(p, pi, t, ti)) return true;
          if (ti >= t.length) return false;
          if (!special && t[ti] === '/') return false;
        }
      }
      case '[': {
        const r = matchClass(p, pi, tc!);
        if (r === undefined) {
          // Unterminated class: rsync treats it as a failed match.
          return false;
        }
        if (!r.matched || tc === '/') return false;
        pi = r.end;
        break;
      }
      default:
        if (tc !== pc) return false;
    }
  }
  return ti >= t.length;
}

const CLASSES: Record<string, (c: string) => boolean> = {
  alnum: (c) => /^[A-Za-z0-9]$/.test(c),
  alpha: (c) => /^[A-Za-z]$/.test(c),
  blank: (c) => c === ' ' || c === '\t',
  cntrl: (c) => c.length === 1 && (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f),
  digit: (c) => /^[0-9]$/.test(c),
  graph: (c) => /^[\x21-\x7e]$/.test(c),
  lower: (c) => /^[a-z]$/.test(c),
  print: (c) => /^[\x20-\x7e]$/.test(c),
  punct: (c) => /^[!-/:-@[-`{-~]$/.test(c),
  space: (c) => /^[ \t\n\r\f\v]$/.test(c),
  upper: (c) => /^[A-Z]$/.test(c),
  xdigit: (c) => /^[A-Fa-f0-9]$/.test(c),
};

/** Match `c` against the class starting at p[start] === '['. Returns the index of the closing `]`. */
function matchClass(p: string[], start: number, c: string): { matched: boolean; end: number } | undefined {
  let i = start + 1;
  let negated = false;
  if (p[i] === '!' || p[i] === '^') {
    negated = true;
    i++;
  }
  let matched = false;
  let prev: string | undefined;
  let first = true;
  for (; i < p.length; i++) {
    let ch = p[i]!;
    if (ch === ']' && !first) return { matched: matched !== negated, end: i };
    first = false;
    if (ch === '\\') {
      ch = p[++i] ?? '\\';
      if (ch === c) matched = true;
      prev = ch;
      continue;
    }
    if (ch === '-' && prev !== undefined && p[i + 1] !== undefined && p[i + 1] !== ']') {
      let hi = p[++i]!;
      if (hi === '\\') hi = p[++i] ?? '\\';
      if (c >= prev && c <= hi) matched = true;
      prev = undefined;
      continue;
    }
    if (ch === '[' && p[i + 1] === ':') {
      const close = p.indexOf(']', i + 2);
      if (close !== -1 && p[close - 1] === ':') {
        const name = p.slice(i + 2, close - 1).join('');
        const fn = CLASSES[name];
        if (fn) {
          if (fn(c)) matched = true;
          i = close;
          prev = undefined;
          continue;
        }
      }
    }
    if (ch === c) matched = true;
    prev = ch;
  }
  return undefined;
}

export interface FilterMatcher {
  /** True when the entry is excluded (first matching rule is an exclude). */
  excluded(relPath: string, isDir: boolean): boolean;
  /** The first matching rule, if any. */
  match(relPath: string, isDir: boolean): CompiledRule | undefined;
}

export function compileFilters(rules: readonly FilterRule[]): FilterMatcher {
  const compiled = rules.map(compileRule);
  const match = (relPath: string, isDir: boolean): CompiledRule | undefined => compiled.find((r) => ruleMatches(r, relPath, isDir));
  return {
    match,
    excluded: (relPath, isDir) => match(relPath, isDir)?.type === 'exclude',
  };
}

/**
 * Apply rules to a flat list of entries the way rsync's recursive walk does: an entry is selected
 * when it is not excluded AND none of its parent directories is excluded. Paths use `/`, no leading
 * `/`; directories are listed without a trailing `/` and flagged in `dirs`.
 */
export function selectPaths(rules: readonly FilterRule[], paths: readonly string[], dirs: ReadonlySet<string>): string[] {
  const m = compileFilters(rules);
  const excludedDirs = new Set<string>();
  const sorted = [...paths].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  const out: string[] = [];
  for (const p of sorted) {
    const parts = p.split('/');
    let parentExcluded = false;
    for (let i = 1; i < parts.length; i++) {
      if (excludedDirs.has(parts.slice(0, i).join('/'))) {
        parentExcluded = true;
        break;
      }
    }
    const isDir = dirs.has(p);
    if (parentExcluded || m.excluded(p, isDir)) {
      if (isDir) excludedDirs.add(p);
      continue;
    }
    out.push(p);
  }
  return out.sort();
}
