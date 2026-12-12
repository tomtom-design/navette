/*
 * Read-only SSH connection test of `ssh` and `wpengine` environments (T135, contract #ssh-test-job), in the
 * shape of the SFTP and FTP tests (sftp/sftp-connection-test.ts, ftp/ftp-connection-test.ts).
 *
 * It runs ONE ssh with exactly the options push/pull use (buildSshArgs: Navette's identity and its ssh
 * config in `navette` mode, the host's identity file and options otherwise, StrictHostKeyChecking
 * accept-new into the same known_hosts), plus `-v` so that ssh says what it did with the host key, and
 * forced to a fresh, non-shared connection (FRESH_CONNECTION_OPTIONS, first on the command line so they win
 * over the host's options and the user's ~/.ssh/config): attaching to an existing master would skip the
 * host key check and the login, and a master forked by the test would outlive it (and, under `-v`, keep
 * ssh's stderr open). Jump hosts too: `ssh -G` with the same options first (it reads the config, connects
 * nothing) and, for a `proxyjump`, an explicit ProxyCommand that runs every hop fresh (jumpProxyCommand),
 * the jump hosts the first hop itself goes through in the ssh config included (its own ProxyJump, probed with
 * `ssh -G` too: expandJumpChain). Not rewritten, and said in the log: a user's own ProxyCommand (of the
 * target, or of that first hop), a ProxyJump that is not plain words, a loop. The test settles on ssh's own
 * exit (plus SSH_OUTPUT_DRAIN_MS), so a master such a hop leaves holding the pipes cannot turn a pass into a
 * timeout.
 * The remote command only looks: shell builtins (`echo`, `test`, `cd`) check the root and the
 * WordPress markers, then `wp eval-file - --skip-wordpress` reads a one-line PHP payload from stdin that
 * prints WP-CLI's version (the way push/pull run PHP: `eval-file -`, see remoteCommand). Nothing is
 * written on the remote. Locally, accept-new may add the host key to the known_hosts file (as push/pull
 * would), and `navette` mode writes Navette's ssh config (as push/pull do).
 *
 * ssh's debug output is parsed (host key fingerprint, known / added, failures), never logged as is. The
 * test handles no secret value: the key stays in the agent or the key file, nothing is typed or resolved.
 */
