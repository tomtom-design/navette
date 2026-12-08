/*
 * The packaged release build: `pnpm --filter desktop e2e:packaged` runs `release:build:unsigned`
 * first (release/mac-arm64/Navette.app: fused, sealed ad hoc). Its fuses and its debug-switch guard
 * keep Playwright's Electron driver out (no --inspect, no CDP), so this is a smoke without a
 * debugging protocol:
 * - fuses:check reads the fuse policy back (and fails on the unfused dev Electron: negative control);
 *   the bundle passes `codesign --verify --strict` with an ad hoc signature;
 * - the app starts on scratch data with the demo backend and every debugging switch it must refuse
 *   (NAVETTE_DEBUG_PORT, --remote-debugging-port, --remote-debugging-pipe, --inspect): it logs its
 *   readiness line ("background launch ready", src/main/index.ts), nothing listens, the pipe stays
 *   silent, it never shows a window, a Dock icon or focus, and it quits cleanly on SIGTERM;
 * - control: the unpackaged build does open the same endpoints, so the probes would notice.
 * - the updater stays off in a background launch: its log line names the reason, electron-updater is
 *   never loaded, nothing asks GitHub (the bundle does carry the release feed, app-update.yml).
 * Every launch runs in the background (NAVETTE_BACKGROUND=1, from an LSUIElement copy of the bundle:
 * lib/background-app.ts). Packaged launches go through lib/packaged-app.ts, which also passes
 * --use-mock-keychain: with the cookie encryption fuse, Chromium would otherwise read or create a
 * "Navette Safe Storage" item in the login Keychain (and macOS could prompt for it).
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { expect, test } from '@playwright/test';
import { PACKAGED_APP, packagedAppBuilt, packagedLaunch } from './lib/packaged-app.ts';
import { APP_DIR, appEnv, assertBuilt, createScratchRoot, electronBinary, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

const FUSES_CHECK = path.join(APP_DIR, 'scripts', 'fuses-check.js');
const READY_RE = /\[navette\] background launch ready: window loaded \(packaged\)/;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === 'object' ? resolve(addr.port) : reject(new Error('no port'))));
    });
  });
}

async function cdpAnswers(port: number, host = '127.0.0.1'): Promise<boolean> {
  try {
    return (await fetch(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

/** Whether anything accepts a TCP connection on 127.0.0.1:port. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    const done = (v: boolean) => {
      socket.destroy();
      resolve(v);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}

/** This Mac's first non-loopback IPv4 address, if any (to prove the port is loopback-only). */
function lanAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flat()
    .find((i) => i?.family === 'IPv4' && !i.internal)?.address;
}

interface Launch {
  child: ChildProcess;
  output: () => string;
  /** CDP over --remote-debugging-pipe: what the app wrote to fd 4 after a request on fd 3. */
  pipeAnswer: (waitMs: number) => Promise<string>;
}

/** Spawn with fds 3/4 as pipes (the --remote-debugging-pipe transport), stdout/stderr captured. */
function launch(executable: string, args: string[], env: Record<string, string>, pids: Set<number>): Launch {
  const child = spawn(executable, args, { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
  if (child.pid) pids.add(child.pid);
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  let answer = '';
  (child.stdio[4] as Readable | null)?.on('data', (d: Buffer) => (answer += d.toString()));
  (child.stdio[3] as Writable | null)?.on('error', () => undefined);
  return {
    child,
    output: () => output,
    pipeAnswer: async (waitMs) => {
      (child.stdio[3] as Writable | null)?.write(`${JSON.stringify({ id: 1, method: 'Browser.getVersion' })}\0`);
      await new Promise((r) => setTimeout(r, waitMs));
      return answer;
    },
  };
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** SIGTERM, then the exit code (null + 'killed' after 10 s). */
async function quit(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  if (exited(child)) return { code: child.exitCode, signal: child.signalCode };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, signal: 'killed after 10 s' });
    }, 10_000);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.kill('SIGTERM');
  });
}

async function waitForReady(l: Launch): Promise<void> {
  await expect
    .poll(() => (exited(l.child) ? `exited (${l.child.exitCode ?? l.child.signalCode}): ${l.output()}` : READY_RE.test(l.output())), { timeout: 30_000 })
    .toBe(true);
}

let scratch: Scratch;

test.beforeAll(async () => {
  scratch = scratchLayout(await createScratchRoot('navette-packaged-'));
  await seedScratch(scratch);
});

test.afterAll(async () => {
  if (scratch) await rm(scratch.root, { recursive: true, force: true });
});

test('control: the unpackaged build opens CDP on NAVETTE_DEBUG_PORT, loopback only', async () => {
  assertBuilt();
  const port = await freePort();
  const l = launch(electronBinary(), [APP_DIR], appEnv(scratch, { NAVETTE_DEBUG_PORT: String(port) }), new Set());
  try {
    await expect.poll(() => cdpAnswers(port), { timeout: 20_000 }).toBe(true);
    const lan = lanAddress();
    if (lan) expect(await cdpAnswers(port, lan)).toBe(false);
  } finally {
    // Awaited: the next launch on this scratch data needs the single-instance lock.
    await quit(l.child);
  }
});

