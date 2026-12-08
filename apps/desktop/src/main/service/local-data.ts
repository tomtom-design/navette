import { planLocalImport, readConnectEvents } from '@navette/core';
import type { LocalImportPlan, Site, WpeInstall } from '@navette/core';
import type { SiteHints, SyncHistoryItem } from '../../shared/types.js';

export interface LocalDataOptions {
  localDir: string;
  /** false disables the log scan (tests). */
  logsDir: string | false;
  /** Cache lifetime for read-only lookups (ms). */
  ttlMs?: number;
}

/**
 * Read-only views over Local's data: the import plan, per-environment install hints and the
 * push/pull history (`connect-events-*.json`). Nothing here ever writes to Local's folders.
 */
export class LocalData {
  private hintsPlan: { at: number; plan: Promise<LocalImportPlan> } | undefined;
  private events: { at: number; value: Promise<Awaited<ReturnType<typeof readConnectEvents>>> } | undefined;
  private readonly ttl: number;

  constructor(private readonly opts: LocalDataOptions) {
    this.ttl = opts.ttlMs ?? 60_000;
  }

  get localDir(): string {
    return this.opts.localDir;
  }

  /** `wpeInstalls`: the WP Engine API's install list (fetched by the caller): items without environments get suggestions. */
  plan(existingSites: readonly Site[], wpeInstalls?: readonly WpeInstall[]): Promise<LocalImportPlan> {
    return planLocalImport({ localDir: this.opts.localDir, logsDir: this.opts.logsDir, existingSites, ...(wpeInstalls ? { wpeInstalls } : {}) });
  }

  /** Install candidates + URL hints for a site's environments (matched by environment name). */
  async hints(site: Site): Promise<SiteHints> {
    const out: SiteHints = {};
    const localId = site.importedFrom?.tool === 'local' ? site.importedFrom.localSiteId : undefined;
    if (!localId) return out;
    const now = Date.now();
    if (!this.hintsPlan || now - this.hintsPlan.at > this.ttl) {
      this.hintsPlan = { at: now, plan: planLocalImport({ localDir: this.opts.localDir, logsDir: this.opts.logsDir }) };
    }
    let plan: LocalImportPlan;
    try {
      plan = await this.hintsPlan.plan;
    } catch {
      this.hintsPlan = undefined;
      return out;
    }
    const item = plan.items.find((i) => i.localSiteId === localId);
    if (!item) return out;
    for (const env of site.environments) {
      const planned = item.environments.find((p) => p.name === env.name);
      if (!planned) continue;
      out[env.id] = {
        candidates: planned.candidates,
        ...(planned.urlHint ? { urlHint: planned.urlHint } : {}),
      };
    }
    return out;
  }

  /** Local's push/pull history for a site, newest first. */
  async history(site: Site): Promise<SyncHistoryItem[]> {
    const localId = site.importedFrom?.tool === 'local' ? site.importedFrom.localSiteId : undefined;
    if (!localId) return [];
    const now = Date.now();
    if (!this.events || now - this.events.at > this.ttl) {
      this.events = { at: now, value: readConnectEvents(this.opts.localDir) };
    }
    let events;
    try {
      events = (await this.events.value).bySite.get(localId) ?? [];
    } catch {
      this.events = undefined;
      return [];
    }
    return events
      .filter((e) => e.direction === 'push' || e.direction === 'pull')
      .map((e, i) => {
        const envName = e.environment.trim().toLowerCase();
        const env = site.environments.find((x) => x.name === envName);
        const entry: SyncHistoryItem = {
          id: `local-${localId}-${e.timestamp}-${i}`,
          siteId: site.id,
          envName,
          direction: e.direction as 'push' | 'pull',
          at: new Date(e.timestamp).toISOString(),
          status: 'succeeded',
          source: 'local',
        };
        if (env) entry.envId = env.id;
        return entry;
      });
  }
}
