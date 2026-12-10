/*
 * What a step timeout keeps (T108 review): the operation's own error, the report of a recovery that ran
 * after the timeout (a file put back or left aside), the time that recovery needs, and the temp files an
 * SFTP transfer could not remove on the connection the timeout closed.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NavetteError } from '../src/errors.js';
import { SftpTransport } from '../src/index.js';
import type { Environment, SftpSession } from '../src/index.js';
import { StepTimer } from '../src/transports/shared/step-timeout.js';
import { applyDiff } from '../src/transports/shared/tree.js';
import type { Manifest, TreeDiff, TreeFs } from '../src/transports/shared/tree.js';
import { createTestContext } from './helpers/fake-context.js';
import { fakeSftpSession } from './helpers/fake-sftp.js';

const ENDPOINT = 'ftp://u@ftp.example.test/public_html';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The report of a destination file left aside (FtpTreeFs.writeAtomic after a lost connection). */
const asideReport = (): NavetteError =>
  new NavetteError('FTP_DISCONNECTED', 'the connection was lost while index.php was being replaced; its previous version may remain as .navette-old-1a2b3c4d-index.php', {
    details: { target: '/public_html/index.php', temp: '/public_html/.index_php.navette-0a0b0c0d.tmp', previous: '/public_html/.navette-old-1a2b3c4d-index.php' },
  });

let base: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-step-recovery-'));
});
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

describe('StepTimer.race after a timeout', () => {
  it('a plain consequence of the timeout (the closed connection) fails with the SYNC_STEP_TIMEOUT', async () => {
    const timer = new StepTimer(ENDPOINT);
    timer.enter('list', 50);
    const work = (async () => {
      await sleep(120);
      throw new NavetteError('FTP_DISCONNECTED', 'FTP connection lost');
    })();
    await expect(timer.race(work)).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT', message: `Timed out after 0.1 s without progress while listing the files on ${ENDPOINT}` });
    timer.dispose();
  });

  it('a recovery report (a file left aside) is kept: appended to the SYNC_STEP_TIMEOUT, its details and cause kept', async () => {
    const timer = new StepTimer(ENDPOINT);
    timer.enter('transfer', 50);
    const report = asideReport();
    const work = (async () => {
      await sleep(120);
      throw report;
    })();
    const err = (await timer.race(work).catch((e: unknown) => e)) as NavetteError;
    expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'transfer', endpoint: ENDPOINT, previous: report.details!.previous, target: report.details!.target } });
    expect(err.message).toBe(`Timed out after 0.1 s without progress while transferring files with ${ENDPOINT}. ${report.message}`);
    expect(err.cause).toBe(report);
    timer.dispose();
  });

  it('a recovery still running is awaited for `settleMs` (not abandoned after the default settle time)', async () => {
    const timer = new StepTimer(ENDPOINT);
    timer.enter('transfer', 50);
    const report = asideReport();
    // Settles 400 ms after the timeout, within its 2 s budget.
    const work = (async () => {
      await sleep(450);
      throw report;
    })();
    const err = (await timer.race(work, undefined, { settleMs: 2_000 }).catch((e: unknown) => e)) as NavetteError;
    expect(err.message).toContain(report.message);
    timer.dispose();
  });

  it('past `settleMs`, the step fails without waiting; a later error goes to onLateError', async () => {
    const timer = new StepTimer(ENDPOINT);
    timer.enter('transfer', 50);
    const report = asideReport();
    const late: unknown[] = [];
    const work = (async () => {
      await sleep(400);
      throw report;
    })();
    const t0 = Date.now();
    const err = (await timer.race(work, undefined, { settleMs: 100, onLateError: (e) => late.push(e) }).catch((e: unknown) => e)) as NavetteError;
    expect(Date.now() - t0).toBeLessThan(350);
    expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT' });
    await sleep(400);
    expect(late).toEqual([report]);
    timer.dispose();
  });
});

