import { AsyncLocalStorage } from 'node:async_hooks';
import { NavetteError, serializeError } from '../errors.js';
import type { SerializedError } from '../errors.js';
import { newId } from '../util/ids.js';
import { createRedactor } from '../util/redact.js';
import type { Redactor } from '../util/redact.js';
import { TERMINAL_JOB_STATUSES } from './events.js';
import type {
  JobEvent,
  JobEventInput,
  JobProgress,
  JobSnapshot,
  JobStatus,
  LogLevel,
  LogStream,
} from './events.js';

/** Minimal logging interface; implemented by JobContext, consumed by exec(). */
export interface LogSink {
  log(level: LogLevel, message: string, opts?: { stream?: LogStream }): void;
}

export interface JobContext extends LogSink {
  readonly jobId: string;
  readonly signal: AbortSignal;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  progress(current: number, total?: number, opts?: { unit?: string; message?: string }): void;
  /**
   * Run `fn` as a named step (step-start / step-end events; logs inside are tagged with the step id).
   * `opts.id` is the step id to use (e.g. `clone`, so a UI can match a result's step ids); default
   * `step<n>`. An id already used in this job gets a `-<n>` suffix: step ids stay unique.
   */
  step<T>(title: string, fn: () => Promise<T> | T, opts?: { id?: string }): Promise<T>;
  /** Register a secret that must never appear in this job's logs. */
  addSecret(secret: string | undefined | null): void;
  /** Throws a CancelledError if the job was cancelled. */
  throwIfCancelled(): void;
}

export type JobTask<R> = (ctx: JobContext) => Promise<R>;
export type JobListener = (event: JobEvent) => void;

export class CancelledError extends NavetteError {
  constructor(message = 'Cancelled') {
    super('CANCELLED', message);
    this.name = 'AbortError';
  }
}

export interface JobOptions {
  kind: string;
  title?: string;
  id?: string;
  meta?: Record<string, unknown>;
  /** Secrets redacted from every log line of this job. */
  secrets?: ReadonlyArray<string | undefined | null>;
  /** Max events kept for replay (oldest dropped first; status/step events are always kept). */
  maxHistory?: number;
}

/**
 * A long-running operation with streamed, serializable events.
 * Lifecycle: queued → running → succeeded | failed | cancelled.
 */
export class Job<R = unknown> {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly meta: Record<string, unknown> | undefined;
  readonly createdAt = Date.now();
  /** Resolves (never rejects) with the final snapshot once the job is terminal. */
  readonly done: Promise<JobSnapshot>;

  private _status: JobStatus = 'queued';
  private startedAt: number | undefined;
  private endedAt: number | undefined;
  private _progress: JobProgress | undefined;
  private _result: R | undefined;
  private _error: SerializedError | undefined;
  private seq = 0;
  private stepCounter = 0;
  private readonly stepIds = new Set<string>();
  private readonly history: JobEvent[] = [];
  private readonly maxHistory: number;
  private readonly listeners = new Set<JobListener>();
  private readonly controller = new AbortController();
  private readonly currentStep = new AsyncLocalStorage<string>();
  private readonly secrets: string[] = [];
  private redact: Redactor;
  private resolveDone!: (s: JobSnapshot) => void;

  constructor(opts: JobOptions) {
    this.id = opts.id ?? newId('job');
    this.kind = opts.kind;
    this.title = opts.title ?? opts.kind;
    this.meta = opts.meta;
    this.maxHistory = opts.maxHistory ?? 5000;
    for (const s of opts.secrets ?? []) if (s) this.secrets.push(s);
    this.redact = createRedactor(this.secrets);
    this.done = new Promise((resolve) => (this.resolveDone = resolve));
    this.emit({ type: 'status', status: 'queued' });
  }

