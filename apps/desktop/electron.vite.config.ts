import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import { defaultServerConditions } from 'vite';
import type { Plugin } from 'vite';
import { backgroundExecutable } from './e2e/lib/background-app.ts';
import { launchMode } from './src/main/launch-mode.ts';

// Agent launches (`NAVETTE_BACKGROUND=1 … pnpm dev`, screenshot mode) start Electron from its
// LSUIElement copy, so not even a Dock icon flashes before the app hides itself
// (e2e/lib/background-app.ts). electron-vite starts ELECTRON_EXEC_PATH when it is set.
if (launchMode({ isPackaged: false, env: process.env }).background && !process.env.ELECTRON_EXEC_PATH) {
  const electron = createRequire(import.meta.url)('electron') as unknown;
  const cacheDir = resolve(import.meta.dirname, 'node_modules/.cache/navette-background-apps');
  if (typeof electron === 'string') process.env.ELECTRON_EXEC_PATH = backgroundExecutable(electron, cacheDir);
}

/**
 * Strict CSP for the packaged renderer (dev needs inline scripts for React Fast Refresh and a
 * websocket for HMR, so the policy is only injected into production builds).
 */
function productionCsp(): Plugin {
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return {
    name: 'navette:csp',
    apply: 'build',
    transformIndexHtml: () => [
      { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend' },
    ],
  };
}

export default defineConfig({
  main: {
    build: {
      outDir: 'dist/main',
      lib: { entry: resolve(import.meta.dirname, 'src/main/index.ts') },
      // One self-contained bundle (@navette/core and zod inlined): the packaged app ships no
      // node_modules, so the pnpm workspace link never has to be resolved at runtime.
      externalizeDeps: false,
    },
    // Bundle @navette/core from its TypeScript sources (like vitest and typecheck): no stale or
    // missing core dist in dev or packaging.
    ssr: { resolve: { conditions: ['@navette/source', ...defaultServerConditions] } },
  },
  preload: {
    build: {
      outDir: 'dist/preload',
      // Sandboxed preloads cannot load ES modules nor node_modules: one self-contained CJS file.
      externalizeDeps: false,
      lib: { entry: resolve(import.meta.dirname, 'src/preload/index.ts') },
      rolldownOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: {
    root: 'src/renderer',
    build: {
      outDir: resolve(import.meta.dirname, 'dist/renderer'),
      rolldownOptions: { input: resolve(import.meta.dirname, 'src/renderer/index.html') },
    },
    plugins: [react(), tailwindcss(), productionCsp()],
    // Pre-bundle up front so the dev server never reloads the window mid-session to add a dep.
    optimizeDeps: { include: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom/client', 'lucide-react', '@tanstack/react-virtual'] },
  },
});
