import { z } from 'zod';
import { SerializedErrorSchema } from '../errors.js';

export const JobStatusSchema = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export type JobStatus = z.infer<typeof JobStatusSchema>;
export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set(['succeeded', 'failed', 'cancelled']);

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

/** `system` = emitted by Navette itself; `stdout`/`stderr` = child process output. */
export const LogStreamSchema = z.enum(['system', 'stdout', 'stderr']);
export type LogStream = z.infer<typeof LogStreamSchema>;

export const StepStatusSchema = z.enum(['succeeded', 'failed', 'cancelled', 'skipped']);
export type StepStatus = z.infer<typeof StepStatusSchema>;

const base = {
  jobId: z.string(),
  /** Monotonic per job, starting at 1: lets a UI detect gaps and order events. */
  seq: z.number().int().positive(),
  /** Epoch milliseconds. */
  ts: z.number(),
};

export const JobEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('status'),
    status: JobStatusSchema,
    /** Present on terminal `succeeded` (JSON-serializable result). */
    result: z.unknown().optional(),
    /** Present on terminal `failed` / `cancelled`. */
    error: SerializedErrorSchema.optional(),
  }),
  z.object({
    ...base,
    type: z.literal('log'),
    level: LogLevelSchema,
    stream: LogStreamSchema,
    message: z.string(),
    stepId: z.string().optional(),
  }),
  z.object({
    ...base,
    type: z.literal('progress'),
    current: z.number(),
    total: z.number().optional(),
    unit: z.string().optional(),
    message: z.string().optional(),
    stepId: z.string().optional(),
  }),
  z.object({
    ...base,
    type: z.literal('step-start'),
    stepId: z.string(),
    title: z.string(),
    parentStepId: z.string().optional(),
  }),
  z.object({
    ...base,
    type: z.literal('step-end'),
    stepId: z.string(),
    status: StepStatusSchema,
    error: SerializedErrorSchema.optional(),
  }),
]);
export type JobEvent = z.infer<typeof JobEventSchema>;
export type JobEventType = JobEvent['type'];

/** Distributive Omit so each union member keeps its own fields. */
export type JobEventInput = JobEvent extends infer E
  ? E extends JobEvent
    ? Omit<E, 'jobId' | 'seq' | 'ts'>
    : never
  : never;

export const JobProgressSchema = z.object({
  current: z.number(),
  total: z.number().optional(),
  unit: z.string().optional(),
  message: z.string().optional(),
});
export type JobProgress = z.infer<typeof JobProgressSchema>;

export const JobSnapshotSchema = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  status: JobStatusSchema,
  createdAt: z.number(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  progress: JobProgressSchema.optional(),
  result: z.unknown().optional(),
  error: SerializedErrorSchema.optional(),
  /** Free-form JSON metadata (site id, env id, direction...). */
  meta: z.record(z.string(), z.unknown()).optional(),
  /** Seq of the last event emitted (for resuming a subscription). */
  lastSeq: z.number().int().nonnegative(),
});
export type JobSnapshot = z.infer<typeof JobSnapshotSchema>;
