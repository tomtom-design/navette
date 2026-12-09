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
