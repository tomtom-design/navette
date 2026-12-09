/*
 * Start/Stop on each sidebar row (T57): the pure helpers shared by the row button (renderer) and
 * the row context menu (main), the menu items main builds from the site id alone, and their
 * native template. The row itself is covered by e2e/smoke.spec.ts (demo backend, invisible).
 */
import { siteJobKey } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { activeSiteJobs, isBackgroundJob, runtimeToggle, runtimeToggleName, runtimeToggleTitle } from '../src/shared/site-jobs.js';
import type { RuntimeToggle } from '../src/shared/site-jobs.js';
import type { JobSnapshot } from '../src/shared/types.js';
import type { ContextMenuItem } from '../src/main/service/service.js';
import { createTestService, siteInput } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

let seq = 0;
function job(kind: string, extra: Partial<JobSnapshot> = {}): JobSnapshot {
  seq++;
  return { id: `job_${seq}`, kind, title: `${kind} #${seq}`, status: 'running', createdAt: 1000 + seq, lastSeq: 0, meta: { siteId: 'site_a' }, ...extra };
}

describe('sidebar Start/Stop: pure helpers', () => {
  it('activeSiteJobs: queued or running foreground jobs of that site, newest first (same millisecond: the later one)', () => {
    const old = job('sync.pull', { createdAt: 10 });
    const newer = job('runtime.start', { createdAt: 20, status: 'queued' });
    const sameMs = job('site.deploy', { createdAt: 20 });
    const jobs = [
      old,
      newer,
      sameMs,
      job('sync.push', { status: 'succeeded' }),
      job('runtime.stop', { status: 'failed' }),
      job('runtime.start', { meta: { siteId: 'site_b' } }),
      job('sync.plan'), // preview: background
      job('wpe.installs'),
      job('ftp.test'),
      job('runtime.start', { meta: {} }),
    ];
    expect(activeSiteJobs(jobs, 'site_a')).toEqual([sameMs, newer, old]);
    expect(activeSiteJobs([], 'site_a')).toEqual([]);
  });

  it('isBackgroundJob (moved from the store, which re-exports it): previews, lookups and connection tests', () => {
    for (const kind of ['sync.plan', 'sync.tables', 'deploy.plan', 'wpe.installs', 'sftp.test', 'ftp.test']) expect(isBackgroundJob({ kind })).toBe(true);
    for (const kind of ['sync.pull', 'sync.push', 'runtime.start', 'site.adopt', 'site.runtime', 'site.deploy', 'site.create']) expect(isBackgroundJob({ kind })).toBe(false);
  });

  it('runtimeToggle: none before the setup; Stop when running, Start otherwise (like the header)', () => {
    expect(runtimeToggle({ setup: 'not-set-up', state: 'stopped', jobs: [] })).toEqual({ kind: 'none' });
    expect(runtimeToggle({ setup: 'foreign-ddev', state: 'running', jobs: [] })).toEqual({ kind: 'none' });
    expect(runtimeToggle({ setup: 'set-up', state: 'running', jobs: [] })).toEqual({ kind: 'stop' });
    // Unknown setup state counts as set up (store.isSetUp); any state but running offers Start.
    expect(runtimeToggle({ setup: undefined, state: 'running', jobs: [] })).toEqual({ kind: 'stop' });
    for (const state of ['stopped', 'paused', 'missing', 'unhealthy', 'unknown', undefined] as const) {
      expect(runtimeToggle({ setup: 'set-up', state, jobs: [] })).toEqual({ kind: 'start' });
    }
  });

  it('runtimeToggle: a start, stop or restart job makes it busy (even behind a newer job); any other job blocks it, named', () => {
    const busy = (kind: string) => runtimeToggle({ setup: 'set-up', state: 'running', jobs: [job(kind)] });
    expect(busy('runtime.start')).toEqual({ kind: 'busy', verb: 'Starting' });
    expect(busy('runtime.stop')).toEqual({ kind: 'busy', verb: 'Stopping' });
    expect(busy('runtime.restart')).toEqual({ kind: 'busy', verb: 'Restarting' });
    const push = job('sync.push', { title: 'Push files and database to production' });
    expect(runtimeToggle({ setup: 'set-up', state: 'stopped', jobs: [push, job('runtime.start')] })).toEqual({ kind: 'busy', verb: 'Starting' });
    expect(runtimeToggle({ setup: 'set-up', state: 'running', jobs: [push] })).toEqual({ kind: 'stop', blockedBy: 'Push files and database to production' });
    expect(runtimeToggle({ setup: 'set-up', state: 'stopped', jobs: [job('site.adopt', { title: 'Re-import the database' }), push] })).toEqual({
      kind: 'start',
      blockedBy: 'Re-import the database',
    });
    // Not set up wins: a Local import being set up shows no Start/Stop.
    expect(runtimeToggle({ setup: 'not-set-up', state: 'stopped', jobs: [job('site.adopt')] })).toEqual({ kind: 'none' });
  });

  it('accessible name and tooltip: "Start <site>" / "Stop <site>", the busy verb, or the job holding the site', () => {
    const name = (t: Exclude<RuntimeToggle, { kind: 'none' }>) => [runtimeToggleName(t, 'Atelier Nord'), runtimeToggleTitle(t, 'Atelier Nord')];
    expect(name({ kind: 'start' })).toEqual(['Start Atelier Nord', 'Start Atelier Nord']);
    expect(name({ kind: 'stop' })).toEqual(['Stop Atelier Nord', 'Stop Atelier Nord']);
    expect(name({ kind: 'busy', verb: 'Stopping' })).toEqual(['Stopping Atelier Nord…', 'Stopping Atelier Nord…']);
    expect(name({ kind: 'stop', blockedBy: 'Pull files from staging' })).toEqual(['Stop Atelier Nord', 'Wait for “Pull files from staging” to finish.']);
  });
});

