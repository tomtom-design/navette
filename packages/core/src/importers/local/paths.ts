import { homedir } from 'node:os';
import path from 'node:path';
import { expandHome } from '../../util/paths.js';

export const NAVETTE_LOCAL_DIR_ENV = 'NAVETTE_LOCAL_DIR';
export const NAVETTE_LOCAL_LOGS_DIR_ENV = 'NAVETTE_LOCAL_LOGS_DIR';

/** Local's app data dir (sites.json, connect-events-*.json). Read-only for Navette. */
export function defaultLocalDataDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const o = env[NAVETTE_LOCAL_DIR_ENV];
  if (o && o.trim() !== '') return path.resolve(expandHome(o.trim(), home));
  return path.join(home, 'Library', 'Application Support', 'Local');
}

/** Where Local writes `local-lightning*.log` (JSON lines). Read-only for Navette. */
export function defaultLocalLogsDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const o = env[NAVETTE_LOCAL_LOGS_DIR_ENV];
  if (o && o.trim() !== '') return path.resolve(expandHome(o.trim(), home));
  return path.join(home, 'Library', 'Logs');
}