import { access, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { NavetteError } from '../../errors.js';
import { CancelledError } from '../../jobs/index.js';
import type { Job, JobContext, JobManager } from '../../jobs/index.js';
import type { SshHost, WpEngineHost } from '../../types/index.js';
import { exec, ExecError } from '../../util/exec.js';
import type { ExecResult } from '../../util/exec.js';
import { isPathInside, tildify } from '../../util/paths.js';
import { inspectWordPressRoot } from '../shared/connection-test.js';
import type { RootInspection, RootMarker, RootStat } from '../shared/connection-test.js';
import { remoteJoin } from '../shared/remote-checks.js';
import { errMessage } from '../shared/tree.js';
import { buildSshArgs, firstKnownHostsFile, remoteCommand, resolveSshEndpoint, shCommand, sshDestination, sshIdentityMode, WPE_GATEWAY_DOMAIN } from './connection.js';
import type { SshEndpoint } from './connection.js';
import { NAVETTE_SSH_KEY_ITEM, prepareNavetteSshIdentity } from './identity.js';
import type { SshIdentitySettings } from './identity.js';

/** Job kind of enqueueSshConnectionTest. */
export const SSH_TEST_JOB_KIND = 'ssh.test';

/** Default budget of the whole test (connection, login and the remote checks), in ms. */
export const SSH_CONNECTION_TEST_TIMEOUT_MS = 20_000;

/**
 * Once the budget is over (or the test is cancelled), how long ssh may take to stop before the test
 * gives up waiting for it (a process outside its group holding its output open), in ms.
 */
const SSH_STOP_GRACE_MS = 2_000;

/**
 * Once ssh has exited, how long output still in its pipes may take to arrive before the test reads what it
 * has, in ms: a process ssh left behind (a jump host's ControlPersist master from a ProxyCommand of the
 * user's ssh config, forked under `-v`) may hold the pipes open long after (exec settleOnExitMs).
 */
const SSH_OUTPUT_DRAIN_MS = 250;

/**
 * A fresh, non-shared connection: never attach to an existing master (ControlPath=none), never start one
 * (ControlMaster=no, ControlPersist=no). First on the command line: the first value ssh sees wins.
 */
const FRESH_CONNECTION_OPTIONS: readonly string[] = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no'];

/** A jump host of a ProxyJump, as `ssh -G` prints it (`[user@]host[:port]`, `[v6]:port`, `ssh://…`). */
interface JumpHop {
  user?: string;
  host: string;
  port?: number;
  /** As ssh printed it, for the log. */
  text: string;
}

/** Hop users and hosts Navette passes as plain words to the hop's ssh (never starting with `-`). */
const HOP_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const HOP_HOST_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

/**
 * The hops of `ssh -G`'s `proxyjump` value, in connection order; [] for none; undefined when one of them is
 * not a plain user / host / port (then ssh's own ProxyJump runs it, see jumpProxyCommand).
 */
function parseProxyJump(value: string): JumpHop[] | undefined {
  const v = value.trim();
  if (v === '' || v.toLowerCase() === 'none') return [];
  const hops: JumpHop[] = [];
  for (const text of v.split(',')) {
    let rest = text.trim().replace(/^ssh:\/\//, '');
    const at = rest.lastIndexOf('@');
    const user = at === -1 ? undefined : rest.slice(0, at);
    rest = at === -1 ? rest : rest.slice(at + 1);
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest) ?? /^([^:[\]]+)(?::(\d+))?$/.exec(rest);
    if (!m) return undefined;
    const port = m[2] !== undefined ? Number(m[2]) : undefined;
    if ((user !== undefined && !HOP_USER_RE.test(user)) || !HOP_HOST_RE.test(m[1]!) || (port !== undefined && (port < 1 || port > 65535))) return undefined;
    hops.push({ ...(user !== undefined ? { user } : {}), host: m[1]!, ...(port !== undefined ? { port } : {}), text: text.trim() });
  }
  return hops;
}

/** What `ssh -G` says about how ssh reaches a host: its `proxyjump` and `proxycommand` values, when set. */
interface ProxyConfig {
  proxyJump?: string;
  proxyCommand?: string;
}

/**
 * The proxy settings `ssh -G` prints with these options (reads the ssh config, connects nothing); undefined
 * when ssh -G fails (the test's ssh then reports why).
 */
async function proxyConfigOf(sshPath: string, args: readonly string[], signal: AbortSignal): Promise<ProxyConfig | undefined> {
  try {
    const { stdout } = await exec(sshPath, ['-G', ...args], { signal, killProcessGroup: true, logCommand: false, timeoutMs: 10_000, settleOnExitMs: SSH_OUTPUT_DRAIN_MS });
    const proxyJump = /^proxyjump (.+)$/m.exec(stdout)?.[1]?.trim();
    const proxyCommand = /^proxycommand (.+)$/m.exec(stdout)?.[1]?.trim();
    return { ...(proxyJump !== undefined ? { proxyJump } : {}), ...(proxyCommand !== undefined ? { proxyCommand } : {}) };
  } catch {
    if (signal.aborted) throw signal.reason;
    return undefined;
  }
}

/** Most jump hosts the test follows through the ssh config (a first hop whose own config sets ProxyJump). */
const MAX_JUMP_HOPS = 8;

/** The hops to run fresh, and why the first of them still reaches further jump hosts its own way. */
interface JumpChain {
  hops: JumpHop[];
  /** A sentence: what the first hop itself goes through that is not forced to a fresh connection. */
  unforced?: string;
}

const hopKey = (hop: JumpHop): string => `${hop.user ?? ''}@${hop.host.toLowerCase()}:${hop.port ?? ''}`;

/**
 * The target's jump hosts with those the FIRST hop itself goes through in the ssh config (its own ProxyJump,
 * followed again for the hop that adds) spliced in before it, so that jumpProxyCommand runs those fresh too.
 * Only the first hop's own config counts: ssh runs each later hop with the hops before it (`-J`, here a
 * ProxyCommand), which wins over that hop's own ProxyJump or ProxyCommand. Each first hop is probed as its
 * ProxyCommand will run it (`ssh -G <fresh options> [-F config] [-l user] [-p port] -- <host>`). Kept as they
 * are, said in `unforced`: a first hop with its own ProxyCommand (not rewritten), a ProxyJump that is not plain
 * words, a loop, more than MAX_JUMP_HOPS hops.
 */
async function expandJumpChain(sshPath: string, hops: readonly JumpHop[], configFile: string | undefined, signal: AbortSignal): Promise<JumpChain> {
  const chain = [...hops];
  const seen = new Set(chain.map(hopKey));
  const notForced = "run by ssh's own ProxyJump (not forced to a fresh connection)";
  for (;;) {
    const first = chain[0]!;
    const config = await proxyConfigOf(
      sshPath,
      [
        ...FRESH_CONNECTION_OPTIONS,
        ...(configFile !== undefined ? ['-F', configFile] : []),
        ...(first.user !== undefined ? ['-l', first.user] : []),
        ...(first.port !== undefined ? ['-p', String(first.port)] : []),
        '--',
        first.host,
      ],
      signal,
    );
    if (config === undefined) return { hops: chain };
    if (config.proxyCommand !== undefined && config.proxyJump === undefined) {
      return { hops: chain, unforced: `${first.text} itself connects through the ProxyCommand of your ssh config, which is not forced to a fresh connection` };
    }
    const own = config.proxyJump !== undefined ? parseProxyJump(config.proxyJump) : [];
    if (own === undefined) return { hops: chain, unforced: `${first.text} itself goes through ${config.proxyJump}, ${notForced}` };
    if (own.length === 0) return { hops: chain };
    if (own.some((h) => seen.has(hopKey(h)))) {
      return { hops: chain, unforced: `${first.text} itself goes through ${config.proxyJump} again (a loop in your ssh config), ${notForced}` };
    }
    if (chain.length + own.length > MAX_JUMP_HOPS) {
      return { hops: chain, unforced: `${first.text} itself goes through more jump hosts (${config.proxyJump}) than the test follows (${MAX_JUMP_HOPS} in all), ${notForced}` };
    }
    chain.unshift(...own);
    for (const h of own) seen.add(hopKey(h));
  }
}

/** `%` of a word for a ProxyCommand: ssh percent-expands the command before running it. */
const percentEscape = (s: string): string => s.replace(/%/g, '%%');

/**
 * The ProxyCommand that replaces a ProxyJump so that every hop is a fresh connection too. ssh's own ProxyJump
 * runs `ssh [-l user] [-p port] [-J earlier hops] [-F config] [-v] -W '[%h]:%p' <hop>` with none of the
 * command line's `-o` options, so a hop follows the user's ssh config and may attach to, or become, a
 * shared ControlPersist master. Here each hop is `<ssh> <fresh options> [-F config] -v [-o ProxyCommand=<the
 * hop before>] [-l user] [-p port] -W '[%h]:%p' -- <hop>` (nested, `%` doubled once per level, each word
 * shell-quoted: ssh runs a ProxyCommand through the user's shell). ssh's own forwarding is kept: the config
 * file (`-F`) and `-v`, nothing else. Every hop after the first gets the hops before it as its ProxyCommand,
 * which wins over its own ProxyJump or ProxyCommand in the ssh config (as ssh's `-J` does); the first hop
 * reads its own, so `hops` must already hold the jump hosts it goes through (expandJumpChain).
 */
function jumpProxyCommand(sshPath: string, hops: readonly JumpHop[], configFile: string | undefined): string {
  let command: string | undefined;
  for (const hop of hops) {
    const words = [percentEscape(sshPath), ...FRESH_CONNECTION_OPTIONS, ...(configFile !== undefined ? ['-F', percentEscape(configFile)] : []), '-v'];
    if (command !== undefined) words.push('-o', `ProxyCommand=${percentEscape(command)}`);
    if (hop.user !== undefined) words.push('-l', hop.user);
    if (hop.port !== undefined) words.push('-p', String(hop.port));
    words.push('-W', '[%h]:%p', '--', hop.host);
    command = shCommand(words);
  }
  if (command === undefined) throw new NavetteError('SSH_UNSAFE_REMOTE_ARG', 'No jump host');
  return command;
}

/** An `ssh` or `wpengine` host, as saved or as edited in a form. */
export type SshTestHost = SshHost | WpEngineHost;

export interface SshConnectionTestOptions {
  signal?: AbortSignal;
  /** Budget of the whole test, in ms (default SSH_CONNECTION_TEST_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Navette's identity settings (`navette` mode), as given to SshTransport (SshTransportOptions.identity). */
  identity?: SshIdentitySettings;
  /** ssh binary (default /usr/bin/ssh, as SshTransport). */
  sshPath?: string;
  /** ssh-keygen binary, for the saved fingerprint of a changed host key (default /usr/bin/ssh-keygen). */
  sshKeygenPath?: string;
  /** Home of `~/.navette` (tests), as SshTransportOptions.home. */
  home?: string;
}

export interface SshConnectionTest {
  /**
   * `added`: the key was not in the known_hosts file and the test saved it (accept-new); `known`: it matched.
   * `knownHostsFile`: the file it was saved to (`added`: the one push/pull use, `~/.ssh/known_hosts` in
   * `navette` identity mode) or found in (`known`); absent when ssh did not say and Navette cannot know (a
   * `system` identity mode host without a UserKnownHostsFile option: the user's ssh config decides; a first
   * file with a `%` token or variable other than `%d` / `${HOME}`, `~user` or a relative path), and never a
   * file that does not exist.
   */
  hostKey: { status: 'known' | 'added'; fingerprint?: string; knownHostsFile?: string };
  /** As for SFTP/FTP: a missing root or a folder that is not WordPress is a result, not an error. */
  root: RootInspection;
  /** `problem`: a plain sentence when WP-CLI is missing, too old or failing. */
  wpCli: { ok: boolean; version?: string; problem?: string };
}

/** `details` of SSH_HOSTKEY_CHANGED: SHA256 fingerprints, both best-effort. */
export interface SshHostKeyChangedDetails {
  /** The key the server sent, as ssh reports it. */
  got?: string;
  /** The key saved in the known_hosts file (left out when that file is in ~/.ssh: Navette never reads it). */
  expected?: string;
}

const MARK = 'NAVETTE_TEST:';
const MARK_WPCLI = 'NAVETTE_WPCLI:';

/** PHP read by `wp eval-file - --skip-wordpress`: prints WP-CLI's version (WordPress is not loaded). */
export const SSH_CONNECTION_TEST_PHP = `<?php echo "\\n${MARK_WPCLI}" . WP_CLI_VERSION . "\\n";\n`;

interface MarkerCheck {
  name: RootMarker;
  path: string;
  dir: boolean;
}

/** The WordPress markers of `root`, as inspectWordPressRoot looks for them (no parent above `/`). */
function rootMarkers(root: string): MarkerCheck[] {
  return [
    { name: 'wp-config.php', path: remoteJoin(root, 'wp-config.php'), dir: false },
    ...(root === '/' ? [] : [{ name: '../wp-config.php' as const, path: remoteJoin(path.posix.dirname(root), 'wp-config.php'), dir: false }]),
    { name: 'wp-includes', path: remoteJoin(root, 'wp-includes'), dir: true },
    { name: 'wp-content', path: remoteJoin(root, 'wp-content'), dir: true },
  ];
}

/**
 * The remote command of the test: plain words only (see remoteCommand), shell builtins that only look, then
 * WP-CLI reading SSH_CONNECTION_TEST_PHP from stdin without loading WordPress. Each check that holds prints
 * a `NAVETTE_TEST:<name>` line; WP-CLI prints `NAVETTE_WPCLI:<version>`. WP-CLI runs in the root (from
 * $HOME when the root is missing), as push/pull run it.
 */
export function sshConnectionTestCommand(ep: SshEndpoint): string {
  const words: string[] = ['echo', `${MARK}shell`];
  const check = (flag: '-e' | '-d' | '-f', p: string, name: string): void => {
    words.push(';', 'test', flag, p, '&&', 'echo', `${MARK}${name}`);
  };
  check('-e', ep.root, 'exists');
  check('-d', ep.root, 'dir');
  for (const m of rootMarkers(ep.root)) check(m.dir ? '-d' : '-f', m.path, m.name);
  words.push(';', 'cd', ep.root, ';', ep.wpCliPath, 'eval-file', '-', '--skip-wordpress');
  return remoteCommand(words);
}

/** user, host and port of a host as the test connects to it (also without a WP Engine install name). */
export function sshConnectionTestTarget(host: SshTestHost): { user: string; host: string; port: number } {
  if (host.type === 'ssh') return { user: host.user, host: host.host, port: host.port ?? 22 };
  const install = host.install ?? '';
  return {
    user: host.gateway?.user ?? (install || '(no install)'),
    host: host.gateway?.host ?? (install ? `${install}.${WPE_GATEWAY_DOMAIN}` : WPE_GATEWAY_DOMAIN),
    port: host.gateway?.port ?? 22,
  };
}

/** The endpoint push/pull would use for this host (an unsaved form value works too). */
function testEndpoint(host: SshTestHost): SshEndpoint {
  if (host.type === 'wpengine' && !host.install) {
    throw new NavetteError('SYNC_NEEDS_INSTALL', 'This WP Engine environment has no install name yet: set it before testing the connection');
  }
  return resolveSshEndpoint({ id: 'connection-test', name: 'connection test', host });
}

/** Lines of ssh's stderr without its debug lines (ssh's own messages and the remote command's stderr). */
function plainLines(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l !== '' && !/^debug\d: /.test(l));
}

