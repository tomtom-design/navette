import { homedir } from 'node:os';
import path from 'node:path';
import { expandHome } from '../util/paths.js';

export const NAVETTE_DATA_DIR_ENV = 'NAVETTE_DATA_DIR';

/**
 * Navette data directory: `$NAVETTE_DATA_DIR` if set, else `~/Library/Application Support/Navette`.
 */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const override = env[NAVETTE_DATA_DIR_ENV];
  if (override && override.trim() !== '') return path.resolve(expandHome(override.trim(), home));
  return path.join(home, 'Library', 'Application Support', 'Navette');
}
