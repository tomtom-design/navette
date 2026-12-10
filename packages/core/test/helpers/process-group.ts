/*
 * Shared with php-server.ts (stopPhpServer's own wait loop) and php-server-cleanup.test.ts (the
 * assertion that no worker survives): under load, `ps` keeps listing a pid for a short while after it is
 * really dead, as a defunct (`Z`) zombie waiting for its parent to reap it (launchd, once SIGKILL
 * reparents an orphaned worker; or us, for the server's own direct child — see php-server.ts). Both
 * callers must treat `Z` the same way: already dead, not a leftover.
 */
import { spawnSync } from 'node:child_process';

export interface GroupProcess {
  pid: number;
  /** `ps`'s STAT column, e.g. `S`, `R`, `?E` (exiting), `Z` (zombie/defunct). */
  stat: string;
}

/** Raw `ps -g <pgid>` snapshot: every pid `ps` attributes to the group, zombies included. */
function psGroup(pgid: number): GroupProcess[] {
  const r = spawnSync('ps', ['-o', 'pid=,stat=', '-g', String(pgid)], { encoding: 'utf8' });
  return r.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [pid, stat] = line.split(/\s+/, 2);
      return { pid: Number(pid), stat: stat ?? '' };
    });
}

/**
 * Pids `ps` still attributes to the group, minus defunct (`Z`) ones: those already died, they are just
 * not yet reaped. A pid still transitioning out (e.g. macOS's `E` "trying to exit" flag) is not ignored:
 * it is not dead yet, so callers should keep waiting for it.
 */
export function livePidsInGroup(pgid: number): GroupProcess[] {
  return psGroup(pgid).filter((p) => !p.stat.startsWith('Z'));
}
