/*
 * Navette's own ssh identity (T15): identity mode, `-F <Navette config>` in ssh args and rsync's -e,
 * the generated config, preflight and status. Every test uses a temp home whose path contains a space;
 * the real ~/.navette and ~/.ssh are never touched (ssh -G only prints the resolved config).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSshArgs,
  DEFAULT_SSH_IDENTITY,
  detectRsync,
  ensureNavetteSshConfig,
  EnvironmentSchema,
  exec,
  navetteSshConfigPath,
  NavetteError,
  parseSshKeygenFingerprint,
  preflightSshIdentity,
  renderNavetteSshConfig,
  resolveSshEndpoint,
  resolveSshIdentity,
  rsyncRemoteShell,
  SshConnectionOptionsSchema,
  sshIdentityMode,
  sshIdentityStatus,
  SshTransport,
} from '../src/index.js';
import type { Environment, ExecResult, SshConnectionOptions, SshIdentitySettings } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';

const run = promisify(execFile);
const HAS_SSH = existsSync('/usr/bin/ssh');
const HAS_KEYGEN = existsSync('/usr/bin/ssh-keygen');

let home: string;
let servers: Server[] = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'nv home '));
});
afterEach(async () => {
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  servers = [];
  await rm(home, { recursive: true, force: true });
});

const wpe = (ssh?: SshConnectionOptions): Environment =>
  EnvironmentSchema.parse({ id: 'e1', name: 'production', host: { type: 'wpengine', install: 'acmeprod', ...(ssh ? { ssh } : {}) } });
const sshHost = (ssh?: SshConnectionOptions): Environment =>
  EnvironmentSchema.parse({ id: 'e2', name: 'live', host: { type: 'ssh', host: 'vps.example.com', user: 'deploy', root: '/srv/www', ...(ssh ? { ssh } : {}) } });

/** A listening unix socket (stands in for the 1Password agent). */
async function listenSocket(p: string): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(p, () => resolve());
  });
  servers.push(server);
}

/** Pub key + agent socket in the temp home (short socket path: unix sockets max ~104 chars). */
async function readyIdentity(): Promise<Required<SshIdentitySettings>> {
  const publicKeyPath = path.join(home, '.navette', 'ssh', 'wpengine.pub');
  await mkdir(path.dirname(publicKeyPath), { recursive: true });
  await writeFile(publicKeyPath, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake navette\n');
  const agentSocket = path.join(home, 'a.sock');
  await listenSocket(agentSocket);
  return { publicKeyPath, agentSocket };
}

/** Executable shell script in the temp home (its path has a space too). */
async function fakeBin(name: string, body: string): Promise<string> {
  const dir = path.join(home, 'fake bin');
  await mkdir(dir, { recursive: true });
  const p = path.join(dir, name);
  await writeFile(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

/** Pairs of `-o` options as a map. */
function options(args: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o') {
      const [k, ...v] = args[i + 1]!.split('=');
      out[k!] = v.join('=');
    }
  }
  return out;
}

async function expectCode(p: Promise<unknown>, code: string): Promise<NavetteError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(NavetteError);
  expect((err as NavetteError).code).toBe(code);
  return err as NavetteError;
}

// ---------------------------------------------------------------------------

describe('identity mode', () => {
  it('schema: ssh.identity is optional navette | system', () => {
    expect(SshConnectionOptionsSchema.parse({ identity: 'navette' })).toEqual({ identity: 'navette' });
    expect(SshConnectionOptionsSchema.parse({ identity: 'system' })).toEqual({ identity: 'system' });
    expect(SshConnectionOptionsSchema.parse({})).toEqual({});
    expect(SshConnectionOptionsSchema.safeParse({ identity: 'user' }).success).toBe(false);
    expect(wpe({ identity: 'system' }).host).toMatchObject({ ssh: { identity: 'system' } });
  });

  it('defaults: navette for WP Engine, system for ssh hosts; env override; identityFile keeps today', () => {
    const mode = (e: Environment) => sshIdentityMode(resolveSshEndpoint(e));
    expect(mode(wpe())).toBe('navette');
    expect(mode(sshHost())).toBe('system');
    expect(mode(wpe({ identity: 'system' }))).toBe('system');
    expect(mode(sshHost({ identity: 'navette' }))).toBe('navette');
    expect(mode(wpe({ identityFile: '~/k', identity: 'navette' }))).toBe('system');
    expect(mode(sshHost({ identityFile: '~/k' }))).toBe('system');
  });
});

