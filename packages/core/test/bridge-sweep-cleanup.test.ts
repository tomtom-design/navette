/*
 * T116 (part A): the cleanup paths of the SFTP/FTP transports always end, and never claim more than they know.
 *   1. The SFTP temp cleanup after a transfer timeout (afterTransfer) runs under a fixed ceiling, the reconnect
 *      included, and stops on a cancel: its session is closed, the leftovers are reported, the job ends.
 *   4. A leftover-bridge sweep that timed out stops its loop and never says "delete it manually" for an
 *      entry it could not verify.
 *   5. The reconnects of a cleanup (temp removal, bridge removal, FTP put-back) do not run the leftover sweep.
 *   8. The in-process guard of live bridges is keyed like the journal (bridgeEndpointKey): another transport
 *      at the same endpoint under another label never sweeps a bridge in use.
 * Fake SFTP sessions over a temp directory, a fake bridge fetch: no network. Short injected budgets, ended by
 * events (a hanging request, a cancel), with wide gaps to the test timeouts.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NavetteError } from '../src/errors.js';
import { bridgeEndpointKey, SftpTransport } from '../src/index.js';
import type { Environment, SftpHost, SftpSession, SftpTransportOptions } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { fakeSftpSession } from './helpers/fake-sftp.js';

let base: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-sweep-cleanup-'));
});
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

const PUBLIC_URL = 'https://staging.example.test';

const sftpHost = (over: Partial<SftpHost> = {}): SftpHost => ({
  type: 'sftp',
  host: '127.0.0.1',
  port: 2222,
  user: 'u',
  root: '/public_html',
  secretRef: 'keychain:navette.sftp/u@127.0.0.1:2222',
  publicUrl: PUBLIC_URL,
  ...over,
});
const envOf = (host: SftpHost): Environment => ({ id: 'env-sftp', name: 'staging', host });
const KEY = bridgeEndpointKey({ host: '127.0.0.1', port: 2222, user: 'u', root: '/public_html' });

/** What one opened session does. */
interface SessionPlan {
  /** Writes never complete (until the session is closed). */
  stallWrites?: boolean;
  /** unlinkMaybe of a matching path never answers (until the session is closed). */
  hangUnlink?: (p: string) => boolean;
  /** Called when such a hanging unlink starts. */
  onHang?: (p: string) => void;
}

interface FakeConn {
  /** `<method> <path>` of every call made with a path. */
  calls: string[];
  ended: boolean;
}

/**
 * Session factory: the n-th session opened follows `plans[n]` (none: a plain one). A closed session fails
 * what is in flight and every later call, like ssh2.
 */
