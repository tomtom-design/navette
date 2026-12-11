/*
 * T148 review, the window's side (renderer code, `window.navette` stubbed). The status list and health load apart:
 * when the list fails (no DDEV: `ddev list` can't run) the window still loads with health, so the checklist or the
 * banner shows instead of "Navette could not load". While a problem shows, the window asks health again when it comes
 * back to the front (the user ran the fix in Terminal); when all is green it doesn't.
 */
import type { RuntimeHealth } from '@navette/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, refreshSites } from '../src/renderer/src/lib/actions';
import { getState, setState } from '../src/renderer/src/lib/store';

const DDEV_MISSING: RuntimeHealth = {
  ok: false,
  dockerRunning: true,
  providerInstalled: false,
  problems: [{ code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' }],
};
const GREEN: RuntimeHealth = { ok: true, dockerRunning: true, providerInstalled: true, providerVersion: 'v1.25.6', problems: [] };

const listeners = new Map<string, Array<() => void>>();
let health: RuntimeHealth = DDEV_MISSING;
let healthCalls = 0;
let listFails = true;

const ok = (value: unknown) => Promise.resolve({ ok: true, value });
const failed = () => Promise.resolve({ ok: false, error: { name: 'ExecError', code: 'EXEC_SPAWN_FAILED', message: 'Failed to start: ddev: spawn ddev ENOENT' } });

beforeAll(() => {
  Object.assign(globalThis, {
    window: {
      addEventListener: (type: string, fn: () => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
      navette: {
        onEvent: () => () => undefined,
        app: { info: () => ok({ name: 'Navette', version: '0.0.0-test', backend: 'demo', screenshotMode: false }) },
        settings: { get: () => ok({}) },
        sites: { list: () => ok([]) },
        jobs: { subscribe: () => ok({ jobs: [], events: [] }) },
        setup: { states: () => ok({}) },
        update: { status: () => ok(undefined) },
        logs: { list: () => ok([]) },
        runtime: {
          statusAll: () => (listFails ? failed() : ok({})),
          health: () => {
            healthCalls++;
            return ok(health);
          },
        },
      },
    },
  });
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, 'window');
});

const focus = async () => {
  for (const fn of listeners.get('focus') ?? []) fn();
  await new Promise((r) => setTimeout(r, 0));
};

describe('T148 review: the window loads when the status list fails', () => {
  it('bootstrap ends with health in the store and no statuses (unknown), not an error', async () => {
    await expect(bootstrap()).resolves.toBeUndefined();
    expect(getState().sitesLoaded).toBe(true);
    expect(getState().health).toEqual(DDEV_MISSING);
    expect(getState().statuses).toEqual({});
  });

  it('refreshSites too (a sites-changed event, Import from Local…)', async () => {
    await expect(refreshSites()).resolves.toBeUndefined();
    expect(getState().sitesLoaded).toBe(true);
  });
});

describe('T148 review: health again when the window comes back while a problem shows', () => {
  it('a problem showing: focus asks health, and the answer replaces it', async () => {
    setState({ health: DDEV_MISSING });
    health = GREEN;
    const before = healthCalls;
    await focus();
    expect(healthCalls).toBe(before + 1);
    expect(getState().health).toEqual(GREEN);
  });

  it('all green: focus doesn’t ask (main’s own focus refresh keeps it fresh)', async () => {
    setState({ health: GREEN });
    listFails = false;
    const before = healthCalls;
    await focus();
    expect(healthCalls).toBe(before);
  });
});
