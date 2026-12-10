/*
 * Delete Site progress (T117): what a delete that got past `ddev delete` had done, so a later attempt resumes it
 * (the export read back again, never a new one; the site never started again, so no new DDEV project) or Remove
 * from Navette is offered. Written by the job once DDEV no longer lists the project it removed; updated when a
 * later step fails (its reason, for the sheet) and once the folder is in the Trash; gone once the site leaves
 * Navette (or starts again: a new project). One small JSON file per site, `<dataDir>/delete-progress/<siteId>.json`
 * (0600, written atomically), validated with zod on every read. The demo keeps it in memory.
 */
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, IdSchema, isNotFound } from '@navette/core';
import { z } from 'zod';
import { DELETE_STEPS, EXPORT_FILE_RE } from '../../shared/delete-site.js';
import type { DeleteResumeView, DeleteStepId } from '../../shared/delete-site.js';

const STEP_IDS = DELETE_STEPS.map((s) => s.id) as [DeleteStepId, ...DeleteStepId[]];

const AbsolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => path.isAbsolute(p) && path.resolve(p) === p, 'must be an absolute, plain path');
const IsoDate = z
  .string()
  .max(40)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'must be a date');

export const DeleteProgressSchema = z
  .object({
    version: z.literal(1),
    siteId: IdSchema,
    /** The DDEV project the job removed (core's projectName(slug)). */
    project: z.string().min(1).max(200),
    /** The folder checked at the start, exported into, whose project was removed (its realpath then). */
    realRoot: AbsolutePath,
    /** Its device/inode at that check; absent for the demo (no folder is checked). */
    folderIdentity: z.string().min(1).max(200).optional(),
    /** The final export, read back before the project was removed: at the top of `realRoot`. */
    exportFile: AbsolutePath,
    exportBytes: z.number().int().positive(),
    projectRemovedAt: IsoDate,
    /** `trashed`: the folder is in the Trash too; only the registry entry was left. */
    stage: z.enum(['project-removed', 'trashed']),
    /** Why the last attempt stopped after the removal: its step, its error code, the plain reason. */
    failure: z
      .object({ step: z.enum(STEP_IDS), code: z.string().min(1).max(100), reason: z.string().max(2000), at: IsoDate })
      .strict()
      .optional(),
  })
  .strict()
  .refine((p) => path.dirname(p.exportFile) === p.realRoot && EXPORT_FILE_RE.test(path.basename(p.exportFile)), {
    message: 'the export must be a navette-final-<date>.sql.gz file at the top of the site folder',
  });

export type DeleteProgress = z.infer<typeof DeleteProgressSchema>;

export interface DeleteProgressStore {
  /** The record of `siteId`'s delete; undefined when there is none, or it does not validate (warned). */
  get(siteId: string): Promise<DeleteProgress | undefined>;
  set(progress: DeleteProgress): Promise<void>;
  clear(siteId: string): Promise<void>;
}

/** What the sheet shows of a record (paths for display only). */
export function resumeView(p: DeleteProgress, stage: DeleteProgress['stage'] = p.stage): DeleteResumeView {
  return {
    stage,
    exportFile: p.exportFile,
    exportBytes: p.exportBytes,
    projectRemovedAt: p.projectRemovedAt,
    ...(p.failure ? { failure: { step: p.failure.step, code: p.failure.code, reason: p.failure.reason } } : {}),
  };
}

/** `<dataDir>/delete-progress/<siteId>.json`. */
export class FileDeleteProgressStore implements DeleteProgressStore {
  readonly dir: string;

  constructor(
    dataDir: string,
    private readonly warn: (message: string) => void = (m) => console.warn(`[navette] ${m}`),
  ) {
    this.dir = path.join(dataDir, 'delete-progress');
  }

  private file(siteId: string): string {
    return path.join(this.dir, `${IdSchema.parse(siteId)}.json`);
  }

  async get(siteId: string): Promise<DeleteProgress | undefined> {
    let text: string;
    try {
      text = await readFile(this.file(siteId), 'utf8');
    } catch (err) {
      if (!isNotFound(err)) this.warn(`delete progress of ${siteId} cannot be read: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      this.warn(`delete progress of ${siteId} is not JSON: ignored`);
      return undefined;
    }
    const parsed = DeleteProgressSchema.safeParse(raw);
    if (!parsed.success || parsed.data.siteId !== siteId) {
      this.warn(`delete progress of ${siteId} is not valid: ignored`);
      return undefined;
    }
    return parsed.data;
  }

  async set(progress: DeleteProgress): Promise<void> {
    const valid = DeleteProgressSchema.parse(progress);
    await atomicWriteFile(this.file(valid.siteId), `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  }

  async clear(siteId: string): Promise<void> {
    await rm(this.file(siteId), { force: true });
  }
}

/** In memory (the demo: its simulated DDEV projects are in memory too; tests). */
export class MemoryDeleteProgressStore implements DeleteProgressStore {
  private readonly records = new Map<string, DeleteProgress>();

  get(siteId: string): Promise<DeleteProgress | undefined> {
    return Promise.resolve(this.records.get(siteId));
  }

  set(progress: DeleteProgress): Promise<void> {
    this.records.set(progress.siteId, DeleteProgressSchema.parse(progress));
    return Promise.resolve();
  }

  clear(siteId: string): Promise<void> {
    this.records.delete(siteId);
    return Promise.resolve();
  }

  reset(): void {
    this.records.clear();
  }
}
