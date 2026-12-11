/*
 * Pure helpers: resolve an environment to an ssh endpoint, build ssh argv, build remote command lines
 * (plain words only, see remoteCommand) and quote rsync's `-e` command line.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { Environment, SshConnectionOptions, SshIdentityMode } from '../../types/index.js';
import { expandHome } from '../../util/paths.js';

export const WPE_GATEWAY_DOMAIN = 'ssh.wpengine.net';

export interface SshEndpoint {
  hostType: 'wpengine' | 'ssh';
  host: string;
  port?: number;
  user: string;
  /** WordPress root used for rsync and `cd` before WP-CLI. */
  root: string;
  wpCliPath: string;
  /** WP Engine install name (wpengine hosts only). */
  install?: string;
  ssh: SshConnectionOptions;
}

/**
 * Characters allowed in remote paths: they travel unquoted through the remote shell (rsync server args,
 * `cd`) and through WP Engine's gateway re-parse (see remoteCommand).
 */
const SAFE_REMOTE_PATH_RE = /^\/[A-Za-z0-9_./@+~-]*$/;

export function assertSafeRemotePath(p: string, what = 'remote path'): string {
  if (!SAFE_REMOTE_PATH_RE.test(p) || p.split('/').includes('..')) {
    throw new NavetteError(
      'SSH_UNSAFE_REMOTE_PATH',
      `Unsupported ${what} "${p}": only absolute paths made of letters, digits and _ . / @ + ~ - are supported`,
    );
  }
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/**
 * Throws SSH_UNSAFE_REMOTE_ARG for an ssh user or host that ssh would read as an option (leading `-`) or
 * that cannot be one word of `user@host` (whitespace, control characters). Edits refuse a leading `-`
 * already (EnvironmentEditSchema); this covers environments saved before that (the stored schema lets them
 * load) and host objects that were never validated (unsaved form values).
 */
export function assertSafeSshName(name: string, what: 'user' | 'host'): string {
  // eslint-disable-next-line no-control-regex
  if (name === '' || name.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(name)) {
    throw new NavetteError(
      'SSH_UNSAFE_REMOTE_ARG',
      `Unsupported SSH ${what} "${name}": it must not be empty, start with "-" or contain spaces or control characters`,
    );
  }
  return name;
}

/** Resolve the ssh endpoint of an environment (wpengine or ssh hosts). */
export function resolveSshEndpoint(env: Environment): SshEndpoint {
  const h = env.host;
  if (h.type === 'wpengine') {
    if (!h.install) {
      throw new NavetteError(
        'SYNC_NEEDS_INSTALL',
        `Environment "${env.name}" has no WP Engine install name yet: set it before syncing`,
      );
    }
    const ep: SshEndpoint = {
      hostType: 'wpengine',
      host: assertSafeSshName(h.gateway?.host ?? `${h.install}.${WPE_GATEWAY_DOMAIN}`, 'host'),
      user: assertSafeSshName(h.gateway?.user ?? h.install, 'user'),
      root: `/sites/${h.install}`,
      wpCliPath: 'wp',
      install: h.install,
      ssh: h.ssh ?? {},
    };
    if (h.gateway?.port !== undefined) ep.port = h.gateway.port;
    return ep;
  }
  if (h.type === 'ssh') {
    const ep: SshEndpoint = {
      hostType: 'ssh',
      host: assertSafeSshName(h.host, 'host'),
      user: assertSafeSshName(h.user, 'user'),
      root: assertSafeRemotePath(h.root, 'remote root'),
      wpCliPath: assertPlainRemoteWord(h.wpCliPath ?? 'wp', 'WP-CLI path'),
      ssh: h.ssh ?? {},
    };
    if (h.port !== undefined) ep.port = h.port;
    return ep;
  }
  throw new NavetteError(
    'TRANSPORT_UNSUPPORTED',
    `Environment "${env.name}" uses host type "${h.type}", which is not an ssh host (SFTP and FTP hosts use their own transports)`,
  );
}

export function endpointLabel(ep: SshEndpoint): string {
  return `${ep.user}@${ep.host}${ep.port !== undefined && ep.port !== 22 ? `:${ep.port}` : ''}:${ep.root}`;
}

export function sshDestination(ep: SshEndpoint): string {
  return `${ep.user}@${ep.host}`;
}

/**
 * Identity mode of an endpoint: the environment's `ssh.identity`, else `navette` for WP Engine and
 * `system` for generic SSH hosts. An explicit `ssh.identityFile` (test hosts) always means `system`:
 * that host keeps today's behaviour (its own key, ssh config as-is).
 */
export function sshIdentityMode(ep: Pick<SshEndpoint, 'hostType' | 'ssh'>): SshIdentityMode {
  if (ep.ssh.identityFile) return 'system';
  return ep.ssh.identity ?? (ep.hostType === 'wpengine' ? 'navette' : 'system');
}

/** Navette-owned ssh config used in `navette` identity mode (`ssh -F <it>`). */
export function navetteSshConfigPath(home: string = homedir()): string {
  return path.join(home, '.navette', 'ssh', 'config');
}

/** Options Navette always sets on the command line (also written to the Navette-owned ssh config). */
export const SSH_DEFAULT_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['BatchMode', 'yes'],
  ['ConnectTimeout', '20'],
  ['ServerAliveInterval', '15'],
  ['ServerAliveCountMax', '4'],
  ['StrictHostKeyChecking', 'accept-new'],
  ['LogLevel', 'ERROR'],
];

