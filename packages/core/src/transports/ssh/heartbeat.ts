/*
 * Heartbeat of a step that legitimately says nothing for long (T116): SshTransport's rsync dry run of a
 * plan and its remote `wp db import` run under a fixed ceiling of hours, so the job log gets one line per
 * interval ("Still comparing files (12 min)…") to show the step is still running.
 */

/** Default interval of SshTransport's heartbeat lines (SshTransportOptions.heartbeatMs). */
export const SSH_HEARTBEAT_MS = 60_000;

/** How long a step has run, for a heartbeat line: `45 s`, `12 min`, `1 h`, `6 h 5 min`. */
export function elapsedText(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/**
 * Calls `log(line(elapsed))` every `everyMs` until the returned function is called; `everyMs` <= 0 (or not
 * finite): nothing. A `log` that throws never stops the heartbeat nor reaches the timer.
 */
export function startHeartbeat(log: (message: string) => void, everyMs: number, line: (elapsed: string) => string): () => void {
  if (!(everyMs > 0) || !Number.isFinite(everyMs)) return () => undefined;
  const started = Date.now();
  const timer = setInterval(() => {
    try {
      log(line(elapsedText(Date.now() - started)));
    } catch {
      // a log line must not throw from a timer
    }
  }, everyMs);
  // Never keeps the process alive on its own (the step it reports on does).
  timer.unref?.();
  return () => clearInterval(timer);
}
