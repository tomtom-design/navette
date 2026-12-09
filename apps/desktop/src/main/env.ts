import path from 'node:path';

/** Where Homebrew (Apple silicon, then Intel) puts ddev, docker, mkcert and ssh helpers. */
export const TOOL_PATHS = ['/opt/homebrew/bin', '/usr/local/bin'];

/**
 * PATH for child processes. An app opened from Finder or at login gets launchd's minimal
 * `/usr/bin:/bin:/usr/sbin:/sbin`; append the Homebrew folders that are missing (existing entries
 * keep their order and priority).
 */
export function withToolPaths(current: string | undefined): string {
  const parts = (current ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of TOOL_PATHS) if (!parts.includes(dir)) parts.push(dir);
  return parts.join(path.delimiter);
}

/** Developer flag: FTP environments in the app (v0.1.4 ships without them, T63). Read once at launch. */
export const NAVETTE_EXPERIMENTAL_FTP_ENV = 'NAVETTE_EXPERIMENTAL_FTP';

/** True only for NAVETTE_EXPERIMENTAL_FTP=1 (or true / yes / on); unset or anything else: FTP stays hidden. */
export function experimentalFtpFromEnv(env: NodeJS.ProcessEnv): boolean {
  return ['1', 'true', 'yes', 'on'].includes(env[NAVETTE_EXPERIMENTAL_FTP_ENV]?.trim().toLowerCase() ?? '');
}
