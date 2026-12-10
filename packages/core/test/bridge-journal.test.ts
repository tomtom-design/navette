/*
 * T108 item 6 (ftp-real-host-followups, "Leftover DB bridges"): the bridge journal is keyed by
 * host + port + user + root, whatever the scheme (bridgeEndpointKey), so a leftover recorded under one
 * scheme (e.g. explicit FTPS) is found and cleaned up on a later connection under another (plain FTP) at
 * the same host, port, user and root. Entries recorded under the old scheme-specific label
 * (`ftpes://user@host[:port]/root`...) are migrated to the new key by the journal's writers (the sweep's
 * list, add, remove).
 *
 * pendingBridgeLeftovers reads that record (no connection) for a given host: the environment card's
 * "N leftover DB bridge(s)" note. It is read-only (T116 item 10): legacy keys are matched in memory, the
 * file is never rewritten.
 */
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bridgeEndpointKey, pendingBridgeLeftovers } from '../src/index.js';
import type { FtpHost, SftpHost } from '../src/index.js';
import { BridgeJournal, legacyBridgeKeys } from '../src/transports/shared/bridge-journal.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'navette-bridge-journal-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('bridgeEndpointKey', () => {
  it('host (lowercase) + port + user + root; trailing slash stripped, "/" kept', () => {
    expect(bridgeEndpointKey({ host: 'Files.Example.Test', port: 21, user: 'deploy', root: '/public_html' })).toBe('deploy@files.example.test:21/public_html');
    expect(bridgeEndpointKey({ host: 'files.example.test', port: 21, user: 'deploy', root: '/public_html/' })).toBe('deploy@files.example.test:21/public_html');
    expect(bridgeEndpointKey({ host: 'files.example.test', port: 21, user: 'deploy', root: '/' })).toBe('deploy@files.example.test:21/');
  });

  it('is scheme-independent: FTP and FTPS at the same port share a key', () => {
    const base = { host: 'files.example.test', user: 'deploy', root: '/public_html' };
    expect(bridgeEndpointKey({ ...base, port: 21 })).toBe(bridgeEndpointKey({ ...base, port: 21 }));
    expect(bridgeEndpointKey({ ...base, port: 21 })).not.toBe(bridgeEndpointKey({ ...base, port: 990 })); // implicit FTPS: another port
  });
});

const ftpHost = (over: Partial<FtpHost> = {}): FtpHost => ({
  type: 'ftp',
  host: 'files.example.test',
  user: 'deploy',
  root: '/public_html',
  secretRef: 'keychain:navette.ftp/deploy@files.example.test:21',
  publicUrl: 'https://staging.example.test',
  ...over,
});

const sftpHost = (over: Partial<SftpHost> = {}): SftpHost => ({
  type: 'sftp',
  host: 'files.example.test',
  user: 'deploy',
  root: '/public_html',
  secretRef: 'keychain:navette.sftp/deploy@files.example.test:22',
  publicUrl: 'https://staging.example.test',
  ...over,
});

const entry = (overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
  path: '/public_html/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.php',
  stateFile: `.nvb-${'a'.repeat(32)}`,
  expires: Math.floor(Date.now() / 1000) + 900,
  pid: process.pid,
  recordedAt: new Date().toISOString(),
  ...overrides,
});

