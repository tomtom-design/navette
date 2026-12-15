import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchMode, loginShellPlan } from '../src/main/launch-mode.js';
import {
  cleanPathDirs,
  describeLoginPath,
  fallbackLoginPath,
  LOGIN_PATH_COMMAND,
  LOGIN_PATH_RETRY_TIMEOUT_MS,
  LOGIN_PATH_TIMEOUT_MS,
  LOGIN_PATH_MARKER_END as END,
  LOGIN_PATH_MARKER_START as START,
  LOGIN_PATH_MAX_DIRS,
  LoginPathCache,
  loginPathReader,
  loginShellFile,
  parseMarkedPath,
  resolveLoginPath,
} from '../src/main/login-path.js';
import type { LoginPath, LoginPathDeps, ShellChild } from '../src/main/login-path.js';

/** Folders that "exist" for these tests (nothing here touches the real disk). */
const EXISTING = new Set([
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/home/example/.nvm/versions/node/v22.12.0/bin',
  '/home/example/.local/bin',
  '/with space/bin',
]);
const isDir = (p: string) => Promise.resolve(EXISTING.has(p));

/** A child process stand-in: stdout/stderr streams, exit/close events, kill() recorded. */
class FakeChild extends EventEmitter implements ShellChild {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: Array<NodeJS.Signals | undefined> = [];
  /** Ignores kill() (keeps running, as a hung profile might until its group goes). */
  stubborn = false;
  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    if (!this.stubborn && this.exitCode === null && this.signalCode === null) this.exitWith(null, signal ?? 'SIGTERM');
    return true;
  }
  print(text: string): void {
    this.stdout.write(text);
  }
  exitWith(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('close', code, signal));
  }
}

interface SpawnCall {
  file: string;
  args: readonly string[];
  options: SpawnOptions;
}

/** Deps whose spawn hands out a FakeChild driven by `script` (called right after the listeners are attached). */
function fakeDeps(script: (child: FakeChild) => void, extra: Partial<LoginPathDeps> = {}) {
  const calls: SpawnCall[] = [];
  const groupKills: Array<[number, NodeJS.Signals]> = [];
  const children: FakeChild[] = [];
  const deps: LoginPathDeps = {
    spawn: (file, args, options) => {
      calls.push({ file, args, options });
      const child = new FakeChild();
      children.push(child);
      setImmediate(() => script(child));
      return child;
    },
    killGroup: (pid, signal) => {
      groupKills.push([pid, signal]);
    },
    isDir,
    env: {
      HOME: '/home/example',
      USER: 'example',
      LANG: 'fr_CA.UTF-8',
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/zsh',
      SECRET_TOKEN: 'never-passed-on',
      NODE_OPTIONS: '--require /tmp/evil.js',
    },
    account: () => ({ shell: '/bin/zsh', homedir: '/home/example', username: 'example' }),
    ...extra,
  };
  return { deps, calls, groupKills, children };
}

const LOGIN_PATH = '/home/example/.nvm/versions/node/v22.12.0/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';

afterEach(() => {
  vi.useRealTimers();
});

describe('parseMarkedPath', () => {
  it('reads only what is between the markers, whatever profiles print around them', () => {
    const noisy = [
      'Last login: Tue Dec  9 09:12:44 on ttys003',
      '\u001b[1;32mWelcome back!\u001b[0m  PATH=/fake/should/not/count',
      `fortune: ${START.slice(0, 10)} half a marker`,
      `${START}/a/bin:/b/bin${END}`,
      'logout noise',
    ].join('\n');
    expect(parseMarkedPath(noisy)).toBe('/a/bin:/b/bin');
  });

  it('takes the last start marker before the first end marker', () => {
    expect(parseMarkedPath(`${START}junk ${START}/x:/y${END} tail ${END}`)).toBe('/x:/y');
  });

  it('is undefined without both markers, or with the end before the start', () => {
    expect(parseMarkedPath('')).toBeUndefined();
    expect(parseMarkedPath('/usr/bin:/bin')).toBeUndefined();
    expect(parseMarkedPath(`${START}/usr/bin`)).toBeUndefined();
    expect(parseMarkedPath(`/usr/bin${END}`)).toBeUndefined();
    expect(parseMarkedPath(`${END}/usr/bin${START}`)).toBeUndefined();
  });

  it('keeps an empty PATH as empty', () => {
    expect(parseMarkedPath(`${START}${END}`)).toBe('');
  });
});

