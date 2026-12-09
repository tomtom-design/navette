/*
 * Job notifications in main (T71): JobNotifier watches the service's events and, when a job ends, asks
 * jobNotification (job-notification.ts) whether to notify, then shows it through a NotificationPort:
 * Electron's Notification for a launch a person made. A background launch (agents, e2e, drive, screenshot
 * mode) never shows one: each is recorded and logged instead, and main exposes the record as
 * `globalThis.__navetteNotifications` for the e2e suite, with a scripted focus (its window is never
 * focused) and a click. No Electron import.
 */
import { TERMINAL_JOB_STATUSES } from '@navette/core';
import type { JobSnapshot } from '@navette/core';
import type { ServiceEvent } from '../shared/types.js';
import { jobNotification, mayNotify } from './job-notification.js';
import type { JobNotification, NotifiedSite } from './job-notification.js';

export interface NotificationPort {
  /** Show `n` (title and body); `onClick` runs when the user clicks it. */
  show(n: JobNotification, onClick: () => void): void;
}

/** Main's name for the background record (e2e: `navette.app.evaluate(() => globalThis.__navetteNotifications)`). */
export const NOTIFICATIONS_GLOBAL = '__navetteNotifications';
const RECORDED_MAX = 200;

/** What a background launch exposes instead of showing notifications. */
export interface NotificationScript {
  /** The notifications it did not show (the last 200). */
  recorded: JobNotification[];
  /** Act as if a Navette window got (true) or lost (false) focus: a background window never has it. */
  setFocused(focused: boolean): void;
  /** Click the recorded notification of `jobId` (default: the last one); false when there is none. */
  click(jobId?: string): boolean;
}

/** Since when no Navette window has had focus (main: app `browser-window-focus` / `browser-window-blur`). */
export class FocusTracker {
  private since: number | undefined;

  constructor(opts: { focused: boolean; now?: () => number }) {
    this.now = opts.now ?? Date.now;
    this.since = opts.focused ? undefined : this.now();
  }

  private readonly now: () => number;

  focus(): void {
    this.since = undefined;
  }

  blur(): void {
    this.since ??= this.now();
  }

  /** Epoch ms; undefined while a window has focus. */
  unfocusedSince(): number | undefined {
    return this.since;
  }
}

/** `real` for a launch a person made; a recorder for a background launch, whose `real` is never called. */
export function notificationPort(opts: {
  background: boolean;
  real: NotificationPort;
  focus: FocusTracker;
  log?: (line: string) => void;
}): NotificationPort & { script?: NotificationScript } {
  if (!opts.background) return { show: (n, onClick) => opts.real.show(n, onClick) };
  const recorded: JobNotification[] = [];
  const clicks = new Map<string, () => void>();
  const script: NotificationScript = {
    recorded,
    setFocused: (focused) => (focused ? opts.focus.focus() : opts.focus.blur()),
    click: (jobId) => {
      const n = jobId === undefined ? recorded.at(-1) : recorded.findLast((r) => r.jobId === jobId);
      const onClick = n && clicks.get(n.jobId);
      if (!onClick) return false;
      onClick();
      return true;
    },
  };
  return {
    script,
    show: (n, onClick) => {
      recorded.push(n);
      clicks.set(n.jobId, onClick);
      if (recorded.length > RECORDED_MAX) for (const old of recorded.splice(0, recorded.length - RECORDED_MAX)) clicks.delete(old.jobId);
      opts.log?.(`background launch: not showing the notification “${n.title}: ${n.body}” (recorded)`);
    },
  };
}

export interface JobNotifierOptions {
  /** The setting (Settings › General › Notifications). */
  enabled(): Promise<boolean>;
  /** The registry's site (name, environments), when it has it. */
  site(siteId: string): Promise<NotifiedSite | undefined>;
  /** Read when a job ends: since when no Navette window has had focus, undefined while one has it. */
  unfocusedSince(): number | undefined;
  port: NotificationPort;
  /** A notification was clicked: show Navette on its site (and the job's log when `openLog`). */
  open(n: JobNotification): void;
  /** The user's home folder (shown as `~` in a quoted reason). */
  home?: string;
  log?: (line: string) => void;
}

/** Feeds jobNotification with every job that ends; at most one notification per job. */
export class JobNotifier {
  private readonly seen = new Set<string>();

  constructor(private readonly opts: JobNotifierOptions) {}

  /** Feed every service event (main: svc.onEvent). Never throws. */
  onEvent(e: ServiceEvent): void {
    if (e.type !== 'job-updated' || !TERMINAL_JOB_STATUSES.has(e.job.status) || !mayNotify(e.job)) return;
    if (this.seen.has(e.job.id)) return;
    this.seen.add(e.job.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value!);
    // The focus when the job ended, not once the settings and the registry answered.
    const unfocusedSince = this.opts.unfocusedSince();
    void this.handle(e.job, unfocusedSince).catch((err: unknown) =>
      this.opts.log?.(`could not notify the end of job ${e.job.id}: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  private async handle(job: JobSnapshot, unfocusedSince: number | undefined): Promise<void> {
    if (unfocusedSince === undefined) return;
    const enabled = await this.opts.enabled();
    if (!enabled) return;
    const siteId = typeof job.meta?.siteId === 'string' ? job.meta.siteId : undefined;
    const site = siteId ? await this.opts.site(siteId).catch(() => undefined) : undefined;
    const n = jobNotification({ job, site, enabled, unfocusedSince, ...(this.opts.home ? { home: this.opts.home } : {}) });
    if (n) this.opts.port.show(n, () => this.opts.open(n));
  }
}
