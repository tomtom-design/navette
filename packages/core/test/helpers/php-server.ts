/*
 * Shared harness for tests that spawn `php -S` (T116 item 12): PHP forks worker processes
 * (PHP_CLI_SERVER_WORKERS) that share the parent's process group, so killing only the parent's pid
 * orphans the workers (reparented to pid 1). Every spawn here is `detached: true`, making it the leader
 * of its own process group, and stopPhpServer kills the whole group, never a single pid.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { livePidsInGroup } from './process-group.js';

export const PHP_BIN = ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => spawnSync(p, ['-v']).status === 0);

export interface PhpServerHandle {
  /** `http://127.0.0.1:<port>`. */
  url: string;
  pid: number;
  /** Equal to `pid`: the server is spawned detached, so it leads its own process group. */
  pgid: number;
}

/** Process groups started here that have not been confirmed stopped yet (the `exit` fallback below). */
const trackedGroups = new Set<number>();

/**
 * Resolves once the direct child's own `exit` event has fired, keyed by pid (== pgid, see
 * {@link PhpServerHandle}). The php parent is spawned by us, so until Node reaps it (i.e. until this
 * fires) it stays a zombie of its own: `ps` will list it (and sometimes still-exiting workers, flagged
 * `E`, see {@link livePidsInGroup}) for a little while after the group was signalled dead. stopPhpServer
 * waits on this too, not just on `ps`, so it never returns before our own child is actually gone.
 */
const childExited = new Map<number, Promise<void>>();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
  });
}

/**
 * True if signal 0 to `-pgid` finds a process we can see. ESRCH/EPERM both read as "gone": EPERM here
 * never means a permission problem with our own child (same user, standard signals) — it means the pid
 * was already reaped and (on this busy shared machine, under heavy concurrent process churn from other
 * workers) recycled onto some unrelated process we don't own, which for our purposes is as good as gone.
 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || code === 'EPERM') return false;
    throw err;
  }
}

async function waitForGroupExit(pgid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && groupAlive(pgid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Bound for stopPhpServer's final confirmation, after SIGKILL is already sent: this is not normal
 * teardown lag (that's what the SIGTERM/SIGKILL waits above are for), just the gap between "signalled"
 * and "`ps` and Node agree it's actually gone". Past this, something is stuck and we'd rather fail loud
 * than hang.
 */
const STOP_CONFIRM_TIMEOUT_MS = 10_000;

/**
 * Starts `php -S 127.0.0.1:<free port> <extraArgs>` detached (its own process group), waits until
 * `readyPath` (default `/index.php`) answers, and returns its handle. `extraArgs` go before `-S`
 * (e.g. `-d auto_prepend_file=...`) and `tailArgs` after it (e.g. `-t <docroot>`).
 */
export async function startPhpServer(
  extraArgs: string[],
  tailArgs: string[],
  env: Record<string, string | undefined> = {},
  opts: { readyPath?: string } = {},
): Promise<PhpServerHandle> {
  if (!PHP_BIN) throw new Error('php not available');
  const port = await freePort();
  const child = spawn(PHP_BIN, [...extraArgs, '-S', `127.0.0.1:${port}`, ...tailArgs], {
    stdio: 'ignore',
    detached: true,
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  child.on('error', () => {
    /* surfaced to the caller via the readiness loop below never succeeding */
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('php -S did not start (no pid)');
  trackedGroups.add(pid);
  childExited.set(
    pid,
    new Promise<void>((resolve) => {
      child.once('exit', () => {
        trackedGroups.delete(pid);
        resolve();
      });
    }),
  );
  const url = `http://127.0.0.1:${port}`;
  const readyPath = opts.readyPath ?? '/index.php';
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${url}${readyPath}`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return { url, pid, pgid: pid };
}

/**
 * Stops the whole process group started by {@link startPhpServer}: SIGTERM, a short bounded wait,
 * SIGKILL (ignoring ESRCH: it may already be gone), then a bounded wait (about
 * {@link STOP_CONFIRM_TIMEOUT_MS}) until the group is *really* empty — both:
 *  - our own direct child's `exit` event has fired (Node has reaped it: until then it is itself a
 *    zombie, since the php parent is our child);
 *  - `ps -g <pgid>` lists nothing but defunct (`Z`) entries — those are already dead, just not yet
 *    reaped by their parent (often launchd, once SIGKILL reparents them); see {@link livePidsInGroup}.
 * Throws, naming the pids and `ps` states still outstanding, if the bound expires. Safe to call more
 * than once, and safe to call on a handle whose start failed partway.
 */
export async function stopPhpServer(handle: PhpServerHandle): Promise<void> {
  const { pgid } = handle;
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (err) {
    if (!isAlreadyGone(err)) throw err;
  }
  await waitForGroupExit(pgid, 1500);
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (err) {
    if (!isAlreadyGone(err)) throw err;
  }

  const exited = childExited.get(pgid) ?? Promise.resolve();
  let childReaped = false;
  void exited.then(() => {
    childReaped = true;
  });

  const deadline = Date.now() + STOP_CONFIRM_TIMEOUT_MS;
  let remaining = livePidsInGroup(pgid);
  while ((remaining.length > 0 || !childReaped) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    remaining = livePidsInGroup(pgid);
  }

  trackedGroups.delete(pgid);
  if (remaining.length > 0 || !childReaped) {
    const detail = remaining.length > 0 ? remaining.map((p) => `${p.pid}(${p.stat})`).join(', ') : 'none';
    const childNote = childReaped ? '' : `; our own direct child (pid ${pgid}) is not yet reaped`;
    throw new Error(
      `php server process group ${pgid} still has processes after stop, ${STOP_CONFIRM_TIMEOUT_MS}ms after SIGKILL: ${detail}${childNote}`,
    );
  }
}

/** See {@link groupAlive}: ESRCH (no such process) or EPERM (pid recycled onto one we don't own). */
function isAlreadyGone(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ESRCH' || code === 'EPERM';
}

/** Fallback for when vitest kills the worker outright: a synchronous last resort, best effort only. */
process.on('exit', () => {
  for (const pgid of trackedGroups) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});
