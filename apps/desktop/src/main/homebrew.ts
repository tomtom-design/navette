/*
 * Is Homebrew installed (T148)? The DDEV and mkcert fixes the window shows are `brew install` commands: on a Mac
 * without Homebrew the window says to get it from brew.sh first. A file check where Homebrew's installer puts the
 * brew binary (Apple silicon, then Intel); never a shell, never `brew` itself.
 */
import { existsSync } from 'node:fs';

export const HOMEBREW_PATHS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'] as const;

export function homebrewInstalled(exists: (path: string) => boolean = existsSync): boolean {
  return HOMEBREW_PATHS.some((p) => exists(p));
}