export interface SshArgsOptions {
  /** Enables multiplexing (`ControlMaster=auto`) on this socket path. */
  controlPath?: string;
  /** Seconds the master stays up after the last client (default 300). */
  controlPersist?: number;
  home?: string;
  /** Navette-owned ssh config for `navette` identity mode (default `navetteSshConfigPath(home)`). */
  configFile?: string;
}

/**
 * ssh options (without destination/command).
 * - `system` identity mode: the user's `~/.ssh/config` and agent stay in charge unless the endpoint
 *   sets `ssh.identityFile` / `ssh.options` (test hosts).
 * - `navette` identity mode: `-F <Navette-owned config>` first, so ssh reads that file instead of
 *   `~/.ssh/config` and `/etc/ssh/ssh_config` (identity, agent and known_hosts are set there, see
 *   identity.ts). The file must exist before ssh runs (`ensureNavetteSshConfig`).
 * For each option the first value ssh sees wins (command line before config file), so endpoint options
 * replace the defaults instead of being appended after them.
 */
export function buildSshArgs(ep: SshEndpoint, opts: SshArgsOptions = {}): string[] {
  const o = new Map<string, string>(SSH_DEFAULT_OPTIONS);
  if (opts.controlPath) {
    o.set('ControlMaster', 'auto');
    o.set('ControlPath', opts.controlPath);
    o.set('ControlPersist', String(opts.controlPersist ?? 300));
  }
  const args: string[] = [];
  if (ep.ssh.identityFile) {
    o.set('IdentitiesOnly', 'yes');
    args.push('-i', expandHome(ep.ssh.identityFile, opts.home));
  }
  // Case-insensitive override (ssh option names are case-insensitive).
  for (const [k, v] of Object.entries(ep.ssh.options ?? {})) {
    for (const existing of [...o.keys()]) if (existing.toLowerCase() === k.toLowerCase()) o.delete(existing);
    o.set(k, v);
  }
  const out: string[] = [];
  if (sshIdentityMode(ep) === 'navette') out.push('-F', opts.configFile ?? navetteSshConfigPath(opts.home));
  for (const [k, v] of o) out.push('-o', sshOptionArg(k, v));
  out.push(...args);
  if (ep.port !== undefined) out.push('-p', String(ep.port));
  return out;
}

/**
 * ssh options whose value is a path (lower case). ssh parses `-o` values like config lines: words split on
 * whitespace, double and single quotes and `\` escapes honoured. Command options (ProxyCommand,
 * LocalCommand...) are not among them: ssh takes their value as it is, quotes included.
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
 * The value of `-o name=value` as Navette passes it. As it is, except a path option's value with whitespace
 * and no quoting of its own (no `"`, `'` or `\`), which is double-quoted so that ssh reads ONE path
 * (`UserKnownHostsFile=/a b/kh` is not the two files `/a` and `b/kh`) — unless the option takes a list of
 * files (UserKnownHostsFile, GlobalKnownHostsFile) and every word starts like a path: that is the list
 * (`~/.navette/kh ~/.ssh/known_hosts`), passed as it is. A value that quotes or escapes its own spaces
 * (`"~/Library/Group Containers/x/agent.sock"`, `~/Library/Group\ Containers/...`) is never quoted again.
 */
