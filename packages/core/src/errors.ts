import { z } from 'zod';

/** Base error for Navette with a stable machine-readable code. */
export class NavetteError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'NavetteError';
    this.code = code;
    if (options?.details) this.details = options.details;
  }
}

export const SerializedErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  stack: z.string().optional(),
});
export type SerializedError = z.infer<typeof SerializedErrorSchema>;

/** Plain-object form of an error, safe to send over IPC / JSON. */
export function serializeError(err: unknown, opts: { includeStack?: boolean } = {}): SerializedError {
  if (err instanceof Error) {
    const out: SerializedError = { name: err.name, message: err.message };
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') out.code = code;
    const details = (err as { details?: unknown }).details;
    if (details && typeof details === 'object') out.details = details as Record<string, unknown>;
    if (opts.includeStack && err.stack) out.stack = err.stack;
    return out;
  }
  return { name: 'Error', message: typeof err === 'string' ? err : JSON.stringify(err) ?? String(err) };
}
