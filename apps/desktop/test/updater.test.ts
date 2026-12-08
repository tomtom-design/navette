/*
 * Auto-update (T38): the controller's state machine and schedule with a fake updater (no
 * electron-updater, no network), the launch gate, error mapping, the restart refusal while jobs
 * run, the app-menu items, the IPC surface and the settings toggle.
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { JobSnapshot } from '@navette/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { SettingsStore } from '../src/main/service/settings.js';
import { CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS, mapUpdateError, restartCheck, updateGate, UpdateController } from '../src/main/service/updater.js';
import type { UpdateControllerOptions, UpdaterAdapter, UpdaterEvent } from '../src/main/service/updater.js';
import { UPDATE_MENU_IDS, updateMenuItems, updateMenuKey } from '../src/main/update-menu.js';
import { updateFeedFile } from '../src/main/updater-electron.js';
import type { IpcResult, NavetteService } from '../src/shared/types.js';
import { blocksUpdateRestart } from '../src/shared/updates.js';
import type { UpdateStatus } from '../src/shared/updates.js';
import { createTestService } from './helpers.js';

/** Stands in for electron-updater: each check runs `script` (emit events, throw), nothing else. */
class FakeUpdater implements UpdaterAdapter {
  checks = 0;
  installs = 0;
  script: (u: FakeUpdater) => void | Promise<void> = (u) => u.emit({ type: 'not-available' });
  private readonly listeners = new Set<(e: UpdaterEvent) => void>();

