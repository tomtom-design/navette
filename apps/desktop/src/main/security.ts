import { pathToFileURL } from 'node:url';

export interface WindowPaths {
  preload: string;
  rendererIndex: string;
  /** Vite dev server (electron-vite sets ELECTRON_RENDERER_URL in dev). */
  devServerUrl: string | undefined;
}

/** Our renderer and nothing else may call IPC or be navigated to. */
export function makeSenderCheck(paths: WindowPaths): (url: string | undefined) => boolean {
  const fileUrl = pathToFileURL(paths.rendererIndex).toString();
  const devOrigin = paths.devServerUrl ? new URL(paths.devServerUrl).origin : undefined;
  return (url) => {
    if (!url) return false;
    if (url === fileUrl || url.startsWith(fileUrl + '#') || url.startsWith(fileUrl + '?')) return true;
    if (devOrigin) {
      try {
        return new URL(url).origin === devOrigin;
      } catch {
        return false;
      }
    }
    return false;
  };
}