function sshOptionValue(name: string, value: string): string {
  const option = name.toLowerCase();
  if (!SSH_PATH_OPTIONS.has(option) || !/\s/.test(value) || value.trim() === '' || /["'\\]/.test(value)) return value;
  const words = value.trim().split(/\s+/);
  if (SSH_PATH_LIST_OPTIONS.has(option) && words.every((w) => PATH_START_RE.test(w))) return value;
  return `"${value}"`;
}

/** `Name=value` for `ssh -o` (see sshOptionValue). */
export function sshOptionArg(name: string, value: string): string {
  return `${name}=${sshOptionValue(name, value)}`;
}

/**
 * The words of a config line value as ssh splits them (OpenSSH's argv_split): whitespace separates words
 * outside quotes; `"…"` and `'…'` quote; `\` escapes a quote, a backslash or (outside quotes) a space; a
 * `#` where a word would start begins a comment. Undefined for an unterminated quote (ssh refuses the line).
 */
function sshConfigWords(line: string): string[] | undefined {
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
 * The first file of a UserKnownHostsFile value as ssh reads what sshOptionArg passes (`~` expanded with
 * `home`): the file ssh adds new keys to. Undefined for `none`, an empty value or one ssh cannot parse.
 */
export function firstKnownHostsFile(value: string, home?: string): string | undefined {
  const first = sshConfigWords(sshOptionValue('UserKnownHostsFile', value))?.[0];
  if (first === undefined || first === '' || first.toLowerCase() === 'none') return undefined;
  return expandHome(first, home);
}

/** POSIX shell quoting for one word of a LOCAL command line (never for remote commands: see remoteCommand). */
export function shQuote(s: string): string {
  if (s === '') return "''";
  if (/^[A-Za-z0-9_/.,:=@%+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function shCommand(words: readonly string[]): string {
  return words.map(shQuote).join(' ');
}

/**
 * Remote command lines are made of plain words only. WP Engine's SSH gateway parses the command line one
 * more time than sshd + the login shell: it splits SSH_ORIGINAL_COMMAND shell-style (quote removal, no
 * expansion) and re-joins the words with single spaces before `bash -c`. Quoting therefore cannot protect
 * anything (`eval '<php>'` reaches bash as `eval <php>`). A plain word needs no quoting in a POSIX shell
 * and comes out of that split + re-join unchanged, so the gateway and a normal sshd run the same command.
 * Payloads (PHP, SQL) travel on stdin instead (`wp eval-file -`).
 *
 * Plain: letters, digits and `_ / . , : = @ % + -`; plus absolute paths accepted by assertSafeRemotePath
 * (which may also contain `~`, never at the start of the word, so it is never a tilde expansion).
 */
const PLAIN_WORD_RE = /^(?:[A-Za-z0-9_/.,:=@%+-]+|\/[A-Za-z0-9_./@+~-]*)$/;
/** Shell operators allowed as standalone words between the commands of a remote command line. */
const REMOTE_OPERATORS: ReadonlySet<string> = new Set(['&&', '||', '|', ';']);

export function isPlainRemoteWord(word: string): boolean {
  return PLAIN_WORD_RE.test(word);
}

/** Throws SSH_UNSAFE_REMOTE_ARG unless `word` is plain (see remoteCommand). */
export function assertPlainRemoteWord(word: string, what = 'remote command argument'): string {
  if (!isPlainRemoteWord(word)) {
    throw new NavetteError(
      'SSH_UNSAFE_REMOTE_ARG',
      `Unsupported ${what} "${word}": remote command words may only contain letters, digits and _ / . , : = @ % + - ` +
        '(WP Engine\'s SSH gateway re-parses the command line, so quoting cannot be used)',
    );
  }
  return word;
}

/**
 * Remote command line from plain words and standalone operators (`&&`, `||`, `|`, `;`), joined with single
 * spaces: invariant under the gateway's split + re-join, and the same single command for a normal sshd.
 */
export function remoteCommand(words: readonly string[]): string {
  if (words.length === 0) throw new NavetteError('SSH_UNSAFE_REMOTE_ARG', 'Empty remote command');
  for (const w of words) if (!REMOTE_OPERATORS.has(w)) assertPlainRemoteWord(w);
  return words.join(' ');
}

/** Words of `cd <root> && <wp> <args...>` (see remoteCommand). */
export function remoteWpWords(ep: SshEndpoint, args: readonly string[]): string[] {
  return ['cd', ep.root, '&&', ep.wpCliPath, ...args];
}

/** `cd <root> && <wp> <args...>` for the remote shell; every argument must be a plain word. */
export function remoteWpCommand(ep: SshEndpoint, args: readonly string[]): string {
  return remoteCommand(remoteWpWords(ep, args));
}

/**
 * Build rsync's `-e` value. rsync splits it on whitespace itself (GNU rsync and openrsync both honour
 * single quotes), so every word containing whitespace or quotes is single-quoted. Words containing a
 * single quote cannot be represented portably and are rejected.
 */
export function rsyncRemoteShell(sshPath: string, sshArgs: readonly string[]): string {
  return [sshPath, ...sshArgs]
    .map((w) => {
      if (w === '') return "''";
      if (/^[A-Za-z0-9_/.,:=@%+~-]+$/.test(w)) return w;
      if (w.includes("'")) {
        throw new NavetteError('SSH_UNQUOTABLE_ARG', `Cannot pass "${w}" to rsync -e (contains a single quote)`);
      }
      return `'${w}'`;
    })
    .join(' ');
}
