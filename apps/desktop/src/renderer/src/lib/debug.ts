/*
 * Dev-only inspection hook for agents: `window.__navetteDebug`, read over CDP by e2e/drive.ts
 * (`drive state`) and the e2e suite. Installed only when the main process reports an unpackaged
 * app (AppInfo.isDev = !app.isPackaged): a packaged build never exposes it.
 */
import { getState } from './store';
import type { State } from './store';

export interface NavetteDebugHook {
  /** JSON-safe copy of the renderer store. */
  state(): State;
}

declare global {
  interface Window {
    __navetteDebug?: NavetteDebugHook;
  }
}

export function installDebugHook(): void {
  if (!getState().info?.isDev) return;
  window.__navetteDebug = {
    state: () => JSON.parse(JSON.stringify(getState())) as State,
  };
}
