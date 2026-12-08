import { z } from 'zod';
import { SiteSchema } from '../types/site.js';

export const REGISTRY_SCHEMA_VERSION = 1;

export const RegistryFileSchema = z
  .object({
    schemaVersion: z.literal(REGISTRY_SCHEMA_VERSION),
    sites: z.array(SiteSchema),
  })
  .superRefine((data, ctx) => {
    const ids = new Set<string>();
    const slugs = new Set<string>();
    data.sites.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: 'custom', path: ['sites', i, 'id'], message: `duplicate site id "${s.id}"` });
      if (slugs.has(s.slug)) {
        ctx.addIssue({ code: 'custom', path: ['sites', i, 'slug'], message: `duplicate site slug "${s.slug}"` });
      }
      ids.add(s.id);
      slugs.add(s.slug);
    });
  });

export type RegistryFile = z.infer<typeof RegistryFileSchema>;

/**
 * Migrations from version N (key) to N+1. Each receives the raw parsed JSON of version N.
 * Add an entry here and bump REGISTRY_SCHEMA_VERSION when the on-disk shape changes.
 */
export const REGISTRY_MIGRATIONS: Record<number, (data: Record<string, unknown>) => Record<string, unknown>> = {};

export function emptyRegistry(): RegistryFile {
  return { schemaVersion: REGISTRY_SCHEMA_VERSION, sites: [] };
}
