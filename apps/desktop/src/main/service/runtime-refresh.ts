/*
 * Runtime states and health without duplicate work (T68). `statusAll` (`ddev list`) and `health`
 * (`docker info`, `ddev version`) are asked for by the menu-bar item and the window at once (launch,
 * sites-changed): one shared request answers both, and its answer is reused for a moment. On window
 * focus or menu-bar open they are asked again, at most every 30 s, so a Docker started or a site
 * stopped in a terminal shows without a polling loop. Pure: no Electron, no backend.
 */

/** How long an answer is reused (callers a moment apart share it). */
export const RUNTIME_ANSWER_TTL_MS = 2_000;
/** Window focus / menu-bar open ask again at most this often. */
export const RUNTIME_REFRESH_INTERVAL_MS = 30_000;

/** Fetches again at most this many times when invalidated mid-flight (the answer may predate the change). */
const MAX_REFETCH = 2;

export interface SharedFetchOptions<T> {
  fetch: () => Promise<T>;
  /** Monotonic milliseconds. */
  clock: () => number;
  ttlMs?: number;
  /** Each answer kept (not one that an invalidation overtook): main publishes what changed. */
  onFresh?: (value: T) => void;
}

/**
 * One request at a time, shared by every caller; its answer is reused for `ttlMs` after it arrives.
 * `invalidate()` forgets it: the next call asks again, and callers waiting on a request that started
 * before the invalidation get a new one's answer.
 */
export class SharedFetch<T> {
  private cached: { value: T; at: number } | undefined;
  private inflight: Promise<T> | undefined;
  private generation = 0;
  /** `amend` patches made while the current request is under way: its answer, older than them, takes them. */
  private amendments: Array<(value: T) => T> | undefined;
  private readonly ttlMs: number;

  constructor(private readonly opts: SharedFetchOptions<T>) {
    this.ttlMs = opts.ttlMs ?? RUNTIME_ANSWER_TTL_MS;
  }

  get(): Promise<T> {
    const c = this.cached;
    if (c && this.opts.clock() - c.at < this.ttlMs) return Promise.resolve(c.value);
    if (!this.inflight) {
      const request = this.load().finally(() => {
        if (this.inflight === request) this.inflight = undefined;
      });
      this.inflight = request;
    }
    return this.inflight;
  }

  invalidate(): void {
    this.generation++;
    this.cached = undefined;
  }

  /**
   * A newer value for part of the answer, learnt outside `fetch` (T79: a status the runtime pushed). The
   * kept answer takes it at once (its age unchanged), and so does the answer of a request already under
   * way, so one that started before never brings the older value back. Nothing is published (`onFresh`
   * is not called): the caller publishes what it learnt.
   */
  amend(patch: (value: T) => T): void {
    if (this.cached) this.cached = { value: patch(this.cached.value), at: this.cached.at };
    this.amendments?.push(patch);
  }

  private async load(): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const generation = this.generation;
      const amendments: Array<(value: T) => T> = [];
      this.amendments = amendments;
      let value: T;
      try {
        value = await this.opts.fetch();
      } finally {
        if (this.amendments === amendments) this.amendments = undefined;
      }
      for (const patch of amendments) value = patch(value);
      if (generation === this.generation) {
        this.cached = { value, at: this.opts.clock() };
        try {
          this.opts.onFresh?.(value);
        } catch {
          // publishing is best effort: the callers still get the answer
        }
        return value;
      }
      if (attempt >= MAX_REFETCH) return value; // never kept nor published
    }
  }
}

/** Leading-edge throttle: `take()` is true at most once per `intervalMs`; `mark()` counts a refresh made anyway. */
export class RefreshThrottle {
  private last: number;

  constructor(
    private readonly clock: () => number,
    private readonly intervalMs = RUNTIME_REFRESH_INTERVAL_MS,
  ) {
    // Launch counts as a refresh: the window and the menu-bar item load states and health then.
    this.last = clock();
  }

  take(): boolean {
    const now = this.clock();
    if (now - this.last < this.intervalMs) return false;
    this.last = now;
    return true;
  }

  mark(): void {
    this.last = this.clock();
  }
}