describe('ssh args and rsync -e by identity mode', () => {
  const legacy = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=20',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'LogLevel=ERROR',
    '-o', 'ControlMaster=auto',
    '-o', 'ControlPath=/cm/x',
    '-o', 'ControlPersist=300',
  ];

  it('navette mode: -F <home>/.navette/ssh/config first, same -o options, no identity on the command line', () => {
    const args = buildSshArgs(resolveSshEndpoint(wpe()), { home, controlPath: '/cm/x' });
    expect(args).toEqual(['-F', path.join(home, '.navette', 'ssh', 'config'), ...legacy]);
    expect(args).not.toContain('-i');
    expect(JSON.stringify(args)).not.toMatch(/\.ssh\/config|IdentityFile|IdentityAgent|IdentitiesOnly/);
    expect(buildSshArgs(resolveSshEndpoint(sshHost({ identity: 'navette' })), { home })[0]).toBe('-F');
    expect(buildSshArgs(resolveSshEndpoint(wpe()), { home, configFile: '/x/cfg' }).slice(0, 2)).toEqual(['-F', '/x/cfg']);
  });

  it('system mode: exactly the previous args (no -F)', () => {
    expect(buildSshArgs(resolveSshEndpoint(wpe({ identity: 'system' })), { home, controlPath: '/cm/x' })).toEqual(legacy);
    expect(buildSshArgs(resolveSshEndpoint(sshHost()), { home, controlPath: '/cm/x' })).toEqual(legacy);
  });

  it('environments with an explicit identityFile (test hosts) are unchanged whatever the mode', () => {
    const ssh = { identityFile: '~/keys/test key', options: { IdentityAgent: 'none', UserKnownHostsFile: '/dev/null' } };
    const before = buildSshArgs(resolveSshEndpoint(wpe(ssh)), { home, controlPath: '/cm/x' });
    const forced = buildSshArgs(resolveSshEndpoint(wpe({ ...ssh, identity: 'navette' })), { home, controlPath: '/cm/x' });
    expect(forced).toEqual(before);
    expect(before).not.toContain('-F');
    expect(before.slice(-2)).toEqual(['-i', path.join(home, 'keys', 'test key')]);
    expect(options(before)).toMatchObject({ IdentitiesOnly: 'yes', IdentityAgent: 'none', UserKnownHostsFile: '/dev/null' });
  });

  it('SshTransport: -F in ssh args and in the rsync -e string, quoted for a home with spaces', () => {
    const t = new SshTransport(wpe(), { home });
    const cfg = navetteSshConfigPath(home);
    expect(cfg).toContain(' ');
    expect(t.identityMode).toBe('navette');
    expect(t.sshArgs().slice(0, 2)).toEqual(['-F', cfg]);
    const shell = rsyncRemoteShell('/usr/bin/ssh', t.sshArgs());
    expect(shell.startsWith(`/usr/bin/ssh -F '${cfg}' -o BatchMode=yes `)).toBe(true);
    expect(shell).not.toMatch(/\.ssh\/config/);
    // ControlPath under the same home: double-quoted inside the -o value (ssh parses it like a config line).
    expect(shell).toContain(`-o 'ControlPath="${path.join(home, '.navette', 'cm')}/`);
    const sys = new SshTransport(sshHost(), { home });
    expect(sys.identityMode).toBe('system');
    expect(rsyncRemoteShell('/usr/bin/ssh', sys.sshArgs())).not.toContain('-F');
  });

  it('real rsync splits the -e string so the config path with spaces reaches ssh as one argument', async () => {
    let rsync;
    try {
      rsync = await detectRsync();
    } catch {
      return; // no rsync on this machine
    }
    const log = path.join(home, 'ssh argv.log');
    const fakeSsh = await fakeBin('ssh', `for a in "$@"; do printf '%s\\n' "$a"; done > '${log}'\nexit 255`);
    const t = new SshTransport(wpe(), { home });
    const dest = path.join(home, 'dest') + '/';
    await run(rsync.path, ['-e', rsyncRemoteShell(fakeSsh, t.sshArgs()), 'acmeprod@acmeprod.ssh.wpengine.net:/sites/acmeprod/', dest], {
      timeout: 20_000,
    }).catch(() => undefined);
    const argv = (await readFile(log, 'utf8')).split('\n');
    expect(argv.slice(0, 2)).toEqual(['-F', navetteSshConfigPath(home)]);
    expect(argv).toContain('BatchMode=yes');
  });
});

