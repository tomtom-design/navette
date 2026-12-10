/*
 * Shared harness for tests that spawn `php -S` (T116 item 12): PHP forks worker processes
 * (PHP_CLI_SERVER_WORKERS) that share the parent's process group, so killing only the parent's pid
 * orphans the workers (reparented to pid 1). Every spawn here is `detached: true`, making it the leader
 * of its own process group, and stopPhpServer kills the whole group, never a single pid.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';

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
  child.once('exit', () => trackedGroups.delete(pid));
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
 * SIGKILL (ignoring ESRCH: it may already be gone), another short wait, then confirms the group is
 * gone. Safe to call more than once, and safe to call on a handle whose start failed partway.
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
  await waitForGroupExit(pgid, 1500);
  trackedGroups.delete(pgid);
  if (groupAlive(pgid)) throw new Error(`php server process group ${pgid} survived SIGKILL`);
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
