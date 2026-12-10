import { rm } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { displayDir, findInDirs, FIXTURE_HOST_TOOLS, HostTools, parseNodeVersion } from '../src/main/service/host-tools.js';
import type { HostToolsProbe, LoginPathSource } from '../src/main/service/host-tools.js';
import { LoginPathCache } from '../src/main/login-path.js';
import type { LoginPath } from '../src/main/login-path.js';
import { HOST_TOOLS_HINT } from '../src/shared/host-tools.js';
import { createTestService } from './helpers.js';

const HOME = '/home/example';
const NVM = `${HOME}/.nvm/versions/node/v22.12.0/bin`;

/** A fake disk: these files are executable, everything else is not. */
function fakeProbe(
  executables: string[],
  versionOut: string | null = 'v22.12.0\n',
): HostToolsProbe & { versionCalls: string[]; versionPaths: string[][]; checked: string[] } {
  const exe = new Set(executables);
  const versionCalls: string[] = [];
  const versionPaths: string[][] = [];
  const checked: string[] = [];
  return {
    versionCalls,
    versionPaths,
    checked,
    isExecutableFile: (file) => {
      checked.push(file);
      return Promise.resolve(exe.has(file));
    },
    version: (bin, dirs) => {
      versionCalls.push(bin);
      versionPaths.push([...dirs]);
      return Promise.resolve(versionOut ?? undefined);
    },
  };
}

function pathSource(...answers: LoginPath[]): LoginPathSource & { reads: number } {
  let i = 0;
  const src = {
    reads: 0,
    cache: new LoginPathCache(() => {
      src.reads++;
      return Promise.resolve(answers[Math.min(i++, answers.length - 1)]!);
    }),
    get: () => src.cache.get(),
    refresh: () => src.cache.refresh(),
  };
  return src;
}

const shellPath = (dirs: string[]): LoginPath => ({ dirs, source: 'login-shell', shell: 'zsh', ms: 120 });

describe('findInDirs', () => {
  it('finds the first executable in PATH order', async () => {
    const probe = fakeProbe(['/b/node', '/c/node']);
    expect(await findInDirs('node', ['/a', '/b', '/c'], probe.isExecutableFile)).toBe('/b/node');
    expect(probe.checked).toEqual(['/a/node', '/b/node']);
    expect(await findInDirs('npm', ['/a', '/b', '/c'], probe.isExecutableFile)).toBeUndefined();
    expect(await findInDirs('node', [], probe.isExecutableFile)).toBeUndefined();
  });
});

describe('displayDir', () => {
  it('shows the home folder as ~, other folders as they are', () => {
    expect(displayDir(NVM, HOME)).toBe('~/.nvm/versions/node/v22.12.0/bin');
    expect(displayDir(HOME, HOME)).toBe('~');
    expect(displayDir(NVM, `${HOME}/`)).toBe('~/.nvm/versions/node/v22.12.0/bin');
    expect(displayDir('/opt/homebrew/bin', HOME)).toBe('/opt/homebrew/bin');
    // A sibling whose name starts like the home folder is not inside it.
    expect(displayDir('/home/example2/bin', HOME)).toBe('/home/example2/bin');
    expect(displayDir('/usr/bin', '')).toBe('/usr/bin');
  });
});

describe('parseNodeVersion', () => {
  it('keeps a version only', () => {
    expect(parseNodeVersion('v22.12.0\n')).toBe('v22.12.0');
    expect(parseNodeVersion('  v24.1.0  \nextra')).toBe('v24.1.0');
    expect(parseNodeVersion('20.18.1')).toBe('v20.18.1');
    expect(parseNodeVersion('v25.0.0-nightly20261201abc')).toBe('v25.0.0-nightly20261201abc');
    expect(parseNodeVersion(undefined)).toBeUndefined();
    expect(parseNodeVersion('')).toBeUndefined();
    expect(parseNodeVersion('Welcome to nvm! v22')).toBeUndefined();
    expect(parseNodeVersion(`v1.2.3-${'x'.repeat(200)}`)).toBeUndefined();
  });
});