describe('Navette ssh config', () => {
  it('expands ~ and double-quotes every path argument', () => {
    const id = resolveSshIdentity({}, home);
    expect(id).toEqual({
      publicKeyPath: path.join(home, '.navette/ssh/wpengine.pub'),
      agentSocket: path.join(home, 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'),
      knownHostsPath: path.join(home, '.ssh/known_hosts'),
      configPath: path.join(home, '.navette/ssh/config'),
    });
    expect(renderNavetteSshConfig(id)).toBe(
      [
        '# Generated by Navette: do not edit (rewritten from Navette settings).',
        '# Navette runs ssh/rsync with -F <this file>, so ~/.ssh/config is not read for its connections.',
        'Host *',
        `  IdentityAgent "${home}/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"`,
        `  IdentityFile "${home}/.navette/ssh/wpengine.pub"`,
        '  IdentitiesOnly yes',
        `  UserKnownHostsFile "${home}/.ssh/known_hosts"`,
        '  BatchMode yes',
        '  ConnectTimeout 20',
        '  ServerAliveInterval 15',
        '  ServerAliveCountMax 4',
        '  StrictHostKeyChecking accept-new',
        '  LogLevel ERROR',
        '',
      ].join('\n'),
    );
  });

  it('settings: custom paths, empty values fall back to the defaults, unsafe paths are refused', () => {
    expect(DEFAULT_SSH_IDENTITY).toEqual({
      publicKeyPath: '~/.navette/ssh/wpengine.pub',
      agentSocket: '~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
    });
    expect(resolveSshIdentity({ publicKeyPath: '~/k/my key.pub', agentSocket: '/tmp/a b/agent.sock' }, home)).toMatchObject({
      publicKeyPath: path.join(home, 'k/my key.pub'),
      agentSocket: '/tmp/a b/agent.sock',
    });
    expect(resolveSshIdentity({ publicKeyPath: '', agentSocket: '' }, home)).toEqual(resolveSshIdentity({}, home));
    for (const bad of ['relative.pub', '/a"b.pub', '/a\\b.pub', '/a%d.pub', '/a/${HOME}.pub', '/a\nb.pub']) {
      expect(() => resolveSshIdentity({ publicKeyPath: bad }, home)).toThrow(/SSH public key path/);
    }
    expect(() => resolveSshIdentity({ agentSocket: 'agent.sock' }, home)).toThrow(/absolute/);
  });

  it('is written atomically with 0600 (dir 0700) and only rewritten when its content changes', async () => {
    const cfg = navetteSshConfigPath(home);
    expect(await ensureNavetteSshConfig({}, { home })).toEqual({ path: cfg, changed: true });
    expect((await stat(cfg)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(cfg))).mode & 0o777).toBe(0o700);
    expect(await readFile(cfg, 'utf8')).toBe(renderNavetteSshConfig(resolveSshIdentity({}, home)));

    const before = await stat(cfg);
    expect(await ensureNavetteSshConfig({}, { home })).toEqual({ path: cfg, changed: false });
    const after = await stat(cfg);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);

    // Loosened permissions are restored without rewriting.
    await chmod(cfg, 0o644);
    await chmod(path.dirname(cfg), 0o755);
    expect((await ensureNavetteSshConfig({}, { home })).changed).toBe(false);
    expect((await stat(cfg)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(cfg))).mode & 0o777).toBe(0o700);

    // New settings: rewritten.
    expect((await ensureNavetteSshConfig({ agentSocket: '/tmp/other agent.sock' }, { home })).changed).toBe(true);
    expect(await readFile(cfg, 'utf8')).toContain('IdentityAgent "/tmp/other agent.sock"');
    expect((await stat(cfg)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!HAS_SSH)('ssh -G with the generated config resolves the Navette identity (and nothing from ~/.ssh/config)', async () => {
    const settings = { agentSocket: '~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock' };
    await ensureNavetteSshConfig(settings, { home });
    const t = new SshTransport(wpe(), { home, identity: settings });
    // ssh -G only prints the resolved configuration: no connection, no key loaded.
    const res = await exec('/usr/bin/ssh', [...t.sshArgs(), '-G', 'acmeprod@example.ssh.wpengine.net'], { logCommand: false, timeoutMs: 15_000 });
    const resolved = new Map<string, string[]>();
    for (const line of res.stdout.split('\n')) {
      const i = line.indexOf(' ');
      if (i <= 0) continue;
      const k = line.slice(0, i);
      resolved.set(k, [...(resolved.get(k) ?? []), line.slice(i + 1)]);
    }
    expect(resolved.get('hostname')).toEqual(['example.ssh.wpengine.net']);
    expect(resolved.get('user')).toEqual(['acmeprod']);
    expect(resolved.get('identityagent')).toEqual([path.join(home, 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock')]);
    // Exactly one identity: the user's config (which may pin other keys) and ssh's default keys are not in play.
    expect(resolved.get('identityfile')).toEqual([path.join(home, '.navette/ssh/wpengine.pub')]);
    expect(resolved.get('identitiesonly')).toEqual(['yes']);
    expect(resolved.get('userknownhostsfile')).toEqual([path.join(home, '.ssh/known_hosts')]);
    expect(resolved.get('stricthostkeychecking')).toEqual(['accept-new']);
    expect(resolved.get('batchmode')).toEqual(['yes']);
    expect(resolved.get('controlmaster')).toEqual(['auto']);
    expect(resolved.get('controlpath')?.[0]).toMatch(new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.navette/cm/[0-9a-f]{10}$`));
  });
});

describe('preflight', () => {
  it('SSH_IDENTITY_MISSING with the op command when the .pub is missing', async () => {
    const err = await expectCode(preflightSshIdentity({}, { home }), 'SSH_IDENTITY_MISSING');
    const fix = 'mkdir -p ~/.navette/ssh && op item get "WP Engine - Navette" --fields "public key" > ~/.navette/ssh/wpengine.pub';
    expect(err.details).toEqual({ publicKeyPath: path.join(home, '.navette/ssh/wpengine.pub'), fix });
    expect(err.message).toContain('~/.navette/ssh/wpengine.pub');
    expect(err.message).toContain(fix);

    const custom = await expectCode(preflightSshIdentity({ publicKeyPath: '/tmp/nv keys/k.pub' }, { home }), 'SSH_IDENTITY_MISSING');
    expect(custom.details?.fix).toBe(`mkdir -p '/tmp/nv keys' && op item get "WP Engine - Navette" --fields "public key" > '/tmp/nv keys/k.pub'`);
  });

  it('SSH_AGENT_UNAVAILABLE when the agent socket is missing or not a socket', async () => {
    const { publicKeyPath, agentSocket } = await readyIdentity();
    const missing = await expectCode(preflightSshIdentity({ publicKeyPath }, { home }), 'SSH_AGENT_UNAVAILABLE');
    expect(missing.details?.agentSocket).toBe(path.join(home, 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'));
    expect(missing.message).toMatch(/1Password/);
    const file = path.join(home, 'not-a-socket');
    await writeFile(file, '');
    await expectCode(preflightSshIdentity({ publicKeyPath, agentSocket: file }, { home }), 'SSH_AGENT_UNAVAILABLE');
    await expect(preflightSshIdentity({ publicKeyPath, agentSocket }, { home })).resolves.toMatchObject({ publicKeyPath, agentSocket });
  });
});

describe('sshIdentityStatus', () => {
  const ok = (stdout: string): ExecResult => ({ command: 'ssh-keygen', exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });

  it('missing key: not found + fix, ssh-keygen not run', async () => {
    const fakeExec = vi.fn();
    const s = await sshIdentityStatus(undefined, { home, exec: fakeExec });
    expect(s).toEqual({
      publicKeyPath: path.join(home, '.navette/ssh/wpengine.pub'),
      publicKeyFound: false,
      agentSocket: path.join(home, 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'),
      agentSocketFound: false,
      fix: 'mkdir -p ~/.navette/ssh && op item get "WP Engine - Navette" --fields "public key" > ~/.navette/ssh/wpengine.pub',
    });
    expect(fakeExec).not.toHaveBeenCalled();
  });

  it('found: fingerprint + comment from ssh-keygen -lf on the .pub, agent socket found', async () => {
    const settings = await readyIdentity();
    const fakeExec = vi.fn(() => Promise.resolve(ok('256 SHA256:TestFingerprintNotARealKeyAbcdef0123456789xy WP Engine - Navette (ED25519)\n')));
    const s = await sshIdentityStatus(settings, { home, exec: fakeExec });
    expect(fakeExec).toHaveBeenCalledTimes(1);
    expect(fakeExec.mock.calls[0]).toEqual(['/usr/bin/ssh-keygen', ['-l', '-f', settings.publicKeyPath], expect.any(Object)]);
    expect(s).toEqual({
      publicKeyPath: settings.publicKeyPath,
      publicKeyFound: true,
      fingerprint: 'SHA256:TestFingerprintNotARealKeyAbcdef0123456789xy',
      comment: 'WP Engine - Navette',
      agentSocket: settings.agentSocket,
      agentSocketFound: true,
    });
  });

  it('fake ssh-keygen binary: argv and "no comment"', async () => {
    const settings = await readyIdentity();
    const log = path.join(home, 'keygen argv.log');
    const keygen = await fakeBin('ssh-keygen', `printf '%s\\n' "$@" > '${log}'\necho '256 SHA256:abc+/DEF no comment (ED25519)'`);
    const s = await sshIdentityStatus(settings, { home, sshKeygenPath: keygen });
    expect((await readFile(log, 'utf8')).split('\n').filter(Boolean)).toEqual(['-l', '-f', settings.publicKeyPath]);
    expect(s.fingerprint).toBe('SHA256:abc+/DEF');
    expect(s.comment).toBeUndefined();
  });

  it('ssh-keygen failure: no fingerprint, no throw', async () => {
    const settings = await readyIdentity();
    const keygen = await fakeBin('ssh-keygen', `echo 'not a key file' >&2\nexit 255`);
    const s = await sshIdentityStatus(settings, { home, sshKeygenPath: keygen });
    expect(s.publicKeyFound).toBe(true);
    expect(s.fingerprint).toBeUndefined();
    expect(s.fix).toBeUndefined();
  });

  it('never runs ssh-keygen on files under ~/.ssh (even through a symlink) or on non-.pub files', async () => {
    const fakeExec = vi.fn(() => Promise.resolve(ok('256 SHA256:x c (ED25519)')));
    await mkdir(path.join(home, '.ssh'));
    await writeFile(path.join(home, '.ssh', 'id.pub'), 'x');
    await writeFile(path.join(home, 'key'), 'x');
    await mkdir(path.join(home, '.navette', 'ssh'), { recursive: true });
    await symlink(path.join(home, '.ssh', 'id.pub'), path.join(home, '.navette', 'ssh', 'link.pub'));
    for (const publicKeyPath of ['~/.ssh/id.pub', '~/key', '~/.navette/ssh/link.pub']) {
      const s = await sshIdentityStatus({ publicKeyPath }, { home, exec: fakeExec });
      expect(s.publicKeyFound).toBe(true);
      expect(s.fingerprint).toBeUndefined();
    }
    expect(fakeExec).not.toHaveBeenCalled();
  });

  it.skipIf(!HAS_KEYGEN)('real ssh-keygen on a throwaway key', async () => {
    const key = path.join(home, '.navette', 'ssh', 'wpengine');
    await mkdir(path.dirname(key), { recursive: true });
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'navette test key', '-f', key]);
    await rm(key); // only the .pub is Navette's business
    const s = await sshIdentityStatus({}, { home });
    expect(s.publicKeyFound).toBe(true);
    expect(s.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(s.comment).toBe('navette test key');
  });

  it('parses ssh-keygen -l output', () => {
    expect(parseSshKeygenFingerprint('256 SHA256:abc me@host (ED25519)\n')).toEqual({ fingerprint: 'SHA256:abc', comment: 'me@host', type: 'ED25519' });
    expect(parseSshKeygenFingerprint('3072 SHA256:abc key (work) (RSA)')).toEqual({ fingerprint: 'SHA256:abc', comment: 'key (work)', type: 'RSA' });
    expect(parseSshKeygenFingerprint('256 SHA256:abc no comment (ED25519)')).toEqual({ fingerprint: 'SHA256:abc', type: 'ED25519' });
    expect(parseSshKeygenFingerprint('256 SHA256:abc (ED25519-SK)')).toEqual({ fingerprint: 'SHA256:abc', type: 'ED25519-SK' });
    expect(parseSshKeygenFingerprint('x is not a public key file.')).toBeUndefined();
  });
});

describe('SshTransport in navette mode', () => {
  async function fakeSsh(): Promise<{ bin: string; calls: () => Promise<string[][]> }> {
    const log = path.join(home, 'ssh calls.log');
    const bin = await fakeBin('ssh', `for a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'\nprintf -- '--END--\\n' >> '${log}'\necho navette-ok`);
    return {
      bin,
      calls: async () => {
        const text = await readFile(log, 'utf8').catch(() => '');
        return text
          .split('--END--\n')
          .filter(Boolean)
          .map((c) => c.split('\n').filter(Boolean));
      },
    };
  }

  it('preflight fails before ssh runs when the public key is missing', async () => {
    const ssh = await fakeSsh();
    const t = new SshTransport(wpe(), { home, sshPath: ssh.bin, controlDir: path.join(home, 'cm') });
    const err = await expectCode(t.connect(createTestContext()), 'SSH_IDENTITY_MISSING');
    expect(err.details?.fix).toMatch(/^mkdir -p ~\/\.navette\/ssh && op item get/);
    expect(await ssh.calls()).toEqual([]);
    expect(existsSync(navetteSshConfigPath(home))).toBe(false);
    await t.close();
  });

  it('writes the config, then runs ssh with -F; a fixed key is picked up on retry', async () => {
    const ssh = await fakeSsh();
    const agentSocket = path.join(home, 'a.sock');
    await listenSocket(agentSocket);
    const t = new SshTransport(wpe(), { home, sshPath: ssh.bin, controlDir: path.join(home, 'cm'), identity: { agentSocket } });
    const ctx = createTestContext();
    await expectCode(t.connect(ctx), 'SSH_IDENTITY_MISSING');

    const pub = path.join(home, '.navette', 'ssh', 'wpengine.pub');
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, 'ssh-ed25519 AAAA navette\n');
    await t.connect(ctx);
    const calls = await ssh.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 2)).toEqual(['-F', navetteSshConfigPath(home)]);
    expect(calls[0]!.slice(-4)).toEqual(['-T', '--', 'acmeprod@acmeprod.ssh.wpengine.net', 'echo navette-ok']);
    const cfg = await readFile(navetteSshConfigPath(home), 'utf8');
    expect(cfg).toContain(`IdentityAgent "${agentSocket}"`);
    expect(cfg).toContain(`IdentityFile "${pub}"`);
    expect(ctx.lines.some((l) => l.includes("SSH identity: Navette's key ~/.navette/ssh/wpengine.pub"))).toBe(true);
    await t.close();
  });

  it('system mode: no preflight, no config, no -F', async () => {
    const ssh = await fakeSsh();
    const t = new SshTransport(sshHost(), { home, sshPath: ssh.bin, controlDir: path.join(home, 'cm') });
    await t.connect(createTestContext());
    const calls = await ssh.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('-F');
    expect(existsSync(path.join(home, '.navette', 'ssh'))).toBe(false);
    await t.close();
  });

  it('the destination comes after `--` in every ssh command line (remote commands and -O exit)', async () => {
    const log = path.join(home, 'ssh dd calls.log');
    // Logs its argv; a master is "up" once a command ran (its ControlPath file exists), so close() stops it.
    const bin = await fakeBin(
      'ssh-dd',
      [
        `for a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'`,
        `printf -- '--END--\\n' >> '${log}'`,
        'prev=""',
        'for a in "$@"; do',
        '  if [ "$prev" = -o ]; then case "$a" in ControlPath=*) p="${a#ControlPath=}"; p="${p%\\"}"; p="${p#\\"}"; : > "$p" ;; esac; fi',
        '  prev="$a"',
        'done',
        'echo navette-ok',
      ].join('\n'),
    );
    const t = new SshTransport(sshHost(), { home, sshPath: bin, controlDir: path.join(home, 'cm') });
    await t.connect(createTestContext());
    await t.close();
    const calls = (await readFile(log, 'utf8'))
      .split('--END--\n')
      .filter(Boolean)
      .map((c) => c.split('\n').filter(Boolean));
    expect(calls).toHaveLength(2);
    expect(calls[0]!.slice(-4)).toEqual(['-T', '--', 'deploy@vps.example.com', 'echo navette-ok']);
    expect(calls[1]!.slice(-4)).toEqual(['-O', 'exit', '--', 'deploy@vps.example.com']);
  });
});
