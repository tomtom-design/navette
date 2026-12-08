/*
 * GitHub repository identity: `owner/name` from the forms a git remote URL takes
 * (https, ssh://, scp-like `git@host:owner/name.git`, git://), and the origin URL of a checkout.
 */

const PART_RE = /^[A-Za-z0-9_.-]+$/;

function ownerName(pathPart: string): string | undefined {
  const parts = pathPart
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/');
  if (parts.length !== 2) return undefined;
  const [owner, name] = parts as [string, string];
  if (!PART_RE.test(owner) || !PART_RE.test(name)) return undefined;
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return undefined;
  return `${owner}/${name}`;
}

/**
 * `owner/name` of a GitHub repository given as `owner/name` or any remote URL form:
 * `https://github.com/owner/name(.git)`, `https://user@github.com/...`, `ssh://git@github.com[:22]/owner/name.git`,
 * `git@github.com:owner/name.git` (also ssh host aliases such as `github-work:owner/name.git`), `git://github.com/...`.
 * Undefined when the input is none of these. Case is kept; compare with `sameGitHubRepo`.
 */
export function normalizeGitHubRepo(input: string): string | undefined {
  const s = input.trim();
  if (s === '' || /\s/.test(s)) return undefined;
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?[^/:]+(?::\d*)?(\/.*)$/i.exec(s);
  if (url) return ownerName(url[1]!);
  const scp = /^(?:[^@/:]+@)?[^/:]+:(?!\/\/)(.+)$/.exec(s);
  if (scp) return ownerName(scp[1]!);
  // bare `owner/name` (a local path such as `/srv/a/b.git` is not a GitHub repo)
  if (s.startsWith('/') || s.startsWith('.') || s.startsWith('~')) return undefined;
  return ownerName(s);
}

/** True when both name the same GitHub repository (GitHub names are case-insensitive). */
export function sameGitHubRepo(a: string, b: string): boolean {
  const x = normalizeGitHubRepo(a);
  const y = normalizeGitHubRepo(b);
  return x !== undefined && y !== undefined && x.toLowerCase() === y.toLowerCase();
}

function unquoteConfigValue(raw: string): string {
  let out = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '"') {
      quoted = !quoted;
    } else if (c === '\\' && i + 1 < raw.length) {
      out += raw[++i];
    } else if (!quoted && (c === '#' || c === ';')) {
      break;
    } else {
      out += c;
    }
  }
  return out.trim();
}

/** `url` of `[remote "<remote>"]` in a git config file's text (no includes, no `insteadOf` rewriting). */
export function parseGitConfigRemoteUrl(text: string, remote = 'origin'): string | undefined {
  let inRemote = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const m = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
      inRemote = !!m && m[1]!.toLowerCase() === 'remote' && (m[2] ?? '').replace(/\\(.)/g, '$1') === remote;
      continue;
    }
    if (!inRemote) continue;
    const kv = /^url\s*=\s*(.*)$/i.exec(line);
    if (kv) return unquoteConfigValue(kv[1]!);
  }
  return undefined;
}
