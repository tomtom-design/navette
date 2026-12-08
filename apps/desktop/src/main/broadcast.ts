import type { JobEvent } from '@navette/core';
import type { RendererEvent } from '../shared/types.js';

/**
 * Pushes events to every renderer. Job events (log lines can be dense) are coalesced into one
 * message per tick; any other event first flushes pending job events so ordering is preserved.
 */
export class Broadcaster {
  private pending: JobEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly post: (event: RendererEvent) => void,
    private readonly intervalMs = 40,
  ) {}

  send(event: RendererEvent): void {
    if (event.type === 'job-events') {
      this.pending.push(...event.events);
      this.timer ??= setTimeout(() => this.flush(), this.intervalMs);
      return;
    }
    this.flush();
    this.post(event);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending.length === 0) return;
    const events = this.pending;
    this.pending = [];
    this.post({ type: 'job-events', events });
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = [];
  }
}