/** ssh's informational lines (LogLevel >= VERBOSE), not errors. */
const SSH_INFO_RE = /^(?:Authenticated to |Transferred: |Bytes per second: |Warning: Permanently added |Failed to add the host to the list of known hosts )/;

interface HostKeyReport {
  fingerprint?: string;
  added: boolean;
  changed: boolean;
  /** The known_hosts file a new key could not be saved to. */
  saveFailed?: string;
  /** The known_hosts file the key was found in (`debug1: Found key in <file>:<line>`). */
  foundIn?: string;
  strictUnknown: boolean;
}

/**
 * What ssh -v said about the host key. With a jump host (ProxyJump: an inner `ssh -v -W` whose output goes
 * to the same stderr), the jump host's key exchange comes first and the target's is the LAST "Server host
 * key" line; ssh saves (or finds) a key right after printing that line, so "added", "found in" and "could not
 * be saved" are only read after it.
 */
function hostKeyReport(stderr: string): HostKeyReport {
  const exchanges = [...stderr.matchAll(/^debug1: Server host key: \S+ (\S+)\s*$/gm)];
  const last = exchanges.at(-1);
  const after = last ? stderr.slice(last.index) : stderr;
  const fingerprint = last?.[1] ?? /key sent by the remote host is\s*\r?\n\s*(\S+?)\.?\s*$/m.exec(stderr)?.[1];
  const saveFailed = /^Failed to add the host to the list of known hosts \((.*)\)\.?\s*$/m.exec(after)?.[1];
  const foundIn = /^debug1: Found key in (.+):\d+\s*$/m.exec(after)?.[1];
  return {
    ...(fingerprint ? { fingerprint } : {}),
    // Not "Permanently added the ... host key for IP address": that is the host's IP, the host itself was known.
    added: /^Warning: Permanently added '/m.test(after),
    changed: /REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|^Host key for \S+ has changed/m.test(stderr),
    ...(saveFailed !== undefined ? { saveFailed } : {}),
    ...(foundIn !== undefined ? { foundIn } : {}),
    strictUnknown: /host key is known for .* you have requested strict checking|^Host key verification failed/m.test(stderr),
  };
}

