import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { JobEvent } from '@navette/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RendererEvent, SyncPlan, SyncResult } from '../src/shared/types.js';
import {
  backupDescription,
  describeSyncResult,
  excludePatterns,
  fileTotals,
  includedTables,
  isSyncResult,
  listedFiles,
  planWarnings,
} from '../src/shared/sync-view.js';
import { Broadcaster } from '../src/main/broadcast.js';
import { DdevRuntime } from '@navette/core';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { CoreSyncBackend } from '../src/main/service/real/sync.js';
import { backendFromEnv, createBackends } from '../src/main/service/select.js';
import { SettingsStore } from '../src/main/service/settings.js';

const log = (seq: number): JobEvent => ({ type: 'log', jobId: 'job_1', seq, ts: seq, level: 'info', message: `line ${seq}` }) as JobEvent;

describe('Broadcaster', () => {
  afterEach(() => vi.useRealTimers());

  it('coalesces job events per tick and keeps ordering with other events', () => {
    vi.useFakeTimers();
    const posted: RendererEvent[] = [];
    const b = new Broadcaster((e) => posted.push(e), 40);
    b.send({ type: 'job-events', events: [log(1)] });
    b.send({ type: 'job-events', events: [log(2), log(3)] });
    expect(posted).toHaveLength(0);
    vi.advanceTimersByTime(40);
    expect(posted).toEqual([{ type: 'job-events', events: [log(1), log(2), log(3)] }]);

    b.send({ type: 'job-events', events: [log(4)] });
    b.send({ type: 'sites-changed' });
    expect(posted.slice(1)).toEqual([{ type: 'job-events', events: [log(4)] }, { type: 'sites-changed' }]);
    vi.advanceTimersByTime(100);
    expect(posted).toHaveLength(3);
  });
});

describe('SettingsStore', () => {
  it('returns defaults, merges patches and survives a corrupt file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-settings-'));
    const store = new SettingsStore(dir);
    expect(await store.get()).toMatchObject({ theme: 'system', editor: 'auto' });
    await store.update({ editor: 'cursor' });
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'system', editor: 'cursor' });
    expect(JSON.parse(await readFile(path.join(dir, 'desktop-settings.json'), 'utf8'))).toMatchObject({ editor: 'cursor' });
    await writeFile(path.join(dir, 'desktop-settings.json'), '{not json');
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'system', editor: 'auto' });
  });
});

describe('backend selection', () => {
  it('defaults to real; "demo" (case-insensitive, trimmed) opts in; anything else warns and falls back to real', () => {
    expect(backendFromEnv({})).toEqual({ kind: 'real' });
    expect(backendFromEnv({ NAVETTE_BACKEND: '' })).toEqual({ kind: 'real' });
    expect(backendFromEnv({ NAVETTE_BACKEND: 'demo' })).toEqual({ kind: 'demo' });
    expect(backendFromEnv({ NAVETTE_BACKEND: 'DEMO ' })).toEqual({ kind: 'demo' });
    expect(backendFromEnv({ NAVETTE_BACKEND: 'real' })).toEqual({ kind: 'real' });
    const unknown = backendFromEnv({ NAVETTE_BACKEND: 'nonsense' });
    expect(unknown.kind).toBe('real');
    expect(unknown.warning).toMatch(/nonsense/);
  });

  it('"real" wires core\'s DdevRuntime and sync engine (constructing them runs nothing)', () => {
    const deps = { listSites: () => Promise.resolve([]), dataDir: '/nonexistent/navette' };
    const demo = createBackends('demo', deps).backends;
    expect(demo.kind).toBe('demo');
    expect(demo.runtime).toBeInstanceOf(DemoRuntime);
    expect(demo.sync).toBeInstanceOf(DemoSync);
    const real = createBackends('real', deps).backends;
    expect(real.kind).toBe('real');
    expect(real.runtime).toBeInstanceOf(DdevRuntime);
    expect(real.sync).toBeInstanceOf(CoreSyncBackend);
  });
});

