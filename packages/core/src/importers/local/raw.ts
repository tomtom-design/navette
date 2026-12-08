import { z } from 'zod';

/*
 * Schemas for Local's own files. Unknown keys are stripped on purpose: Local's site records also
 * hold DB passwords and Live Link credentials that Navette must not carry around.
 */

/** Local writes `null` for absent values in some records: treat null like missing. */
const opt = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? undefined);

export const LocalServiceSchema = z.object({
  name: z.string(),
  version: opt(z.string()),
  role: opt(z.string()),
  type: opt(z.string()),
});

export const LocalHostConnectionSchema = z.object({
  /** 'wpe' for WP Engine (Flywheel uses another id). */
  hostId: z.string(),
  accountId: opt(z.string()),
  /** WP Engine *site* id (not an install). */
  remoteSiteId: opt(z.string()),
  /** 'production' | 'staging' | 'development' */
  remoteSiteEnv: opt(z.string()),
  database: opt(z.boolean()),
  databaseOnly: opt(z.boolean()),
  magicSync: opt(z.boolean()),
});

export const LocalSiteRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  domain: opt(z.string()),
  path: z.string().min(1),
  /** e.g. "8.2.27" (often stale: `services.php.version` is authoritative). */
  phpVersion: opt(z.string()),
  /** e.g. "mysql-8.0.35" */
  database: opt(z.string()),
  /** e.g. "nginx-1.26.1" */
  webServer: opt(z.string()),
  /** '' | 'ms-subdir' | 'ms-subdomain' (absent on some sites). */
  multiSite: opt(z.union([z.string(), z.boolean()])),
  environment: opt(z.string()),
  services: opt(z.record(z.string(), LocalServiceSchema)),
  hostConnections: opt(z.array(LocalHostConnectionSchema)),
  localVersion: opt(z.string()),
});

export const LocalConnectEventSchema = z.object({
  /** Epoch ms. */
  timestamp: z.number(),
  direction: z.string(),
  environment: z.string(),
  /** Despite the name, usually the WP Engine *site display name* (e.g. "Acme Inc!"), not the SSH install. */
  remoteInstallName: opt(z.string()),
});

export type LocalService = z.infer<typeof LocalServiceSchema>;
export type LocalHostConnection = z.infer<typeof LocalHostConnectionSchema>;
export type LocalSiteRecord = z.infer<typeof LocalSiteRecordSchema>;
export type LocalConnectEvent = z.infer<typeof LocalConnectEventSchema>;
