/*
 * SFTP host keys against an in-process ssh2 server: TOFU pinning, mismatch / unknown errors carry
 * { host, port, expectedFingerprint?, actualFingerprint }, and forgetSftpHostKey drops a pin.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forgetSftpHostKey, hostKeyFingerprint, SftpSession } from '../src/index.js';

interface ServerClient {
  on(event: 'authentication', fn: (ctx: { accept(): void; reject(): void }) => void): void;
  on(event: 'session', fn: (accept: () => { on(event: 'sftp', fn: (accept: () => unknown) => void): void }) => void): void;
  on(event: 'error' | 'ready' | 'close', fn: () => void): void;
}
interface Ssh2Server {
  listen(port: number, host: string, cb: () => void): void;
  address(): AddressInfo;
  close(cb?: () => void): void;
}
const ssh2 = createRequire(import.meta.url)('ssh2') as {
  Server: new (cfg: { hostKeys: string[] }, onClient: (client: ServerClient) => void) => Ssh2Server;
  utils: {
    generateKeyPairSync(type: 'ed25519'): { private: string; public: string };
    parseKey(key: string): { getPublicSSH(): Buffer } | Error;
  };
};

let dir: string;
let server: Ssh2Server;
let port: number;
let fingerprint: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-hostkey-'));
  const key = ssh2.utils.generateKeyPairSync('ed25519');
  const parsed = ssh2.utils.parseKey(key.private);
  if (parsed instanceof Error) throw parsed;
  fingerprint = hostKeyFingerprint(parsed.getPublicSSH());
  server = new ssh2.Server({ hostKeys: [key.private] }, (client) => {
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => ctx.accept());
    client.on('session', (accept) => accept().on('sftp', (acceptSftp) => void acceptSftp()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

const open = (knownHostsFile: string, hostKeyPolicy: 'tofu' | 'strict' = 'tofu'): Promise<SftpSession> =>
  SftpSession.open({ host: '127.0.0.1', port, username: 'u', password: 'p', knownHostsFile, hostKeyPolicy, readyTimeoutMs: 10_000 });

describe('SFTP host keys', () => {
  it('strict policy: an unknown host is refused with its fingerprint', async () => {
    const file = path.join(dir, 'unknown.json');
    const err = await open(file, 'strict').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SFTP_HOSTKEY_UNKNOWN', details: { host: '127.0.0.1', port, actualFingerprint: fingerprint } });
    expect((err as { details: object }).details).not.toHaveProperty('expectedFingerprint');
    expect(fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('pins on first use; a changed key is refused until the pin is forgotten', async () => {
    const file = path.join(dir, 'known.json');
    const other = { fingerprint: 'SHA256:other', addedAt: '2026-01-01T00:00:00.000Z' };
    await writeFile(file, JSON.stringify({ version: 1, hosts: { '[example.test]:22': other } }));
    const s = await open(file);
    await s.end();
    const pinned = JSON.parse(await readFile(file, 'utf8')) as { hosts: Record<string, { fingerprint: string }> };
    expect(pinned.hosts[`[127.0.0.1]:${port}`]?.fingerprint).toBe(fingerprint);

    pinned.hosts[`[127.0.0.1]:${port}`]!.fingerprint = 'SHA256:pinnedBeforeTheServerWasReinstalled';
    await writeFile(file, JSON.stringify(pinned));
    await expect(open(file)).rejects.toMatchObject({
      code: 'SFTP_HOSTKEY_MISMATCH',
      details: { host: '127.0.0.1', port, expectedFingerprint: 'SHA256:pinnedBeforeTheServerWasReinstalled', actualFingerprint: fingerprint },
    });

    expect(await forgetSftpHostKey(file, '127.0.0.1', port)).toBe(true);
    expect(await forgetSftpHostKey(file, '127.0.0.1', port)).toBe(false);
    expect((JSON.parse(await readFile(file, 'utf8')) as { hosts: object }).hosts).toEqual({ '[example.test]:22': other });
    await (await open(file)).end(); // pinned again on first use
    expect(await forgetSftpHostKey(file, 'example.test')).toBe(true); // default port 22
    expect(await forgetSftpHostKey(path.join(dir, 'missing.json'), '127.0.0.1')).toBe(false);
  });
});
