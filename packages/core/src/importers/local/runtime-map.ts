import type { Runtime } from '../../types/site.js';
import type { LocalSiteRecord } from './raw.js';

export const DEFAULT_PHP = '8.2';
export const DEFAULT_DB: Runtime['database'] = { type: 'mysql', version: '8.0' };

export interface RuntimeMapping {
  runtime: Runtime;
  notes: string[];
  warnings: string[];
}

/** "8.4.27" → "8.4"; undefined when not a version. */
export function majorMinor(version: string | undefined): string | undefined {
  const m = version ? /^(\d+)\.(\d+)/.exec(version.trim()) : null;
  return m ? `${m[1]}.${m[2]}` : undefined;
}

/**
 * Map Local's service versions to a DDEV runtime. `services.*.version` is authoritative (it is
 * what Local actually runs); the top-level `phpVersion`/`database`/`webServer` fields are often
 * stale or missing and are only used as a fallback.
 */
export function mapLocalRuntime(rec: LocalSiteRecord): RuntimeMapping {
  const notes: string[] = [];
  const warnings: string[] = [];
  const services = Object.values(rec.services ?? {});
  const byRole = (role: string, names: string[]) =>
    services.find((s) => s.role === role) ?? services.find((s) => names.includes(s.name.toLowerCase()));

  // PHP
  const phpSvc = byRole('php', ['php']);
  let php = majorMinor(phpSvc?.version);
  const phpField = majorMinor(rec.phpVersion);
  if (php && phpField && php !== phpField) {
    notes.push(`Local's phpVersion field says ${rec.phpVersion}, but its PHP service runs ${phpSvc?.version}; using ${php}`);
  }
  if (!php) php = phpField;
  if (!php) {
    php = DEFAULT_PHP;
    warnings.push(`No PHP version found; defaulting to ${DEFAULT_PHP}`);
  }

  // Database
  const dbSvc = byRole('db', ['mysql', 'mariadb']);
  let database: Runtime['database'] | undefined;
  if (dbSvc) {
    const type = dbSvc.name.toLowerCase() === 'mariadb' ? 'mariadb' : 'mysql';
    const version = majorMinor(dbSvc.version);
    if (version) database = { type, version };
  }
  if (!database && rec.database) {
    const m = /^(mysql|mariadb)-(.+)$/i.exec(rec.database);
    const version = majorMinor(m?.[2]);
    if (m && version) database = { type: m[1]!.toLowerCase() as 'mysql' | 'mariadb', version };
  }
  if (!database) {
    database = DEFAULT_DB;
    warnings.push(`No database version found; defaulting to ${DEFAULT_DB.type} ${DEFAULT_DB.version}`);
  }

  // Web server
  const httpSvc = byRole('http', ['nginx', 'apache']);
  const serverName = (httpSvc?.name ?? rec.webServer?.split('-')[0] ?? '').toLowerCase();
  let webserver: Runtime['webserver'];
  if (serverName === 'apache') webserver = 'apache-fpm';
  else if (serverName === 'nginx') webserver = 'nginx-fpm';
  else {
    webserver = 'nginx-fpm';
    warnings.push(`Unknown web server "${serverName || 'none'}"; defaulting to nginx-fpm`);
  }

  return { runtime: { provider: 'ddev', php, database, webserver }, notes, warnings };
}
