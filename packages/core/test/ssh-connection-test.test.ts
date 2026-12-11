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
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  /** argv of each call. */
  calls: () => Promise<string[][]>;
  /** stdin of the last call. */
  stdin: () => Promise<string>;
}

/** A fake ssh printing `out` / `err`, exiting with `code`, after `sleep` seconds (after reading stdin). */
async function fakeSsh(o: { out?: string; err?: string; code?: number; sleep?: number } = {}): Promise<FakeSsh> {
  const fdir = await mkdtemp(path.join(dir, 'fake-'));
  const log = path.join(fdir, 'calls.log');
  const stdin = path.join(fdir, 'stdin');
  await writeFile(path.join(fdir, 'out'), o.out ?? '');
  await writeFile(path.join(fdir, 'err'), o.err ?? '');
  const bin = path.join(fdir, 'ssh');
  await writeFile(
    bin,
    [
      '#!/bin/bash',
      `for a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'`,
      `printf -- '--END--\\n' >> '${log}'`,
      `cat > '${stdin}'`,
      ...(o.sleep ? [`sleep ${o.sleep}`] : []),
      `cat '${path.join(fdir, 'out')}'`,
      `cat '${path.join(fdir, 'err')}' >&2`,
      `exit ${o.code ?? 0}`,
    ].join('\n') + '\n',
  );
  await chmod(bin, 0o755);
  return {
    bin,
    calls: async () =>
      (await readFile(log, 'utf8').catch(() => ''))
        .split('--END--\n')
        .filter(Boolean)
        .map((c) => c.split('\n').filter((l, i, all) => i < all.length - 1 || l !== '')),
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

describe('testSshConnection: success', () => {
  it('runs one read-only ssh with the transport options (-v, no multiplexing) and reports host key, root and WP-CLI', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: KNOWN_ERR });
    const ctx = testCtx();
    const res = await testSshConnection(sshHost(), opts(ssh), ctx);
    expect(res).toEqual({
      hostKey: { status: 'known', fingerprint: KEY_FP },
      root: { path: '/sites/testsite', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] },
      wpCli: { ok: true, version: '3.0.1' },
    });

    const calls = await ssh.calls();
    expect(calls).toHaveLength(1);
    const argv = calls[0]!;
    const ep = resolveSshEndpoint({ id: 'x', name: 'x', host: sshHost() });
    // Exactly the transport's ssh options (identity, known hosts, defaults), without a control master.
    expect(argv.slice(0, -3)).toEqual(['-v', ...buildSshArgs(ep, { home })]);
    expect(argv.join(' ')).not.toContain('ControlMaster');
    expect(argv.slice(-3, -1)).toEqual(['-T', 'testsite@127.0.0.1']);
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

  it('a key accepted on first use (accept-new) is "added"', async () => {
    const ssh = await fakeSsh({ out: WP_ROOT_OUT, err: ADDED_ERR });
    const ctx = testCtx();
    const res = await testSshConnection(sshHost(), opts(ssh), ctx);
    expect(res.hostKey).toEqual({ status: 'added', fingerprint: KEY_FP });
    expect(ctx.lines.join('\n')).toMatch(/Host key SHA256:\S+: new, saved/);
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

  it('a WP Engine host: the gateway endpoint, /sites/<install>, Navette identity first (-F)', async () => {
    const id = await readyIdentity();
    const ssh = await fakeSsh({ out: WP_ROOT_OUT.replaceAll('/sites/testsite', '/sites/acmeprod'), err: ADDED_ERR });
    const ctx = testCtx();
    const res = await testSshConnection(wpeHost(), opts(ssh, { identity: id }), ctx);
    expect(res.root.path).toBe('/sites/acmeprod');
    expect(res.hostKey.status).toBe('added');
    const argv = (await ssh.calls())[0]!;
    expect(argv.slice(0, 3)).toEqual(['-v', '-F', navetteSshConfigPath(home)]);
    expect(argv.slice(-3, -1)).toEqual(['-T', 'acmeprod@acmeprod.ssh.wpengine.net']);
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