type ActionItem = Extract<ContextMenuItem, { click: () => void }>;

async function menuService(opts: { running?: string[]; setup?: Record<string, 'set-up' | 'not-set-up'> } = {}) {
  const shown: ContextMenuItem[][] = [];
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')],
    popupMenu: (items) => shown.push(items),
    ...(opts.running ? { running: opts.running } : {}),
    ...(opts.setup ? { setup: opts.setup } : {}),
  });
  const menu = async (siteId: string) => {
    await t.service.sites.showMenu(siteId);
    return shown.at(-1)!;
  };
  const summary = (items: ContextMenuItem[]) => items.map((i) => ('click' in i ? `${i.label}${i.enabled === false ? ' (disabled)' : ''}` : 'label' in i ? i.label : '—'));
  const item = (items: ContextMenuItem[], id: ActionItem['id']) => items.find((i): i is ActionItem => i.id === id)!;
  const status = async (siteId: string) => (await t.service.runtime.statusAll())[siteId]?.state;
  /** A foreground job holding the site until `release()` (the per-site lock every site job shares). */
  const hold = (siteId: string, kind: string, title: string) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = t.service.hub.run({ kind, title, meta: { siteId, action: 'push' }, exclusiveKey: siteJobKey(siteId) }, () => gate);
    return {
      release: async () => {
        release();
        await held.done;
      },
    };
  };
  return { ...t, menu, summary, item, status, hold };
}

describe('sidebar Start/Stop: row context menu (main)', () => {
  it('a stopped site: Start, then the favorite item; Start runs the runtime job, after which the menu offers Stop', async () => {
    const t = await menuService();
    const items = await t.menu('site_acme');
    expect(t.summary(items)).toEqual(['Start', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    expect(items.map((i) => i.id)).toEqual(['runtime-start', 'separator', 'favorite-add', 'separator', 'site-icon-refresh']);
    t.item(items, 'runtime-start').click();
    await vi.waitFor(async () => expect(await t.status('site_acme')).toBe('running'));
    expect(t.service.hub.list().filter((j) => j.kind === 'runtime.start' && j.meta?.siteId === 'site_acme')).toHaveLength(1);
    expect(t.summary(await t.menu('site_acme'))).toEqual(['Stop', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
  });

  it('a running site: Stop stops it (the same job as the header button)', async () => {
    const t = await menuService({ running: ['site_beta'] });
    const items = await t.menu('site_beta');
    expect(t.summary(items)).toEqual(['Stop', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    t.item(items, 'runtime-stop').click();
    await vi.waitFor(async () => expect(await t.status('site_beta')).toBe('stopped'));
    const stop = t.service.hub.list().find((j) => j.kind === 'runtime.stop');
    expect(stop).toMatchObject({ title: 'Stop Beta', meta: { siteId: 'site_beta', action: 'stop' }, status: 'succeeded' });
  });

  it('not set up: no Start/Stop, only the favorite item', async () => {
    const t = await menuService({ setup: { site_beta: 'not-set-up' } });
    expect(t.summary(await t.menu('site_beta'))).toEqual(['Add to Favorites', '—', 'Refresh Site Icon']);
  });

  it('while another job holds the site: greyed out, and a click (menu built before) starts nothing', async () => {
    const t = await menuService();
    const held = t.hold('site_acme', 'sync.push', 'Push files to production');
    const items = await t.menu('site_acme');
    expect(t.summary(items)).toEqual(['Start (disabled)', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    t.item(items, 'runtime-start').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.service.hub.list().filter((j) => j.kind.startsWith('runtime.'))).toHaveLength(0);
    // Another site is not held; a background job (preview) holds nothing.
    expect(t.summary(await t.menu('site_beta'))).toEqual(['Start', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    await held.release();
    const preview = t.hold('site_acme', 'sync.plan', 'Preview push to production');
    expect(t.summary(await t.menu('site_acme'))).toEqual(['Start', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    await preview.release();
  });

  it('while the site starts or stops: the busy verb, greyed out', async () => {
    const t = await menuService();
    const starting = t.hold('site_acme', 'runtime.start', 'Start Acme');
    expect(t.summary(await t.menu('site_acme'))).toEqual(['Starting… (disabled)', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    await starting.release();
    const stopping = t.hold('site_acme', 'runtime.stop', 'Stop Acme');
    expect(t.summary(await t.menu('site_acme'))).toEqual(['Stopping… (disabled)', '—', 'Add to Favorites', '—', 'Refresh Site Icon']);
    await stopping.release();
  });

  it('a Start clicked after the site started meanwhile does nothing (main checks again on click)', async () => {
    const t = await menuService();
    const items = await t.menu('site_acme');
    await t.service.runtime.start('site_acme');
    await vi.waitFor(async () => expect(await t.status('site_acme')).toBe('running'));
    t.item(items, 'runtime-start').click();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.service.hub.list().filter((j) => j.kind.startsWith('runtime.'))).toHaveLength(1);
    expect(await t.status('site_acme')).toBe('running');
  });

  it('native template: separators as separators, items enabled unless greyed out, clicks kept', async () => {
    const { contextMenuTemplate } = await import('../src/main/menu.js');
    const click = vi.fn();
    const template = contextMenuTemplate([
      { id: 'runtime-start', label: 'Start', enabled: false, click },
      { id: 'separator', type: 'separator' },
      { id: 'favorite-add', label: 'Add to Favorites', click },
    ]);
    expect(template).toEqual([
      { id: 'runtime-start', label: 'Start', enabled: false, click },
      { type: 'separator' },
      { id: 'favorite-add', label: 'Add to Favorites', enabled: true, click },
    ]);
  });
});
