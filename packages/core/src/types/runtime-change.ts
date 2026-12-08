import { z } from 'zod';
import { MAJOR_MINOR_RE } from './common.js';
import { RuntimeSchema } from './site.js';

/**
 * A runtime edit on a set-up site (see runtime/ddev/edits.ts): PHP version (+ web server),
 * database type/version, or the local hostname. Versions are checked against what the installed
 * DDEV supports when the change is planned; the hostname is validated strictly there too.
 */
export const RuntimeChangeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('php'),
    php: z.string().regex(MAJOR_MINOR_RE, 'php must be major.minor'),
    webserver: RuntimeSchema.shape.webserver.optional(),
  }),
  z.object({
    kind: z.literal('database'),
    type: RuntimeSchema.shape.database.shape.type,
    version: z.string().regex(MAJOR_MINOR_RE, 'database version must be major.minor'),
  }),
  z.object({
    kind: z.literal('localUrl'),
    // checked strictly by checkLocalHostname when planned (blocker, not a parse error)
    hostname: z.string().max(1024),
  }),
]);

export type RuntimeChange = z.infer<typeof RuntimeChangeSchema>;
