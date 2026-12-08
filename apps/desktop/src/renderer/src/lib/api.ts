import type { NavetteBridge, NavetteService, RendererEvent, SerializedError } from '../../../shared/types';

declare global {
  interface Window {
    navette?: NavetteBridge;
    __navetteScreenshot?: (scene: string) => Promise<boolean>;
  }
}

/** Error from the main process, with its stable `code` (e.g. CONFIRMATION_REQUIRED). */
export class ApiError extends Error {
  readonly code: string | undefined;
  /** Structured details main chose to send (e.g. a changed SFTP host key's fingerprints). */
  readonly details: Record<string, unknown> | undefined;
  constructor(err: SerializedError) {
    super(err.message);
    this.name = err.name;
    this.code = err.code;
    this.details = err.details;
  }
}

function bridge(): NavetteBridge {
  if (!window.navette) throw new Error('Navette bridge unavailable: open this page inside the Navette app.');
  return window.navette;
}

/** `window.navette`, unwrapped: methods resolve with values and reject with ApiError. */
export const api: NavetteService = new Proxy({} as NavetteService, {
  get(_t, ns: string) {
    return new Proxy(
      {},
      {
        get(_t2, method: string) {
          return async (...args: unknown[]) => {
            const group = (bridge() as unknown as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>)[ns];
            const fn = group?.[method];
            if (!fn) throw new Error(`Unknown API method ${ns}.${method}`);
            const res = (await fn(...args)) as { ok: true; value: unknown } | { ok: false; error: SerializedError };
            if (res.ok) return res.value;
            throw new ApiError(res.error);
          };
        },
      },
    );
  },
});

export function onEvent(listener: (e: RendererEvent) => void): () => void {
  return bridge().onEvent(listener);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