describe('pendingBridgeLeftovers', () => {
  it('empty when there is no record file', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    expect(await stat(file).catch(() => undefined)).toBeUndefined();
    expect(await pendingBridgeLeftovers(ftpHost(), { bridgeJournalFile: file })).toEqual([]);
  });

  it('empty when the record has other hosts but not this one', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    await writeFile(file, JSON.stringify({ version: 1, endpoints: { 'someone-else@elsewhere.test:21/public_html': [entry()] } }));
    expect(await pendingBridgeLeftovers(ftpHost(), { bridgeJournalFile: file })).toEqual([]);
  });

  it('non-empty: returns path + recordedAt for the matching new-format key (FTP)', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    const key = bridgeEndpointKey({ host: 'files.example.test', port: 21, user: 'deploy', root: '/public_html' });
    const e = entry();
    await writeFile(file, JSON.stringify({ version: 1, endpoints: { [key]: [e] } }));
    const res = await pendingBridgeLeftovers(ftpHost(), { bridgeJournalFile: file });
    expect(res).toEqual([{ path: e.path, recordedAt: e.recordedAt }]);
  });

  it('non-empty: SFTP, resolved via dataDir default (sftp_bridges.json)', async () => {
    const dataDir = path.join(home, 'data');
    await mkdir(dataDir, { recursive: true });
    const key = bridgeEndpointKey({ host: 'files.example.test', port: 22, user: 'deploy', root: '/public_html' });
    const e = entry({ path: '/public_html/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.php' });
    await writeFile(path.join(dataDir, 'sftp_bridges.json'), JSON.stringify({ version: 1, endpoints: { [key]: [e] } }));
    const res = await pendingBridgeLeftovers(sftpHost(), { dataDir });
    expect(res).toEqual([{ path: e.path, recordedAt: e.recordedAt }]);
  });

  it('an old ftpes-style key matches a plain FTP host at the same host/port/user/root', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    const e = entry();
    // Recorded under the pre-T108-item-6 label: explicit FTPS, default port (21) omitted from the label.
    await writeFile(file, JSON.stringify({ version: 1, endpoints: { 'ftpes://deploy@files.example.test/public_html': [e] } }));
    const plain = ftpHost({ security: 'plain', allowInsecureFtp: true }); // same host/port(21)/user/root, another scheme
    const res = await pendingBridgeLeftovers(plain, { bridgeJournalFile: file });
    expect(res).toEqual([{ path: e.path, recordedAt: e.recordedAt }]);
  });

  it('is read-only (T116 item 10): a legacy key is matched in memory, the file is left exactly as it was', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    const legacy = entry({ path: '/public_html/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.php' });
    const fresh = entry({ path: '/public_html/cccccccccccccccccccccccccccccccc.php' });
    const key = bridgeEndpointKey({ host: 'files.example.test', port: 21, user: 'deploy', root: '/public_html' });
    const text = JSON.stringify({ version: 1, endpoints: { 'ftpes://deploy@files.example.test/public_html': [legacy], [key]: [fresh] } });
    await writeFile(file, text, { mode: 0o644 });
    const past = new Date('2026-01-01T00:00:00.000Z');
    await utimes(file, past, past);
    const res = await pendingBridgeLeftovers(ftpHost(), { bridgeJournalFile: file });
    expect(res).toHaveLength(2);
    expect(res).toEqual(expect.arrayContaining([{ path: legacy.path, recordedAt: legacy.recordedAt }, { path: fresh.path, recordedAt: fresh.recordedAt }]));
    expect(await readFile(file, 'utf8')).toBe(text);
    const st = await stat(file);
    expect(st.mtimeMs).toBe(past.getTime());
    expect(st.mode & 0o777).toBe(0o644);
  });

  it('the journal writers (the sweep\'s list) migrate the legacy key on disk (atomic rewrite, mode 0600), merging with any new-key entries', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    const legacy = entry({ path: '/public_html/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.php' });
    const fresh = entry({ path: '/public_html/cccccccccccccccccccccccccccccccc.php' });
    const key = bridgeEndpointKey({ host: 'files.example.test', port: 21, user: 'deploy', root: '/public_html' });
    await writeFile(
      file,
      JSON.stringify({ version: 1, endpoints: { 'ftpes://deploy@files.example.test/public_html': [legacy], [key]: [fresh] } }),
      { mode: 0o600 },
    );
    expect(await new BridgeJournal(file).list(key, legacyBridgeKeys(ftpHost()))).toHaveLength(2);
    const onDisk = JSON.parse(await readFile(file, 'utf8')) as { endpoints: Record<string, unknown[]> };
    expect(Object.keys(onDisk.endpoints)).toEqual([key]);
    expect(onDisk.endpoints[key]).toHaveLength(2);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe('legacy keys with an @ in the user name, and IPv6 hosts (T108 review #4/#11)', () => {
  it('bridgeEndpointKey brackets an IPv6 host (lowercase) and keeps an @ in the user name', () => {
    expect(bridgeEndpointKey({ host: '::1', port: 2222, user: 'u', root: '/var/www' })).toBe('u@[::1]:2222/var/www');
    expect(bridgeEndpointKey({ host: '[::1]', port: 2222, user: 'u', root: '/var/www/' })).toBe('u@[::1]:2222/var/www');
    expect(bridgeEndpointKey({ host: '2001:DB8::1', port: 21, user: 'u', root: '/' })).toBe('u@[2001:db8::1]:21/');
    expect(bridgeEndpointKey({ host: 'ftp.example.test', port: 21, user: 'deploy@example.test', root: '/public_html' })).toBe(
      'deploy@example.test@ftp.example.test:21/public_html',
    );
  });

  const cases: Array<[string, string, FtpHost | SftpHost]> = [
    ['an @ in the user name, default port', 'ftpes://deploy@example.test@ftp.example.test/public_html', ftpHost({ user: 'deploy@example.test', host: 'ftp.example.test' })],
    ['an @ in the user name, explicit port', 'ftp://deploy@example.test@ftp.example.test:2121/public_html', ftpHost({ user: 'deploy@example.test', host: 'ftp.example.test', port: 2121 })],
    ['a bracketed IPv6 host', 'sftp://u@[::1]:2222/var/www', sftpHost({ user: 'u', host: '::1', port: 2222, root: '/var/www' })],
    ['an IPv6 host as the old SFTP label wrote it (no brackets)', 'sftp://u@::1:2222/var/www', sftpHost({ user: 'u', host: '::1', port: 2222, root: '/var/www' })],
    ['an IPv6 host as the old FTP label wrote it, under another scheme', 'ftp://deploy@::1/public_html', ftpHost({ host: '::1' })],
    ['an IPv6 host, an @ in the user name and a port', 'ftpes://deploy@example.test@2001:db8::1:2121/public_html', ftpHost({ user: 'deploy@example.test', host: '2001:db8::1', port: 2121 })],
  ];
  for (const [what, legacyKey, host] of cases) {
    it(`a record under an old key is found (read-only), and rewritten to the new key by the writers: ${what}`, async () => {
      const file = path.join(home, `${host.type}_bridges.json`);
      const e = entry();
      const text = JSON.stringify({ version: 1, endpoints: { [legacyKey]: [e], 'ftpes://other@elsewhere.test/public_html': [entry({ path: '/x' })] } });
      await writeFile(file, text);
      expect(await pendingBridgeLeftovers(host, { bridgeJournalFile: file })).toEqual([{ path: e.path, recordedAt: e.recordedAt }]);
      expect(await readFile(file, 'utf8')).toBe(text);
      const port = host.type === 'ftp' ? (host.port ?? 21) : (host.port ?? 22);
      const key = bridgeEndpointKey({ host: host.host, port, user: host.user, root: host.root });
      expect(await new BridgeJournal(file).list(key, legacyBridgeKeys(host))).toEqual([e]);
      const onDisk = JSON.parse(await readFile(file, 'utf8')) as { endpoints: Record<string, unknown[]> };
      expect(onDisk.endpoints[key]).toHaveLength(1);
      expect(Object.keys(onDisk.endpoints)).not.toContain(legacyKey);
    });
  }

  it('another user or port at the same IPv6 host is not matched', async () => {
    const file = path.join(home, 'ftp_bridges.json');
    await writeFile(file, JSON.stringify({ version: 1, endpoints: { 'ftp://other@::1/public_html': [entry()], 'ftpes://deploy@::1:2121/public_html': [entry()] } }));
    expect(await pendingBridgeLeftovers(ftpHost({ host: '::1' }), { bridgeJournalFile: file })).toEqual([]);
  });
});
