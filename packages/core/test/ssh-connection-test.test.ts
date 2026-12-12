/*
 * T135: testSshConnection (read-only connection test of `ssh` and `wpengine` environments).
 *
 * Most cases run through a fake ssh (a bash script on `sshPath` that records its argv and stdin and prints
 * canned output): what ssh -v reports about the host key, authentication and connection failures, and
 * what the remote check command prints. A few run the real /usr/bin/ssh against local sockets only (a
 * closed port, a server that never answers). Nothing here contacts a remote host.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildSshArgs,
  enqueueSshConnectionTest,
  isPlainRemoteWord,
  JobManager,
  navetteSshConfigPath,
  resolveSshEndpoint,
  shQuote,
  SSH_TEST_JOB_KIND,
  sshConnectionTestCommand,
  SSH_CONNECTION_TEST_PHP,
  testSshConnection,
} from '../src/index.js';
import type { JobEvent, SshConnectionTestOptions, SshHost, SshTestHost, WpEngineHost } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';

const run = promisify(execFile);
const HAS_SSH = existsSync('/usr/bin/ssh');
const HAS_KEYGEN = existsSync('/usr/bin/ssh-keygen');

let dir: string;
let home: string;
let servers: Server[] = [];
/** Short temp dirs of agent sockets (outside `dir`: unix socket paths max ~104 chars). */
let sockDirs: string[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nv ssh test '));
  home = path.join(dir, 'home');
  await mkdir(home);
});
afterEach(async () => {
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  servers = [];
  for (const d of sockDirs) await rm(d, { recursive: true, force: true });
  sockDirs = [];
  await rm(dir, { recursive: true, force: true });
});

const KEY_FP = 'SHA256:Nw7dtYpTnVF2Zcia71zW7pVcCGhuHE/QUwJmncL++m0';

const sshHost = (over: Partial<SshHost> = {}): SshHost => ({
  type: 'ssh',
  host: '127.0.0.1',
  port: 2222,
  user: 'testsite',
  root: '/sites/testsite',
  ssh: { identityFile: '/keys/id_ed25519', options: { IdentityAgent: 'none', UserKnownHostsFile: '/kh/known_hosts' } },
  ...over,
});

const wpeHost = (over: Partial<WpEngineHost> = {}): WpEngineHost => ({ type: 'wpengine', install: 'acmeprod', ...over });

/** The default host with `kh` as its UserKnownHostsFile option. */
const withKh = (kh: string): SshHost => sshHost({ ssh: { identityFile: '/keys/id_ed25519', options: { IdentityAgent: 'none', userknownhostsfile: kh } } });

/** An empty known_hosts file at `parts` (as ssh leaves it once it saved a key there); its path. */
async function knownHosts(...parts: string[]): Promise<string> {
  const file = path.join(...parts);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '');
  return file;
}

/** What the remote check command prints for a WordPress root with WP-CLI 3.0.1. */
const WP_ROOT_OUT = [
  'NAVETTE_TEST:shell',
  'NAVETTE_TEST:exists',
  'NAVETTE_TEST:dir',
  'NAVETTE_TEST:wp-config.php',
  'NAVETTE_TEST:wp-includes',
  'NAVETTE_TEST:wp-content',
  '',
  'NAVETTE_WPCLI:3.0.1',
].join('\n');

const KNOWN_ERR = [
  'debug1: Reading configuration data /etc/ssh/ssh_config',
  `debug1: Server host key: ssh-ed25519 ${KEY_FP}`,
  "debug1: Host '[127.0.0.1]:2222' is known and matches the ED25519 host key.",
  'debug1: Found key in /kh/known_hosts:1',
  'Authenticated to 127.0.0.1 ([127.0.0.1]:2222) using "publickey".',
].join('\n');

const ADDED_ERR = [
  `debug1: Server host key: ssh-ed25519 ${KEY_FP}`,
  "Warning: Permanently added '[127.0.0.1]:2222' (ED25519) to the list of known hosts.",
  'Authenticated to 127.0.0.1 ([127.0.0.1]:2222) using "publickey".',
].join('\n');

interface FakeSsh {
  bin: string;
  /** argv of each call, the `ssh -G` probe (T176) included. */
  calls: () => Promise<string[][]>;
  /** argv of each connecting call (not the `ssh -G` probe). */
  connects: () => Promise<string[][]>;
  /** stdin of the last call. */
  stdin: () => Promise<string>;
}

/**
 * A fake ssh printing `out` / `err`, exiting with `code`, after `sleep` seconds (after reading stdin). Called
 * with `-G` (the probe of the ssh config), it prints `g` for the target (`… -- user@host`), `gHops[host]` for a
 * jump hop (`… -- host`, T180), nothing otherwise, and exits 0.
 */
async function fakeSsh(o: { out?: string; err?: string; code?: number; sleep?: number; g?: string; gHops?: Record<string, string> } = {}): Promise<FakeSsh> {
  const fdir = await mkdtemp(path.join(dir, 'fake-'));
  const log = path.join(fdir, 'calls.log');
  const stdin = path.join(fdir, 'stdin');
  await writeFile(path.join(fdir, 'out'), o.out ?? '');
  await writeFile(path.join(fdir, 'err'), o.err ?? '');
  await writeFile(path.join(fdir, 'g'), o.g ?? '');
  for (const [hop, g] of Object.entries(o.gHops ?? {})) await writeFile(path.join(fdir, `g-hop-${hop}`), g);
  const bin = path.join(fdir, 'ssh');
  await writeFile(
    bin,
    [
      '#!/bin/bash',
      `for a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'`,
      `printf -- '--END--\\n' >> '${log}'`,
      'if [ "$1" = -G ]; then',
      '  last="${@: -1}"',
      `  if [ -f '${fdir}/g-hop-'"$last" ]; then cat '${fdir}/g-hop-'"$last"; elif [[ "$last" == *@* ]]; then cat '${path.join(fdir, 'g')}'; fi`,
      '  exit 0',
      'fi',
      `cat > '${stdin}'`,
      ...(o.sleep ? [`sleep ${o.sleep}`] : []),
      `cat '${path.join(fdir, 'out')}'`,
      `cat '${path.join(fdir, 'err')}' >&2`,
      `exit ${o.code ?? 0}`,
    ].join('\n') + '\n',
  );
  await chmod(bin, 0o755);
  const calls = async (): Promise<string[][]> =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('--END--\n')
      .filter(Boolean)
      .map((c) => c.split('\n').filter((l, i, all) => i < all.length - 1 || l !== ''));
  return {
    bin,
    calls,
    connects: async () => (await calls()).filter((c) => c[0] !== '-G'),
    stdin: () => readFile(stdin, 'utf8'),
  };
}

async function expectCode(p: Promise<unknown>, code: string): Promise<Error & { code: string; details?: Record<string, unknown> }> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, `expected ${code}`).toBeInstanceOf(Error);
  expect((err as { code?: string }).code).toBe(code);
  return err as Error & { code: string; details?: Record<string, unknown> };
}