test('control: the unpackaged build honours --remote-debugging-pipe and --inspect', async () => {
  assertBuilt();
  const inspectPort = await freePort();
  const l = launch(electronBinary(), [APP_DIR, '--remote-debugging-pipe', `--inspect=127.0.0.1:${inspectPort}`], appEnv(scratch), new Set());
  try {
    await expect.poll(() => listening(inspectPort), { timeout: 20_000 }).toBe(true);
    expect(await l.pipeAnswer(3000)).toContain('"protocolVersion"');
  } finally {
    await quit(l.child);
  }
});

test.describe('packaged release app', () => {
  test.beforeEach(() => {
    test.skip(!packagedAppBuilt(), `no packaged app at ${PACKAGED_APP}: pnpm --filter desktop release:build:unsigned`);
  });

  test('fuses:check passes on it (and fails on the unfused dev Electron); sealed ad hoc', () => {
    const ok = spawnSync(process.execPath, [FUSES_CHECK, PACKAGED_APP], { encoding: 'utf8' });
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    for (const fuse of ['RunAsNode', 'EnableCookieEncryption', 'EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments', 'EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar']) {
      expect(ok.stdout).toMatch(new RegExp(`${fuse}\\s+\\S+\\s+expected \\S+\\s+ok`));
    }
    const devElectron = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'Electron.app');
    const bad = spawnSync(process.execPath, [FUSES_CHECK, devElectron], { encoding: 'utf8' });
    expect(bad.status, bad.stdout + bad.stderr).toBe(1);
    expect(bad.stdout).toMatch(/RunAsNode\s+on\s+expected off\s+MISMATCH/);

    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', PACKAGED_APP], { encoding: 'utf8' });
    expect(verify.status, verify.stderr).toBe(0);
    const info = spawnSync('/usr/bin/codesign', ['-dv', PACKAGED_APP], { encoding: 'utf8' });
    expect(info.stderr).toMatch(/^Identifier=app\.navette\.desktop$/m);
    expect(info.stderr).toMatch(/^Signature=adhoc$/m);
  });

  test('starts invisibly and refuses NAVETTE_DEBUG_PORT, --remote-debugging-port and --inspect', async () => {
    const [envPort, cliPort, inspectPort] = [await freePort(), await freePort(), await freePort()];
    const pids = new Set<number>();
    const visibility = new VisibilityWatch(() => [...pids], 300).start();
    const packaged = packagedLaunch([`--remote-debugging-port=${cliPort}`, `--inspect=127.0.0.1:${inspectPort}`]);
    const l = launch(packaged.executable, packaged.args, appEnv(scratch, { NAVETTE_DEBUG_PORT: String(envPort) }), pids);
    try {
      await waitForReady(l);
      expect(l.output()).toMatch(/debugging refused, ignoring --remote-debugging-port, --inspect/);
      expect(l.output()).not.toMatch(/DevTools listening|Debugger listening/);
      for (const port of [envPort, cliPort, inspectPort]) expect(await listening(port), `port ${port}`).toBe(false);
      await visibility.tick();
      const report = await visibility.stop();
      expect(report.samples).toBeGreaterThan(1);
      expect(report.findings, formatReport(report)).toEqual([]);
      expect(await quit(l.child)).toEqual({ code: 0, signal: null });
    } finally {
      await visibility.stop();
      await quit(l.child);
    }
  });

  test('refuses --remote-debugging-pipe', async () => {
    const pids = new Set<number>();
    const packaged = packagedLaunch(['--remote-debugging-pipe']);
    const l = launch(packaged.executable, packaged.args, appEnv(scratch), pids);
    try {
      await waitForReady(l);
      expect(l.output()).toMatch(/debugging refused, ignoring --remote-debugging-pipe/);
      expect(await l.pipeAnswer(3000)).toBe('');
      expect(exited(l.child)).toBe(false);
    } finally {
      await quit(l.child);
    }
  });

  test('the updater stays off in a background launch: no electron-updater, no GitHub request', async () => {
    // The release build carries electron-builder's feed (GitHub Releases), so only the launch mode keeps it off.
    const feed = await readFile(path.join(PACKAGED_APP, 'Contents', 'Resources', 'app-update.yml'), 'utf8');
    expect(feed).toMatch(/^provider: github$/m);
    const packaged = packagedLaunch();
    const l = launch(packaged.executable, packaged.args, appEnv(scratch), new Set());
    try {
      await waitForReady(l);
      // Packaged with a feed (no `unpackaged`, no `no-feed`): off because of NAVETTE_BACKGROUND=1 (and the
      // demo engines every test launch uses; background alone is enough: test/updater.test.ts).
      expect(l.output()).toMatch(/^\[navette\] updater disabled: demo, background$/m);
      // electron-updater logs every step it takes ("Checking for update", feed URLs): it never ran.
      expect(l.output()).not.toMatch(/electron-updater|updater enabled|Checking for update/);
      expect(await quit(l.child)).toEqual({ code: 0, signal: null });
    } finally {
      await quit(l.child);
    }
  });
});
