/*
 * Prints the Electron executable agents launch (an LSUIElement clone: no Dock icon, see
 * lib/background-app.ts), for launches the driver does not make itself, e.g.
 *   ELECTRON_EXEC_PATH="$(node e2e/agent-electron.ts)" NAVETTE_BACKGROUND=1 NAVETTE_BACKEND=demo NAVETTE_DATA_DIR=… pnpm --filter desktop dev
 * (electron-vite starts ELECTRON_EXEC_PATH instead of node_modules' Electron). Plain-node compatible.
 */
import { electronBinary } from './lib/scratch.ts';

console.log(electronBinary());
