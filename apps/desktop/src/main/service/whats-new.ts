/*
 * What's New at launch (T88). Main decides once per launch, from the recorded last seen version
 * (desktop-settings.json `lastSeenVersion`) and the running one, what the window offers
 * (AppInfo.whatsNew, see whatsNewAtLaunch in src/shared/release-notes.ts):
 * - an update: "What's New in Navette <v>", recorded as seen when it is dismissed (app.dismissWhatsNew);
 * - a fresh install: a short welcome line only, and the running version is recorded at once;
 * - data from a version before T88 (no version recorded, but the data dir was used): the running
 *   version's notes, once (migration);
 * - the same version, or a downgrade: nothing (the newer version seen stays recorded).
 * Disabled launches (background and screenshot launches, unless the e2e suite asks) offer nothing and
 * record nothing.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { lastSeenAfterDismiss, whatsNewAtLaunch } from '../../shared/release-notes.js';
import type { WhatsNewOffer } from '../../shared/release-notes.js';
import type { Settings } from '../../shared/types.js';
import type { SettingsStore } from './settings.js';

/**
 * Files an earlier launch leaves in the data dir (settings, registry, window state, saved job logs): any
 * of them without a recorded version means data from a version before T88, not a fresh install.
 */
export const PRIOR_USE_ENTRIES = ['desktop-settings.json', 'sites.json', 'window-state.json', 'logs'] as const;

/** Read once, before the service writes anything. */
export function hasPriorUse(dataDir: string, exists: (p: string) => boolean = existsSync): boolean {
  return PRIOR_USE_ENTRIES.some((name) => exists(path.join(dataDir, name)));
}

export interface WhatsNewOptions {
  settings: Pick<SettingsStore, 'get' | 'setLastSeenVersion'>;
  /** The running version (app.getVersion()). */
  current: string;
  /** False: this launch offers nothing and records nothing. */
  enabled: boolean;
  priorUse: boolean;
  log?: (line: string) => void;
}

export class WhatsNew {
  private offer: Promise<WhatsNewOffer | undefined>;

  constructor(private readonly opts: WhatsNewOptions) {
    this.offer = opts.enabled ? this.decide() : Promise.resolve(undefined);
  }

  /** This launch's offer, until it is dismissed. */
  current(): Promise<WhatsNewOffer | undefined> {
    return this.offer;
  }

  /** What's New (or the welcome line) was dismissed: record the running version (never below a newer one seen). */
  async dismiss(): Promise<Settings> {
    this.offer = Promise.resolve(undefined);
    const { lastSeenVersion } = await this.opts.settings.get();
    return this.opts.settings.setLastSeenVersion(lastSeenAfterDismiss(this.opts.current, lastSeenVersion));
  }

  private async decide(): Promise<WhatsNewOffer | undefined> {
    try {
      const { lastSeenVersion } = await this.opts.settings.get();
      const decision = whatsNewAtLaunch({ current: this.opts.current, lastSeen: lastSeenVersion, priorUse: this.opts.priorUse });
      if (decision.store) await this.opts.settings.setLastSeenVersion(decision.store);
      if (decision.offer) {
        const from = decision.offer.kind === 'updated' ? (decision.offer.from ?? 'an earlier version') : 'a fresh install';
        this.opts.log?.(`what's new: Navette ${this.opts.current}, ${decision.offer.kind} (from ${from})`);
      }
      return decision.offer;
    } catch (err) {
      this.opts.log?.(`what's new: skipped (${err instanceof Error ? err.message : String(err)})`);
      return undefined;
    }
  }
}