/** Whether `named` (as ssh writes a host: `name`, `[name]:port`) is the target host of the test. */
function isTargetHost(named: string, ep: SshEndpoint): boolean {
  const m = /^\[(.+)\]:(\d+)$/.exec(named);
  const name = m ? m[1]! : named;
  return name.toLowerCase() === ep.host.toLowerCase() && (m ? Number(m[2]) === (ep.port ?? 22) : (ep.port ?? 22) === 22);
}

/**
 * "The host key of <endpoint>", or of the jump host ssh named when that is not the target (a jump host's
 * changed or unknown key stops the connection before the target's key is even seen).
 */
function hostKeyOwner(stderr: string, t: TestTarget): string {
  const named = /^Host key for (\S+) has changed/m.exec(stderr)?.[1] ?? /host key is known for (\S+) and you have requested strict checking/m.exec(stderr)?.[1];
  if (named && !isTargetHost(named, t.ep)) return `${named} (a jump host on the way to ${t.endpoint})`;
  return t.endpoint;
}

/**
 * The known_hosts file ssh saved a new key to for this test: the first file of the host's
 * UserKnownHostsFile option (on the command line, it wins), else Navette's (its ssh config's, `navette`
 * identity mode); only once it exists (ssh creates it as it saves the key, so a missing file means Navette
 * read the value differently from ssh). `file` undefined: Navette cannot name it truthfully (a token it does
 * not expand, `~user`, a relative path), or in `system` mode without that option (the user's ssh config
 * decides); `fromOption` says which.
 */