function sessions(remoteFs: string, plans: SessionPlan[]): { open: () => Promise<SftpSession>; conns: FakeConn[] } {
  const conns: FakeConn[] = [];
  const open = (): Promise<SftpSession> => {
    const plan = plans[conns.length] ?? {};
    const conn: FakeConn = { calls: [], ended: false };
    conns.push(conn);
    const inner = fakeSftpSession(remoteFs);
    const waiting = new Set<(err: Error) => void>();
    const gone = (): Error => new NavetteError('SFTP_DISCONNECTED', 'SFTP connection lost');
    const hang = (): Promise<never> => new Promise((_resolve, reject) => waiting.add(reject));
    const session = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'alive') return !conn.ended && target.alive;
        if (prop === 'end') {
          return () => {
            conn.ended = true;
            for (const fail of waiting) fail(gone());
            waiting.clear();
            return target.end();
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (typeof args[0] === 'string') conn.calls.push(`${String(prop)} ${args[0]}`);
          if (conn.ended) return Promise.reject(gone());
          if (plan.stallWrites && prop === 'writeAt') return hang();
          if (prop === 'unlinkMaybe' && plan.hangUnlink?.(args[0] as string)) {
            plan.onHang?.(args[0] as string);
            return hang();
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return Promise.resolve(session);
  };
  return { open, conns };
}

/** A remote dir with an empty `/public_html`, a local dir with one file to push. */
async function trees(): Promise<{ remoteFs: string; local: string; journal: string; home: string }> {
  const root = await mkdtemp(path.join(base, 'case-'));
  const remoteFs = path.join(root, 'remote');
  const local = path.join(root, 'local');
  await mkdir(path.join(remoteFs, 'public_html'), { recursive: true });
  await mkdir(local, { recursive: true });
  await writeFile(path.join(local, 'a.txt'), 'a.txt new content');
  return { remoteFs, local, journal: path.join(root, 'sftp_bridges.json'), home: path.join(root, 'home') };
}

function transport(t: { home: string; journal: string }, open: () => Promise<SftpSession>, extra: SftpTransportOptions = {}, host = sftpHost()): SftpTransport {
  return new SftpTransport(envOf(host), {
    home: t.home,
    bridgeJournalFile: t.journal,
    knownHostsFile: path.join(t.home, 'known_hosts.json'),
    secretResolver: { resolve: () => Promise.resolve('pw') },
    openSession: open,
    ...extra,
  });
}

const tempOf = (calls: string[]): string[] => calls.filter((c) => c.startsWith('unlinkMaybe ') && c.includes('.navette-'));

/** A journal entry for a leftover bridge `<c x 32>.php` (state file and upload temp name included). */
function leftover(c: string): { path: string; stateFile: string; tempFile: string; expires: number; pid: number; recordedAt: string } {
  const name = c.repeat(32);
  return { path: `/public_html/${name}.php`, stateFile: `.nvb-${'c'.repeat(32)}`, tempFile: `.${name}_php.navette-0a0b0c0d.tmp`, expires: 1, pid: process.pid, recordedAt: '2026-12-01T00:00:00.000Z' };
}

async function journalEndpoints(file: string): Promise<Record<string, unknown[]>> {
  return (JSON.parse(await readFile(file, 'utf8')) as { endpoints: Record<string, unknown[]> }).endpoints;
}

describe('SFTP temp cleanup after a transfer timeout (T116 item 1)', () => {
  it('has a fixed ceiling, the reconnect included: a removal that never answers is cut, its session closed, the leftovers reported', async () => {
    const t0 = await trees();
    // Session 0: the transfer's writes stall (step timeout). Session 1: the cleanup's unlink never answers.
    const { open, conns } = sessions(t0.remoteFs, [{ stallWrites: true }, { hangUnlink: (p) => p.includes('.navette-') }]);
    const t = transport(t0, open, { stepTimeoutsMs: { transfer: 50 }, tempCleanupTimeoutMs: 1_000 });
    const ctx = createTestContext();
    try {
      await expect(t.transferFiles({ direction: 'push', localRoot: t0.local, filters: [], delete: false }, ctx)).rejects.toMatchObject({
        code: 'SYNC_STEP_TIMEOUT',
        details: { step: 'transfer' },
      });
    } finally {
      await t.close();
    }
    expect(conns).toHaveLength(2);
    expect(tempOf(conns[1]!.calls)).toHaveLength(1);
    expect(conns[1]!.ended).toBe(true);
    expect(ctx.lines.join('\n')).toMatch(/\[warn\] Could not remove 1 partial temp file\(s\) on sftp:\/\/u@127\.0\.0\.1:2222\/public_html .*delete \/public_html\/\.a_txt\.navette-[0-9a-f]{8}\.tmp manually/);
  }, 10_000);

  it('stops on a cancel: the cleanup session is closed and the job ends (default 60 s ceiling, never reached)', async () => {
    const t0 = await trees();
    const ctx = createTestContext();
    const { open, conns } = sessions(t0.remoteFs, [{ stallWrites: true }, { hangUnlink: (p) => p.includes('.navette-'), onHang: () => ctx.abort() }]);
    const t = transport(t0, open, { stepTimeoutsMs: { transfer: 50 } });
    try {
      await expect(t.transferFiles({ direction: 'push', localRoot: t0.local, filters: [], delete: false }, ctx)).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT' });
    } finally {
      await t.close();
    }
    expect(conns[1]!.ended).toBe(true);
    expect(ctx.lines.join('\n')).toMatch(/\[warn\] Could not remove 1 partial temp file\(s\) on .*manually/);
  }, 10_000);
});

describe('a leftover-bridge sweep that times out (T116 item 4)', () => {
  it('stops its loop and never logs "delete it manually" for entries it could not verify', async () => {
    const t0 = await trees();
    const first = leftover('b');
    const second = leftover('d');
    await writeFile(t0.journal, JSON.stringify({ version: 1, endpoints: { [KEY]: [first, second] } }));
    // The first bridge's delete never answers: the sweep's remove-bridge step times out and closes the session.
    const { open, conns } = sessions(t0.remoteFs, [{ hangUnlink: (p) => p === first.path }]);
    const t = transport(t0, open, { stepTimeoutsMs: { 'remove-bridge': 100 } });
    const ctx = createTestContext();
    try {
      await t.connect(ctx); // best effort: resolves on a fresh connection
    } finally {
      await t.close();
    }
    const log = ctx.lines.join('\n');
    expect(log).toMatch(/Removing the DB bridges left behind by an earlier run on .* timed out: they stay recorded/);
    expect(log).not.toMatch(/delete it manually/);
    expect(log).not.toMatch(/\[error\]/);
    // Nothing of the second entry was tried on the closed session.
    expect(conns[0]!.calls.filter((c) => c.includes('dddd'))).toEqual([]);
    expect((await journalEndpoints(t0.journal))[KEY]).toEqual([first, second]);
  }, 10_000);
});

describe('cleanup reconnects skip the leftover sweep (T116 item 5)', () => {
  it('after a sweep timed out at connect, the temp cleanup reconnect does not sweep; the next plain connection does', async () => {
    const t0 = await trees();
    const e = leftover('b');
    await writeFile(path.join(t0.remoteFs, 'public_html', path.posix.basename(e.path)), '<?php // leftover bridge\n');
    await writeFile(t0.journal, JSON.stringify({ version: 1, endpoints: { [KEY]: [e] } }));
    // 0: the sweep hangs (timed out, closed); 1: reopened by connect, its writes stall (transfer timeout);
    // 2: the temp cleanup's reconnect; 3: a later plain connection.
    const { open, conns } = sessions(t0.remoteFs, [{ hangUnlink: (p) => p === e.path }, { stallWrites: true }]);
    const t = transport(t0, open, { stepTimeoutsMs: { 'remove-bridge': 100, transfer: 50 } });
    const ctx = createTestContext();
    try {
      await t.connect(ctx);
      await expect(t.transferFiles({ direction: 'push', localRoot: t0.local, filters: [], delete: false }, ctx)).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT' });
      expect(conns).toHaveLength(3);
      expect(conns[2]!.calls.filter((c) => c.includes('bbbb'))).toEqual([]);
      expect(tempOf(conns[2]!.calls)).toHaveLength(1); // the cleanup itself ran on it
      expect(ctx.lines.join('\n')).not.toMatch(/Deleted a DB bridge left behind/);
      expect((await journalEndpoints(t0.journal))[KEY]).toEqual([e]);

      // A plain reconnect sweeps again.
      await (t as unknown as { session: SftpSession }).session.end();
      const ctx2 = createTestContext();
      await t.connect(ctx2);
      expect(ctx2.lines.join('\n')).toMatch(/Deleted a DB bridge left behind by an earlier run/);
    } finally {
      await t.close();
    }
    expect(await journalEndpoints(t0.journal).catch(() => ({}))).toEqual({});
  }, 10_000);
});

describe('the in-process live-bridge guard is keyed like the journal (T116 item 8)', () => {
  it('another transport at the same endpoint, under another label, does not sweep a bridge in use', async () => {
    const t0 = await trees();
    const bridgeFetch = ((_u: unknown, init?: RequestInit) => {
      const action = new Headers(init?.headers).get('x-navette-action');
      if (!action) return Promise.reject(new TypeError('fetch failed (test: no network)'));
      const body = action === 'tables' ? { ok: true, tables: [] } : action === 'cleanup' ? { ok: true, deleted: false } : { ok: true };
      return Promise.resolve(
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'x-navette-bridge': '1', 'x-navette-time': String(Math.floor(Date.now() / 1000)) } }),
      );
    }) as typeof fetch;
    // Same host (another case), port, user and root: another display label, the same journal key.
    const hostA = sftpHost({ host: 'files.example.test' });
    const hostB = sftpHost({ host: 'Files.Example.Test' });
    expect(bridgeEndpointKey({ host: hostA.host, port: 2222, user: 'u', root: '/public_html' })).toBe(bridgeEndpointKey({ host: hostB.host, port: 2222, user: 'u', root: '/public_html' }));
    const b = transport(t0, sessions(t0.remoteFs, []).open, {}, hostB);
    const ctxB = createTestContext();
    let presentAfterSweep: boolean | undefined;
    const a = transport(
      t0,
      sessions(t0.remoteFs, []).open,
      {
        fetch: bridgeFetch,
        onBridgeDeployed: async (remotePath) => {
          await b.connect(ctxB); // B's first connection: sweeps A's endpoint key
          presentAfterSweep = existsSync(path.join(t0.remoteFs, remotePath));
        },
      },
      hostA,
    );
    try {
      expect(a.label).not.toBe(b.label);
      await a.dbTables(createTestContext());
    } finally {
      await a.close();
      await b.close();
    }
    expect(presentAfterSweep).toBe(true);
    expect(ctxB.lines.join('\n')).not.toMatch(/Deleted a DB bridge left behind/);
    // A removed its own bridge afterwards, as usual.
    expect(await journalEndpoints(t0.journal).catch(() => ({}))).toEqual({});
  }, 10_000);
});
