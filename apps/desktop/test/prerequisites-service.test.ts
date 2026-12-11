/*
 * T148 review, main's side. On a Mac without DDEV (the ticket's own case) `ddev list` can't run, so core's statusAll
 * rejects: the window must still load (every site's state unknown) and show the checklist or the banner. Health says
 * whether Homebrew is there when a fix is a brew command (main looks for the brew binary, never runs a shell). Where
 * to get Docker Desktop and Homebrew: fixed pages main opens through the shell target, never a URL from the renderer.
 */
import { ExecError } from '@navette/core';
import type { RuntimeHealth } from '@navette/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOMEBREW_PATHS, homebrewInstalled } from '../src/main/homebrew.js';
import { dispatch, ShellTargetSchema } from '../src/main/ipc.js';
import { ShellService, TOOL_DOWNLOAD_URLS } from '../src/main/service/shell.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { createTestService, FakeShell, siteInput } from './helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const DDEV_MISSING: RuntimeHealth = {
  ok: false,
  dockerRunning: true,
  providerInstalled: false,
  problems: [{ code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' }],
};
const GREEN: RuntimeHealth = { ok: true, dockerRunning: true, providerInstalled: true, providerVersion: 'v1.25.6', problems: [] };

describe('T148 review: without DDEV, statusAll fails and the window still loads', () => {
  it('every site’s state is unknown (not missing), health still answers; the list back, the states come back', async () => {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')] });
    const events: ServiceEvent[] = [];
    t.service.onEvent((e) => events.push(e));
    const list = vi.spyOn(t.runtime, 'statusAll').mockRejectedValue(new ExecError('EXEC_SPAWN_FAILED', 'Failed to start: ddev: spawn ddev ENOENT'));
    vi.spyOn(t.runtime, 'health').mockResolvedValue(DDEV_MISSING);

    const statuses = await t.service.runtime.statusAll();
    expect(statuses).toEqual({ site_acme: { state: 'unknown' }, site_beta: { state: 'unknown' } });
    expect((await t.service.runtime.health()).problems.map((p) => p.code)).toEqual(['DDEV_NOT_INSTALLED']);
    expect(events.find((e) => e.type === 'runtime-statuses')).toEqual({ type: 'runtime-statuses', statuses: { site_acme: { state: 'unknown' }, site_beta: { state: 'unknown' } } });

    list.mockRestore();
    t.service.runtimeStates.invalidate();
    expect((await t.service.runtime.statusAll()).site_acme?.state).toBe('stopped');
  });

  it('no site yet: an empty answer, no error', async () => {
    const t = await createTestService();
    vi.spyOn(t.runtime, 'statusAll').mockRejectedValue(new ExecError('EXEC_SPAWN_FAILED', 'Failed to start: ddev: spawn ddev ENOENT'));
    await expect(t.service.runtime.statusAll()).resolves.toEqual({});
  });
});

const DOCKER_STOPPED: RuntimeHealth = {
  ok: false,
  dockerRunning: false,
  providerInstalled: true,
  providerVersion: 'v1.25.6',
  problems: [{ code: 'DOCKER_NOT_RUNNING', message: 'Docker is not running', fix: 'open -a Docker' }],
};

describe('T148 review 2: a failed list keeps what main knows, unless DDEV or Docker is down', () => {
  /** The service with Acme running and its states known (health green), events recorded from there. */
  async function known() {
    const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme'), siteInput(fx, 'beta')], running: ['site_acme'] });
    expect((await t.service.runtime.health()).ok).toBe(true);
    const before = await t.service.runtime.statusAll();
    expect(before.site_acme?.state).toBe('running');
    expect(before.site_beta?.state).toBe('stopped');
    const events: ServiceEvent[] = [];
    t.service.onEvent((e) => events.push(e));
    const statusEvents = () => events.flatMap((e) => (e.type === 'runtime-statuses' ? [e.statuses] : []));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return { t, before, statusEvents, warn };
  }

  it('health green: one list that fails (a timeout under load) changes nothing, and says why in the log', async () => {
    const { t, before, statusEvents, warn } = await known();
    vi.spyOn(t.runtime, 'statusAll').mockRejectedValueOnce(new ExecError('EXEC_TIMEOUT', 'Timed out after 60000 ms: ddev list -j'));
    t.service.runtimeStates.invalidate();
    expect(await t.service.runtime.statusAll()).toEqual(before);
    expect(statusEvents()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Timed out after 60000 ms: ddev list -j'));
  });

  it('Docker goes down: main asks the states again, the list fails, they are unknown; back up, asked again at once', async () => {
    const { t, statusEvents } = await known();
    const list = vi.spyOn(t.runtime, 'statusAll').mockRejectedValue(new ExecError('EXEC_NONZERO', 'Command failed (exit code 1): ddev list -j'));
    const health = vi.spyOn(t.runtime, 'health').mockResolvedValue(DOCKER_STOPPED);
    t.service.runtimeStates.invalidate();
    // Only health is asked (Check Again, the window back): the states follow by themselves.
    expect((await t.service.runtime.health()).dockerRunning).toBe(false);
    await vi.waitFor(() => expect(statusEvents()).toContainEqual({ site_acme: { state: 'unknown' }, site_beta: { state: 'unknown' } }));
    expect(await t.service.runtime.statusAll()).toEqual({ site_acme: { state: 'unknown' }, site_beta: { state: 'unknown' } });

    // Docker back: health green, and without anyone asking for the list, the sites leave unknown.
    list.mockRestore();
    health.mockResolvedValue(GREEN);
    t.service.runtimeStates.invalidate();
    expect((await t.service.runtime.health()).ok).toBe(true);
    await vi.waitFor(() => expect(statusEvents().at(-1)?.site_acme?.state).toBe('running'));
    expect(statusEvents().at(-1)?.site_beta?.state).toBe('stopped');
  });

  it('health unchanged or still green: no extra list', async () => {
    const { t } = await known();
    const list = vi.spyOn(t.runtime, 'statusAll');
    t.service.runtimeStates.invalidate();
    await t.service.runtime.health();
    await new Promise((r) => setTimeout(r, 5));
    expect(list).not.toHaveBeenCalled();
  });
});

describe('T148 review: Homebrew, when a fix is a brew command', () => {
  it('health says whether it is there only when a fix needs it', async () => {
    const homebrew = vi.fn(() => Promise.resolve(false));
    const t = await createTestService({ homebrew });
    const health = vi.spyOn(t.runtime, 'health').mockResolvedValue(DDEV_MISSING);
    expect(await t.service.runtime.health()).toEqual({ ...DDEV_MISSING, homebrew: false });
    expect(homebrew).toHaveBeenCalledTimes(1);

    homebrew.mockResolvedValue(true);
    t.service.runtimeStates.invalidate();
    expect((await t.service.runtime.health()).homebrew).toBe(true);

    // All green (or nothing brew installs): not asked, core's answer as it is.
    homebrew.mockClear();
    health.mockResolvedValue(GREEN);
    t.service.runtimeStates.invalidate();
    expect(await t.service.runtime.health()).toEqual(GREEN);
    expect(homebrew).not.toHaveBeenCalled();
  });

  it('no Homebrew check wired (tests, a backend without one): core’s answer as it is', async () => {
    const t = await createTestService();
    vi.spyOn(t.runtime, 'health').mockResolvedValue(DDEV_MISSING);
    expect(await t.service.runtime.health()).toEqual(DDEV_MISSING);
  });

  it('main looks for the brew binary where Homebrew installs it (Apple silicon, Intel): a file check, no shell', () => {
    expect(HOMEBREW_PATHS).toEqual(['/opt/homebrew/bin/brew', '/usr/local/bin/brew']);
    const asked: string[] = [];
    const exists = (found: string[]) => (p: string) => {
      asked.push(p);
      return found.includes(p);
    };
    expect(homebrewInstalled(exists([]))).toBe(false);
    expect(asked).toEqual(['/opt/homebrew/bin/brew', '/usr/local/bin/brew']);
    expect(homebrewInstalled(exists(['/usr/local/bin/brew']))).toBe(true);
    expect(homebrewInstalled(exists(['/opt/homebrew/bin/brew']))).toBe(true);
  });
});

describe('T148 review: Get Docker Desktop and brew.sh open fixed pages', () => {
  it('the schema takes the tool only: no URL, site or other key', () => {
    for (const tool of ['docker-desktop', 'homebrew']) expect(ShellTargetSchema.safeParse({ kind: 'toolDownload', tool }).success, tool).toBe(true);
    for (const target of [
      { kind: 'toolDownload' },
      { kind: 'toolDownload', tool: 'ddev' },
      { kind: 'toolDownload', tool: 'homebrew', url: 'https://evil.example/' },
      { kind: 'toolDownload', tool: 'homebrew', siteId: 'site_acme' },
    ]) {
      expect(ShellTargetSchema.safeParse(target).success, JSON.stringify(target)).toBe(false);
    }
  });

  it('ShellService opens exactly the fixed page, without a site; over IPC a URL smuggled in is refused', async () => {
    expect(TOOL_DOWNLOAD_URLS).toEqual({ 'docker-desktop': 'https://www.docker.com/products/docker-desktop/', homebrew: 'https://brew.sh/' });
    const adapter = new FakeShell();
    await new ShellService(adapter).open({ kind: 'toolDownload', tool: 'homebrew' }, { editorPreference: 'auto', dataDir: '/unused' });
    expect(adapter.calls).toEqual([['openExternal', 'https://brew.sh/']]);

    const { service, shell } = await createTestService();
    const refused = await dispatch(service, 'shell.open', [{ kind: 'toolDownload', tool: 'docker-desktop', url: 'https://evil.example/' }]);
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(shell.calls).toEqual([]);
    expect(await dispatch(service, 'shell.open', [{ kind: 'toolDownload', tool: 'docker-desktop' }])).toEqual({ ok: true, value: undefined });
    expect(shell.calls).toEqual([['openExternal', 'https://www.docker.com/products/docker-desktop/']]);
  });
});