describe('cleanPathDirs', () => {
  it('keeps absolute, existing folders in order; drops relative, missing and empty entries', async () => {
    expect(await cleanPathDirs('bin:./node_modules/.bin::/usr/bin:/missing/bin:~/bin:/bin:.', isDir)).toEqual(['/usr/bin', '/bin']);
  });

  it('deduplicates, also across trailing slashes and dot segments', async () => {
    expect(await cleanPathDirs('/usr/bin:/usr/bin/:/usr/./bin:/opt/homebrew/bin:/usr/bin', isDir)).toEqual(['/usr/bin', '/opt/homebrew/bin']);
  });

  it('drops entries with control characters (a newline inside PATH)', async () => {
    expect(await cleanPathDirs('/usr/bin\n:/bin:/usr/local/bin\u0000', isDir)).toEqual(['/bin']);
  });

  it('keeps folders with spaces', async () => {
    expect(await cleanPathDirs('/with space/bin:/bin', isDir)).toEqual(['/with space/bin', '/bin']);
  });

  it('caps the number of folders', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `/d${i}`).join(':');
    const dirs = await cleanPathDirs(many, () => Promise.resolve(true));
    expect(dirs).toHaveLength(LOGIN_PATH_MAX_DIRS);
    expect(dirs[0]).toBe('/d0');
  });
});

describe('loginShellFile', () => {
  it("uses the account's zsh or bash, else $SHELL's, else /bin/zsh", () => {
    expect(loginShellFile(['/bin/bash', '/bin/zsh'])).toBe('/bin/bash');
    expect(loginShellFile(['/opt/homebrew/bin/zsh'])).toBe('/opt/homebrew/bin/zsh');
    expect(loginShellFile(['/opt/homebrew/bin/fish', '/bin/bash'])).toBe('/bin/bash');
    expect(loginShellFile(['/opt/homebrew/bin/fish'])).toBe('/bin/zsh');
    expect(loginShellFile([null, undefined, ''])).toBe('/bin/zsh');
    // Relative or odd values are never spawned.
    expect(loginShellFile(['zsh', 'bin/bash', '/bin/zsh -c evil', '/tmp/zsh\n'])).toBe('/bin/zsh');
  });
});

describe('LOGIN_PATH_COMMAND', () => {
  // A plain, non-login, non-interactive shell (no profile read): checks how the command expands, nothing else.
  const run = (file: string, args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile(file, args, { env: { PATH: '/usr/bin:/bin:/with space/bin' }, timeout: 5000 }, (err, stdout) => (err ? reject(new Error(err.message)) : resolve(stdout)));
    });

  it.each([
    ['/bin/sh', ['-c', LOGIN_PATH_COMMAND]],
    ['/bin/zsh', ['-f', '-c', LOGIN_PATH_COMMAND]],
    ['/bin/bash', ['--norc', '--noprofile', '-c', LOGIN_PATH_COMMAND]],
  ])('prints PATH between the markers (%s)', async (file, args) => {
    if (!existsSync(file)) return;
    expect(parseMarkedPath(await run(file, args))).toBe('/usr/bin:/bin:/with space/bin');
  });
});

