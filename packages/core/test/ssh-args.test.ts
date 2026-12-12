import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  assertSafeRemotePath,
  buildSshArgs,
  createTransport,
  detectRsync,
  endpointLabel,
  EnvironmentEditSchema,
  EnvironmentSchema,
  firstKnownHostsFile,
  hostEditIssues,
  parseDbSizeJson,
  parseProbeOutput,
  remoteWpCommand,
  resolveSshEndpoint,
  rsyncRemoteShell,
  shQuote,
  sshOptionArg,
  SshTransport,
} from '../src/index.js';
import type { Environment, SshEndpoint } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';

const run = promisify(execFile);
const env = (host: Environment['host'], name = 'staging'): Environment => EnvironmentSchema.parse({ id: 'e1', name, host });

/** Pairs of `-o` options as a map (case preserved). */
function options(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o') {
      const [k, ...v] = args[i + 1]!.split('=');
      out[k!] = v.join('=');
    }
  }
  return out;
}

describe('resolveSshEndpoint', () => {
  it('WP Engine default gateway', () => {
    const ep = resolveSshEndpoint(env({ type: 'wpengine', install: 'acmestg' }));
    expect(ep).toMatchObject({ hostType: 'wpengine', host: 'acmestg.ssh.wpengine.net', user: 'acmestg', root: '/sites/acmestg', wpCliPath: 'wp' });
    expect(ep.port).toBeUndefined();
    expect(endpointLabel(ep)).toBe('acmestg@acmestg.ssh.wpengine.net:/sites/acmestg');
  });

  it('WP Engine gateway override (tests) keeps the /sites/<install> root', () => {
    const ep = resolveSshEndpoint(
      env({ type: 'wpengine', install: 'testsite', gateway: { host: '127.0.0.1', port: 2222, user: 'testsite' } }),
    );
    expect(ep).toMatchObject({ host: '127.0.0.1', port: 2222, user: 'testsite', root: '/sites/testsite' });
    expect(endpointLabel(ep)).toBe('testsite@127.0.0.1:2222:/sites/testsite');
  });

  it('generic ssh host', () => {
    const ep = resolveSshEndpoint(env({ type: 'ssh', host: 'vps.example.com', user: 'deploy', root: '/srv/www/acme/', wpCliPath: '/usr/local/bin/wp' }));
    expect(ep).toMatchObject({ hostType: 'ssh', host: 'vps.example.com', user: 'deploy', root: '/srv/www/acme', wpCliPath: '/usr/local/bin/wp' });
  });

  it('refuses missing installs, sftp hosts and unsafe roots', () => {
    expect(() => resolveSshEndpoint(env({ type: 'wpengine' }))).toThrow(/install/);
    expect(() =>
      resolveSshEndpoint(env({ type: 'sftp', host: 'h', user: 'u', root: '/x', secretRef: 's', publicUrl: 'https://x.test' })),
    ).toThrow(/not an ssh host/);
    expect(createTransport(env({ type: 'sftp', host: 'h', user: 'u', root: '/x', secretRef: 's', publicUrl: 'https://x.test' }))).toMatchObject({
      kind: 'sftp',
      label: 'sftp://u@h/x',
    });
    expect(() => resolveSshEndpoint(env({ type: 'ssh', host: 'h', user: 'u', root: '/srv/my site' }))).toThrow(/Unsupported remote root/);
    expect(() => assertSafeRemotePath('/srv/$(id)')).toThrow();
    expect(() => assertSafeRemotePath('/srv/../etc')).toThrow();
    expect(assertSafeRemotePath('/home/u/.navette-tmp/')).toBe('/home/u/.navette-tmp');
  });

  it('rejects ssh option names that are not plain words', () => {
    expect(() => env({ type: 'ssh', host: 'h', user: 'u', root: '/x', ssh: { options: { 'Bad Name': 'x' } } })).toThrow();
    expect(() => env({ type: 'ssh', host: 'h', user: 'u', root: '/x', ssh: { options: { ProxyCommand: 'a\nb' } } })).toThrow();
  });

  it('a user or host that starts with "-" (ssh would read it as an option): refused as edited, never when the registry is read (T176)', () => {
    const bad: Array<[Environment['host'], string]> = [
      [{ type: 'ssh', host: '-oProxyCommand=x', user: 'u', root: '/x' }, 'host.host'],
      [{ type: 'ssh', host: 'h', user: '-F/x', root: '/x' }, 'host.user'],
      [{ type: 'wpengine', install: 'acmeprod', gateway: { host: '-F/x' } }, 'host.gateway.host'],
      [{ type: 'wpengine', install: 'acmeprod', gateway: { host: 'h', user: '-oProxyCommand=x' } }, 'host.gateway.user'],
    ];
    for (const [host, where] of bad) {
      // The stored shape takes it (an environment saved by an earlier build keeps the registry readable)...
      expect(EnvironmentSchema.safeParse({ id: 'e1', name: 'staging', host }).success, JSON.stringify(host)).toBe(true);
      // ...the edit shape (desktop, CLI, registry writes) refuses it, on that field.
      const res = EnvironmentEditSchema.safeParse({ id: 'e1', name: 'staging', host });
      expect(res.success, JSON.stringify(host)).toBe(false);
      expect(res.error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([[where, 'must not start with "-" (ssh would read it as an option)']]);
      expect(hostEditIssues(host).map((i) => `host.${i.path.join('.')}`)).toEqual([where]);
    }
    const good = { id: 'e1', name: 'staging', host: { type: 'ssh', host: 'h-1.example.test', user: 'deploy-x', root: '/x' } };
    expect(EnvironmentEditSchema.safeParse(good).success).toBe(true);
    expect(hostEditIssues({ type: 'sftp', host: '-x', user: '-y', root: '/x', secretRef: 's', publicUrl: 'https://x.test' })).toEqual([]);
  });

  it('resolveSshEndpoint refuses them too (unvalidated host objects, unsaved form values), and whitespace or control characters', () => {
    const raw = (host: Record<string, unknown>): Environment => ({ id: 'e1', name: 'staging', host }) as unknown as Environment;
    for (const host of [
      { type: 'ssh', host: '-oProxyCommand=x', user: 'u', root: '/x' },
      { type: 'ssh', host: 'h', user: '-F/x', root: '/x' },
      { type: 'ssh', host: 'h x', user: 'u', root: '/x' },
      { type: 'ssh', host: 'h', user: 'u\tx', root: '/x' },
      { type: 'wpengine', install: 'acmeprod', gateway: { host: '-F/x' } },
      { type: 'wpengine', install: 'acmeprod', gateway: { host: 'h', user: '-l' } },
    ]) {
      expect(() => resolveSshEndpoint(raw(host)), JSON.stringify(host)).toThrow(expect.objectContaining({ code: 'SSH_UNSAFE_REMOTE_ARG' }) as Error);
    }
  });
});

describe('buildSshArgs', () => {
  it('system identity mode: user ssh config/agent untouched, batch mode, multiplexing', () => {
    const ep = resolveSshEndpoint(env({ type: 'wpengine', install: 'acmeprod', ssh: { identity: 'system' } }));
    const args = buildSshArgs(ep, { controlPath: '/Users/me/.navette/cm/abc123' });
    expect(args).not.toContain('-F');
    expect(options(args)).toEqual({
      BatchMode: 'yes',
      ConnectTimeout: '20',
      ServerAliveInterval: '15',
      ServerAliveCountMax: '4',
      StrictHostKeyChecking: 'accept-new',
      LogLevel: 'ERROR',
      ControlMaster: 'auto',
      ControlPath: '/Users/me/.navette/cm/abc123',
      ControlPersist: '300',
    });
    expect(args).not.toContain('-i');
    expect(args).not.toContain('-p');
    expect(JSON.stringify(args)).not.toMatch(/IdentityFile|IdentityAgent|IdentitiesOnly/);
  });

  it('test hosts: identity file (~ expanded), endpoint options override defaults case-insensitively, port', () => {
    const ep = resolveSshEndpoint(
      env({
        type: 'ssh',
        host: '127.0.0.1',
        port: 2222,
        user: 'testsite',
        root: '/sites/testsite',
        ssh: {
          identityFile: '~/keys/id ed25519',
          options: { IdentityAgent: 'none', stricthostkeychecking: 'no', UserKnownHostsFile: '/dev/null' },
        },
      }),
    );
    const args = buildSshArgs(ep, { home: '/Users/me', controlPersist: 60, controlPath: '/tmp/cm/x' });
    const o = options(args);
    expect(o.stricthostkeychecking).toBe('no');
    expect(o.StrictHostKeyChecking).toBeUndefined();
    expect(o).toMatchObject({ IdentityAgent: 'none', IdentitiesOnly: 'yes', UserKnownHostsFile: '/dev/null', ControlPersist: '60' });
    expect(args.slice(-4)).toEqual(['-i', '/Users/me/keys/id ed25519', '-p', '2222']);
  });

  it('a path option value with spaces is passed as one path (double-quoted, as ControlPath); command options and quoted values as they are', () => {
    const ep = resolveSshEndpoint(
      env({
        type: 'ssh',
        host: 'h',
        user: 'u',
        root: '/x',
        ssh: {
          options: {
            UserKnownHostsFile: '/a b/kh',
            identityagent: '/s p/agent.sock',
            GlobalKnownHostsFile: '"/g 1/kh" /g2/kh',
            ProxyCommand: 'nc -X 5 %h %p',
            CertificateFile: '/c/cert.pub',
          },
        },
      }),
    );
    const o = options(buildSshArgs(ep, { controlPath: '/c m/x' }));
    expect(o).toMatchObject({
      UserKnownHostsFile: '"/a b/kh"',
      identityagent: '"/s p/agent.sock"',
      GlobalKnownHostsFile: '"/g 1/kh" /g2/kh',
      ProxyCommand: 'nc -X 5 %h %p',
      CertificateFile: '/c/cert.pub',
      ControlPath: '"/c m/x"',
    });
  });

  it('known_hosts lists, and values that quote or escape their own spaces, are passed as they are (T176)', () => {
    // UserKnownHostsFile / GlobalKnownHostsFile: every word starts like a path, so it is ssh's list of files.
    for (const list of ['~/.navette/kh ~/.ssh/known_hosts', '/etc/ssh/kh1 /etc/ssh/kh2', '%d/.ssh/kh ${HOME}/kh2 ./kh3', '/a/kh\t~/kh2']) {
      expect(sshOptionArg('UserKnownHostsFile', list)).toBe(`UserKnownHostsFile=${list}`);
      expect(sshOptionArg('globalknownhostsfile', list)).toBe(`globalknownhostsfile=${list}`);
    }
    // A word that cannot start a path: one path with spaces, double-quoted (also for the other path options).
    expect(sshOptionArg('UserKnownHostsFile', '/a b/kh')).toBe('UserKnownHostsFile="/a b/kh"');
    expect(sshOptionArg('UserKnownHostsFile', '~/Library/Application Support/x/kh')).toBe('UserKnownHostsFile="~/Library/Application Support/x/kh"');
    expect(sshOptionArg('IdentityFile', '/k/id one ~/x')).toBe('IdentityFile="/k/id one ~/x"');
    // Already quoted or escaped: as they are (ssh unquotes them itself).
    for (const v of [
      '"~/Library/Group Containers/x/agent.sock"',
      '~/Library/Group\\ Containers/x/agent.sock',
      "'/s p/agent.sock'",
      '"/a b/kh" /c/kh',
      '/a\\ b/kh /c/kh',
    ]) {
      expect(sshOptionArg('IdentityAgent', v)).toBe(`IdentityAgent=${v}`);
      expect(sshOptionArg('UserKnownHostsFile', v)).toBe(`UserKnownHostsFile=${v}`);
    }
    // Not a path option, or no whitespace: untouched.
    expect(sshOptionArg('ProxyCommand', 'nc -X 5 %h %p')).toBe('ProxyCommand=nc -X 5 %h %p');
    expect(sshOptionArg('IdentityAgent', 'none')).toBe('IdentityAgent=none');
  });

  it('firstKnownHostsFile: the first file as ssh reads the value sshOptionArg passes', () => {
    const home = '/Users/someone';
    expect(firstKnownHostsFile('~/.navette/kh ~/.ssh/known_hosts', home)).toBe('/Users/someone/.navette/kh');
    expect(firstKnownHostsFile('/etc/kh1 /etc/kh2', home)).toBe('/etc/kh1');
    expect(firstKnownHostsFile('/a b/kh', home)).toBe('/a b/kh');
    expect(firstKnownHostsFile('/a  b/known hosts', home)).toBe('/a  b/known hosts');
    expect(firstKnownHostsFile('"/a b/kh" /c/kh', home)).toBe('/a b/kh');
    expect(firstKnownHostsFile('/a\\ b/kh /c/kh', home)).toBe('/a b/kh');
    expect(firstKnownHostsFile("'/a b/kh' /c/kh", home)).toBe('/a b/kh');
    expect(firstKnownHostsFile('~/kh', home)).toBe('/Users/someone/kh');
    expect(firstKnownHostsFile('none', home)).toBeUndefined();
    expect(firstKnownHostsFile('  ', home)).toBeUndefined();
  });

  it.skipIf(!existsSync('/usr/bin/ssh'))('with the real ssh (ssh -G, a scratch config only): a known_hosts list stays a list of files (T176)', async () => {
    // No spaces in this dir: its files can be a list. The second file holds a WRONG key for the host.
    const dir = await mkdtemp(path.join(tmpdir(), 'nv-ssh-G-kh-'));
    try {
      const cfg = path.join(dir, 'config');
      await writeFile(cfg, 'Host *\n');
      const kh1 = path.join(dir, 'kh1');
      const kh2 = path.join(dir, 'kh2');
      await writeFile(kh1, '');
      await writeFile(kh2, '[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n');
      const G = async (options: Record<string, string>): Promise<string> => {
        const ep = resolveSshEndpoint(env({ type: 'ssh', host: '127.0.0.1', port: 2222, user: 'u', root: '/x', ssh: { options } }));
        return (await run('/usr/bin/ssh', ['-G', '-F', cfg, ...buildSshArgs(ep), '--', 'u@127.0.0.1'])).stdout;
      };
      // Two files, both read by ssh: ssh -G prints them joined by one space.
      const G1 = await G({ UserKnownHostsFile: `${kh1} ${kh2}`, GlobalKnownHostsFile: `${kh2} ${kh1}` });
      expect(G1.split('\n')).toContain(`userknownhostsfile ${kh1} ${kh2}`);
      expect(G1.split('\n')).toContain(`globalknownhostsfile ${kh2} ${kh1}`);
      // `~` is expanded in each file of a list, so this tells a list from one quoted path.
      const home = homedir();
      expect(await G({ UserKnownHostsFile: '~/nv-kh-a ~/nv-kh-b' })).toMatch(new RegExp(`^userknownhostsfile ${home}/nv-kh-a ${home}/nv-kh-b$`, 'm'));
      // Already quoted or escaped values reach ssh as the user wrote them.
      const G2 = await G({ IdentityAgent: '~/Library/Group\\ Containers/x/agent.sock', UserKnownHostsFile: `"${kh1}" ~/nv-kh-b` });
      expect(G2).toMatch(new RegExp(`^identityagent ${home}/Library/Group Containers/x/agent\\.sock$`, 'm'));
      expect(G2).toMatch(new RegExp(`^userknownhostsfile ${kh1} ${home}/nv-kh-b$`, 'm'));
      const G3 = await G({ IdentityAgent: '"~/Library/Group Containers/x/agent.sock"' });
      expect(G3).toMatch(new RegExp(`^identityagent ${home}/Library/Group Containers/x/agent\\.sock$`, 'm'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync('/usr/bin/ssh'))('with the real ssh (ssh -G, a scratch config only): each path option reads as one path', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nv ssh G '));
    try {
      const cfg = path.join(dir, 'config');
      await writeFile(cfg, 'Host *\n');
      // Two spaces: ssh would print the three files of an unquoted value joined by single spaces.
      const ep = resolveSshEndpoint(
        env({
          type: 'ssh',
          host: '127.0.0.1',
          user: 'u',
          root: '/x',
          ssh: { options: { UserKnownHostsFile: '/a  b/known hosts', IdentityAgent: '/s p/agent.sock', ProxyCommand: 'nc -X 5 %h %p' } },
        }),
      );
      const controlPath = path.join(dir, 'c m');
      const { stdout } = await run('/usr/bin/ssh', ['-G', '-F', cfg, ...buildSshArgs(ep, { controlPath }), '--', 'u@127.0.0.1']);
      expect(stdout).toMatch(/^userknownhostsfile \/a {2}b\/known hosts$/m);
      expect(stdout).toMatch(/^identityagent \/s p\/agent\.sock$/m);
      expect(stdout).toMatch(/^proxycommand nc -X 5 %h %p$/m);
      expect(stdout.split('\n')).toContain(`controlpath ${controlPath}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ssh option values, last edge cases: on the ssh argv and on the rsync -e string (T180)', () => {
  const home = '/Users/someone';
  /** Not parsed: a stored environment loads with any option value. */
  const sshEnv = (options: Record<string, string>): Environment => ({ id: 'e1', name: 'staging', host: { type: 'ssh', host: 'h', user: 'u', root: '/x', ssh: { options } } });
  /** An endpoint as resolveSshEndpoint builds it, without its checks: a value that reached emission anyway. */
  const rawEp = (options: Record<string, string>): SshEndpoint => ({ hostType: 'ssh', host: 'h', user: 'u', root: '/x', wpCliPath: 'wp', ssh: { options } });
  /** rsync's `-e` string as SshTransport builds it for file pulls and pushes. */
  const transportShell = (options: Record<string, string>): string =>
    (new SshTransport(sshEnv(options), { home }) as unknown as { remoteShell(): string }).remoteShell();
  const KH_OPTIONS = ['UserKnownHostsFile', 'globalknownhostsfile'];

  it('an unquoted known_hosts list whose later word starts like a path but not every word does is ambiguous: refused at edit, new site and connect, never one quoted path', () => {
    const cases: Array<[value: string, suggestion: string]> = [
      ['~/Library/Application Support/x/kh ~/.ssh/known_hosts', '"~/Library/Application Support/x/kh" ~/.ssh/known_hosts'],
      ['/srv/my keys/kh /etc/ssh/kh2', '"/srv/my keys/kh" /etc/ssh/kh2'],
      ['/a  b/kh c %d/kh2\t${HOME}/kh3', '"/a  b/kh c" %d/kh2 ${HOME}/kh3'],
      ['known hosts ./kh2', '"known hosts" ./kh2'],
    ];
    for (const [value, suggestion] of cases) {
      for (const opt of KH_OPTIONS) {
        const host = { type: 'ssh' as const, host: 'h', user: 'u', root: '/x', ssh: { options: { [opt]: value } } };
        // The stored schema takes it: sites.json always loads.
        expect(EnvironmentSchema.safeParse({ id: 'e1', name: 'staging', host }).success, value).toBe(true);
        // Edits, new environments and new sites refuse it, on that option, asking to quote the member with spaces.
        const res = EnvironmentEditSchema.safeParse({ id: 'e1', name: 'staging', host });
        expect(res.success, value).toBe(false);
        expect(res.error?.issues.map((i) => i.path.join('.'))).toEqual([`host.ssh.options.${opt}`]);
        expect(res.error?.issues[0]?.message).toContain(`quote or escape the file whose path has spaces, for example: ${suggestion}`);
        expect(hostEditIssues({ type: 'wpengine', install: 'acmeprod', ssh: { options: { [opt]: value } } }).map((i) => i.path.join('.'))).toEqual([`ssh.options.${opt}`]);
        // Connect and use refuse it too: the connection test and push/pull (ssh argv and rsync -e) resolve the endpoint first.
        expect(() => resolveSshEndpoint(sshEnv({ [opt]: value })), value).toThrow(expect.objectContaining({ code: 'SSH_UNSAFE_REMOTE_ARG' }) as Error);
        expect(() => transportShell({ [opt]: value }), value).toThrow(expect.objectContaining({ code: 'SSH_UNSAFE_REMOTE_ARG' }) as Error);
        // Fail-safe: should it reach emission at all, verbatim (ssh still reads the later files), never one quoted path.
        expect(sshOptionArg(opt, value)).toBe(`${opt}=${value}`);
        expect(options(buildSshArgs(rawEp({ [opt]: value })))[opt]).toBe(value);
        expect(rsyncRemoteShell('/usr/bin/ssh', buildSshArgs(rawEp({ [opt]: value })))).toContain(` '${opt}=${value}'`);
      }
      expect(firstKnownHostsFile(value, home)).toBeUndefined();
    }
    // Not ambiguous: one path (no later word starts like a path), a list (every word does), quoted or escaped members.
    for (const value of ['/a b/kh', '~/Library/Application Support/x/kh', '~/.navette/kh ~/.ssh/known_hosts', '"/a b/kh" ~/kh2', '/a\\ b/kh ~/kh2', 'none']) {
      for (const opt of KH_OPTIONS) {
        expect(hostEditIssues({ type: 'ssh', host: 'h', user: 'u', root: '/x', ssh: { options: { [opt]: value } } }), value).toEqual([]);
        expect(() => transportShell({ [opt]: value }), value).not.toThrow();
      }
    }
    // Other path options take one path only: double-quoted as before, never refused.
    expect(hostEditIssues({ type: 'ssh', host: 'h', user: 'u', root: '/x', ssh: { options: { IdentityFile: '/k/id one ~/x' } } })).toEqual([]);
  });

  it('a known_hosts list containing none passes verbatim (ssh refuses it loudly instead of Navette inventing a file name)', () => {
    for (const value of ['none ~/.ssh/known_hosts', '~/.ssh/known_hosts none', 'None /srv/keys', 'none /a b/kh']) {
      for (const opt of KH_OPTIONS) {
        expect(sshOptionArg(opt, value)).toBe(`${opt}=${value}`);
        expect(options(buildSshArgs(resolveSshEndpoint(sshEnv({ [opt]: value }))))[opt]).toBe(value);
        expect(transportShell({ [opt]: value })).toContain(` '${opt}=${value}'`);
      }
      expect(firstKnownHostsFile(value, home), value).toBeUndefined();
    }
  });

  it('firstKnownHostsFile: %d, ${HOME} and %% expanded as ssh does; undefined for other tokens or variables, ~user and relative paths', () => {
    expect(firstKnownHostsFile('%d/.navette/kh', home)).toBe('/Users/someone/.navette/kh');
    expect(firstKnownHostsFile('${HOME}/kh ~/kh2', home)).toBe('/Users/someone/kh');
    expect(firstKnownHostsFile('/srv/100%%/kh', home)).toBe('/srv/100%/kh');
    expect(firstKnownHostsFile('"%d/a b/kh" /c/kh', home)).toBe('/Users/someone/a b/kh');
    for (const value of ['%h/kh', '%u/kh', '/srv/%C/kh', '/srv/kh%', '${XDG_DATA_HOME}/kh', '${HOME/kh', '~root/kh', '~root', 'kh', './kh', 'rel/kh', '$HOME/kh', '%%d/kh']) {
      expect(firstKnownHostsFile(value, home), value).toBeUndefined();
    }
    // On the argv and the rsync -e string these values have no space: they pass as they are.
    for (const value of ['%d/.navette/kh', '${HOME}/kh', '%h/kh']) {
      expect(options(buildSshArgs(resolveSshEndpoint(sshEnv({ UserKnownHostsFile: value })))).UserKnownHostsFile).toBe(value);
      expect(transportShell({ UserKnownHostsFile: value })).toMatch(new RegExp(` '?UserKnownHostsFile=${value.replace(/[$%{}.]/g, '\\$&')}'?(?: |$)`));
    }
  });

  it('a path with an apostrophe in a name is double-quoted for ssh, and refused for rsync -e (SSH_UNQUOTABLE_ARG); an apostrophe that opens a quote is the user own quoting', () => {
    const literal: Array<[opt: string, value: string, passed: string]> = [
      ['IdentityAgent', "/a b/Alex's Keys/agent.sock", `"/a b/Alex's Keys/agent.sock"`],
      ['IdentityAgent', "/a/Alex's/agent.sock", `"/a/Alex's/agent.sock"`],
      ['IdentityFile', "/a/Alex's/x/Bob's/id", `"/a/Alex's/x/Bob's/id"`],
      ['IdentityFile', "/srv/Kids' Stuff/id", `"/srv/Kids' Stuff/id"`],
      ['UserKnownHostsFile', "/a/Alex's/kh", `"/a/Alex's/kh"`],
      ['UserKnownHostsFile', "/a/Alex's/kh ~/kh2", `"/a/Alex's/kh" ~/kh2`],
      ['GlobalKnownHostsFile', "/a b/Alex's kh", `"/a b/Alex's kh"`],
    ];
    for (const [opt, value, passed] of literal) {
      expect(sshOptionArg(opt, value)).toBe(`${opt}=${passed}`);
      expect(options(buildSshArgs(resolveSshEndpoint(sshEnv({ [opt]: value }))))[opt]).toBe(passed);
      expect(() => transportShell({ [opt]: value }), value).toThrow(expect.objectContaining({ code: 'SSH_UNQUOTABLE_ARG' }) as Error);
    }
    expect(firstKnownHostsFile("/a/Alex's/kh ~/kh2", home)).toBe("/a/Alex's/kh");
    expect(firstKnownHostsFile("/a b/Alex's kh", home)).toBe("/a b/Alex's kh");
    // An apostrophe at the start of a word or of a path segment opens a quote: as the user wrote it.
    for (const value of ["'/s p/agent.sock'", "~/Library/'Group Containers'/x/agent.sock", "'/a b/kh' /c/kh"]) {
      expect(sshOptionArg('IdentityAgent', value)).toBe(`IdentityAgent=${value}`);
      expect(sshOptionArg('UserKnownHostsFile', value)).toBe(`UserKnownHostsFile=${value}`);
      expect(() => transportShell({ IdentityAgent: value })).toThrow(expect.objectContaining({ code: 'SSH_UNQUOTABLE_ARG' }) as Error);
    }
  });

  it.skipIf(!existsSync('/usr/bin/ssh'))('with the real ssh -G (a scratch config only), on the argv and through the real rsync -e', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nv-ssh-G-t180-'));
    try {
      const cfg = path.join(dir, 'config');
      await writeFile(cfg, 'Host *\n');
      const viaArgv = async (opts: Record<string, string>): Promise<string> =>
        run('/usr/bin/ssh', ['-G', '-F', cfg, ...buildSshArgs(rawEp(opts)), '--', 'u@127.0.0.1']).then(
          (r) => r.stdout,
          (e: { stderr?: string }) => `failed: ${e.stderr ?? ''}`,
        );
      let rsync: { path: string } | undefined;
      try {
        rsync = await detectRsync();
      } catch {
        rsync = undefined; // no rsync on this machine: the argv half still runs
      }
      // rsync runs `-e`'s words as split by itself: a wrapper prints what ssh -G makes of them (nothing is reached).
      const dump = path.join(dir, 'dump');
      const wrapper = path.join(dir, 'ssh-G');
      await writeFile(wrapper, `#!/bin/sh\n/usr/bin/ssh -G -F '${cfg}' "$@" > '${dump}' 2>&1 || echo "failed: $(cat '${dump}')" > '${dump}'\nexit 255\n`, { mode: 0o755 });
      const viaRsync = async (opts: Record<string, string>): Promise<string | undefined> => {
        if (!rsync) return undefined;
        await rm(dump, { force: true });
        await run(rsync.path, ['-e', rsyncRemoteShell(wrapper, buildSshArgs(rawEp(opts))), 'u@127.0.0.1:/x/', path.join(dir, 'dest') + '/'], { timeout: 20_000 }).catch(() => undefined);
        return readFile(dump, 'utf8');
      };
      const both = async (opts: Record<string, string>): Promise<string[]> => [await viaArgv(opts), ...(rsync ? [(await viaRsync(opts))!] : [])];
      const home = homedir();

      // (1) The ambiguous list, if it ever got through: ssh still reads the later file (its `~` expanded on its own).
      for (const out of await both({ UserKnownHostsFile: '~/Library/Application Support/nv-x/kh ~/nv-kh-b' })) {
        expect(out).toMatch(new RegExp(`^userknownhostsfile ${home}/Library/Application Support/nv-x/kh ${home}/nv-kh-b$`, 'm'));
      }
      // (2) `none` in a list: ssh refuses the value loudly.
      for (const out of await both({ UserKnownHostsFile: 'none ~/nv-kh-b' })) expect(out).toMatch(/^failed: .*"none" argument must appear alone/m);
      // (3) The first file ssh reads is the one firstKnownHostsFile names.
      for (const value of ['%d/nv-kh-a ~/nv-kh-b', '${HOME}/nv-kh-a', '/tmp/nv-100%%/kh', "/tmp/nv-Alex's/kh ~/nv-kh-b"]) {
        const outs = value.includes("'") ? [await viaArgv({ UserKnownHostsFile: value })] : await both({ UserKnownHostsFile: value });
        for (const out of outs) {
          const first = /^userknownhostsfile (\S+)/m.exec(out)?.[1];
          expect(first, `${value}: ${out}`).toBe(firstKnownHostsFile(value, home));
        }
      }
      // (4) An apostrophe in a name: one path for ssh.
      expect(await viaArgv({ IdentityAgent: "/a b/Alex's Keys/agent.sock" })).toMatch(/^identityagent \/a b\/Alex's Keys\/agent\.sock$/m);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('quoting', () => {
  it('shQuote is POSIX-safe', () => {
    expect(shQuote('/sites/acme')).toBe('/sites/acme');
    expect(shQuote('')).toBe("''");
    expect(shQuote('a b')).toBe("'a b'");
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(shQuote('$(rm -rf /)')).toBe("'$(rm -rf /)'");
  });

  it('remoteWpCommand cds into the root and only takes plain words (no quoting: WP Engine gateway, see ssh-gateway.test.ts)', () => {
    const ep = resolveSshEndpoint(env({ type: 'ssh', host: 'h', user: 'u', root: '/srv/acme', wpCliPath: '/opt/wp-cli/wp' }));
    expect(remoteWpCommand(ep, ['option', 'get', 'home'])).toBe('cd /srv/acme && /opt/wp-cli/wp option get home');
    expect(() => remoteWpCommand(ep, ['eval', 'echo "x";'])).toThrow(/Unsupported remote command argument/);
    expect(() => resolveSshEndpoint(env({ type: 'ssh', host: 'h', user: 'u', root: '/srv/acme', wpCliPath: '/opt/wp cli/wp' }))).toThrow(
      /Unsupported WP-CLI path/,
    );
  });

  it('rsync -e command quotes paths with spaces and refuses single quotes', () => {
    expect(rsyncRemoteShell('/usr/bin/ssh', ['-o', 'ControlPath=/Users/me/.navette/cm/ab', '-i', '/Users/me/Local Sites/key', '-p', '2222'])).toBe(
      "/usr/bin/ssh -o ControlPath=/Users/me/.navette/cm/ab -i '/Users/me/Local Sites/key' -p 2222",
    );
    expect(() => rsyncRemoteShell('ssh', ['-i', "/it's/key"])).toThrow(/single quote/);
  });

  it('SshTransport uses a short unique control socket per instance', () => {
    const e = env({ type: 'wpengine', install: 'acmeprod' });
    const a = new SshTransport(e, { home: '/Users/someone' });
    const b = new SshTransport(e, { home: '/Users/someone' });
    const pa = options(a.sshArgs()).ControlPath!;
    expect(pa).toMatch(/^\/Users\/someone\/\.navette\/cm\/[0-9a-f]{10}$/);
    expect(pa).not.toBe(options(b.sshArgs()).ControlPath);
    expect(pa.length).toBeLessThan(104);
  });
});

describe('remote output parsing', () => {
  it('finds the probe JSON among PHP notices', () => {
    const out = 'PHP Notice: something\nDeprecated: x\n\nNAVETTE_JSON:{"home":"https:\\/\\/a.test\\/","siteurl":"https:\\/\\/a.test","abspath":"\\/sites\\/a","prefix":"wp_","multisite":false,"version":"6.8"}\n';
    expect(parseProbeOutput(out)).toEqual({ home: 'https://a.test/', siteurl: 'https://a.test', abspath: '/sites/a', prefix: 'wp_', multisite: false, version: '6.8' });
    // T89: the database server's SELECT VERSION()
    const withDb = out.replace('"version":"6.8"}', '"version":"6.8","dbserver":"10.11.6-MariaDB-1:10.11.6+maria~ubu2204"}');
    expect(parseProbeOutput(withDb)).toMatchObject({ version: '6.8', dbserver: '10.11.6-MariaDB-1:10.11.6+maria~ubu2204' });
    expect(parseProbeOutput(out.replace('"version":"6.8"}', '"version":"6.8","dbserver":null}'))).not.toHaveProperty('dbserver');
    expect(parseProbeOutput('no marker')).toBeUndefined();
    expect(parseProbeOutput('NAVETTE_JSON:{broken')).toBeUndefined();
  });

  it('parses wp db size --tables --size_format=b --format=json', () => {
    expect(parseDbSizeJson('[{"Name":"wp_options","Size":"131072 B"},{"Name":"wp_posts","Size":"98304 B"}]')).toEqual([
      { name: 'wp_options', bytes: 131072 },
      { name: 'wp_posts', bytes: 98304 },
    ]);
    expect(() => parseDbSizeJson('Error: nope')).toThrow();
  });
});

describe('remote DB export uses REPLACE INTO (mysqldump --replace)', () => {
  /** Fake ssh in a scratch dir: records each remote command (last arg); answers exports with a gzipped complete dump. */
  async function withFakeSsh(fn: (ssh: string, dir: string, calls: () => Promise<string[]>) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), 'nv export '));
    try {
      const log = path.join(dir, 'calls.log');
      const ssh = path.join(dir, 'ssh');
      await writeFile(
        ssh,
        [
          '#!/bin/sh',
          `for a in "$@"; do last="$a"; done; printf '%s\n' "$last" >> '${log}'`,
          'case "$last" in',
          `  *"db export - "*) printf '%s\n' 'CREATE TABLE wp_options (x int);' 'REPLACE INTO wp_options VALUES (1);' '-- Dump completed on 2026-12-07' | gzip -c ;;`,
          '  *) echo navette-ok ;;',
          'esac',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      await fn(ssh, dir, async () => (await readFile(log, 'utf8')).trim().split('\n'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('stream strategy: `wp db export - --replace` from the remote root', async () => {
    await withFakeSsh(async (ssh, dir, calls) => {
      const t = new SshTransport(env({ type: 'ssh', host: 'h.test', user: 'u', root: '/srv/acme', ssh: { identityFile: '/k' } }), {
        sshPath: ssh,
        controlDir: path.join(dir, 'cm'),
        dbExportStrategy: 'stream',
      });
      const dest = path.join(dir, 'out.sql.gz');
      await t.dbExport(dest, createTestContext(), { tables: ['wp_options'] });
      await t.close();
      expect(await calls()).toEqual(['echo navette-ok', 'cd /srv/acme && wp db export - --replace --tables=wp_options | gzip -c']);
      expect(gunzipSync(await readFile(dest)).toString('utf8')).toContain('REPLACE INTO wp_options VALUES (1);');
    });
  });

  it('file strategy (restricted shells): `wp db export <private file> --replace`', async () => {
    await withFakeSsh(async (ssh, dir, calls) => {
      const t = new SshTransport(
        env({ type: 'wpengine', install: 'acme', gateway: { host: '127.0.0.1', port: 2222 }, ssh: { identityFile: '/k' } }),
        // rsync is missing on purpose: the download fails after the export command ran
        { sshPath: ssh, rsyncPath: path.join(dir, 'no-rsync'), controlDir: path.join(dir, 'cm'), tmpDir: dir, dbExportStrategy: 'file' },
      );
      await expect(t.dbExport(path.join(dir, 'out.sql.gz'), createTestContext(), { excludeTables: ['wp_x'] })).rejects.toThrow(/rsync/);
      await t.close();
      const exports = (await calls()).filter((c) => c.includes('db export'));
      expect(exports).toHaveLength(1);
      expect(exports[0]).toMatch(/^cd \/sites\/acme && wp db export \/sites\/acme\/_wpeprivate\/navette-[0-9TZ]+-[0-9a-f]{6}\.sql --replace --exclude_tables=wp_x$/);
    });
  });
});