const opts = (ssh: FakeSsh, extra: Partial<SshConnectionTestOptions> = {}): SshConnectionTestOptions => ({ sshPath: ssh.bin, home, ...extra });

/** A listening unix socket (stands in for the 1Password agent). */
async function listenSocket(p: string): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(p, () => resolve());
  });
  servers.push(server);
}

/** Navette's identity in the temp home: a .pub and an agent socket (short path: unix sockets max ~104 chars). */
async function readyIdentity(): Promise<{ publicKeyPath: string; agentSocket: string }> {
  const publicKeyPath = path.join(home, '.navette', 'ssh', 'wpengine.pub');
  await mkdir(path.dirname(publicKeyPath), { recursive: true });
  await writeFile(publicKeyPath, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake navette\n');
  const sockDir = await mkdtemp(path.join(tmpdir(), 'nva'));
  sockDirs.push(sockDir);
  const agentSocket = path.join(sockDir, 'a.sock');
  await listenSocket(agentSocket);
  return { publicKeyPath, agentSocket };
}

/** The options that force a fresh connection, ahead of every other option (T176). */
const FRESH = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no'];

describe('testSshConnection: success', () => {
  it('runs one read-only ssh with the transport options (-v, a fresh connection) and reports host key, root and WP-CLI', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR });
    const ctx = testCtx();
    const res = await testSshConnection(sshHost(), opts(ssh), ctx);
    expect(res).toEqual({
      hostKey: { status: 'known', fingerprint: KEY_FP, knownHostsFile: '/kh/known_hosts' },
      root: { path: '/sites/testsite', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] },
      wpCli: { ok: true, version: '3.0.1' },
    });

    const calls = await ssh.calls();
    expect(calls).toHaveLength(2);
    const ep = resolveSshEndpoint({ id: 'x', name: 'x', host: sshHost() });
    // First `ssh -G` with the same options (reads the config, connects nothing): is there a jump host?
    expect(calls[0]).toEqual(['-G', ...FRESH, ...buildSshArgs(ep, { home }), '--', 'testsite@127.0.0.1']);
    const argv = calls[1]!;
    // A fresh, non-shared connection first (the first value ssh sees wins: over the host's options and
    // ~/.ssh/config), then exactly the transport's ssh options (identity, known hosts, defaults).
    expect(argv.slice(0, 1 + FRESH.length)).toEqual(['-v', ...FRESH]);
    expect(argv.indexOf('-o')).toBe(1);
    expect(argv.slice(1 + FRESH.length, -4)).toEqual(buildSshArgs(ep, { home }));
    expect(argv.filter((a) => /^Control/i.test(a))).toEqual(['ControlMaster=no', 'ControlPath=none', 'ControlPersist=no']);
    // The destination after `--`: never read as an option.
    expect(argv.slice(-4, -1)).toEqual(['-T', '--', 'testsite@127.0.0.1']);
    expect(argv.at(-1)).toBe(sshConnectionTestCommand(ep));
    expect(await ssh.stdin()).toBe(SSH_CONNECTION_TEST_PHP);

    const info = ctx.lines.filter((l) => l.startsWith('info: ')).join('\n');
    expect(info).toContain('Connecting to testsite@127.0.0.1:2222');
    expect(info).toMatch(/Host key SHA256:Nw7dtYpTnVF2Zcia71zW7pVcCGhuHE\/QUwJmncL\+\+m0: matches/);
    expect(info).toContain('Logged in as testsite');
    expect(info).toContain('/sites/testsite exists');
    expect(info).toMatch(/WordPress markers in \/sites\/testsite: .*looks like WordPress/);
    expect(info).toContain('WP-CLI 3.0.1');
    // ssh's debug output is parsed, never logged as is.
    expect(ctx.lines.join('\n')).not.toContain('debug1:');
  });

  it('a key accepted on first use (accept-new) is "added", in the known_hosts file push/pull use', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: ADDED_ERR });
    const kh = await knownHosts(dir, 'kh', 'known_hosts'); // where ssh saved the key
    const ctx = testCtx();
    const res = await testSshConnection(withKh(kh), opts(ssh), ctx);
    expect(res.hostKey).toEqual({ status: 'added', fingerprint: KEY_FP, knownHostsFile: kh });
    expect(ctx.lines.join('\n')).toContain(`: new, saved in ${kh} (first use)`);
  });

  it('knownHostsFile: the first file of the host UserKnownHostsFile option (one path with spaces, quoted, ~, %d, ${HOME}), absent when ssh config decides', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: ADDED_ERR });
    const saved = async (kh: string): Promise<string | undefined> => (await testSshConnection(withKh(kh), opts(ssh))).hostKey.knownHostsFile;
    const spaced = await knownHosts(dir, 'a  b', 'known hosts');
    expect(await saved(spaced)).toBe(spaced);
    const first = await knownHosts(dir, 'a b', 'kh');
    expect(await saved(`"${first}" /c/kh2`)).toBe(first);
    await knownHosts(home, 'kh');
    for (const kh of ['~/kh', '%d/kh', '${HOME}/kh']) expect(await saved(kh), kh).toBe(path.join(home, 'kh'));
    // A list of files (each word starts like a path): ssh saves new keys to the first one (T176).
    await knownHosts(home, '.navette', 'kh');
    expect(await saved('~/.navette/kh ~/.ssh/known_hosts')).toBe(path.join(home, '.navette', 'kh'));
    await knownHosts(home, 'k', 'kh1');
    expect(await saved('~/k/kh1 ~/k/kh2')).toBe(path.join(home, 'k', 'kh1'));
    // Spaces escaped or single-quoted by the user: the first file as ssh unquotes it.
    expect(await saved(`${first.replaceAll(' ', '\\ ')} /c/kh`)).toBe(first);
    expect(await saved(`'${first}' /c/kh`)).toBe(first);
    expect((await testSshConnection(withKh('none'), opts(ssh))).hostKey).toEqual({ status: 'added', fingerprint: KEY_FP });
    // System identity mode without that option: the user's ssh config decides where (Navette never reads it).
    const sys = await testSshConnection(sshHost({ ssh: { identityFile: '/keys/id_ed25519', options: { IdentityAgent: 'none' } } }), opts(ssh));
    expect(sys.hostKey).toEqual({ status: 'added', fingerprint: KEY_FP });
  });

  it('knownHostsFile never names a file that does not exist, nor one Navette cannot expand as ssh does (T180)', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: ADDED_ERR });
    // Not there (ssh creates the file when it saves a key, so this is a path Navette got wrong): left out.
    const missing = await testSshConnection(withKh(path.join(dir, 'missing', 'kh')), opts(ssh));
    expect(missing.hostKey).toEqual({ status: 'added', fingerprint: KEY_FP });
    // Tokens and variables other than %d / ${HOME}, ~user, a relative path: left out, the log names the option.
    for (const kh of ['%h/kh', '${XDG_DATA_HOME}/kh', '~root/kh', 'kh', './kh']) {
      const ctx = testCtx();
      expect((await testSshConnection(withKh(kh), opts(ssh), ctx)).hostKey, kh).toEqual({ status: 'added', fingerprint: KEY_FP });
      expect(ctx.lines.join('\n')).toContain(': new, saved in the first file of its UserKnownHostsFile option (first use)');
    }
    // Navette's own known_hosts (navette identity mode) too: only once it exists.
    const id = await readyIdentity();
    const wpe = await fakeSsh({ out: WP_ROOT_OUT.replaceAll('/sites/testsite', '/sites/acmeprod'), err: ADDED_ERR });
    expect((await testSshConnection(wpeHost(), opts(wpe, { identity: id }))).hostKey).toEqual({ status: 'added', fingerprint: KEY_FP });
  });

  it('a jump host (ProxyJump): the fingerprint and "added" are the target key, not the jump host key', async () => {
    const BASTION_FP = 'SHA256:BastionBastionBastionBastionBastionBastion0';
    const twoHops = (target: string[]): string =>
      [
        'debug1: Reading configuration data /scratch/config',
        'debug1: Setting implicit ProxyCommand from ProxyJump: ssh -v -W \'[%h]:%p\' bastion.example.test',
        `debug1: Server host key: ssh-ed25519 ${BASTION_FP}`,
        "Warning: Permanently added 'bastion.example.test' (ED25519) to the list of known hosts.",
        'Authenticated to bastion.example.test ([192.0.2.1]:22) using "publickey".',
        'debug1: channel_connect_stdio_fwd: 127.0.0.1:2222',
        `debug1: Server host key: ssh-ed25519 ${KEY_FP}`,
        ...target,
      ].join('\n');
    const known = await fakeSsh({
      out: WP_ROOT_OUT,
      err: twoHops([
        "debug1: Host '[127.0.0.1]:2222' is known and matches the ED25519 host key.",
        'debug1: Found key in /kh/known_hosts:3',
        'Authenticated to 127.0.0.1 (via proxy) using "publickey".',
      ]),
    });
    const ctx = testCtx();
    const res = await testSshConnection(sshHost(), opts(known), ctx);
    expect(res.hostKey).toEqual({ status: 'known', fingerprint: KEY_FP, knownHostsFile: '/kh/known_hosts' });
    expect(ctx.lines.join('\n')).toMatch(/Host key SHA256:Nw7d\S+: matches the saved key/);

    const added = await fakeSsh({
      out: WP_ROOT_OUT,
      err: twoHops(["Warning: Permanently added '[127.0.0.1]:2222' (ED25519) to the list of known hosts.", 'Authenticated to 127.0.0.1 (via proxy) using "publickey".']),
    });
    const kh = await knownHosts(dir, 'kh', 'known_hosts');
    expect((await testSshConnection(withKh(kh), opts(added))).hostKey).toEqual({ status: 'added', fingerprint: KEY_FP, knownHostsFile: kh });

    // Only the jump host key could not be saved: the target is not reported as unknown.
    const bastionRo = await fakeSsh({
      out: WP_ROOT_OUT,
      err: [
        `debug1: Server host key: ssh-ed25519 ${BASTION_FP}`,
        'Failed to add the host to the list of known hosts (/ro/known_hosts).',
        `debug1: Server host key: ssh-ed25519 ${KEY_FP}`,
        'debug1: Found key in /kh/known_hosts:3',
      ].join('\n'),
    });
    expect((await testSshConnection(sshHost(), opts(bastionRo))).hostKey).toMatchObject({ status: 'known', fingerprint: KEY_FP });
  });

  it('a jump host (ProxyJump, from the ssh config or the host options) is reached through fresh connections too (T176)', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'user testsite\nhostname 127.0.0.1\nproxyjump alice@bastion1:2200,bastion2\nport 2222\n' });
    const ctx = testCtx();
    expect((await testSshConnection(sshHost(), opts(ssh), ctx)).wpCli.ok).toBe(true);
    const ep = resolveSshEndpoint({ id: 'x', name: 'x', host: sshHost() });
    const [argv, ...more] = await ssh.connects();
    expect(more).toEqual([]);
    // ssh's own ProxyJump would start `ssh -W [%h]:%p <hop>` without Navette's options, so a jump hop
    // could attach to (or become) a shared master. Instead: an explicit ProxyCommand per hop, first on
    // the command line (it wins over ProxyJump), each hop fresh, ssh's ProxyJump forwarding kept (-v, -F).
    const q = shQuote(ssh.bin);
    const fresh = '-o ControlMaster=no -o ControlPath=none -o ControlPersist=no';
    const hop1 = `${q} ${fresh} -v -l alice -p 2200 -W '[%h]:%p' -- bastion1`;
    const hop2 = `${q} ${fresh} -v -o ${shQuote(`ProxyCommand=${hop1.replaceAll('%', '%%')}`)} -W '[%h]:%p' -- bastion2`;
    expect(argv).toEqual(['-v', ...FRESH, '-o', `ProxyCommand=${hop2}`, ...buildSshArgs(ep, { home }), '-T', '--', 'testsite@127.0.0.1', sshConnectionTestCommand(ep)]);
    expect(ctx.lines.join('\n')).toContain('Through jump hosts alice@bastion1:2200, bastion2 (each a fresh connection)');

    // Navette mode: the hops read Navette's ssh config too (-F), as ssh's ProxyJump passes it.
    const id = await readyIdentity();
    const wpe = await fakeSsh({ out: WP_ROOT_OUT.replaceAll('/sites/testsite', '/sites/acmeprod'), err: KNOWN_ERR, g: 'proxyjump [2001:db8::1]:2022\n' });
    await testSshConnection(wpeHost(), opts(wpe, { identity: id }));
    const wpeArgv = (await wpe.connects())[0]!;
    expect(wpeArgv.slice(0, 3 + FRESH.length)).toEqual(['-v', ...FRESH, '-o', `ProxyCommand=${shQuote(wpe.bin)} ${fresh} -F ${shQuote(navetteSshConfigPath(home))} -v -p 2022 -W '[%h]:%p' -- 2001:db8::1`]);

    // A hop Navette cannot pass safely as a word: ssh's own ProxyJump, said in the log.
    const odd = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump we$ird@bastion1\n' });
    const oddCtx = testCtx();
    await testSshConnection(sshHost(), opts(odd), oddCtx);
    expect((await odd.connects())[0]!.some((a) => a.startsWith('ProxyCommand='))).toBe(false);
    expect(oddCtx.lines.join('\n')).toContain("Through jump host(s) we$ird@bastion1, run by ssh's own ProxyJump (not forced to a fresh connection)");
    // `none` (or no proxyjump line): no jump host.
    const none = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump none\n' });
    await testSshConnection(sshHost(), opts(none));
    expect((await none.connects())[0]!.some((a) => a.startsWith('ProxyCommand='))).toBe(false);
  });

  it('jump hosts chained through the ssh config (the first hop has its own ProxyJump): forced fresh too, nested before it (T180)', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump mid\n', gHops: { mid: 'proxyjump carol@bastion:2201\n', bastion: 'proxyjump none\n' } });
    const ctx = testCtx();
    expect((await testSshConnection(sshHost(), opts(ssh), ctx)).wpCli.ok).toBe(true);
    const ep = resolveSshEndpoint({ id: 'x', name: 'x', host: sshHost() });
    // The target's probe, then the first hop's, as its ProxyCommand runs it (fresh options, its user and port).
    expect((await ssh.calls()).filter((c) => c[0] === '-G')).toEqual([
      ['-G', ...FRESH, ...buildSshArgs(ep, { home }), '--', 'testsite@127.0.0.1'],
      ['-G', ...FRESH, '--', 'mid'],
      ['-G', ...FRESH, '-l', 'carol', '-p', '2201', '--', 'bastion'],
    ]);
    const q = shQuote(ssh.bin);
    const fresh = '-o ControlMaster=no -o ControlPath=none -o ControlPersist=no';
    const bastion = `${q} ${fresh} -v -l carol -p 2201 -W '[%h]:%p' -- bastion`;
    const mid = `${q} ${fresh} -v -o ${shQuote(`ProxyCommand=${bastion.replaceAll('%', '%%')}`)} -W '[%h]:%p' -- mid`;
    const [argv, ...more] = await ssh.connects();
    expect(more).toEqual([]);
    expect(argv).toEqual(['-v', ...FRESH, '-o', `ProxyCommand=${mid}`, ...buildSshArgs(ep, { home }), '-T', '--', 'testsite@127.0.0.1', sshConnectionTestCommand(ep)]);
    expect(ctx.lines.join('\n')).toContain('Through jump hosts carol@bastion:2201, mid (each a fresh connection)');

    // Only the first hop's own config counts: a later hop is run with the hops before it (its ProxyCommand),
    // which wins over a ProxyJump of its own, as with ssh's own -J.
    const later = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump first,second\n', gHops: { second: 'proxyjump elsewhere\n' } });
    await testSshConnection(sshHost(), opts(later));
    expect((await later.calls()).filter((c) => c[0] === '-G').map((c) => c.at(-1))).toEqual(['testsite@127.0.0.1', 'first']);

    // A first hop with its own ProxyCommand in the ssh config: not rewritten, and the log says exactly that.
    const pc = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump mid\n', gHops: { mid: 'proxycommand nc -X 5 -x proxy.example.test:1080 %h %p\n' } });
    const pcCtx = testCtx();
    await testSshConnection(sshHost(), opts(pc), pcCtx);
    expect((await pc.connects())[0]).toContain(`ProxyCommand=${shQuote(pc.bin)} ${fresh} -v -W '[%h]:%p' -- mid`);
    expect(pcCtx.lines.join('\n')).toContain(
      'Through jump host mid (a fresh connection too); mid itself connects through the ProxyCommand of your ssh config, which is not forced to a fresh connection',
    );

    // A loop in the ssh config (mid, then bastion, then mid again): followed once, then said.
    const loop = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump mid\n', gHops: { mid: 'proxyjump bastion\n', bastion: 'proxyjump mid\n' } });
    const loopCtx = testCtx();
    await testSshConnection(sshHost(), opts(loop), loopCtx);
    expect(loopCtx.lines.join('\n')).toContain(
      "Through jump hosts bastion, mid (each a fresh connection); bastion itself goes through mid again (a loop in your ssh config), run by ssh's own ProxyJump (not forced to a fresh connection)",
    );
    // A first hop's ProxyJump Navette cannot pass as plain words: ssh's own ProxyJump for that part, said.
    const odd = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, g: 'proxyjump mid\n', gHops: { mid: 'proxyjump we$ird@bastion\n' } });
    const oddCtx = testCtx();
    await testSshConnection(sshHost(), opts(odd), oddCtx);
    expect(oddCtx.lines.join('\n')).toContain(
      "Through jump host mid (a fresh connection too); mid itself goes through we$ird@bastion, run by ssh's own ProxyJump (not forced to a fresh connection)",
    );
  });

  it('settles on ssh own exit: a process it left holding its output open (a master to a jump host) does not turn a pass into SSH_TIMEOUT (T176)', async () => {
    // Stands in for a control master forked by a jump hop (its own session) that keeps ssh's stderr open
    // under -v: ssh itself exits 0 with the full answer, the pipes never close.
    const fdir = await mkdtemp(path.join(dir, 'fake-'));
    const pidFile = path.join(fdir, 'pid');
    await writeFile(path.join(fdir, 'out'), WP_ROOT_OUT);
    await writeFile(path.join(fdir, 'err'), KNOWN_ERR);
    const bin = path.join(fdir, 'ssh');
    await writeFile(
      bin,
      [
        '#!/bin/bash',
        'if [ "$1" = -G ]; then exit 0; fi',
        'cat > /dev/null',
        'set -m',
        'sleep 30 &',
        `echo $! > '${pidFile}'`,
        `cat '${path.join(fdir, 'out')}'`,
        `cat '${path.join(fdir, 'err')}' >&2`,
        'exit 0',
      ].join('\n') + '\n',
    );
    await chmod(bin, 0o755);
    const t0 = Date.now();
    try {
      const res = await testSshConnection(sshHost(), { sshPath: bin, home, timeoutMs: 10_000 });
      expect(res).toMatchObject({ hostKey: { status: 'known', fingerprint: KEY_FP }, root: { looksLikeWordPress: true }, wpCli: { ok: true, version: '3.0.1' } });
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      const pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim());
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  });

  it('no "Server host key" line on a successful run: the log does not claim the key matched', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: 'Authenticated to 127.0.0.1 ([127.0.0.1]:2222) using "publickey".\n' });
    const ctx = testCtx();
    const res = await testSshConnection(sshHost(), opts(ssh), ctx);
    expect(res.hostKey.fingerprint).toBeUndefined();
    const log = ctx.lines.join('\n');
    expect(log).not.toContain('matches the saved key');
    expect(log).toMatch(/Host key: accepted by ssh \(fingerprint not reported\)/);
  });

  it('the remote command is plain words only and only looks (echo, test, cd, wp eval-file - --skip-wordpress)', () => {
    for (const host of [sshHost(), sshHost({ root: '/' }), wpeHost()]) {
      const ep = resolveSshEndpoint({ id: 'x', name: 'x', host });
      const words = sshConnectionTestCommand(ep).split(' ');
      const commands = new Set<string>();
      let atStart = true;
      for (const w of words) {
        if (w === ';' || w === '&&' || w === '||' || w === '|') {
          expect(w === ';' || w === '&&').toBe(true);
          atStart = true;
          continue;
        }
        expect(isPlainRemoteWord(w), w).toBe(true);
        if (atStart) commands.add(w);
        atStart = false;
      }
      expect([...commands].sort()).toEqual(['cd', 'echo', 'test', 'wp'].sort());
      expect(words.join(' ')).toMatch(/ wp eval-file - --skip-wordpress$/);
      // `/` has no parent: no ../wp-config.php check above it.
      if (ep.root === '/') expect(words).not.toContain('//wp-config.php');
    }
    expect(SSH_CONNECTION_TEST_PHP).toMatch(/^<\?php\s+echo /);
    expect(SSH_CONNECTION_TEST_PHP).toContain('WP_CLI_VERSION');
  });

  it('the parent wp-config.php counts (WordPress allows one level up)', async () => {
    const out = WP_ROOT_OUT.replace('NAVETTE_TEST:wp-config.php', 'NAVETTE_TEST:../wp-config.php');
    const ssh = await fakeSsh({ out, err: KNOWN_ERR });
    const res = await testSshConnection(sshHost(), opts(ssh));
    expect(res.root).toEqual({ path: '/sites/testsite', exists: true, looksLikeWordPress: true, found: ['../wp-config.php', 'wp-includes', 'wp-content'] });
  });

  it('a missing root and a folder that is not WordPress are results, not errors', async () => {
    const missing = await fakeSsh({
      out: 'NAVETTE_TEST:shell\n\nNAVETTE_WPCLI:3.0.1\n',
      err: `${KNOWN_ERR}\nbash: line 1: cd: /sites/nope: No such file or directory\n`,
    });
    const ctx = testCtx();
    const res = await testSshConnection(sshHost({ root: '/sites/nope' }), opts(missing), ctx);
    expect(res.root).toEqual({ path: '/sites/nope', exists: false, looksLikeWordPress: false, found: [] });
    expect(res.wpCli).toEqual({ ok: true, version: '3.0.1' });
    expect(ctx.lines.join('\n')).toContain('/sites/nope does not exist');

    const notWp = await fakeSsh({ out: 'NAVETTE_TEST:shell\nNAVETTE_TEST:exists\nNAVETTE_TEST:dir\n\nNAVETTE_WPCLI:3.0.1\n', err: KNOWN_ERR });
    const res2 = await testSshConnection(sshHost({ root: '/sites' }), opts(notWp));
    expect(res2.root).toEqual({ path: '/sites', exists: true, looksLikeWordPress: false, found: [] });

    const file = await fakeSsh({ out: 'NAVETTE_TEST:shell\nNAVETTE_TEST:exists\n\nNAVETTE_WPCLI:3.0.1\n', err: KNOWN_ERR });
    const res3 = await testSshConnection(sshHost({ root: '/sites/file' }), opts(file));
    expect(res3.root).toEqual({ path: '/sites/file', exists: true, looksLikeWordPress: false, found: [] });
  });

  it('WP-CLI missing, too old or failing is reported in the result with a plain sentence', async () => {
    const notFound = await fakeSsh({ out: WP_ROOT_OUT.split('\n\n')[0], err: `${KNOWN_ERR}\nbash: line 1: wp: command not found\n`, code: 127 });
    const ctx = testCtx();
    const r1 = await testSshConnection(sshHost(), opts(notFound), ctx);
    expect(r1.root.looksLikeWordPress).toBe(true);
    expect(r1.wpCli.ok).toBe(false);
    expect(r1.wpCli.version).toBeUndefined();
    expect(r1.wpCli.problem).toMatch(/WP-CLI \(wp\) was not found on testsite@127\.0\.0\.1/);
    expect(ctx.lines.join('\n')).toMatch(/info: WP-CLI.*not found/);

    const absent = await fakeSsh({ out: WP_ROOT_OUT.split('\n\n')[0], err: `${KNOWN_ERR}\nbash: line 1: /opt/wp: No such file or directory\n`, code: 127 });
    const r2 = await testSshConnection(sshHost({ wpCliPath: '/opt/wp' }), opts(absent));
    expect(r2.wpCli.problem).toMatch(/WP-CLI \(\/opt\/wp\) was not found/);

    const old = await fakeSsh({ out: WP_ROOT_OUT.split('\n\n')[0], err: `${KNOWN_ERR}\nError: '-' does not exist.\n`, code: 1 });
    const r3 = await testSshConnection(sshHost(), opts(old));
    expect(r3.wpCli.ok).toBe(false);
    expect(r3.wpCli.problem).toMatch(/too old to read PHP from stdin.*update WP-CLI/);

    const broken = await fakeSsh({ out: WP_ROOT_OUT.split('\n\n')[0], err: `${KNOWN_ERR}\nPHP Fatal error:  Allowed memory size exhausted\n`, code: 255 });
    const r4 = await testSshConnection(sshHost(), opts(broken));
    expect(r4.wpCli.ok).toBe(false);
    expect(r4.wpCli.problem).toMatch(/WP-CLI \(wp\) did not run on testsite@127\.0\.0\.1:2222: PHP Fatal error: {2}Allowed memory size exhausted/);
  });

  it('WP-CLI "not found" / "permission denied" only when WP-CLI is the subject of the message, or on exit 127 / 126', async () => {
    const problem = async (err: string, code: number, wpCliPath?: string): Promise<string | undefined> => {
      const ssh = await fakeSsh({ out: WP_ROOT_OUT.split('\n\n')[0], err: `${KNOWN_ERR}\n${err}`, code });
      return (await testSshConnection(sshHost(wpCliPath ? { wpCliPath } : {}), opts(ssh))).wpCli.problem;
    };
    const notFound = /^WP-CLI \(\S+\) was not found on testsite@127\.0\.0\.1:2222/;
    const denied = /^WP-CLI \(\S+\) cannot be run on testsite@127\.0\.0\.1:2222 \(permission denied\)$/;
    const didNotRun = (line: string): RegExp => new RegExp(`^WP-CLI \\(\\S+\\) did not run on testsite@127\\.0\\.0\\.1:2222: ${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

    // Another file or command is the subject: the real error.
    const warning = 'PHP Warning:  require(/sites/testsite/wp-content/mu-plugins/cli.php): Failed to open stream: No such file or directory';
    expect(await problem(`${warning}\n`, 255)).toMatch(didNotRun(warning));
    const php = '/usr/local/bin/wp: line 3: php: command not found';
    expect(await problem(`${php}\n`, 127)).toMatch(didNotRun(php));
    const phar = 'bash: line 1: /sites/testsite/wp-cli.phar: Permission denied';
    expect(await problem(`${phar}\n`, 126)).toMatch(didNotRun(phar));
    expect(await problem('Error: wp-config.php not found.\n', 1)).toMatch(didNotRun('Error: wp-config.php not found.'));

    // WP-CLI itself, in the words of bash, dash, zsh.
    expect(await problem('bash: line 1: wp: command not found\n', 127)).toMatch(notFound);
    expect(await problem('sh: 1: wp: not found\n', 127)).toMatch(notFound);
    expect(await problem('zsh:1: command not found: wp\n', 127)).toMatch(notFound);
    expect(await problem('bash: line 1: /opt/wp: Permission denied\n', 126, '/opt/wp')).toMatch(denied);
    // The shell said nothing: the exit code.
    expect(await problem('', 127)).toMatch(notFound);
    expect(await problem('', 126)).toMatch(denied);
  });

  it('a WP Engine host: the gateway endpoint, /sites/<install>, Navette identity first (-F)', async () => {
    const id = await readyIdentity();
    const ssh = await fakeSsh({ out: WP_ROOT_OUT.replaceAll('/sites/testsite', '/sites/acmeprod'), err: ADDED_ERR });
    await knownHosts(home, '.ssh', 'known_hosts'); // the temp home's: where ssh saved the key
    const ctx = testCtx();
    const res = await testSshConnection(wpeHost(), opts(ssh, { identity: id }), ctx);
    expect(res.root.path).toBe('/sites/acmeprod');
    // Navette's known_hosts (its ssh config's UserKnownHostsFile): ~/.ssh/known_hosts, as push/pull.
    expect(res.hostKey).toEqual({ status: 'added', fingerprint: KEY_FP, knownHostsFile: path.join(home, '.ssh', 'known_hosts') });
    expect(ctx.lines.join('\n')).toContain('new, saved in ~/.ssh/known_hosts');
    const argv = (await ssh.connects())[0]!;
    expect(argv.slice(0, 3 + FRESH.length)).toEqual(['-v', ...FRESH, '-F', navetteSshConfigPath(home)]);
    expect(argv.slice(-4, -1)).toEqual(['-T', '--', 'acmeprod@acmeprod.ssh.wpengine.net']);
    expect(argv.at(-1)).toContain('test -d /sites/acmeprod ');
    expect(ctx.lines.join('\n')).toContain("SSH identity: Navette's key ~/.navette/ssh/wpengine.pub");
    expect(existsSync(navetteSshConfigPath(home))).toBe(true);
  });

  it('a WP Engine host fails before ssh runs when Navette key or install name is missing', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR });
    await expectCode(testSshConnection(wpeHost(), opts(ssh)), 'SSH_IDENTITY_MISSING');
    const noInstall = await expectCode(testSshConnection(wpeHost({ install: undefined }), opts(ssh)), 'SYNC_NEEDS_INSTALL');
    expect(noInstall.message).toMatch(/install name/);
    expect(await ssh.calls()).toEqual([]);
  });
});

describe('testSshConnection: failures', () => {
  it('key refused: SSH_AUTH_FAILED (Navette mode says which key)', async () => {
    const err = 'debug1: Authentications that can continue: publickey\ntestsite@127.0.0.1: Permission denied (publickey).\n';
    const ssh = await fakeSsh({ err: `debug1: Server host key: ssh-ed25519 ${KEY_FP}\n${err}`, code: 255 });
    const ctx = testCtx();
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh), ctx), 'SSH_AUTH_FAILED');
    expect(e.message).toMatch(/testsite@127\.0\.0\.1:2222 refused the SSH key/);
    expect(e.message).not.toContain('debug1');
    expect(ctx.lines.at(-1)).toMatch(/^error: Connection test failed: SSH_AUTH_FAILED: /);

    const id = await readyIdentity();
    const wpe = await fakeSsh({ err, code: 255 });
    const e2 = await expectCode(testSshConnection(wpeHost(), opts(wpe, { identity: id })), 'SSH_AUTH_FAILED');
    expect(e2.message).toContain('1Password item "WP Engine - Navette"');
  });

  it('changed host key: SSH_HOSTKEY_CHANGED with got (from ssh) and expected (from the known_hosts file)', async () => {
    if (!HAS_KEYGEN) return;
    const key = path.join(dir, 'other');
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'x', '-f', key]);
    const pub = (await readFile(`${key}.pub`, 'utf8')).trim().split(' ');
    const expected = (await run('/usr/bin/ssh-keygen', ['-l', '-f', `${key}.pub`])).stdout.split(' ')[1]!;
    const kh = path.join(dir, 'scratch known_hosts');
    await writeFile(kh, `other.example ${pub[0]} ${pub[1]}\n[127.0.0.1]:2222 ${pub[0]} ${pub[1]}\n`);
    const ssh = await fakeSsh({
      err: [
        `debug1: Server host key: ssh-ed25519 ${KEY_FP}`,
        '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
        '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
        '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
        'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
        'The fingerprint for the ED25519 key sent by the remote host is',
        `${KEY_FP}.`,
        'Please contact your system administrator.',
        `Add correct host key in ${kh} to get rid of this message.`,
        `Offending ED25519 key in ${kh}:2`,
        'Host key for [127.0.0.1]:2222 has changed and you have requested strict checking.',
        'Host key verification failed.',
      ].join('\n'),
      code: 255,
    });
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh)), 'SSH_HOSTKEY_CHANGED');
    expect(e.details).toEqual({ got: KEY_FP, expected });
    expect(e.message).toMatch(/host key of testsite@127\.0\.0\.1:2222 has changed/i);
    expect(e.message).not.toContain('@@@');
  });

  it('changed host key: expected is left out (never read) when the known_hosts file is in ~/.ssh', async () => {
    const keygenLog = path.join(dir, 'keygen.log');
    const keygen = path.join(dir, 'ssh-keygen');
    await writeFile(keygen, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${keygenLog}'\nexit 1\n`);
    await chmod(keygen, 0o755);
    const kh = path.join(home, '.ssh', 'known_hosts');
    const ssh = await fakeSsh({
      err: [
        '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
        'The fingerprint for the ED25519 key sent by the remote host is',
        `${KEY_FP}.`,
        `Offending ED25519 key in ${kh}:7`,
        'Host key for [127.0.0.1]:2222 has changed and you have requested strict checking.',
        'Host key verification failed.',
      ].join('\n'),
      code: 255,
    });
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh, { sshKeygenPath: keygen })), 'SSH_HOSTKEY_CHANGED');
    expect(e.details).toEqual({ got: KEY_FP });
    expect(existsSync(keygenLog)).toBe(false);
  });

  it('a key that could not be saved (known_hosts not writable): SSH_HOSTKEY_UNKNOWN, even though ssh went on', async () => {
    const ssh = await fakeSsh({
      out: WP_ROOT_OUT,
      err: `debug1: Server host key: ssh-ed25519 ${KEY_FP}\nFailed to add the host to the list of known hosts (/ro/known_hosts).\nAuthenticated to 127.0.0.1 ([127.0.0.1]:2222) using "publickey".\n`,
    });
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh)), 'SSH_HOSTKEY_UNKNOWN');
    expect(e.message).toContain('/ro/known_hosts');
    expect(e.details).toEqual({ got: KEY_FP });
  });

  it('an unknown key refused by strict checking (host options): SSH_HOSTKEY_UNKNOWN', async () => {
    const ssh = await fakeSsh({
      err: `debug1: Server host key: ssh-ed25519 ${KEY_FP}\nNo ED25519 host key is known for [127.0.0.1]:2222 and you have requested strict checking.\nHost key verification failed.\n`,
      code: 255,
    });
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh)), 'SSH_HOSTKEY_UNKNOWN');
    expect(e.details).toEqual({ got: KEY_FP });
  });

  it('a changed jump host key: SSH_HOSTKEY_CHANGED names the jump host, got is its key', async () => {
    const BASTION_FP = 'SHA256:BastionBastionBastionBastionBastionBastion0';
    const ssh = await fakeSsh({
      err: [
        `debug1: Server host key: ssh-ed25519 ${BASTION_FP}`,
        '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
        'The fingerprint for the ED25519 key sent by the remote host is',
        `${BASTION_FP}.`,
        'Offending ED25519 key in /kh/known_hosts:4',
        'Host key for bastion.example.test has changed and you have requested strict checking.',
        'Host key verification failed.',
        'Connection closed by UNKNOWN port 65535',
      ].join('\n'),
      code: 255,
    });
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh)), 'SSH_HOSTKEY_CHANGED');
    expect(e.details).toEqual({ got: BASTION_FP });
    expect(e.message).toMatch(/^The host key of bastion\.example\.test \(a jump host on the way to testsite@127\.0\.0\.1:2222\) has changed/);
  });

  it('a hung ssh whose output a process outside its group holds open cannot hold the test past its budget', async () => {
    // Stands in for a control master forked by ssh (its own process group, so the group kill misses it)
    // that keeps the stderr pipe open, while ssh itself never answers.
    const fdir = await mkdtemp(path.join(dir, 'fake-'));
    const pidFile = path.join(fdir, 'pid');
    const bin = path.join(fdir, 'ssh');
    await writeFile(
      bin,
      ['#!/bin/bash', 'if [ "$1" = -G ]; then exit 0; fi', 'cat > /dev/null', 'set -m', 'sleep 30 &', `echo $! > '${pidFile}'`, 'set +m', 'echo NAVETTE_TEST:shell', 'sleep 30', 'exit 0'].join('\n') + '\n',
    );
    await chmod(bin, 0o755);
    const t0 = Date.now();
    try {
      await expectCode(testSshConnection(sshHost(), { sshPath: bin, home, timeoutMs: 800 }), 'SSH_TIMEOUT');
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      const pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim());
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  });

  it('DNS, refused or unreachable: SSH_CONNECT_FAILED with ssh own words; ssh timing out: SSH_TIMEOUT', async () => {
    for (const line of [
      'ssh: Could not resolve hostname nohost.invalid: nodename nor servname provided, or not known',
      'ssh: connect to host 127.0.0.1 port 2299: Connection refused',
      'ssh: connect to host 192.0.2.1 port 22: No route to host',
      'kex_exchange_identification: Connection closed by remote host',
    ]) {
      const ssh = await fakeSsh({ err: `debug1: Connecting to x\n${line}\n`, code: 255 });
      const e = await expectCode(testSshConnection(sshHost(), opts(ssh)), 'SSH_CONNECT_FAILED');
      expect(e.message).toContain(line.replace(/^ssh: /, ''));
      expect(e.message).not.toContain('debug1');
    }
    for (const line of ['ssh: connect to host 192.0.2.1 port 22: Operation timed out', 'Connection timed out during banner exchange']) {
      const ssh = await fakeSsh({ err: `${line}\n`, code: 255 });
      await expectCode(testSshConnection(sshHost(), opts(ssh)), 'SSH_TIMEOUT');
    }
  });

  it('no answer within the budget: SSH_TIMEOUT, the ssh process is stopped', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, sleep: 30 });
    const t0 = Date.now();
    const e = await expectCode(testSshConnection(sshHost(), opts(ssh, { timeoutMs: 800 })), 'SSH_TIMEOUT');
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(e.message).toMatch(/no answer within 0\.8 s/);
  });

  it('the caller can cancel; a job of kind ssh.test, keyed per server, ends cancelled', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR, sleep: 30 });
    const ac = new AbortController();
    const p = testSshConnection(sshHost(), opts(ssh, { signal: ac.signal }));
    setTimeout(() => ac.abort(), 200);
    const err = await p.then(
      () => undefined,
      (e: unknown) => e as { code?: string },
    );
    expect(err?.code).toBe('CANCELLED');

    const jobs = new JobManager();
    const job = enqueueSshConnectionTest(jobs, sshHost(), opts(ssh));
    expect(job.kind).toBe(SSH_TEST_JOB_KIND);
    setTimeout(() => job.cancel('stop'), 200);
    const snap = await job.done;
    expect(snap.status).toBe('cancelled');
  });
});

