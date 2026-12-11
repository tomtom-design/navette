/*
 * T135 e2e: testSshConnection against test/remotes (ssh-wp: generic SSH host and fake WP Engine gateway).
 * Gated by NAVETTE_E2E=1; expects the remotes to be up (test/remotes/up.sh or reset-ssh.sh). Read-only on
 * the remote: it checks that nothing changed under the site root and the user's home. Host keys go to
 * scratch known_hosts files only (never ~/.ssh).
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueueSshConnectionTest, JobManager, testSshConnection } from '../../src/index.js';
import type { SshConnectionOptions, SshHost, WpEngineHost } from '../../src/index.js';
import { composeFile } from '../helpers/docker-local-target.js';
import { testCtx } from '../helpers/ctx.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const REMOTES = path.dirname(composeFile);

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string };
}

/** A command in ssh-wp as the site user, through docker (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', 'testsite', 'ssh-wp', 'bash', '-c', cmd]);
  return stdout;
}

async function codeOf(p: Promise<unknown>): Promise<{ code?: string; message: string; details?: Record<string, unknown> }> {
  return p.then(
    () => ({ message: 'resolved' }),
    (e: unknown) => e as { code?: string; message: string; details?: Record<string, unknown> },
  );
}

describe.skipIf(!E2E)('testSshConnection e2e (ssh-wp)', () => {
  let conn: Conn['sshWp'];
  let dir: string;
  let marker: string;

  /** ssh options of a test host, with its own scratch known_hosts (default accept-new: as push/pull). */
  const sshOpts = (knownHosts: string, extra: Record<string, string> = {}): SshConnectionOptions => ({
    identityFile: conn.keyPath,
    options: { IdentityAgent: 'none', UserKnownHostsFile: knownHosts, ...extra },
  });
  const sshHost = (knownHosts: string, over: Partial<SshHost> = {}): SshHost => ({
    type: 'ssh',
    host: conn.host,
    port: conn.port,
    user: conn.user,
    root: conn.root,
    ssh: sshOpts(knownHosts),
    ...over,
  });

  beforeAll(async () => {
    conn = (JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn).sshWp;
    // No spaces: ssh reads `-o UserKnownHostsFile=<value>` as a list of space-separated files.
    dir = await mkdtemp(path.join(tmpdir(), 'nv-ssh-e2e-'));
    marker = `/tmp/navette-t135-${process.pid}`;
    await remote(`touch ${marker} && sleep 1`);
  });

  afterAll(async () => {
    // Read-only: nothing under the site root or the user's home changed (the marker is in /tmp).
    const changed = await remote(`find ${conn.root} "$HOME" -newer ${marker} -print 2>/dev/null; rm -f ${marker}`);
    expect(changed.trim()).toBe('');
    await rm(dir, { recursive: true, force: true });
  });

  it('a new key is added to the known_hosts, then known; root, WordPress and WP-CLI are checked', async () => {
    const kh = path.join(dir, 'kh-ok');
    const ctx = testCtx();
    const first = await testSshConnection(sshHost(kh), {}, ctx);
    expect(first.hostKey.status).toBe('added');
    expect(first.hostKey.knownHostsFile).toBe(kh);
    expect(first.hostKey.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(first.root).toEqual({ path: conn.root, exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
    expect(first.wpCli.ok).toBe(true);
    expect(first.wpCli.version).toMatch(/^\d+\.\d+/);
    expect(await readFile(kh, 'utf8')).toContain(`[${conn.host}]:${conn.port} `);
    const log = ctx.lines.join('\n');
    for (const step of ['Connecting to', 'Host key SHA256:', 'Logged in as testsite', `${conn.root} exists`, 'looks like WordPress', 'WP-CLI ']) {
      expect(log).toContain(step);
    }

    const again = await testSshConnection(sshHost(kh), {});
    expect(again.hostKey).toEqual({ status: 'known', fingerprint: first.hostKey.fingerprint, knownHostsFile: kh });
  });

  it('a known_hosts path with spaces is one file, where the new key is saved and then found (T176)', async () => {
    const spaced = path.join(dir, 'with space');
    await mkdir(spaced);
    const kh = path.join(spaced, 'known hosts');
    const first = await testSshConnection(sshHost(kh), {});
    expect(first.hostKey).toMatchObject({ status: 'added', knownHostsFile: kh });
    expect(await readFile(kh, 'utf8')).toContain(`[${conn.host}]:${conn.port} `);
    const again = await testSshConnection(sshHost(kh), {});
    expect(again.hostKey).toEqual({ status: 'known', fingerprint: first.hostKey.fingerprint, knownHostsFile: kh });
  });

  it('a known_hosts list (T176): ssh reads both files; a WRONG key for the host in the second one is refused', async () => {
    // `dir` has no spaces: two paths in the option are ssh's list of files.
    const real = path.join(dir, 'kh-list-real');
    const learned = await testSshConnection(sshHost(real), {});
    const empty = path.join(dir, 'kh-list-empty');
    await writeFile(empty, '');
    // The right key in the second file: known there, and nothing saved to the first.
    const ok = await testSshConnection(sshHost(`${empty} ${real}`), {});
    expect(ok.hostKey).toEqual({ status: 'known', fingerprint: learned.hostKey.fingerprint, knownHostsFile: real });
    expect(await readFile(empty, 'utf8')).toBe('');

    // A wrong key in the second file: the changed key is refused (accept-new only takes unknown hosts).
    const key = path.join(dir, 'other-list');
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'other', '-f', key]);
    const [type, blob] = (await readFile(`${key}.pub`, 'utf8')).trim().split(' ');
    const wrong = path.join(dir, 'kh-list-wrong');
    await writeFile(wrong, `[${conn.host}]:${conn.port} ${type} ${blob}\n`);
    const err = await codeOf(testSshConnection(sshHost(`${empty} ${wrong}`), {}));
    expect(err.code, err.message).toBe('SSH_HOSTKEY_CHANGED');
    expect(err.message).toContain(` in ${wrong}`);
    expect(await readFile(empty, 'utf8')).toBe('');
  });

  it('through a jump host, with multiplexing on in the ssh config (T176): passes within its budget, no master left to either hop', async () => {
    // A wrapper stands in for the user's ssh config (ssh -F): multiplexing on for every host (masters kept
    // 60 s), the test key. The target is ssh-wp's own sshd as seen from inside (127.0.0.1:22), reached
    // through ssh-wp as the jump host. Short socket dir: unix socket paths are limited to ~104 characters.
    const sockDir = await mkdtemp('/tmp/nvj-');
    const kh = path.join(dir, 'kh-jump');
    const cfg = path.join(dir, 'jump-config');
    await writeFile(
      cfg,
      [
        'Host *',
        '  ControlMaster auto',
        `  ControlPath ${sockDir}/%C`,
        '  ControlPersist 60',
        '  BatchMode yes',
        `  IdentityFile "${conn.keyPath}"`,
        '  IdentitiesOnly yes',
        '  IdentityAgent none',
        `  UserKnownHostsFile ${kh}`,
        '  StrictHostKeyChecking accept-new',
        '',
      ].join('\n'),
    );
    const bin = path.join(dir, 'ssh-wrapper');
    await writeFile(bin, `#!/bin/bash\nexec /usr/bin/ssh -F '${cfg}' "$@"\n`);
    await chmod(bin, 0o755);
    const host = sshHost(kh, { host: '127.0.0.1', port: 22, ssh: sshOpts(kh, { ProxyJump: `${conn.user}@${conn.host}:${conn.port}` }) });
    const ctx = testCtx();
    const t0 = Date.now();
    try {
      const res = await testSshConnection(host, { sshPath: bin }, ctx);
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect(res.root.looksLikeWordPress).toBe(true);
      expect(res.wpCli.ok).toBe(true);
      expect(res.hostKey).toMatchObject({ status: 'added', knownHostsFile: kh });
      // No master socket: neither the target nor the jump hop became (or used) a ControlPersist master.
      expect(await readdir(sockDir)).toEqual([]);
      // ssh -G prints an IPv4 hop bracketed (`testsite@[127.0.0.1]:2222`).
      expect(ctx.lines.join('\n')).toMatch(new RegExp(`Through jump host ${conn.user}@\\[?${conn.host.replaceAll('.', '\\.')}\\]?:${conn.port} \\(a fresh connection too\\)`));
    } finally {
      for (const sock of await readdir(sockDir)) {
        await run('/usr/bin/ssh', ['-F', cfg, '-S', path.join(sockDir, sock), '-O', 'exit', 'x']).catch(() => undefined);
      }
      await rm(sockDir, { recursive: true, force: true });
    }
  });

  it('a WP Engine environment through the (fake) gateway, as a job', async () => {
    const host: WpEngineHost = {
      type: 'wpengine',
      install: 'testsite',
      gateway: { host: conn.host, port: conn.port, user: conn.user },
      ssh: sshOpts(path.join(dir, 'kh-wpe')),
    };
    const job = enqueueSshConnectionTest(new JobManager(), host, {});
    const snap = await job.done;
    expect(snap.status, JSON.stringify(snap.error)).toBe('succeeded');
    expect(snap.title).toBe(`Test SSH connection to ${conn.user}@${conn.host}:${conn.port}`);
    expect(job.result?.root.looksLikeWordPress).toBe(true);
    expect(job.result?.wpCli.ok).toBe(true);
  });

  it('a missing root, a folder that is not WordPress and a missing WP-CLI are results', async () => {
    const kh = path.join(dir, 'kh-results');
    const missing = await testSshConnection(sshHost(kh, { root: '/sites/navette-nope' }), {});
    expect(missing.root).toEqual({ path: '/sites/navette-nope', exists: false, looksLikeWordPress: false, found: [] });
    expect(missing.wpCli.ok).toBe(true);

    const notWp = await testSshConnection(sshHost(kh, { root: '/sites' }), {});
    expect(notWp.root).toMatchObject({ path: '/sites', exists: true, looksLikeWordPress: false });

    const noCli = await testSshConnection(sshHost(kh, { wpCliPath: 'navette-no-wp' }), {});
    expect(noCli.root.looksLikeWordPress).toBe(true);
    expect(noCli.wpCli.ok).toBe(false);
    expect(noCli.wpCli.problem).toMatch(/WP-CLI \(navette-no-wp\) was not found/);
  });

  it('a changed host key: SSH_HOSTKEY_CHANGED with got (the server key) and expected (the doctored known_hosts)', async () => {
    const real = await testSshConnection(sshHost(path.join(dir, 'kh-real')), {});
    const key = path.join(dir, 'other');
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'other', '-f', key]);
    const [type, blob] = (await readFile(`${key}.pub`, 'utf8')).trim().split(' ');
    const expected = (await run('/usr/bin/ssh-keygen', ['-l', '-f', `${key}.pub`])).stdout.split(' ')[1];
    const kh = path.join(dir, 'kh-doctored');
    await writeFile(kh, `[${conn.host}]:${conn.port} ${type} ${blob}\n`);
    const ctx = testCtx();
    const err = await codeOf(testSshConnection(sshHost(kh), {}, ctx));
    expect(err.code, err.message).toBe('SSH_HOSTKEY_CHANGED');
    expect(err.details).toEqual({ got: real.hostKey.fingerprint, expected });
    expect(ctx.lines.at(-1)).toMatch(/^error: Connection test failed: SSH_HOSTKEY_CHANGED: /);
    // The doctored file is left as it was.
    expect(await readFile(kh, 'utf8')).toBe(`[${conn.host}]:${conn.port} ${type} ${blob}\n`);
  });

  it('a known_hosts that cannot be written: SSH_HOSTKEY_UNKNOWN', async () => {
    const ro = path.join(dir, 'read-only');
    await mkdir(ro);
    await chmod(ro, 0o500);
    try {
      const err = await codeOf(testSshConnection(sshHost(path.join(ro, 'known_hosts')), {}));
      expect(err.code, err.message).toBe('SSH_HOSTKEY_UNKNOWN');
      expect(err.message).toContain(path.join(ro, 'known_hosts'));
    } finally {
      await chmod(ro, 0o700);
    }
  });

  it('a key the server refuses: SSH_AUTH_FAILED', async () => {
    const key = path.join(dir, 'refused');
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'refused', '-f', key]);
    const host = sshHost(path.join(dir, 'kh-auth'), { ssh: { ...sshOpts(path.join(dir, 'kh-auth')), identityFile: key } });
    const err = await codeOf(testSshConnection(host, {}));
    expect(err.code, err.message).toBe('SSH_AUTH_FAILED');
  });

  it('nothing listening: SSH_CONNECT_FAILED', async () => {
    const s = createServer();
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
    const { port } = s.address() as AddressInfo;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    const err = await codeOf(testSshConnection(sshHost(path.join(dir, 'kh-closed'), { port }), {}));
    expect(err.code, err.message).toBe('SSH_CONNECT_FAILED');
  });
});