describe('resolveLoginPath', () => {
  it('spawns the login shell once: fixed -ilc command, stdin closed, own session, minimal env', async () => {
    const { deps, calls } = fakeDeps((c) => {
      c.print(`Last login: yesterday\n${START}${LOGIN_PATH}${END}`);
      c.exitWith(0);
    });
    const lp = await resolveLoginPath(deps);
    expect(lp).toMatchObject({ source: 'login-shell', shell: 'zsh' });
    expect(lp.dirs).toEqual(['/home/example/.nvm/versions/node/v22.12.0/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.file).toBe('/bin/zsh');
    expect(call!.args).toEqual(['-ilc', LOGIN_PATH_COMMAND]);
    expect(LOGIN_PATH_COMMAND).toBe(`printf "%s" "${START}\${PATH}${END}"`);
    expect(call!.options).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'], detached: true, shell: false, cwd: '/home/example' });
    // T183: no windowsHide (macOS-only no-op; with detached it matches the malware scanner's IOC-SPAWN-DETACHED-TRIPLE).
    expect(call!.options).not.toHaveProperty('windowsHide');
    // Who and where only: no PATH, no secrets, no NODE_OPTIONS from Navette's environment.
    expect(call!.options.env).toEqual({
      HOME: '/home/example',
      USER: 'example',
      LOGNAME: 'example',
      SHELL: '/bin/zsh',
      TERM: 'dumb',
      LANG: 'fr_CA.UTF-8',
      DISABLE_AUTO_UPDATE: 'true',
    });
  });

  it("asks the user's bash when that is their shell; /bin/zsh for fish", async () => {
    const bash = fakeDeps((c) => {
      c.print(`${START}/usr/bin${END}`);
      c.exitWith(0);
    }, { account: () => ({ shell: '/bin/bash', homedir: '/home/example', username: 'example' }) });
    expect(await resolveLoginPath(bash.deps)).toMatchObject({ source: 'login-shell', shell: 'bash', dirs: ['/usr/bin'] });
    expect(bash.calls[0]!.file).toBe('/bin/bash');
    expect(bash.calls[0]!.options.env).toMatchObject({ SHELL: '/bin/bash' });

    const fish = fakeDeps((c) => {
      c.print(`${START}/usr/bin${END}`);
      c.exitWith(0);
    }, { account: () => ({ shell: '/opt/homebrew/bin/fish' }), env: { HOME: '/home/example', USER: 'example', SHELL: '/opt/homebrew/bin/fish' } });
    await resolveLoginPath(fish.deps);
    expect(fish.calls[0]!.file).toBe('/bin/zsh');
  });

  it('reads markers split across chunks', async () => {
    const { deps } = fakeDeps((c) => {
      const text = `noise ${START}/usr/local/bin:/usr/bin${END} more`;
      for (let i = 0; i < text.length; i += 7) c.print(text.slice(i, i + 7));
      c.exitWith(0);
    });
    expect((await resolveLoginPath(deps)).dirs).toEqual(['/usr/local/bin', '/usr/bin']);
  });

  it('answers as soon as the markers arrive, then ends the group if the shell lingers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { deps, children, groupKills } = fakeDeps((c) => c.print(`${START}/usr/bin${END}`));
    const lp = await resolveLoginPath(deps);
    expect(lp).toMatchObject({ source: 'login-shell', dirs: ['/usr/bin'] });
    expect(children[0]!.kills).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(groupKills).toEqual([[4242, 'SIGKILL']]);
  });

  it('falls back (process PATH + Homebrew) when the shell prints no markers', async () => {
    const { deps } = fakeDeps((c) => {
      c.print('oh-my-zsh: something went wrong\n/usr/bin:/bin\n');
      c.exitWith(1);
    });
    const lp = await resolveLoginPath(deps);
    expect(lp).toMatchObject({ source: 'fallback', reason: 'zsh exited without printing PATH (exit code 1)' });
    expect(lp.dirs).toEqual(['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin']);
  });

  it('falls back when PATH holds no usable folder', async () => {
    const { deps } = fakeDeps((c) => {
      c.print(`${START}relative:/missing${END}`);
      c.exitWith(0);
    });
    expect(await resolveLoginPath(deps)).toMatchObject({ source: 'fallback', reason: 'zsh printed no usable folder in PATH' });
  });

  it('times out: kills the shell and its process group, then falls back with the reason', async () => {
    // A profile that hangs (waits on the network, a prompt…): prints a little, never the markers.
    const { deps, children, groupKills } = fakeDeps((c) => c.print('Updating plugins…\n'), { timeoutMs: 60 });
    const t0 = Date.now();
    const lp = await resolveLoginPath(deps);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(lp).toMatchObject({ source: 'fallback', reason: 'zsh did not answer within 60 ms', timedOut: true });
    expect(lp.dirs).toEqual(['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin']);
    expect(groupKills).toEqual([[4242, 'SIGKILL']]);
    expect(children[0]!.kills).toEqual(['SIGKILL']);
  });

  it('a late answer after the timeout changes nothing', async () => {
    const { deps } = fakeDeps(
      (c) => {
        c.stubborn = true;
        setTimeout(() => {
          c.print(`${START}/usr/bin${END}`);
          c.exitWith(0);
        }, 80);
      },
      { timeoutMs: 30 },
    );
    const lp = await resolveLoginPath(deps);
    expect(lp).toMatchObject({ source: 'fallback', reason: 'zsh did not answer within 30 ms' });
    await new Promise((r) => setTimeout(r, 120));
    expect(lp.source).toBe('fallback');
  });

  it('falls back when the shell cannot start (missing binary, spawn throwing)', async () => {
    const enoent = fakeDeps((c) => c.emit('error', Object.assign(new Error('spawn /bin/zsh ENOENT'), { code: 'ENOENT' })));
    expect(await resolveLoginPath(enoent.deps)).toMatchObject({ source: 'fallback', reason: 'zsh could not start (ENOENT)' });

    const throwing = fakeDeps(() => undefined, {
      spawn: () => {
        throw Object.assign(new Error('nope'), { code: 'EAGAIN' });
      },
    });
    expect(await resolveLoginPath(throwing.deps)).toMatchObject({ source: 'fallback', reason: 'zsh could not start (EAGAIN)' });
  });
});

describe('fallbackLoginPath', () => {
  it('is the process PATH, then Homebrew’s folders, cleaned and deduplicated', async () => {
    const lp = await fallbackLoginPath('/usr/local/bin:/usr/bin:relative:/missing', 'test', { isDir });
    expect(lp).toMatchObject({ source: 'fallback', reason: 'test', dirs: ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin'] });
    expect((await fallbackLoginPath(undefined, 'none', { isDir })).dirs).toEqual(['/opt/homebrew/bin', '/usr/local/bin']);
  });
});

describe('loginShellPlan + loginPathReader: who reads the login shell', () => {
  const plan = (env: NodeJS.ProcessEnv, isPackaged = false) => loginShellPlan(launchMode({ isPackaged, env }), env);

  it('a launch a person made reads it; background launches and screenshot mode never do', () => {
    expect(plan({})).toEqual({ kind: 'shell' });
    expect(plan({}, true)).toEqual({ kind: 'shell' });
    expect(plan({ NAVETTE_BACKGROUND: '1' })).toEqual({ kind: 'fallback', reason: 'not read in a background launch' });
    expect(plan({ NAVETTE_BACKGROUND: '1' }, true)).toEqual({ kind: 'fallback', reason: 'not read in a background launch' });
    expect(plan({ NAVETTE_SCREENSHOT_DIR: '/tmp/shots' })).toEqual({ kind: 'fixture' });
    // NAVETTE_LOGIN_SHELL=1 forces it for a manual check of a background launch; never in screenshot mode.
    expect(plan({ NAVETTE_BACKGROUND: '1', NAVETTE_LOGIN_SHELL: '1' })).toEqual({ kind: 'shell' });
    expect(plan({ NAVETTE_SCREENSHOT_DIR: '/tmp/shots', NAVETTE_LOGIN_SHELL: '1' })).toEqual({ kind: 'fixture' });
    expect(plan({ NAVETTE_LOGIN_SHELL: '0' })).toEqual({ kind: 'fallback', reason: 'not read: NAVETTE_LOGIN_SHELL=0' });
    expect(plan({ NAVETTE_LOGIN_SHELL: 'maybe' })).toEqual({ kind: 'shell' });
  });

  it('a background launch (agents, e2e) and screenshot mode never spawn anything', async () => {
    for (const env of [{ NAVETTE_BACKGROUND: '1' }, { NAVETTE_SCREENSHOT_DIR: '/tmp/shots' }, { NAVETTE_LOGIN_SHELL: 'off' }]) {
      const spawn = vi.fn();
      const reader = loginPathReader(plan(env), { spawn, isDir, env: { PATH: '/usr/bin' } });
      // Neither the launch read nor a re-read (it never times out, so a consumer never asks for one).
      for (const cap of [LOGIN_PATH_TIMEOUT_MS, LOGIN_PATH_RETRY_TIMEOUT_MS]) {
        const lp = await reader(cap);
        expect(lp).toMatchObject({ source: 'fallback', dirs: ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'] });
        expect(lp.timedOut).toBeUndefined();
      }
      const cache = new LoginPathCache(reader);
      await cache.start();
      await cache.get();
      await cache.refresh();
      expect(spawn).not.toHaveBeenCalled();
    }
  });

  it('a launch a person made spawns the login shell', async () => {
    const { deps, calls } = fakeDeps((c) => {
      c.print(`${START}/usr/bin${END}`);
      c.exitWith(0);
    });
    expect(await loginPathReader(plan({}), deps)(LOGIN_PATH_TIMEOUT_MS)).toMatchObject({ source: 'login-shell' });
    expect(calls).toHaveLength(1);
  });

  it('the reader passes its cap to the shell read; only a timeout is marked timedOut', async () => {
    const hung = fakeDeps((c) => c.print('Updating plugins…\n'));
    const lp = await loginPathReader(plan({}), hung.deps)(40);
    expect(lp).toMatchObject({ source: 'fallback', reason: 'zsh did not answer within 40 ms', timedOut: true });

    const noMarkers = fakeDeps((c) => c.exitWith(1));
    expect((await loginPathReader(plan({}), noMarkers.deps)(40)).timedOut).toBeUndefined();
  });
});

describe('LoginPathCache: the launch read, one longer re-read after a timeout, Read Again', () => {
  const ok = (n: number): LoginPath => ({ dirs: [`/d${n}`], source: 'login-shell', shell: 'zsh', ms: 1 });
  const timedOut = (cap: number): LoginPath => ({
    dirs: ['/usr/bin'],
    source: 'fallback',
    reason: `zsh did not answer within ${cap / 1000} s`,
    timedOut: true,
    ms: cap,
  });

  /** A read whose answers the test hands out (in call order), recording each call's cap. */
  function scriptedRead() {
    const caps: number[] = [];
    const pending: Array<(lp: LoginPath) => void> = [];
    const read = (timeoutMs: number) =>
      new Promise<LoginPath>((resolve) => {
        caps.push(timeoutMs);
        pending.push(resolve);
      });
    const answer = (i: number, lp: LoginPath) => pending[i]!(lp);
    return { read, caps, answer };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  it('startup timeout: the first consumer triggers one 15 s re-read and gets its answer, kept for everyone after', async () => {
    const r = scriptedRead();
    const reads: string[] = [];
    const cache = new LoginPathCache(r.read, { onRead: (lp, kind) => reads.push(`${kind}:${lp.source}`) });
    const launch = cache.start();
    expect(r.caps).toEqual([LOGIN_PATH_TIMEOUT_MS]);
    r.answer(0, timedOut(3000));
    expect(await launch).toMatchObject({ source: 'fallback', timedOut: true });
    await tick();
    // Nothing re-read until a consumer needs it.
    expect(r.caps).toEqual([3000]);

    const first = cache.get();
    await tick();
    expect(r.caps).toEqual([3000, LOGIN_PATH_RETRY_TIMEOUT_MS]);
    r.answer(1, ok(2));
    expect(await first).toEqual(ok(2));
    expect(await cache.get()).toEqual(ok(2));
    expect(await cache.start()).toEqual(ok(2));
    expect(r.caps).toEqual([3000, 15_000]);
    expect(reads).toEqual(['launch:fallback', 're-read:login-shell']);
  });

  it('a second consumer shares the re-read in flight (also consumers that waited on the launch read)', async () => {
    const r = scriptedRead();
    const cache = new LoginPathCache(r.read);
    void cache.start();
    // Two consumers arrive while the launch read still runs, a third once the re-read has started.
    const a = cache.get();
    const b = cache.get();
    r.answer(0, timedOut(3000));
    await tick();
    const c = cache.get();
    await tick();
    expect(r.caps).toEqual([3000, 15_000]);
    r.answer(1, ok(2));
    expect(await Promise.all([a, b, c])).toEqual([ok(2), ok(2), ok(2)]);
    expect(r.caps).toEqual([3000, 15_000]);
  });

  it('re-read timeout: its fallback is kept, with its reason, and never re-read again by a consumer', async () => {
    const r = scriptedRead();
    const cache = new LoginPathCache(r.read);
    void cache.start();
    r.answer(0, timedOut(3000));
    const first = cache.get();
    await tick();
    r.answer(1, timedOut(15_000));
    expect(await first).toMatchObject({ source: 'fallback', reason: 'zsh did not answer within 15 s', dirs: ['/usr/bin'] });
    expect(await cache.get()).toMatchObject({ reason: 'zsh did not answer within 15 s' });
    expect(r.caps).toEqual([3000, 15_000]);
    // Read Again still reads (15 s).
    const again = cache.refresh();
    expect(r.caps).toEqual([3000, 15_000, 15_000]);
    r.answer(2, ok(3));
    expect(await again).toEqual(ok(3));
    expect(await cache.get()).toEqual(ok(3));
  });

  it('no re-read when the launch read answered, or fell back for another reason than a timeout', async () => {
    for (const launch of [ok(1), { dirs: ['/usr/bin'], source: 'fallback' as const, reason: 'zsh exited without printing PATH (exit code 1)', ms: 5 }]) {
      const r = scriptedRead();
      const cache = new LoginPathCache(r.read);
      void cache.start();
      r.answer(0, launch);
      expect(await cache.get()).toEqual(launch);
      expect(await cache.get()).toEqual(launch);
      expect(r.caps).toEqual([3000]);
    }
  });

  it('Read Again always reads with 15 s, shares one in flight, and replaces the answer consumers get', async () => {
    const r = scriptedRead();
    const reads: string[] = [];
    const cache = new LoginPathCache(r.read, { onRead: (_lp, kind) => reads.push(kind) });
    void cache.start();
    r.answer(0, ok(1));
    expect(await cache.get()).toEqual(ok(1));
    const x = cache.refresh();
    const y = cache.refresh();
    const z = cache.get();
    expect(r.caps).toEqual([3000, 15_000]);
    r.answer(1, ok(2));
    expect(await Promise.all([x, y, z])).toEqual([ok(2), ok(2), ok(2)]);
    expect(reads).toEqual(['launch', 'read-again']);
  });

  it('Read Again during a launch read that then times out: consumers get the Read Again answer, no extra re-read', async () => {
    const r = scriptedRead();
    const cache = new LoginPathCache(r.read);
    void cache.start();
    const waiting = cache.get();
    const again = cache.refresh();
    r.answer(0, timedOut(3000));
    r.answer(1, ok(2));
    expect(await waiting).toEqual(ok(2));
    expect(await again).toEqual(ok(2));
    expect(r.caps).toEqual([3000, 15_000]);
  });

  it('without a launch read (the service default), get reads once and Read Again reads again', async () => {
    let n = 0;
    const read = vi.fn((cap: number) => Promise.resolve({ ...ok(++n), ms: cap }));
    const cache = new LoginPathCache(read);
    expect(await cache.get()).toMatchObject({ dirs: ['/d1'] });
    expect(await cache.get()).toMatchObject({ dirs: ['/d1'] });
    expect(await cache.refresh()).toMatchObject({ dirs: ['/d2'] });
    expect(read.mock.calls.map(([cap]) => cap)).toEqual([3000, 15_000]);
  });
});

describe('describeLoginPath', () => {
  it('logs counts and the reason, never a folder', () => {
    expect(describeLoginPath({ dirs: ['/home/example/.nvm/bin', '/usr/bin'], source: 'login-shell', shell: 'zsh', ms: 140 })).toBe(
      'host command PATH (launch) from the login shell (zsh): 2 folders in 140 ms',
    );
    expect(describeLoginPath({ dirs: ['/usr/bin'], source: 'fallback', reason: 'not read in a background launch', ms: 0 }, 're-read')).toBe(
      'host command PATH (re-read): fallback (not read in a background launch): 1 folder',
    );
  });
});
