/*
 * Read-only plans of the form sheets (Set Up in Navette, New Site, runtime edits): planned again
 * after every change, but only once typing pauses, and only the latest request's answer counts.
 *
 *   request(a) · request(b) · request(c) ── PLAN_DEBOUNCE_MS quiet ──▶ run(c) ──▶ onResult / onError
 *
 * a and b never run. An answer to an older request, or one that lands after cancel(), is dropped,
 * so a slow plan for "harbor-b" can never replace the plan for "harbor-bakery".
 *
 * The planner itself is pure (no React, no IPC: run and the handlers are injected), so vitest runs
 * it with fake timers (test/debounced-plan.test.ts). usePlanner() keeps one per sheet.
 */
import { useEffect, useState } from 'react';

/** Quiet time after the last change before a plan is requested (typing a folder name, a hostname…). */
export const PLAN_DEBOUNCE_MS = 400;

export interface PlanHandlers<I, R> {
  /** The request itself (an IPC call). */
  run(input: I): Promise<R>;
  /** The latest request's answer. */
  onResult(value: R): void;
  /** The latest request's failure. */
  onError(err: unknown): void;
}

export interface Planner<I> {
  /** Plans `input` once `delay` ms pass without another request (0: on the next tick). Replaces a request not sent yet. */
  request(input: I, delay?: number): void;
  /** Drops the request not sent yet; an answer still on its way is ignored. */
  cancel(): void;
}

export function createPlanner<I, R>(handlers: PlanHandlers<I, R>): Planner<I> {
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    request(input, delay = PLAN_DEBOUNCE_MS) {
      clear();
      const mine = ++seq;
      timer = setTimeout(() => {
        timer = undefined;
        // A run that throws at once is a failure like a rejection.
        new Promise<R>((resolve) => resolve(handlers.run(input))).then(
          (value) => mine === seq && handlers.onResult(value),
          (err: unknown) => mine === seq && handlers.onError(err),
        );
      }, delay);
    },
    cancel() {
      clear();
      seq++;
    },
  };
}

/**
 * One planner for the component's lifetime, cancelled on unmount. The handlers are read once: pass
 * state setters and functions of the input only (the input carries everything a request needs).
 */
export function usePlanner<I, R>(handlers: PlanHandlers<I, R>): Planner<I> {
  const [planner] = useState(() => createPlanner(handlers));
  useEffect(() => () => planner.cancel(), [planner]);
  return planner;
}