  get status(): JobStatus {
    return this._status;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get result(): R | undefined {
    return this._result;
  }

  get isTerminal(): boolean {
    return TERMINAL_JOB_STATUSES.has(this._status);
  }

  /** Subscribe to events. With `replay`, buffered events are delivered first (synchronously). */
  subscribe(listener: JobListener, opts: { replay?: boolean; sinceSeq?: number } = {}): () => void {
    if (opts.replay) for (const e of this.getEvents(opts.sinceSeq ?? 0)) safeCall(listener, e);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Buffered events with seq > sinceSeq. */
  getEvents(sinceSeq = 0): JobEvent[] {
    return this.history.filter((e) => e.seq > sinceSeq);
  }

  /** Request cancellation. A queued job becomes cancelled immediately; a running job is aborted. */
  cancel(reason = 'Cancelled by user'): void {
    if (this.isTerminal) return;
    if (!this.controller.signal.aborted) this.controller.abort(new CancelledError(reason));
    if (this._status === 'queued') {
      this.finish('cancelled', undefined, serializeError(new CancelledError(reason)));
    }
  }

  /** Execute the task. Never throws: the outcome is in the returned snapshot. */
  async run(task: JobTask<R>): Promise<JobSnapshot> {
    if (this._status !== 'queued') {
      if (this.isTerminal) return this.snapshot();
      throw new NavetteError('JOB_ALREADY_STARTED', `job ${this.id} already started`);
    }
    this._status = 'running';
    this.startedAt = Date.now();
    this.emit({ type: 'status', status: 'running' });
    try {
      const ctx = this.createContext();
      ctx.throwIfCancelled();
      const result = await task(ctx);
      this._result = result;
      this.finish('succeeded', result);
    } catch (err) {
      const serialized = serializeError(err);
      this.finish(this.signal.aborted ? 'cancelled' : 'failed', undefined, serialized);
    }
    return this.snapshot();
  }

  snapshot(): JobSnapshot {
    const s: JobSnapshot = {
      id: this.id,
      kind: this.kind,
      title: this.title,
      status: this._status,
      createdAt: this.createdAt,
      lastSeq: this.seq,
    };
    if (this.startedAt !== undefined) s.startedAt = this.startedAt;
    if (this.endedAt !== undefined) s.endedAt = this.endedAt;
    if (this._progress) s.progress = this._progress;
    if (this._status === 'succeeded' && this._result !== undefined) s.result = this._result;
    if (this._error) s.error = this._error;
    if (this.meta) s.meta = this.meta;
    return s;
  }

  toJSON(): JobSnapshot {
    return this.snapshot();
  }

  private finish(status: JobStatus, result?: R, error?: SerializedError): void {
    if (this.isTerminal) return;
    this._status = status;
    this.endedAt = Date.now();
    if (error) this._error = { ...error, message: this.redact(error.message) };
    const ev: JobEventInput = { type: 'status', status };
    if (status === 'succeeded' && result !== undefined) ev.result = result;
    if (this._error) ev.error = this._error;
    this.emit(ev);
    this.listeners.clear();
    this.resolveDone(this.snapshot());
  }

  private emit(input: JobEventInput): void {
    const event = { ...input, jobId: this.id, seq: ++this.seq, ts: Date.now() };
    this.history.push(event);
    if (this.history.length > this.maxHistory) this.trimHistory();
    for (const l of this.listeners) safeCall(l, event);
  }

  /** Drop the oldest log/progress events first; keep status and step boundaries. */
  private trimHistory(): void {
    const idx = this.history.findIndex((e) => e.type === 'log' || e.type === 'progress');
    this.history.splice(idx === -1 ? 0 : idx, 1);
  }

  private log(level: LogLevel, message: string, stream: LogStream = 'system'): void {
    const stepId = this.currentStep.getStore();
    const ev: JobEventInput = { type: 'log', level, stream, message: this.redact(message) };
    if (stepId) ev.stepId = stepId;
    this.emit(ev);
  }

  private createContext(): JobContext {
    const ctx: JobContext = {
      jobId: this.id,
      signal: this.signal,
      log: (level, message, opts) => this.log(level, message, opts?.stream),
      debug: (m) => this.log('debug', m),
      info: (m) => this.log('info', m),
      warn: (m) => this.log('warn', m),
      error: (m) => this.log('error', m),
      progress: (current, total, opts) => {
        const p: JobProgress = { current };
        if (total !== undefined) p.total = total;
        if (opts?.unit) p.unit = opts.unit;
        if (opts?.message) p.message = this.redact(opts.message);
        this._progress = p;
        const stepId = this.currentStep.getStore();
        this.emit({ type: 'progress', ...p, ...(stepId ? { stepId } : {}) });
      },
      step: async <T>(title: string, fn: () => Promise<T> | T, opts?: { id?: string }): Promise<T> => {
        ctx.throwIfCancelled();
        ++this.stepCounter;
        let stepId = opts?.id || `step${this.stepCounter}`;
        if (this.stepIds.has(stepId)) stepId = `${stepId}-${this.stepCounter}`;
        this.stepIds.add(stepId);
        const parentStepId = this.currentStep.getStore();
        this.emit({ type: 'step-start', stepId, title, ...(parentStepId ? { parentStepId } : {}) });
        try {
          const out = await this.currentStep.run(stepId, fn);
          this.emit({ type: 'step-end', stepId, status: 'succeeded' });
          return out;
        } catch (err) {
          const error = serializeError(err);
          error.message = this.redact(error.message);
          this.emit({ type: 'step-end', stepId, status: this.signal.aborted ? 'cancelled' : 'failed', error });
          throw err;
        }
      },
      addSecret: (secret) => {
        if (!secret || this.secrets.includes(secret)) return;
        this.secrets.push(secret);
        this.redact = createRedactor(this.secrets);
      },
      throwIfCancelled: () => {
        if (this.signal.aborted) {
          const reason: unknown = this.signal.reason;
          throw reason instanceof Error ? reason : new CancelledError();
        }
      },
    };
    return ctx;
  }
}

function safeCall(listener: JobListener, event: JobEvent): void {
  try {
    listener(event);
  } catch {
    // A faulty subscriber (e.g. a closed IPC channel) must never break the job.
  }
}
