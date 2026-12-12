/*
 * Pure helpers: resolve an environment to an ssh endpoint, build ssh argv, build remote command lines
 * (plain words only, see remoteCommand) and quote rsync's `-e` command line.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import type { Environment, SshConnectionOptions, SshIdentityMode } from '../../types/index.js';
import { sshConfigWords, sshOptionValue, sshOptionValueIssue } from '../../types/ssh-option-value.js';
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

/**
 * Resolve the ssh endpoint of an environment (wpengine or ssh hosts). Refuses (SSH_UNSAFE_REMOTE_ARG) what
 * edits refuse too (hostEditIssues): a user or host ssh would read as an option, an ambiguous option value.
 */
export function resolveSshEndpoint(env: Environment): SshEndpoint {
  const h = env.host;
  if (h.type === 'wpengine' || h.type === 'ssh') assertUnambiguousSshOptions(h.ssh);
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
 * `Name=value` for `ssh -o`: ssh parses the value like a config line (words split on whitespace, double and
 * single quotes and `\` escapes honoured), so a path option's value is quoted as ssh must read it
 * (sshOptionValue in types/ssh-option-value.ts: one path, a list of known_hosts files, or as it is).
 */
export function sshOptionArg(name: string, value: string): string {
  return `${name}=${sshOptionValue(name, value)}`;
}

/**
 * Throws SSH_UNSAFE_REMOTE_ARG for an ssh option value Navette cannot pass unambiguously (sshOptionValueIssue:
 * an unquoted known_hosts list mixing a path with spaces and other files). Edits refuse it already
 * (hostEditIssues); this covers environments saved before that and host objects never validated.
 */
function assertUnambiguousSshOptions(ssh: SshConnectionOptions | undefined): void {
  for (const [name, value] of Object.entries(ssh?.options ?? {})) {
    const issue = sshOptionValueIssue(name, value);
    if (issue !== undefined) throw new NavetteError('SSH_UNSAFE_REMOTE_ARG', `Unsupported ssh option: ${issue}`);
  }
}

/**
 * A known_hosts path as ssh expands it (OpenSSH: `~` or `~/` first, then `${VAR}`, then `%` tokens), for the
 * values Navette can state truthfully: `~`, `${HOME}`, `%d` (the home) and `%%`. Undefined for anything else
 * (`~user`, another variable or token) and for a path that is still relative (ssh reads it from its working
 * directory).
 */
function expandKnownHostsPath(word: string, home: string): string | undefined {
  let p = word;
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  else if (p.startsWith('~')) return undefined;
  let dollar = '';
  for (let i = 0; i < p.length; i++) {
    if (p.startsWith('${', i)) {
      const end = p.indexOf('}', i + 2);
      if (end === -1 || p.slice(i + 2, end) !== 'HOME') return undefined;
      dollar += home;
      i = end;
    } else dollar += p[i];
  }
  let out = '';
  for (let i = 0; i < dollar.length; i++) {
    if (dollar[i] !== '%') {
      out += dollar[i];
      continue;
    }
    const token = dollar[++i];
    if (token === '%') out += '%';
    else if (token === 'd') out += home;
    else return undefined;
  }
  return out.startsWith('/') ? out : undefined;
}

/**
 * The first file of a UserKnownHostsFile value as ssh reads what sshOptionArg passes, expanded as ssh does
 * (expandKnownHostsPath, `home` for `~`, `${HOME}` and `%d`): the file ssh adds new keys to. Undefined for an
 * empty value, one ssh refuses (unbalanced quotes, `none` with other files), `none`, an ambiguous list
 * (refused before ssh runs) and a first file Navette cannot expand truthfully.
 */
export function firstKnownHostsFile(value: string, home: string = homedir()): string | undefined {
  if (sshOptionValueIssue('UserKnownHostsFile', value) !== undefined) return undefined;
  const words = sshConfigWords(sshOptionValue('UserKnownHostsFile', value));
  const first = words?.[0];
  if (first === undefined || first === '' || words!.some((w) => w.toLowerCase() === 'none')) return undefined;
  return expandKnownHostsPath(first, home);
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