async function newKeyFile(ep: SshEndpoint, home: string, navetteKnownHosts: string | undefined): Promise<{ file?: string; fromOption: boolean }> {
  const opt = Object.entries(ep.ssh.options ?? {}).find(([k]) => k.toLowerCase() === 'userknownhostsfile');
  const file = opt ? firstKnownHostsFile(opt[1], home) : navetteKnownHosts;
  const exists = file !== undefined && (await access(file).then(
    () => true,
    () => false,
  ));
  return { ...(exists ? { file } : {}), fromOption: opt !== undefined };
}

/** Whether `file` is outside `~/.ssh` (also through a symlink): the only files whose keys the test may read. */
async function readableKnownHosts(file: string, homes: readonly string[]): Promise<boolean> {
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    return false;
  }
  for (const home of homes) {
    const sshDir = path.join(home, '.ssh');
    let realSshDir = sshDir;
    try {
      realSshDir = await realpath(sshDir);
    } catch {
      // no ~/.ssh
    }
    if (isPathInside(file, sshDir) || isPathInside(real, sshDir) || isPathInside(real, realSshDir)) return false;
  }
  return true;
}

/**
 * The fingerprint saved for the host in the known_hosts file ssh named ("Offending <type> key in
 * <file>:<line>"), through `ssh-keygen -l -F` (best-effort: undefined on any doubt, and never for a file
 * in ~/.ssh, which Navette passes to ssh as a path and never reads).
 */
async function savedFingerprint(stderr: string, opts: SshConnectionTestOptions, signal: AbortSignal): Promise<string | undefined> {
  const offending = /^Offending (\S+) key in (.+):(\d+)\s*$/m.exec(stderr);
  const hostName = /^Host key for (\S+) has changed/m.exec(stderr)?.[1];
  if (!offending || !hostName) return undefined;
  const [, type, file, line] = offending as unknown as [string, string, string, string];
  const homes = [...new Set([homedir(), ...(opts.home !== undefined ? [opts.home] : [])])];
  if (!(await readableKnownHosts(file, homes))) return undefined;
  let stdout: string;
  try {
    ({ stdout } = await exec(opts.sshKeygenPath ?? '/usr/bin/ssh-keygen', ['-l', '-F', hostName, '-f', file], { timeoutMs: 5_000, logCommand: false, signal }));
  } catch {
    return undefined;
  }
  // `# Host <name> found: line <n> <type>` then `<name> <TYPE> SHA256:…`.
  const entries: Array<{ line: string | undefined; type: string; fingerprint: string }> = [];
  let foundLine: string | undefined;
  for (const l of stdout.split(/\r?\n/)) {
    const found = /^# Host .* found: line (\d+)/.exec(l);
    if (found) {
      foundLine = found[1];
      continue;
    }
    const m = /^\S+\s+(\S+)\s+(SHA256:\S+)/.exec(l);
    if (m) entries.push({ line: foundLine, type: m[1]!, fingerprint: m[2]! });
  }
  return (entries.find((e) => e.line === line) ?? entries.find((e) => e.type.toUpperCase() === type.toUpperCase()))?.fingerprint;
}

interface TestTarget {
  ep: SshEndpoint;
  /** `user@host:port`. */
  endpoint: string;
  navette: boolean;
}