  async checkForUpdates(): Promise<unknown> {
    this.checks++;
    this.emit({ type: 'checking' });
    await this.script(this);
    return null;
  }
  quitAndInstall(): void {
    this.installs++;
  }
  onEvent(listener: (e: UpdaterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: UpdaterEvent): void {
    for (const l of this.listeners) l(e);
  }
  get subscribed(): number {
    return this.listeners.size;
  }
}

const NOW = Date.UTC(2026, 11, 8, 15, 0, 0);

function job(kind: string, status: JobSnapshot['status'] = 'running', title = `${kind} job`): JobSnapshot {
  return { id: `job_${kind.replace(/\W/g, '_')}`, kind, title, status, createdAt: NOW, lastSeq: 0 };
}

function controller(opts: Partial<UpdateControllerOptions> & { jobs?: JobSnapshot[] } = {}) {
  const adapter = new FakeUpdater();
  const statuses: UpdateStatus[] = [];
  const lines: string[] = [];
  const jobs = opts.jobs ?? [];
  const c = new UpdateController({
    currentVersion: '0.1.0',
    adapter,
    runningJobs: () => jobs,
    onStatus: (s) => statuses.push(s),
    log: (l) => lines.push(l),
    now: () => NOW,
    ...opts,
  });
  return { c, adapter, statuses, lines, jobs };
}

describe('update gate', () => {
  const person = { isPackaged: true, backend: 'real' as const, screenshot: false, background: false, hasFeed: true };

  it('enables only a packaged release build with a feed, launched by a person, on the real engines', () => {
    expect(updateGate(person)).toEqual([]);
    expect(updateGate({ ...person, isPackaged: false, hasFeed: false })).toEqual(['unpackaged']);
    expect(updateGate({ ...person, backend: 'demo' })).toEqual(['demo']);
    expect(updateGate({ ...person, background: true })).toEqual(['background']);
    expect(updateGate({ ...person, screenshot: true })).toEqual(['screenshot']);
    // `pnpm --filter desktop package` dev builds have no app-update.yml.
    expect(updateGate({ ...person, hasFeed: false })).toEqual(['no-feed']);
  });

  it('lists every reason, most specific first (the dev e2e: demo, background, unpackaged; e2e:packaged: background, demo)', () => {
    expect(updateGate({ ...person, isPackaged: false, backend: 'demo', background: true })).toEqual(['demo', 'background', 'unpackaged']);
    expect(updateGate({ ...person, backend: 'demo', background: true })).toEqual(['demo', 'background']);
  });

  it('reads the feed electron-builder writes into Contents/Resources', () => {
    expect(updateFeedFile('/Applications/Navette.app/Contents/Resources')).toBe('/Applications/Navette.app/Contents/Resources/app-update.yml');
  });
});

describe('UpdateController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('disabled: never subscribes, schedules nor checks; says why', async () => {
    const { c, adapter, lines } = controller({ disabledReasons: ['background', 'demo'] });
    c.start(true);
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect(adapter.subscribed).toBe(0);
    expect(adapter.checks).toBe(0);
    expect(lines).toEqual(['updater disabled: demo, background']);
    expect(c.status()).toMatchObject({ enabled: false, disabled: { reasons: ['demo', 'background'], message: 'Updates are off in demo mode.' }, state: { kind: 'idle' } });
    await expect(c.check()).rejects.toMatchObject({ code: 'UPDATES_DISABLED' });
    expect(() => c.restart()).toThrow(expect.objectContaining({ code: 'UPDATE_NOT_READY' }) as Error);
  });

  it('without an adapter it is disabled as an unpackaged build', () => {
    const c = new UpdateController({ currentVersion: '0.1.0', runningJobs: () => [] });
    expect(c.status()).toMatchObject({ enabled: false, disabled: { reasons: ['unpackaged'] } });
  });

  it('checks 30 s after launch, then every 6 h', async () => {
    const { c, adapter, lines } = controller();
    c.start(true);
    expect(lines).toEqual(['updater enabled: Navette 0.1.0, automatic checks on']);
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS - 1);
    expect(adapter.checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(adapter.checks).toBe(1);
    expect(c.status()).toMatchObject({ state: { kind: 'up-to-date' }, lastCheck: { at: new Date(NOW).toISOString(), result: 'up-to-date' } });
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - FIRST_CHECK_DELAY_MS);
    expect(adapter.checks).toBe(2);
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(adapter.checks).toBe(3);
    c.dispose();
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect(adapter.checks).toBe(3);
  });

  it('automatic checks off: no timer, manual checks still work; turning it on re-arms the 30 s check', async () => {
    const { c, adapter, statuses } = controller();
    c.start(false);
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS + FIRST_CHECK_DELAY_MS);
    expect(adapter.checks).toBe(0);
    expect((await c.check()).state).toEqual({ kind: 'up-to-date' });
    expect(adapter.checks).toBe(1);

    c.setAutoCheck(true);
    expect(statuses.at(-1)?.autoCheck).toBe(true);
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(adapter.checks).toBe(2);
    c.setAutoCheck(false);
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect(adapter.checks).toBe(2);
  });

  it('checking → available → downloading (whole percents) → ready; installs on quit until restarted', async () => {
    const { c, adapter, statuses, lines } = controller();
    adapter.script = (u) => u.emit({ type: 'available', version: '0.2.0' });
    c.start(true);
    const after = await c.check();
    expect(after.state).toEqual({ kind: 'available', version: '0.2.0' });
    expect(after.lastCheck).toEqual({ at: new Date(NOW).toISOString(), result: 'available', version: '0.2.0' });
    const before = statuses.length;
    adapter.emit({ type: 'progress', percent: 10.4 });
    adapter.emit({ type: 'progress', percent: 10.9 }); // same whole percent: not pushed again
    adapter.emit({ type: 'progress', percent: 55.2 });
    expect(statuses.slice(before).map((s) => s.state)).toEqual([
      { kind: 'downloading', version: '0.2.0', percent: 10 },
      { kind: 'downloading', version: '0.2.0', percent: 55 },
    ]);
    adapter.emit({ type: 'downloaded', version: '0.2.0' });
    expect(c.status()).toMatchObject({ state: { kind: 'ready', version: '0.2.0' }, restart: { allowed: true } });
    expect(lines).toContain('update v0.2.0 downloaded: installs on quit');
    // Ready: neither the 6 h timer nor Check Now asks again.
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect((await c.check()).state.kind).toBe('ready');
    expect(adapter.checks).toBe(1);
    c.restart();
    expect(adapter.installs).toBe(1);
  });

  it('a failed check is one quiet error state (reported once, even when the updater also rejects)', async () => {
    const { c, adapter, statuses } = controller();
    const err = new Error('net::ERR_INTERNET_DISCONNECTED');
    adapter.script = (u) => {
      u.emit({ type: 'error', error: err });
      throw err;
    };
    const status = await c.check();
    expect(status.state).toEqual({ kind: 'error', code: 'offline', message: 'Couldn’t reach GitHub. Navette tries again later.' });
    expect(status.lastCheck).toMatchObject({ result: 'error', message: 'Couldn’t reach GitHub. Navette tries again later.' });
    expect(statuses.filter((s) => s.state.kind === 'error')).toHaveLength(1);
    // The next check starts over.
    adapter.script = (u) => u.emit({ type: 'not-available' });
    expect((await c.check()).state).toEqual({ kind: 'up-to-date' });
  });

  it('Squirrel.Mac refusing the signature after the download turns ready into a quiet error', async () => {
    const { c, adapter } = controller();
    adapter.script = (u) => u.emit({ type: 'available', version: '0.2.0' });
    await c.check();
    adapter.emit({ type: 'downloaded', version: '0.2.0' });
    adapter.emit({ type: 'error', error: new Error('Code signature at URL file:///tmp/x/Navette.app/ did not pass validation: code failed to satisfy specified code requirement(s)') });
    expect(c.status().state).toMatchObject({ kind: 'error', code: 'bad-signature' });
    expect(c.status().restart).toBeUndefined();
    expect(() => c.restart()).toThrow(expect.objectContaining({ code: 'UPDATE_NOT_READY' }) as Error);
    expect(adapter.installs).toBe(0);
  });

  it('refuses to restart while a sync, deploy, setup or runtime job runs; allows it once they end', async () => {
    const jobs: JobSnapshot[] = [job('wpe.installs'), job('sync.push', 'running', 'Push Local → production · Acme'), job('site.deploy', 'queued')];
    const { c, adapter, statuses } = controller({ jobs });
    adapter.script = (u) => u.emit({ type: 'available', version: '0.2.0' });
    await c.check();
    adapter.emit({ type: 'downloaded', version: '0.2.0' });
    expect(c.status().restart).toEqual({ allowed: false, reason: 'Wait for “Push Local → production · Acme” and 1 more job to finish.' });
    expect(() => c.restart()).toThrow(expect.objectContaining({ code: 'UPDATE_RESTART_BLOCKED' }) as Error);
    expect(adapter.installs).toBe(0);

    // Job updates push a new status only when the restart affordance changes.
    const before = statuses.length;
    c.jobsChanged();
    expect(statuses).toHaveLength(before);
    jobs[1] = { ...jobs[1]!, status: 'succeeded' };
    jobs[2] = { ...jobs[2]!, status: 'cancelled' };
    c.jobsChanged();
    expect(statuses.at(-1)?.restart).toEqual({ allowed: true });
    c.restart();
    expect(adapter.installs).toBe(1);
  });

  it('every job kind that must not be interrupted blocks the restart; lookups do not', () => {
    for (const kind of ['sync.pull', 'sync.push', 'sync.plan', 'site.deploy', 'deploy.plan', 'site.adopt', 'runtime.start', 'runtime.stop', 'runtime.restart', 'site.runtime', 'site.create', 'import.local']) {
      expect(blocksUpdateRestart(kind), kind).toBe(true);
    }
    for (const kind of ['wpe.test', 'wpe.installs']) expect(blocksUpdateRestart(kind), kind).toBe(false);
    expect(restartCheck([job('runtime.start', 'succeeded'), job('wpe.test')])).toEqual({ allowed: true });
  });
});