describe('enqueueSshConnectionTest', () => {
  it('runs the test as a job: title, per-server key, steps in its log, result', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR });
    const jobs = new JobManager();
    const events: JobEvent[] = [];
    const job = enqueueSshConnectionTest(jobs, sshHost(), opts(ssh));
    job.subscribe((e) => events.push(e));
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(snap.kind).toBe('ssh.test');
    expect(snap.title).toBe('Test SSH connection to testsite@127.0.0.1:2222');
    expect(job.result?.wpCli).toEqual({ ok: true, version: '3.0.1' });
    const logs = events.flatMap((e) => (e.type === 'log' ? [e.message] : []));
    expect(logs.some((l) => l.includes('Logged in as testsite'))).toBe(true);

    const wpe: SshTestHost = wpeHost();
    const job2 = enqueueSshConnectionTest(new JobManager(), wpe, opts(ssh));
    expect(job2.snapshot().title).toBe('Test SSH connection to acmeprod@acmeprod.ssh.wpengine.net:22');
    expect((await job2.done).status).toBe('failed'); // no Navette key in the temp home
  });
});

describe.skipIf(!HAS_SSH)('testSshConnection with the real ssh, local sockets only', () => {
  async function freePort(): Promise<number> {
    const s = createServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
    const { port } = s.address() as AddressInfo;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
  }

  // Navette mode in the temp home: ssh reads only the generated config (never the user's ~/.ssh).
  const host = (port: number): WpEngineHost => ({ type: 'wpengine', install: 'acmeprod', gateway: { host: '127.0.0.1', port, user: 'acmeprod' } });

  it('a fresh, non-shared connection whatever the ssh config and the host options say (ssh -G, a scratch config only)', async () => {
    // Stands in for the user's ~/.ssh/config: multiplexing on, a master kept forever.
    const cfg = path.join(dir, 'user ssh config');
    await writeFile(cfg, `Host *\n  ControlMaster auto\n  ControlPath "${path.join(dir, 'cm-%C')}"\n  ControlPersist yes\n`);
    const dump = path.join(dir, 'ssh-G.txt');
    const bin = path.join(dir, 'ssh-G');
    await writeFile(bin, `#!/bin/bash\ncat > /dev/null\nexec /usr/bin/ssh -G -F '${cfg}' "$@" > '${dump}' 2>&1\n`);
    await chmod(bin, 0o755);
    const host = sshHost({
      ssh: { identityFile: '/keys/id_ed25519', options: { IdentityAgent: 'none', UserKnownHostsFile: '/nonexistent/kh', ControlMaster: 'auto', ControlPath: '/nonexistent/cm-%C' } },
    });
    await testSshConnection(host, { sshPath: bin, home }).catch(() => undefined);
    const conf = await readFile(dump, 'utf8');
    expect(conf).toMatch(/^controlmaster false$/m);
    expect(conf).not.toMatch(/^controlpath /m);
    expect(conf).toMatch(/^controlpersist no$/m);
    expect(conf).toMatch(/^userknownhostsfile \/nonexistent\/kh$/m);
  });

  it('a two-hop ProxyJump of the ssh config: the real ssh and shell run every hop with the fresh options (closed local ports only)', async () => {
    // Stands in for the user's ~/.ssh/config: multiplexing on everywhere, the target behind two jump hosts.
    // The first hop's port is closed: nothing is ever reached.
    const [p1, p2] = [await freePort(), await freePort()];
    const cfg = path.join(dir, 'user ssh config');
    await writeFile(
      cfg,
      [
        'Host target.test',
        '  HostName 127.0.0.1',
        `  ProxyJump j1@127.0.0.1:${p1},j2@127.0.0.1:${p2}`,
        'Host *',
        '  ControlMaster auto',
        `  ControlPath "${path.join(dir, 'cm-%C')}"`,
        '  ControlPersist yes',
        '  BatchMode yes',
        '  IdentityAgent none',
        '  UserKnownHostsFile /dev/null',
        '',
      ].join('\n'),
    );
    const log = path.join(dir, 'calls.log');
    const bin = path.join(dir, 'ssh wrapper');
    await writeFile(bin, `#!/bin/bash\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'\nprintf -- '--END--\\n' >> '${log}'\nexec /usr/bin/ssh -F '${cfg}' "$@"\n`);
    await chmod(bin, 0o755);
    const host: SshHost = { type: 'ssh', host: 'target.test', user: 'u', root: '/srv/www', ssh: { options: { IdentityAgent: 'none', UserKnownHostsFile: '/dev/null' } } };
    await expectCode(testSshConnection(host, { sshPath: bin, home, timeoutMs: 10_000 }), 'SSH_CONNECT_FAILED');
    const calls = (await readFile(log, 'utf8'))
      .split('--END--\n')
      .filter(Boolean)
      .map((c) => c.trimEnd().split('\n'));
    // The probe, the first hop's probe (no ProxyJump of its own), the test's ssh, then each hop as its
    // ProxyCommand started it (last hop first).
    expect(calls.map((c) => c[0])).toEqual(['-G', '-G', '-v', '-o', '-o']);
    const [, hopProbe, main, hop2, hop1] = calls as [string[], string[], string[], string[], string[]];
    expect(hopProbe).toEqual(['-G', ...FRESH, '-l', 'j1', '-p', String(p1), '--', '127.0.0.1']);
    expect(main.slice(0, 9)).toEqual(['-v', ...FRESH, '-o', expect.stringMatching(/^ProxyCommand=/) as string]);
    for (const hop of [hop2, hop1]) expect(hop.slice(0, 7)).toEqual([...FRESH, '-v']);
    expect(hop2.slice(7)).toEqual(['-o', expect.stringMatching(/^ProxyCommand=.* -W '\[%h\]:%p' -- 127\.0\.0\.1$/) as string, '-l', 'j2', '-p', String(p2), '-W', '[127.0.0.1]:22', '--', '127.0.0.1']);
    expect(hop1.slice(7)).toEqual(['-l', 'j1', '-p', String(p1), '-W', `[127.0.0.1]:${p2}`, '--', '127.0.0.1']);
    expect((await readdir(dir)).filter((f) => f.startsWith('cm-'))).toEqual([]);
  });

  it('a jump host whose own ssh config sets ProxyJump: the real ssh runs that chained hop with the fresh options too (closed local ports only, T180)', async () => {
    // The target names one jump host; that host's own config entry goes through another (closed port).
    const [p1, p2] = [await freePort(), await freePort()];
    const cfg = path.join(dir, 'user ssh config');
    await writeFile(
      cfg,
      [
        'Host target.test',
        '  HostName 127.0.0.1',
        '  ProxyJump mid.test',
        'Host mid.test',
        '  HostName 127.0.0.1',
        `  Port ${p2}`,
        '  User j2',
        `  ProxyJump j1@127.0.0.1:${p1}`,
        'Host *',
        '  ControlMaster auto',
        `  ControlPath "${path.join(dir, 'cm-%C')}"`,
        '  ControlPersist yes',
        '  BatchMode yes',
        '  IdentityAgent none',
        '  UserKnownHostsFile /dev/null',
        '',
      ].join('\n'),
    );
    const log = path.join(dir, 'calls.log');
    const bin = path.join(dir, 'ssh wrapper');
    await writeFile(bin, `#!/bin/bash\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'\nprintf -- '--END--\\n' >> '${log}'\nexec /usr/bin/ssh -F '${cfg}' "$@"\n`);
    await chmod(bin, 0o755);
    const host: SshHost = { type: 'ssh', host: 'target.test', user: 'u', root: '/srv/www', ssh: { options: { IdentityAgent: 'none', UserKnownHostsFile: '/dev/null' } } };
    const ctx = testCtx();
    await expectCode(testSshConnection(host, { sshPath: bin, home, timeoutMs: 10_000 }, ctx), 'SSH_CONNECT_FAILED');
    const calls = (await readFile(log, 'utf8'))
      .split('--END--\n')
      .filter(Boolean)
      .map((c) => c.trimEnd().split('\n'));
    // Probes of the target, of mid.test and of the hop its config names, the test's ssh, then mid.test's
    // ProxyCommand and, nested in it, the chained hop: both fresh (ssh's own ProxyJump would not be).
    expect(calls.map((c) => c[0])).toEqual(['-G', '-G', '-G', '-v', '-o', '-o']);
    const [, , , , mid, chained] = calls as [string[], string[], string[], string[], string[], string[]];
    expect(mid.slice(0, 7)).toEqual([...FRESH, '-v']);
    expect(mid.slice(7)).toEqual(['-o', expect.stringMatching(/^ProxyCommand=.* -- 127\.0\.0\.1$/) as string, '-W', '[127.0.0.1]:22', '--', 'mid.test']);
    expect(chained).toEqual([...FRESH, '-v', '-l', 'j1', '-p', String(p1), '-W', `[127.0.0.1]:${p2}`, '--', '127.0.0.1']);
    // (ssh -G writes the hop as j1@[127.0.0.1]:<port>.)
    expect(ctx.lines.join('\n')).toMatch(new RegExp(`Through jump hosts j1@\\[?127\\.0\\.0\\.1\\]?:${p1}, mid\\.test \\(each a fresh connection\\)`));
    expect((await readdir(dir)).filter((f) => f.startsWith('cm-'))).toEqual([]);
  });

  it('a closed port: SSH_CONNECT_FAILED', async () => {
    const id = await readyIdentity();
    const port = await freePort();
    const e = await expectCode(testSshConnection(host(port), { home, identity: id, timeoutMs: 10_000 }), 'SSH_CONNECT_FAILED');
    expect(e.message).toMatch(/Connection refused/);
  });

  it('a server that never sends its banner: SSH_TIMEOUT within the budget', async () => {
    const id = await readyIdentity();
    const sockets: Socket[] = [];
    const silent = createServer((s) => sockets.push(s));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    servers.push(silent);
    const { port } = silent.address() as AddressInfo;
    const t0 = Date.now();
    await expectCode(testSshConnection(host(port), { home, identity: id, timeoutMs: 1500 }), 'SSH_TIMEOUT');
    expect(Date.now() - t0).toBeLessThan(6000);
    for (const s of sockets) s.destroy();
  });
});
