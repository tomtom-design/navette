/*
 * Sandboxed preload: exposes `window.navette` (typed NavetteBridge) and nothing else.
 * Bundled as a single CJS file; may only import `electron` and dependency-free shared modules.
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import { channelFor, EVENT_CHANNEL, SERVICE_METHODS } from '../shared/ipc.js';
import type { RendererEvent } from '../shared/types.js';

const bridge: Record<string, unknown> = {};
for (const method of SERVICE_METHODS) {
  const [ns, name] = method.split('.') as [string, string];
  const group = (bridge[ns] ??= {}) as Record<string, unknown>;
  // Results come back as IpcResult envelopes: errors keep their `code` across contextBridge.
  group[name] = (...args: unknown[]) => ipcRenderer.invoke(channelFor(method), ...args);
}

bridge.onEvent = (listener: (e: RendererEvent) => void) => {
  const handler = (_e: IpcRendererEvent, payload: RendererEvent) => listener(payload);
  ipcRenderer.on(EVENT_CHANNEL, handler);
  return () => {
    ipcRenderer.removeListener(EVENT_CHANNEL, handler);
  };
};

// Shape: NavetteBridge (shared/types.ts); the renderer's lib/api.ts unwraps the envelopes.
contextBridge.exposeInMainWorld('navette', bridge);
