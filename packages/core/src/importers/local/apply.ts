import { z } from 'zod';
import { NavetteError } from '../../errors.js';
import type { SiteRegistry } from '../../registry/registry.js';
import { SiteSchema } from '../../types/site.js';
import type { Site } from '../../types/site.js';
import { isPathInside } from '../../util/paths.js';
import type { LocalImportPlan, LocalImportPlanItem } from './plan.js';
import { environmentFromPlanned } from './planned-env.js';

export interface ApplyLocalImportResult {
  created: Site[];
  /** Items not applied, with the reason (planned skip/conflict/error or imported meanwhile). */
  skipped: Array<{ item: LocalImportPlanItem; reason: string }>;
}

/**
 * Write the plan's `create` items to the Navette registry (one atomic write, all or nothing).
 * Only the registry is written: Local's files and the site folders are never touched.
 * Each site's environments are `item.environments` (so planned environments the caller appended, e.g.
 * `plannedEnvironmentFromSuggestion`, are created too); an item that no longer validates is skipped.
 */
export async function applyLocalImportPlan(
  plan: LocalImportPlan,
  registry: SiteRegistry,
): Promise<ApplyLocalImportResult> {
  // Hard guarantee: never write into Local's data dir or a site folder, whatever the config says.
  const forbidden = [plan.source.localDir, ...plan.items.map((i) => i.site.root)];
  const hit = forbidden.find((dir) => isPathInside(registry.filePath, dir));
  if (hit) {
    throw new NavetteError(
      'IMPORT_UNSAFE_TARGET',
      `Refusing to write the Navette registry inside ${hit} (Local data / site folders are read-only)`,
    );
  }

  const current = await registry.listSites();
  const skipped: ApplyLocalImportResult['skipped'] = [];
  const toCreate: Site[] = [];
  for (const item of plan.items) {
    if (item.action !== 'create') {
      skipped.push({ item, reason: item.reason ?? item.action });
      continue;
    }
    const dup = current.find(
      (s) => s.importedFrom?.tool === 'local' && s.importedFrom.localSiteId === item.localSiteId,
    );
    if (dup) {
      skipped.push({ item, reason: `imported meanwhile as "${dup.slug}"` });
      continue;
    }
    const site: Site = { ...item.site, environments: item.environments.map(environmentFromPlanned) };
    const valid = SiteSchema.safeParse(site);
    if (!valid.success) {
      skipped.push({ item, reason: `invalid site: ${z.prettifyError(valid.error)}` });
      continue;
    }
    toCreate.push(site);
  }
  const created = await registry.addSites(toCreate);
  return { created, skipped };
}
