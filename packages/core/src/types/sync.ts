import { z } from 'zod';
import { IdSchema, RelativePathSchema } from './common.js';

export const SyncDirectionSchema = z.enum(['pull', 'push']);

export const SyncFilesSchema = z.object({
  /** Relative to docroot; [] = whole site. */
  paths: z.array(RelativePathSchema),
  delete: z.boolean().optional(),
  /**
   * Remote names that are one file on this Mac (`CV.pdf` / `cv.pdf`; contract sync-name-collisions):
   * `refuse` (SYNC_NAME_COLLISION) or `keep-newest` (each group of files keeps its newest, the others are
   * left out). Absent = `refuse`. Honoured on pulls only: a push always refuses.
   */
  collisions: z.enum(['refuse', 'keep-newest']).optional(),
});

export const SyncDbSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('full') }),
  z.object({
    mode: z.literal('tables'),
    include: z.array(z.string().min(1)).optional(),
    exclude: z.array(z.string().min(1)).optional(),
  }),
]);

export const SyncRequestSchema = z
  .object({
    siteId: IdSchema,
    envId: IdSchema,
    direction: SyncDirectionSchema,
    files: SyncFilesSchema.optional(),
    db: SyncDbSchema.optional(),
    dryRun: z.boolean().optional(),
  })
  .refine((r) => r.files !== undefined || r.db !== undefined, {
    message: 'a sync must include files and/or db',
  });

export type SyncDirection = z.infer<typeof SyncDirectionSchema>;
export type SyncFiles = z.infer<typeof SyncFilesSchema>;
export type SyncDb = z.infer<typeof SyncDbSchema>;
export type SyncRequest = z.infer<typeof SyncRequestSchema>;
