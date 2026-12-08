import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecResult, SshIdentityStatus } from '@navette/core';
import { cliTransportOptions, sshCliDeps, sshIdentityFromEnv } from '../src/commands/ssh.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let home: string;
let server: Server | undefined;
const keygenCalls: string[][] = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'nv cli home '));
  keygenCalls.length = 0;
  sshCliDeps.home = home;
  sshCliDeps.status = {
    exec: (_cmd, args): Promise<ExecResult> => {
      keygenCalls.push([...args]);
      return Promise.resolve({
        command: 'ssh-keygen',
        exitCode: 0,
        signal: null,
        stdout: '256 SHA256:Fake+fingerprint/0 WP Engine - Navette (ED25519)\n',
        stderr: '',
        durationMs: 1,
      });
    },
  };
});
afterEach(async () => {
  delete sshCliDeps.home;
  delete sshCliDeps.status;
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  await rm(home, { recursive: true, force: true });
});

function memoryIO(env: NodeJS.ProcessEnv = {}): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

describe('navette ssh identity', () => {
  it('missing key: prints the op fix command and fails', async () => {
    const io = memoryIO();
    expect(await runCli(['ssh', 'identity'], io)).toBe(1);
    expect(io.stdout()).toContain('Public key:   ~/.navette/ssh/wpengine.pub');
    expect(io.stdout()).toContain('mkdir -p ~/.navette/ssh && op item get "WP Engine - Navette" --fields "public key" > ~/.navette/ssh/wpengine.pub');
    expect(io.stdout()).toContain('Not ready.');
    expect(io.stderr()).toContain('ssh identity not ready');
    expect(keygenCalls).toEqual([]);
  });

  it('NAVETTE_SSH_PUBKEY / NAVETTE_SSH_AGENT_SOCK: fingerprint, agent found, --json', async () => {
    const pub = path.join(home, 'keys dir', 'navette.pub');
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, 'ssh-ed25519 AAAA navette\n');
    const sock = path.join(home, 'a.sock');
    server = createServer();
    await new Promise<void>((resolve) => server!.listen(sock, () => resolve()));

    const env = { NAVETTE_SSH_PUBKEY: pub, NAVETTE_SSH_AGENT_SOCK: sock };
    const io = memoryIO(env);
    expect(await runCli(['ssh', 'identity', '--json'], io)).toBe(0);
    const status = JSON.parse(io.stdout()) as SshIdentityStatus;
    expect(status).toEqual({
      publicKeyPath: pub,
      publicKeyFound: true,
      fingerprint: 'SHA256:Fake+fingerprint/0',
      comment: 'WP Engine - Navette',
      agentSocket: sock,
      agentSocketFound: true,
    });
    expect(keygenCalls).toEqual([['-l', '-f', pub]]);

    const text = memoryIO(env);
    expect(await runCli(['ssh', 'identity'], text)).toBe(0);
    expect(text.stdout()).toContain('Fingerprint:  SHA256:Fake+fingerprint/0 (WP Engine - Navette)');
    expect(text.stdout()).toContain('Ready.');
  });
});

describe('identity settings for syncs', () => {
  it('reads the environment; empty values mean defaults', () => {
    expect(sshIdentityFromEnv({})).toEqual({});
    expect(sshIdentityFromEnv({ NAVETTE_SSH_PUBKEY: '', NAVETTE_SSH_AGENT_SOCK: '' })).toEqual({});
    expect(sshIdentityFromEnv({ NAVETTE_SSH_PUBKEY: '~/k.pub', NAVETTE_SSH_AGENT_SOCK: '/tmp/a.sock' })).toEqual({
      publicKeyPath: '~/k.pub',
      agentSocket: '/tmp/a.sock',
    });
  });

  it('merges the identity into the transport options (injected options win)', () => {
    const io = memoryIO({ NAVETTE_SSH_PUBKEY: '~/k.pub' });
    expect(cliTransportOptions(io)).toEqual({ ssh: { identity: { publicKeyPath: '~/k.pub' }, home } });
    expect(cliTransportOptions(io, { ssh: { controlDir: '/cm', home: '/h', identity: { agentSocket: '/s' } } })).toEqual({
      ssh: { controlDir: '/cm', home: '/h', identity: { publicKeyPath: '~/k.pub', agentSocket: '/s' } },
    });
  });

  it('is listed in --help', async () => {
    const io = memoryIO();
    await runCli(['--help'], io);
    expect(io.stdout()).toMatch(/\bssh\b/);
  });
});