describe('update error mapping', () => {
  const cases: Array<[unknown, string]> = [
    [new Error('net::ERR_INTERNET_DISCONNECTED'), 'offline'],
    [new Error('net::ERR_NAME_NOT_RESOLVED'), 'offline'],
    [Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' }), 'offline'],
    [Object.assign(new Error('HttpError: 403 Forbidden "API rate limit exceeded"'), { statusCode: 403 }), 'rate-limited'],
    [Object.assign(new Error('HttpError: 429 Too Many Requests'), { statusCode: 429 }), 'rate-limited'],
    [new Error('Code signature at URL file:///x/ did not pass validation: code object is not signed at all'), 'bad-signature'],
    [new Error('Could not get code signature for running application'), 'bad-signature'],
    [Object.assign(new Error('Unable to find latest version on GitHub'), { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' }), 'no-release'],
    [Object.assign(new Error('Cannot find latest-mac.yml in the latest release artifacts'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }), 'no-release'],
    [Object.assign(new Error('sha512 checksum mismatch, expected a, got b'), { code: 'ERR_CHECKSUM_MISMATCH' }), 'download-failed'],
    [new Error('something else'), 'unknown'],
    ['a string', 'unknown'],
  ];
  it.each(cases)('%s → %s', (err, code) => {
    const mapped = mapUpdateError(err);
    expect(mapped.code).toBe(code);
    expect(mapped.message).not.toMatch(/\n/);
    expect(mapped.message.length).toBeLessThan(100);
  });

  it('an unknown error after an update was found is a failed download', () => {
    expect(mapUpdateError(new Error('socket hang up'), { downloading: true }).code).toBe('download-failed');
  });
});

describe('app menu items', () => {
  const base: UpdateStatus = { currentVersion: '0.1.0', enabled: true, autoCheck: true, state: { kind: 'idle' } };
  const items = (status: UpdateStatus) => updateMenuItems({ status, check: vi.fn(), restart: vi.fn() });

  it('"Check for Updates…" is next to About; disabled with the reason when the updater is off or busy', () => {
    expect(items(base)).toEqual([expect.objectContaining({ id: UPDATE_MENU_IDS.check, label: 'Check for Updates…', enabled: true })]);
    const off = items({ ...base, enabled: false, disabled: { reasons: ['demo'], message: 'Updates are off in demo mode.' } });
    expect(off[0]).toMatchObject({ enabled: false, toolTip: 'Updates are off in demo mode.' });
    expect(items({ ...base, state: { kind: 'checking' } })[0]).toMatchObject({ label: 'Checking for Updates…', enabled: false });
    expect(items({ ...base, state: { kind: 'downloading', version: '0.2.0', percent: 3 } })[0]).toMatchObject({ enabled: false });
  });

  it('"Restart to Update to vX.Y.Z" once ready, disabled with the reason while a job runs', () => {
    const ready = items({ ...base, state: { kind: 'ready', version: '0.2.0' }, restart: { allowed: true } });
    expect(ready[1]).toMatchObject({ id: UPDATE_MENU_IDS.restart, label: 'Restart to Update to v0.2.0', enabled: true });
    const blocked = items({ ...base, state: { kind: 'ready', version: '0.2.0' }, restart: { allowed: false, reason: 'Wait for “Pull” to finish.' } });
    expect(blocked[1]).toMatchObject({ enabled: false, toolTip: 'Wait for “Pull” to finish.' });
  });

  it('download progress alone does not rebuild the menu', () => {
    const at = (percent: number): UpdateStatus => ({ ...base, state: { kind: 'downloading', version: '0.2.0', percent } });
    expect(updateMenuKey(at(1))).toBe(updateMenuKey(at(99)));
    expect(updateMenuKey(at(1))).not.toBe(updateMenuKey({ ...base, state: { kind: 'ready', version: '0.2.0' }, restart: { allowed: true } }));
  });
});

describe('IPC and service', () => {
  /** Records calls; every method resolves 'ok'. */
  const recording = () => {
    const calls: string[] = [];
    const ok = (name: string) => () => {
      calls.push(name);
      return Promise.resolve('ok');
    };
    const service = {
      update: { status: ok('status'), check: ok('check'), restart: ok('restart') },
      settings: { update: ok('settings.update') },
    } as unknown as NavetteService;
    return { service, calls };
  };
  const invalid = (r: IpcResult<unknown>) => !r.ok && r.error.code === 'INVALID_INPUT';

  it('update.* take no argument; the toggle is a boolean settings patch', async () => {
    const { service, calls } = recording();
    for (const m of ['update.status', 'update.check', 'update.restart'] as const) {
      expect(invalid(await dispatch(service, m, [true])), m).toBe(true);
      expect(invalid(await dispatch(service, m, [{ feed: 'https://example.com' }])), m).toBe(true);
    }
    expect(calls).toEqual([]);
    expect(invalid(await dispatch(service, 'settings.update', [{ checkForUpdates: 'yes' }]))).toBe(true);
    expect(invalid(await dispatch(service, 'settings.update', [{ checkForUpdates: true, feedUrl: 'x' }]))).toBe(true);
    for (const m of ['update.status', 'update.check', 'update.restart'] as const) expect((await dispatch(service, m, [])).ok).toBe(true);
    expect((await dispatch(service, 'settings.update', [{ checkForUpdates: false }])).ok).toBe(true);
    expect(calls).toEqual(['status', 'check', 'restart', 'settings.update']);
  });

  it('the service reports a disabled updater by default and pushes status changes', async () => {
    const t = await createTestService();
    expect(await t.service.update.status()).toMatchObject({ currentVersion: '0.0.0-test', enabled: false, disabled: { reasons: ['unpackaged'] } });
    const r = await dispatch(t.service, 'update.check', []);
    expect(r).toMatchObject({ ok: false, error: { code: 'UPDATES_DISABLED' } });
    const events: unknown[] = [];
    t.service.onEvent((e) => events.push(e));
    await t.service.settings.update({ checkForUpdates: false });
    expect(events).toContainEqual({ type: 'update-status', status: expect.objectContaining({ autoCheck: false }) as unknown });
  });
});

describe('settings: check for updates automatically', () => {
  it('defaults to on, also for a settings file written before T38; a bad value falls back to on', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-settings-'));
    const file = path.join(dir, 'desktop-settings.json');
    expect((await new SettingsStore(dir).get()).checkForUpdates).toBe(true);
    await writeFile(file, JSON.stringify({ theme: 'dark', editor: 'cursor', openAtLogin: true }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', editor: 'cursor', openAtLogin: true, checkForUpdates: true });
    await writeFile(file, JSON.stringify({ theme: 'dark', checkForUpdates: 'nope' }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', checkForUpdates: true });
    const store = new SettingsStore(dir);
    await store.update({ checkForUpdates: false });
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ checkForUpdates: false });
    expect((await new SettingsStore(dir).get()).checkForUpdates).toBe(false);
  });
});