describe('HostTools', () => {
  it('finds node and npm in the login PATH, shows the folder with ~, runs node --version once', async () => {
    const probe = fakeProbe([`${NVM}/node`, `${NVM}/npm`, '/opt/homebrew/bin/node']);
    const tools = new HostTools({ path: pathSource(shellPath([NVM, '/opt/homebrew/bin', '/usr/bin'])), probe, home: HOME });
    const view = await tools.view();
    expect(view).toEqual({
      tools: [
        { name: 'node', dir: '~/.nvm/versions/node/v22.12.0/bin', version: 'v22.12.0' },
        { name: 'npm', dir: '~/.nvm/versions/node/v22.12.0/bin' },
      ],
      source: 'login-shell',
    });
    // Display strings only: the home folder never reaches the renderer.
    expect(JSON.stringify(view)).not.toContain(HOME);
    await tools.view();
    expect(probe.versionCalls).toEqual([`${NVM}/node`]);
    // Run with the host command PATH (shims), nothing else of Navette's.
    expect(probe.versionPaths).toEqual([[NVM, '/opt/homebrew/bin', '/usr/bin']]);
  });

  it('Read Again asks the login shell again and runs --version again', async () => {
    const probe = fakeProbe(['/opt/homebrew/bin/node', '/opt/homebrew/bin/npm', `${NVM}/node`, `${NVM}/npm`]);
    const src = pathSource(shellPath(['/opt/homebrew/bin', '/usr/bin']), shellPath([NVM, '/opt/homebrew/bin']));
    const tools = new HostTools({ path: src, probe, home: HOME });
    expect((await tools.view()).tools[0]).toMatchObject({ dir: '/opt/homebrew/bin' });
    expect(await tools.dirs()).toEqual(['/opt/homebrew/bin', '/usr/bin']);
    expect((await tools.view({ readAgain: true })).tools[0]).toMatchObject({ dir: '~/.nvm/versions/node/v22.12.0/bin' });
    expect(await tools.dirs()).toEqual([NVM, '/opt/homebrew/bin']);
    expect(src.reads).toBe(2);
    expect(probe.versionCalls).toEqual(['/opt/homebrew/bin/node', `${NVM}/node`]);
  });

  it('not found: no folder, and the fallback reason as a note', async () => {
    const probe = fakeProbe([]);
    const tools = new HostTools({
      path: pathSource({ dirs: ['/usr/bin', '/bin'], source: 'fallback', reason: 'zsh did not answer within 3 s', ms: 3000 }),
      probe,
      home: HOME,
    });
    expect(await tools.view()).toEqual({ tools: [{ name: 'node' }, { name: 'npm' }], source: 'fallback', note: 'zsh did not answer within 3 s' });
    expect(probe.versionCalls).toEqual([]);
    expect(HOST_TOOLS_HINT).toMatch(/login shell at launch/);
  });

  it('node without an answer to --version: shown without a version', async () => {
    const tools = new HostTools({ path: pathSource(shellPath(['/usr/local/bin'])), probe: fakeProbe(['/usr/local/bin/node'], null), home: HOME });
    expect((await tools.view()).tools).toEqual([{ name: 'node', dir: '/usr/local/bin' }, { name: 'npm' }]);
  });

  it('screenshot mode: fixture values, no lookup, no spawn, not even on Read Again', async () => {
    const probe = fakeProbe([`${NVM}/node`]);
    const src = pathSource(shellPath([NVM]));
    const tools = new HostTools({ path: src, probe, home: HOME, fixture: FIXTURE_HOST_TOOLS });
    expect(await tools.view()).toEqual(FIXTURE_HOST_TOOLS);
    expect(await tools.view({ readAgain: true })).toEqual(FIXTURE_HOST_TOOLS);
    expect(probe.checked).toEqual([]);
    expect(probe.versionCalls).toEqual([]);
    expect(src.reads).toBe(0);
  });
});

describe('HostTools after a launch read that timed out', () => {
  it('Settings and hostCommandPath() share the one 15 s re-read and both get its answer', async () => {
    const caps: number[] = [];
    let finishReRead: ((lp: LoginPath) => void) | undefined;
    const cache = new LoginPathCache((cap) => {
      caps.push(cap);
      if (caps.length === 1) return Promise.resolve({ dirs: ['/usr/bin'], source: 'fallback', reason: 'zsh did not answer within 3 s', timedOut: true, ms: 3000 });
      return new Promise<LoginPath>((resolve) => (finishReRead = resolve));
    });
    await cache.start();
    const probe = fakeProbe([`${NVM}/node`, `${NVM}/npm`]);
    const tools = new HostTools({ path: cache, probe, home: HOME });
    const view = tools.view();
    const dirs = tools.dirs();
    await new Promise((r) => setImmediate(r));
    expect(caps).toEqual([3000, 15_000]);
    finishReRead!(shellPath([NVM, '/usr/bin']));
    expect(await view).toMatchObject({ source: 'login-shell', tools: [{ name: 'node', dir: '~/.nvm/versions/node/v22.12.0/bin' }, { name: 'npm' }] });
    expect(await dirs).toEqual([NVM, '/usr/bin']);
    expect(caps).toEqual([3000, 15_000]);
  });
});

describe('service: settings.hostTools and hostCommandPath', () => {
  it('serves the view and the folders; IPC takes at most a Read Again flag, never a path', async () => {
    const probe = fakeProbe([`${NVM}/node`, `${NVM}/npm`]);
    const src = pathSource(shellPath([NVM, '/usr/bin']));
    const refresh = vi.spyOn(src, 'refresh');
    const t = await createTestService({ hostTools: new HostTools({ path: src, probe, home: HOME }) });
    try {
      expect(await t.service.hostCommandPath()).toEqual([NVM, '/usr/bin']);
      const view = await t.service.settings.hostTools();
      expect(view.tools[0]).toEqual({ name: 'node', dir: '~/.nvm/versions/node/v22.12.0/bin', version: 'v22.12.0' });

      expect(await dispatch(t.service, 'settings.hostTools', [])).toMatchObject({ ok: true, value: { source: 'login-shell' } });
      expect(refresh).not.toHaveBeenCalled();
      expect(await dispatch(t.service, 'settings.hostTools', [{ readAgain: true }])).toMatchObject({ ok: true });
      expect(refresh).toHaveBeenCalledTimes(1);
      for (const bad of [['/usr/bin'], [{ readAgain: false }], [{ readAgain: true, path: '/tmp' }], [{ dirs: [NVM] }], [{ readAgain: true }, 'x']]) {
        expect(await dispatch(t.service, 'settings.hostTools', bad)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      await t.service.dispose();
      await rm(t.fx.base, { recursive: true, force: true });
    }
  });

  it('without host tools from main: the process PATH fallback, never a login shell', async () => {
    const t = await createTestService();
    try {
      const dirs = await t.service.hostCommandPath();
      expect(dirs.every((d) => d.startsWith('/'))).toBe(true);
      expect(new Set(dirs).size).toBe(dirs.length);
    } finally {
      await t.service.dispose();
      await rm(t.fx.base, { recursive: true, force: true });
    }
  });
});