describe('applyDiff + StepTimer: the transfer\'s own error', () => {
  const file = { kind: 'file' as const, size: 3, mtime: 1_700_000_000, mode: 0o644 };
  const diff = (): TreeDiff => ({
    changes: [],
    makeWay: [],
    mkdirs: [],
    files: [
      { path: 'a.txt', action: 'add' },
      { path: 'b.txt', action: 'add' },
    ],
    symlinks: [],
    deletes: [],
    sourceOf: new Map(),
    emptySourceDirs: [],
    warnings: [],
  });
  const src: Manifest = new Map([
    ['a.txt', file],
    ['b.txt', file],
  ]);
  const from = {
    label: 'local',
    *read() {
      yield Buffer.from('abc');
    },
  } as unknown as TreeFs;

  it('a file refused on its own, while another one winds down past the step timeout: the refusal is the error', async () => {
    const own = new NavetteError('FTP_PERMISSION_DENIED', 'b.txt: 553 Permission denied');
    const to = {
      label: 'remote',
      async writeAtomic(rel: string, data: AsyncIterable<Buffer>, _attrs: unknown, signal: AbortSignal) {
        for await (const chunk of data) void chunk;
        if (rel === 'b.txt') {
          await sleep(10);
          throw own;
        }
        // a.txt: stuck, then a slow wind-down once stopped (no progress: the step times out meanwhile)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        await sleep(200);
        throw new NavetteError('FTP_DISCONNECTED', 'FTP connection lost');
      },
    } as unknown as TreeFs;
    const timer = new StepTimer(ENDPOINT);
    timer.enter('transfer', 60);
    try {
      await expect(timer.race(applyDiff(diff(), src, from, to, { signal: timer.signal, concurrency: 2 }))).rejects.toBe(own);
    } finally {
      timer.dispose();
    }
  });

  it('after a timeout, a file left aside is reported, not the bare timeout', async () => {
    const report = asideReport();
    const to = {
      label: 'remote',
      async writeAtomic(rel: string, data: AsyncIterable<Buffer>, _attrs: unknown, signal: AbortSignal) {
        for await (const chunk of data) void chunk;
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        await sleep(20);
        throw rel === 'a.txt' ? report : new NavetteError('FTP_DISCONNECTED', 'FTP connection lost');
      },
    } as unknown as TreeFs;
    const timer = new StepTimer(ENDPOINT);
    timer.enter('transfer', 60);
    try {
      const err = (await timer.race(applyDiff(diff(), src, from, to, { signal: timer.signal, concurrency: 2 })).catch((e: unknown) => e)) as NavetteError;
      expect(err.code).toBe('SYNC_STEP_TIMEOUT');
      expect(err.message).toContain(report.message);
    } finally {
      timer.dispose();
    }
  });
});

describe('SFTP: a transfer step timeout leaves no temp file behind', () => {
  it('the partial temp files are recorded and removed over a fresh connection', async () => {
    const remoteFs = path.join(base, 'remote');
    const local = path.join(base, 'local');
    await mkdir(path.join(remoteFs, 'public_html'), { recursive: true });
    await mkdir(local, { recursive: true });
    for (const n of ['a.txt', 'b.txt', 'c.txt']) await writeFile(path.join(local, n), `${n} new content`);
    const env: Environment = {
      id: 'env-sftp',
      name: 'staging',
      host: { type: 'sftp', host: '127.0.0.1', port: 2222, user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@127.0.0.1:2222', publicUrl: 'https://staging.example.test' },
    };
    let opened = 0;
    /** The first session's writes never complete; closing it fails what is in flight, like ssh2. */
    const openSession = (): Promise<SftpSession> => {
      const inner = fakeSftpSession(remoteFs);
      const stall = opened++ === 0;
      let dead = false;
      const waiting = new Set<(err: Error) => void>();
      const gone = (): Error => new NavetteError('SFTP_DISCONNECTED', 'SFTP connection lost');
      const session = new Proxy(inner, {
        get(target, prop, receiver) {
          if (prop === 'alive') return !dead && target.alive;
          if (prop === 'end') {
            return () => {
              dead = true;
              for (const fail of waiting) fail(gone());
              waiting.clear();
              return target.end();
            };
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (dead) return Promise.reject(gone());
            if (stall && prop === 'writeAt') return new Promise((_resolve, reject) => waiting.add(reject));
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      return Promise.resolve(session);
    };
    const t = new SftpTransport(env, {
      home: path.join(base, 'home'),
      bridgeJournalFile: path.join(base, 'sftp_bridges.json'),
      knownHostsFile: path.join(base, 'known_hosts.json'),
      secretResolver: { resolve: () => Promise.resolve('pw') },
      openSession,
      stepTimeoutsMs: { transfer: 200 },
    });
    const ctx = createTestContext();
    try {
      await expect(t.transferFiles({ direction: 'push', localRoot: local, filters: [], delete: false }, ctx)).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT' });
    } finally {
      await t.close();
    }
    expect(opened).toBeGreaterThan(1);
    expect((await readdir(path.join(remoteFs, 'public_html'))).filter((n) => n.includes('.navette-'))).toEqual([]);
  });
});
