/*
 * How ssh reads the value of `-o Name=value` (as a config line: OpenSSH's argv_split), and how Navette passes
 * the value of a path option so that ssh reads what the user meant. Pure string logic, shared by the edit
 * checks (site.ts hostEditIssues) and the ssh argv (transports/ssh/connection.ts sshOptionArg).
 */

/**
 * ssh options whose value is a path (lower case). Command options (ProxyCommand, LocalCommand...) are not
 * among them: ssh takes their value as it is, quotes included.
 */
const SSH_PATH_OPTIONS: ReadonlySet<string> = new Set([
  'certificatefile',
  'controlpath',
  'globalknownhostsfile',
  'identityagent',
  'identityfile',
  'pkcs11provider',
  'revokedhostkeys',
  'securitykeyprovider',
  'userknownhostsfile',
  'xauthlocation',
]);

/** Path options whose value is a list of files, one per word (`~/.navette/kh ~/.ssh/known_hosts`). */
const SSH_PATH_LIST_OPTIONS: ReadonlySet<string> = new Set(['globalknownhostsfile', 'userknownhostsfile']);

/** How a path starts as ssh expands it: absolute, `~`, a `%` token, an `${ENV}` variable, relative `.`. */
const PATH_START_RE = /^[/~%$.]/;

/**
 * The words of a config line value as ssh splits them (OpenSSH's argv_split): whitespace separates words
 * outside quotes; `"…"` and `'…'` quote; `\` escapes a quote, a backslash or (outside quotes) a space; a
 * `#` where a word would start begins a comment. Undefined for an unterminated quote (ssh refuses the line).
 */
export function sshConfigWords(line: string): string[] | undefined {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= line.length || line[i] === '#') break;
    let word = '';
    let quote: string | undefined;
    for (; i < line.length; i++) {
      const c = line[i]!;
      const next = line[i + 1];
      if (c === '\\' && next !== undefined && (next === '"' || next === "'" || next === '\\' || (quote === undefined && next === ' '))) {
        word += next;
        i++;
      } else if (quote === undefined && (c === ' ' || c === '\t')) break;
      else if (quote === undefined && (c === '"' || c === "'")) quote = c;
      else if (quote !== undefined && c === quote) quote = undefined;
      else word += c;
    }
    if (quote !== undefined) return undefined;
    words.push(word);
  }
  return words;
}

/**
 * Whether a value quotes or escapes on its own, as in ssh_config: a `"`, a `\`, or an apostrophe that opens
 * a quote (at the start of a word or of a path segment: `'/a b/kh'`, `~/'Group Containers'/x`). An apostrophe
 * inside a name (`Alex's`, `Kids'`) is part of the path.
 */
function quotesItself(value: string): boolean {
  return /["\\]/.test(value) || /(?:^|[\s/])'/.test(value);
}

/**
 * What Navette does with the value of a path option:
 * - `as-is`: not a path option, nothing to protect, quoted or escaped by the user, a known_hosts list whose
 *   every word starts like a path, or a list naming `none` (ssh refuses it loudly: `none` must be alone);
 * - `one-path`: double-quoted as ONE path (spaces or apostrophes in a name);
 * - `list`: a known_hosts list whose members have apostrophes in a name: each such member double-quoted;
 * - `ambiguous`: a known_hosts list, unquoted, whose later word starts like a path but not every word does
 *   (`~/Library/Application Support/x/kh ~/.ssh/known_hosts`): one path, or several files? Refused where it
 *   is edited or used (sshOptionValueIssue); passed as it is if it gets through, so ssh still reads the later
 *   files (one bogus path would hide them, and a changed host key would no longer be refused).
 */
type PathValueShape = 'as-is' | 'one-path' | 'list' | 'ambiguous';

function pathValueShape(name: string, value: string): PathValueShape {
  const option = name.toLowerCase();
  if (!SSH_PATH_OPTIONS.has(option) || value.trim() === '' || quotesItself(value)) return 'as-is';
  if (!/\s/.test(value.trim())) return value.includes("'") ? 'one-path' : 'as-is';
  if (!SSH_PATH_LIST_OPTIONS.has(option)) return 'one-path';
  const words = value.trim().split(/\s+/);
  if (words.some((w) => w.toLowerCase() === 'none')) return 'as-is';
  if (words.every((w) => PATH_START_RE.test(w))) return value.includes("'") ? 'list' : 'as-is';
  if (words.slice(1).some((w) => PATH_START_RE.test(w))) return 'ambiguous';
  return 'one-path';
}

/**
 * The value of `-o name=value` as Navette passes it to ssh (see PathValueShape):
 * - as it is, except the value of a path option (UserKnownHostsFile, IdentityAgent, ControlPath…) with
 *   spaces or an apostrophe in a name and no quoting of its own, which is double-quoted so that ssh reads ONE
 *   path (`UserKnownHostsFile=/a b/kh` is not the two files `/a` and `b/kh`);
 * - for UserKnownHostsFile / GlobalKnownHostsFile, a value whose every word starts like a path is a list of
 *   files (`~/.navette/kh ~/.ssh/known_hosts`), passed as it is (a member with an apostrophe in a name is
 *   double-quoted on its own); a list naming `none` and an ambiguous one are passed as they are.
 * A single known_hosts path whose later word starts like a path (`/srv/my .keys/kh`, a folder `my .keys`)
 * reads as a list: quote or escape it, as in ssh_config.
 */
export function sshOptionValue(name: string, value: string): string {
  switch (pathValueShape(name, value)) {
    case 'one-path':
      return `"${value.trim()}"`;
    case 'list':
      return value
        .trim()
        .split(/(\s+)/)
        .map((w) => (w.includes("'") ? `"${w}"` : w))
        .join('');
    default:
      return value;
  }
}

/**
 * Why Navette refuses this option value where a host is edited or used (a sentence starting with `name`), or
 * undefined: an ambiguous known_hosts list (see PathValueShape). The message shows the likely meaning, quoted:
 * each word that starts like a path begins a file, the words after it are the rest of its path.
 */
export function sshOptionValueIssue(name: string, value: string): string | undefined {
  if (pathValueShape(name, value) !== 'ambiguous') return undefined;
  const files: string[] = [];
  let start = -1;
  let end = -1;
  for (const m of value.matchAll(/\S+/g)) {
    if (start !== -1 && PATH_START_RE.test(m[0])) {
      files.push(value.slice(start, end));
      start = -1;
    }
    if (start === -1) start = m.index;
    end = m.index + m[0].length;
  }
  files.push(value.slice(start, end));
  const example = files.map((f) => (/\s/.test(f) ? `"${f}"` : f)).join(' ');
  return (
    `${name} is ambiguous: ssh reads a value with spaces as a list of known_hosts files, and only some of these words start like a path ` +
    `(/ ~ % $ .). To keep the list, quote or escape the file whose path has spaces, for example: ${example}`
  );
}
