import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  assertSafeRemotePath,
  buildSshArgs,
  createTransport,
  endpointLabel,
  EnvironmentSchema,
  parseDbSizeJson,
  parseProbeOutput,
  remoteWpCommand,
  resolveSshEndpoint,
  rsyncRemoteShell,
  shQuote,
  SshTransport,
} from '../src/index.js';
import type { Environment } from '../src/index.js';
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

  it('the host schemas refuse a user or host that starts with "-" (ssh would read it as an option)', () => {
    const bad: Array<Environment['host']> = [
      { type: 'ssh', host: '-oProxyCommand=x', user: 'u', root: '/x' },
      { type: 'ssh', host: 'h', user: '-F/x', root: '/x' },
      { type: 'wpengine', install: 'acmeprod', gateway: { host: '-F/x' } },
      { type: 'wpengine', install: 'acmeprod', gateway: { host: 'h', user: '-oProxyCommand=x' } },
    ];
    for (const host of bad) {
      const res = EnvironmentSchema.safeParse({ id: 'e1', name: 'staging', host });
      expect(res.success, JSON.stringify(host)).toBe(false);
      expect(JSON.stringify(res.error?.issues)).toMatch(/must not start with/);
    }
    expect(EnvironmentSchema.safeParse({ id: 'e1', name: 'staging', host: { type: 'ssh', host: 'h-1.example.test', user: 'deploy-x', root: '/x' } }).success).toBe(true);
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