/** The plain reason of a connection that did not reach the remote command (ssh's own words, no debug lines). */
function connectionFailure(stderr: string, t: TestTarget, hk: HostKeyReport): NavetteError {
  const lines = plainLines(stderr).filter((l) => !SSH_INFO_RE.test(l) && !l.startsWith('@'));
  const text = lines.join('\n');
  const said = lines
    .slice(-3)
    .map((l) => l.replace(/^ssh: /, ''))
    .join(' ');
  const got = hk.fingerprint ? { got: hk.fingerprint } : {};
  if (hk.strictUnknown) {
    return new NavetteError(
      'SSH_HOSTKEY_UNKNOWN',
      `The host key of ${hostKeyOwner(stderr, t)}${hk.fingerprint ? ` (${hk.fingerprint})` : ''} is not known, and this host's ssh options refuse new keys (StrictHostKeyChecking): it was not saved`,
      { details: got },
    );
  }
  if (/Permission denied \(|Too many authentication failures|Authentication failed|agent refused operation/i.test(text)) {
    const id = t.ep.ssh.identityFile;
    const hint = t.navette
      ? ` (Navette uses its own key, 1Password item "${NAVETTE_SSH_KEY_ITEM}": check that its public key is added to this host and that 1Password approved the request)`
      : id
        ? ` (${id}): add its public key to this host`
        : ' offered by your ssh config and agent: add your public key to this host';
    return new NavetteError('SSH_AUTH_FAILED', `${t.endpoint} refused the SSH key${hint}`);
  }
  if (/timed out/i.test(text)) {
    return new NavetteError('SSH_TIMEOUT', `Cannot connect to ${t.endpoint}: ${said}`);
  }
  return new NavetteError('SSH_CONNECT_FAILED', `Cannot connect to ${t.endpoint}: ${said || 'ssh failed without saying why'}`);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A shell's "<x>: not found / Permission denied" line, whatever its subject (another command, a file). */
const SHELL_SUBJECT_RE = /(?:command not found|: not found|No such file or directory|Permission denied)\s*$/i;

/**
 * Why WP-CLI did not print its version (the remote command's stderr, without ssh's lines and `cd`'s; the
 * remote exit code: WP-CLI's, the last command). "Not found" / "permission denied" only when WP-CLI itself
 * is the subject of the shell's message (bash, dash, zsh wordings), or on exit 127 / 126 when no other
 * command or file is; anything else (a PHP error naming a wp-content file, `php: command not found` inside
 * the wp script...) is reported in its own words.
 */
function wpCliProblem(stderr: string, exitCode: number | null, t: TestTarget): string {
  const lines = plainLines(stderr).filter((l) => !SSH_INFO_RE.test(l) && !/\bcd: /.test(l));
  const wp = `WP-CLI (${t.ep.wpCliPath})`;
  if (lines.some((l) => /'-' does not exist/.test(l))) {
    return `${wp} on ${t.endpoint} is too old to read PHP from stdin (wp eval-file -), which push and pull need: update WP-CLI`;
  }
  const p = escapeRe(t.ep.wpCliPath);
  const notFoundRe = new RegExp(`(?:^|[\\s:])${p}: (?:command not found|not found|No such file or directory)\\s*$|command not found: ${p}\\s*$`, 'i');
  const deniedRe = new RegExp(`(?:^|[\\s:])${p}: Permission denied\\s*$`, 'i');
  const notFound = lines.some((l) => notFoundRe.test(l));
  const denied = lines.some((l) => deniedRe.test(l));
  const otherSubject = !notFound && !denied && lines.some((l) => SHELL_SUBJECT_RE.test(l));
  if (notFound || (exitCode === 127 && !otherSubject)) {
    return t.ep.hostType === 'ssh'
      ? `${wp} was not found on ${t.endpoint}: install WP-CLI there, or set the WP-CLI path of this environment`
      : `${wp} was not found on ${t.endpoint}`;
  }
  if (denied || (exitCode === 126 && !otherSubject)) return `${wp} cannot be run on ${t.endpoint} (permission denied)`;
  const last = lines.at(-1);
  return last ? `${wp} did not run on ${t.endpoint}: ${last}` : `${wp} did not answer on ${t.endpoint}`;
}

/**
 * Run `fn` within the test's budget: its signal aborts with SSH_TIMEOUT once `timeoutMs` has passed, or with
 * a CancelledError when the caller's signal aborts. Once aborted, `fn` gets SSH_STOP_GRACE_MS to stop ssh
 * and settle; then the test fails with that reason anyway (a backstop: ssh's runs settle on its own exit).
 */
async function withSshBudget<T>(signal: AbortSignal | undefined, timeoutMs: number, t: TestTarget, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cancelled = (): CancelledError => new CancelledError(`Connection test of ${t.endpoint} cancelled`);
  if (signal?.aborted) throw cancelled();
  const ac = new AbortController();
  const onAbort = (): void => ac.abort(cancelled());
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    const approval = t.navette ? " (or 1Password is still waiting for you to approve the use of Navette's key)" : '';
    ac.abort(new NavetteError('SSH_TIMEOUT', `Cannot connect to ${t.endpoint}: no answer within ${Math.round(timeoutMs / 100) / 10} s${approval}`));
  }, timeoutMs);
  let graceTimer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => {
      graceTimer = setTimeout(() => reject(ac.signal.reason as Error), SSH_STOP_GRACE_MS);
    }, { once: true });
  });
  gaveUp.catch(() => undefined);
  try {
    return await Promise.race([fn(ac.signal), gaveUp]);
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Test an `ssh` or `wpengine` environment without changing anything on the remote: connect as push/pull
 * do, check the host key, log in, look at the root (exists, WordPress markers) and run WP-CLI.
 *
 * Before connecting: SYNC_NEEDS_INSTALL (WP Engine without install name), SSH_UNSAFE_REMOTE_PATH /
 * SSH_UNSAFE_REMOTE_ARG (as push/pull), and in `navette` mode SSH_IDENTITY_MISSING / SSH_AGENT_UNAVAILABLE
 * (preflight, then Navette's ssh config is written).
 *
 * Errors: SSH_AUTH_FAILED (key refused), SSH_HOSTKEY_CHANGED (details SshHostKeyChangedDetails),
 * SSH_HOSTKEY_UNKNOWN (a new key that could not be saved: known_hosts not writable, or the host's options
 * refuse new keys; details `{ got? }`), SSH_CONNECT_FAILED (DNS, refused, unreachable...), SSH_TIMEOUT (no
 * answer within the budget, or ssh's own connect timeout), CANCELLED. A missing root, a folder that is not
 * WordPress and a missing or failing WP-CLI are results.
 *
 * `ctx` (a job: see enqueueSshConnectionTest): one info line per step (identity, connect, host key, login,
 * root, WordPress, WP-CLI) and the error; its signal cancels the test too.
 */
export async function testSshConnection(host: SshTestHost, opts: SshConnectionTestOptions = {}, ctx?: JobContext): Promise<SshConnectionTest> {
  const log = (message: string): void => ctx?.info(message);
  const signal = ctx ? (opts.signal ? AbortSignal.any([opts.signal, ctx.signal]) : ctx.signal) : opts.signal;
  try {
    const ep = testEndpoint(host);
    const t: TestTarget = { ep, endpoint: `${ep.user}@${ep.host}:${ep.port ?? 22}`, navette: sshIdentityMode(ep) === 'navette' };
    const home = opts.home ?? homedir();
    let navetteKnownHosts: string | undefined;
    if (t.navette) {
      const id = await prepareNavetteSshIdentity(opts.identity, opts.home !== undefined ? { home: opts.home } : {});
      navetteKnownHosts = id.knownHostsPath;
      log(`SSH identity: Navette's key ${tildify(id.publicKeyPath, home)} (ssh -F ${tildify(id.configPath, home)})`);
    } else {
      log(`SSH identity: ${ep.ssh.identityFile ? `key file ${ep.ssh.identityFile}` : 'your ssh config and agent'}`);
    }
    const sshPath = opts.sshPath ?? '/usr/bin/ssh';
    const sshArgs = buildSshArgs(ep, opts.home !== undefined ? { home: opts.home } : {});
    const configFile = sshArgs[0] === '-F' ? sshArgs[1] : undefined;

    const timeoutMs = opts.timeoutMs ?? SSH_CONNECTION_TEST_TIMEOUT_MS;
    return await withSshBudget(signal, timeoutMs, t, async (budget) => {
      // A jump host (ProxyJump, from the ssh config or the host's options) is reached fresh too, and so are
      // the jump hosts the first of them goes through in the ssh config (expandJumpChain).
      const jump = (await proxyConfigOf(sshPath, [...FRESH_CONNECTION_OPTIONS, ...sshArgs, '--', sshDestination(ep)], budget))?.proxyJump;
      const listed = jump !== undefined ? parseProxyJump(jump) : [];
      const chain = listed !== undefined && listed.length > 0 ? await expandJumpChain(sshPath, listed, configFile, budget) : undefined;
      const hops = chain?.hops ?? listed;
      if (hops === undefined) log(`Through jump host(s) ${jump}, run by ssh's own ProxyJump (not forced to a fresh connection)`);
      else if (hops.length > 0) {
        const names = hops.map((h) => h.text).join(', ');
        const fresh = hops.length === 1 ? `Through jump host ${names} (a fresh connection too)` : `Through jump hosts ${names} (each a fresh connection)`;
        log(chain?.unforced !== undefined ? `${fresh}; ${chain.unforced}` : fresh);
      }
      // A fresh connection first (they win, the ProxyCommand over a ProxyJump too), the transport's options,
      // then the destination after `--`.
      const args = [
        '-v',
        ...FRESH_CONNECTION_OPTIONS,
        ...(hops !== undefined && hops.length > 0 ? ['-o', `ProxyCommand=${jumpProxyCommand(sshPath, hops, configFile)}`] : []),
        ...sshArgs,
        '-T',
        '--',
        sshDestination(ep),
        sshConnectionTestCommand(ep),
      ];
      log(`Connecting to ${t.endpoint}`);
      let res: ExecResult;
      try {
        // Settled on ssh's own exit (plus a short drain), not on its pipes closing: see SSH_OUTPUT_DRAIN_MS.
        res = await exec(sshPath, args, {
          input: SSH_CONNECTION_TEST_PHP,
          signal: budget,
          killProcessGroup: true,
          logCommand: false,
          settleOnExitMs: SSH_OUTPUT_DRAIN_MS,
        });
      } catch (err) {
        if (budget.aborted) throw budget.reason;
        if (!(err instanceof ExecError) || err.code !== 'EXEC_NONZERO' || !err.result) throw err;
        res = err.result; // WP-CLI missing (127), or ssh failing (255): read below
      }
      const hk = hostKeyReport(res.stderr);
      if (hk.changed) {
        const expected = await savedFingerprint(res.stderr, opts, budget);
        const file = /^Offending \S+ key in (.+):\d+\s*$/m.exec(res.stderr)?.[1];
        const details: SshHostKeyChangedDetails = { ...(hk.fingerprint ? { got: hk.fingerprint } : {}), ...(expected ? { expected } : {}) };
        throw new NavetteError(
          'SSH_HOSTKEY_CHANGED',
          `The host key of ${hostKeyOwner(res.stderr, t)} has changed since it was saved${file ? ` in ${file}` : ''}: the server may have moved, or someone may be ` +
            `intercepting the connection. Check the new fingerprint${hk.fingerprint ? ` ${hk.fingerprint}` : ''} with the hosting provider before replacing the saved key`,
          { details: { ...details } },
        );
      }
      if (hk.saveFailed !== undefined) {
        throw new NavetteError(
          'SSH_HOSTKEY_UNKNOWN',
          `The host key of ${t.endpoint}${hk.fingerprint ? ` (${hk.fingerprint})` : ''} is new and could not be saved to ${hk.saveFailed}: ` +
            'check that this file can be written, then test again',
          { details: hk.fingerprint ? { got: hk.fingerprint } : {} },
        );
      }
      const out = new Set<string>();
      let version: string | undefined;
      for (const raw of res.stdout.split(/\r?\n/)) {
        const l = raw.trim();
        if (l.startsWith(MARK)) out.add(l.slice(MARK.length));
        else if (l.startsWith(MARK_WPCLI)) version = l.slice(MARK_WPCLI.length).trim() || undefined;
      }
      if (!out.has('shell')) throw connectionFailure(res.stderr, t, hk);

      const fp = hk.fingerprint ? ` ${hk.fingerprint}` : '';
      const saved = hk.added ? await newKeyFile(ep, home, navetteKnownHosts) : undefined;
      const knownHostsFile = saved ? saved.file : hk.foundIn;
      if (saved) {
        const where = saved.file ? tildify(saved.file, home) : saved.fromOption ? 'the first file of its UserKnownHostsFile option' : 'the known hosts file of your ssh config';
        log(`Host key${fp}: new, saved in ${where} (first use)`);
      }
      // A fresh connection always exchanges keys; without ssh's word on it, claim nothing more than ssh did.
      else if (hk.fingerprint) log(`Host key${fp}: matches the saved key`);
      else log('Host key: accepted by ssh (fingerprint not reported)');
      log(`Logged in as ${ep.user}`);

      if (out.has('exists') && out.has('dir')) log(`Root ${ep.root} exists`);
      const stat = (dir: boolean): RootStat => ({ isDirectory: () => dir, isFile: () => !dir });
      const markers = new Map(rootMarkers(ep.root).map((m) => [m.path, m]));
      const root = await inspectWordPressRoot(
        ep.root,
        (p) => {
          if (p === ep.root) return Promise.resolve(out.has('exists') ? stat(out.has('dir')) : undefined);
          const m = markers.get(p);
          return Promise.resolve(m && out.has(m.name) ? stat(m.dir) : undefined);
        },
        { log },
      );

      const wpCli: SshConnectionTest['wpCli'] = version ? { ok: true, version } : { ok: false, problem: wpCliProblem(res.stderr, res.exitCode, t) };
      log(wpCli.ok ? `WP-CLI ${wpCli.version} runs and reads PHP from stdin, as push and pull need` : `WP-CLI: ${wpCli.problem}`);
      const hostKey: SshConnectionTest['hostKey'] = {
        status: hk.added ? 'added' : 'known',
        ...(hk.fingerprint ? { fingerprint: hk.fingerprint } : {}),
        ...(knownHostsFile ? { knownHostsFile } : {}),
      };
      return { hostKey, root, wpCli };
    });
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    ctx?.error(`Connection test failed: ${typeof code === 'string' ? `${code}: ` : ''}${errMessage(err)}`);
    throw err;
  }
}

/**
 * Run testSshConnection as a job (kind `ssh.test`): its log is the test's steps, its result the
 * SshConnectionTest. The key is per server (`ssh.test:<host>:<port>`), not per site: tests of one server
 * run one at a time, and never wait for a site's jobs.
 */
export function enqueueSshConnectionTest(jobs: JobManager, host: SshTestHost, opts: SshConnectionTestOptions = {}): Job<SshConnectionTest> {
  const t = sshConnectionTestTarget(host);
  return jobs.enqueue(SSH_TEST_JOB_KIND, (ctx) => testSshConnection(host, opts, ctx), {
    title: `Test SSH connection to ${t.user}@${t.host}:${t.port}`,
    exclusiveKey: `${SSH_TEST_JOB_KIND}:${t.host}:${t.port}`,
    meta: { hostType: host.type, host: t.host, port: t.port, user: t.user, ...(host.type === 'ssh' ? { root: host.root } : {}) },
  });
}