describe('sync-view helpers (core SyncPlan → display)', () => {
  const base = {
    version: 1,
    id: 'plan_1',
    createdAt: '2026-12-07T12:00:00.000Z',
    request: { siteId: 'site_a', envId: 'env_p', direction: 'push' },
    direction: 'push',
    site: { id: 'site_a', slug: 'acme', name: 'Acme' },
    env: { id: 'env_p', name: 'production', hostType: 'wpengine', protected: true, label: 'acme@acme.ssh.wpengine.net' },
    local: { url: 'https://acme.ddev.site:8443', siteUrl: '', absPath: '/var/www/html/', tablePrefix: 'wp_', multisite: false, docroot: '/x' },
    remote: { url: 'https://acme.example', siteUrl: '', absPath: '/sites/acme/', tablePrefix: 'wp_', multisite: false, root: '/sites/acme' },
    source: { side: 'local', url: 'https://acme.ddev.site:8443' },
    destination: { side: 'remote', url: 'https://acme.example' },
    transport: { kind: 'ssh', label: 'acme@acme.ssh.wpengine.net' },
    warnings: ['Configured URL differs', '3 file(s) will be DELETED on production'],
    blockers: [],
    requiresConfirmation: true,
    confirmationPhrase: 'acme',
    files: {
      paths: ['wp-content'],
      delete: true,
      filters: [
        { type: 'exclude', pattern: '/wp-config.php', source: 'default' },
        { type: 'include', pattern: '/wp-content/***', source: '--files' },
      ],
      ignoreFiles: [],
      counts: { add: 50, update: 2, delete: 3, dirsAdded: 1, dirsDeleted: 0 },
      bytes: 10_300,
      entries: [
        { path: 'a.txt', action: 'delete', kind: 'file', bytes: 0 },
        { path: 'b.php', action: 'update', kind: 'file', bytes: 300 },
        { path: 'dir/', action: 'add', kind: 'dir', bytes: 0 },
        { path: 'dir/c.jpg', action: 'add', kind: 'file', bytes: 1_000 },
      ],
      truncated: true,
    },
    db: {
      mode: 'full',
      tables: [
        { name: 'wp_options', bytes: 10, included: true },
        { name: 'wp_logs', bytes: 90, included: false },
      ],
      totalBytes: 100,
      includedBytes: 10,
      searchReplace: [],
    },
  } as const satisfies SyncPlan;
  const plan = base as unknown as SyncPlan;

  it('orders warnings by severity and adds the production-push danger', () => {
    expect(planWarnings(plan)).toEqual([
      { level: 'danger', message: 'This overwrites production (files and database). Visitors see the result immediately.' },
      { level: 'warn', message: '3 file(s) will be DELETED on production' },
      { level: 'info', message: 'Configured URL differs' },
    ]);
  });

  it('uses exact counts and bytesByAction (falls back to listed entries without it)', () => {
    expect(listedFiles(plan.files!).map((e) => e.path)).toEqual(['a.txt', 'b.php', 'dir/c.jpg']);
    expect(fileTotals(plan.files!)).toEqual({ add: { count: 50, bytes: 1_000 }, update: { count: 2, bytes: 300 }, delete: { count: 3, bytes: 0 } });
    const exact = { ...plan.files!, bytesByAction: { add: 9_000, update: 1_300 } };
    expect(fileTotals(exact)).toEqual({ add: { count: 50, bytes: 9_000 }, update: { count: 2, bytes: 1_300 }, delete: { count: 3, bytes: 0 } });
    expect(excludePatterns(plan.files!)).toEqual(['/wp-config.php']);
    expect(includedTables(plan.db!)).toEqual([{ name: 'wp_options', bytes: 10 }]);
  });

  it('describes backups and results', () => {
    expect(backupDescription(plan)).toBe('Downloads the production database and the 5 remote files the push overwrites or deletes to backups/acme/ before anything is uploaded.');
    const result: SyncResult = {
      planId: 'plan_1',
      siteId: 'site_a',
      envId: 'env_p',
      direction: 'push',
      startedAt: '',
      endedAt: '',
      durationMs: 1,
      files: { counts: { add: 50, update: 2, delete: 3, dirsAdded: 1, dirsDeleted: 0 }, bytes: 10_300 },
      db: { tables: 1, searchReplacePairs: 0, droppedTables: ['wp_old_cache'] },
      backups: [],
      verification: { ok: false, checks: [] },
      warnings: [],
      historyId: 'sync_1',
    };
    expect(isSyncResult(result)).toBe(true);
    expect(isSyncResult({ state: 'running' })).toBe(false);
    expect(describeSyncResult(result, 'production')).toBe('Pushed 52 files, 3 deleted, 1 table, 1 local table dropped to production · verification failed');
    // Demo backend: the summary says so, unmistakably.
    expect(describeSyncResult({ ...result, demo: true }, 'production')).toBe(
      'Pushed 52 files, 3 deleted, 1 table, 1 local table dropped to production · verification failed · Demo backend: nothing was copied/changed',
    );
  });
});
