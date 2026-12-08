import { access, constants } from 'node:fs/promises';
import path from 'node:path';

export interface BinaryPaths {
  ddev: string;
  mkcert: string;
  docker: string;
}

/** Homebrew first: a different `mkcert` from npm can shadow the real one on PATH. */
const CANDIDATES: Record<keyof BinaryPaths, string[]> = {
  ddev: ['/opt/homebrew/bin/ddev', '/usr/local/bin/ddev'],
  mkcert: ['/opt/homebrew/bin/mkcert', '/usr/local/bin/mkcert'],
  docker: [
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
    '/Applications/Docker.app/Contents/Resources/bin/docker',
  ],
};

/** Extra PATH entries so child processes (ddev calls docker, mkcert) work when launched from a GUI. */
export const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/Applications/Docker.app/Contents/Resources/bin'];

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Absolute path when one of the well-known locations exists, else the bare name (resolved via PATH). */
export async function findBinary(name: keyof BinaryPaths, overrides: Partial<BinaryPaths> = {}): Promise<string> {
  const o = overrides[name];
  if (o) return o;
  for (const c of CANDIDATES[name]) if (await isExecutable(c)) return c;
  return name;
}

export async function findBinaries(overrides: Partial<BinaryPaths> = {}): Promise<BinaryPaths> {
  const [ddev, mkcert, docker] = await Promise.all([
    findBinary('ddev', overrides),
    findBinary('mkcert', overrides),
    findBinary('docker', overrides),
  ]);
  return { ddev, mkcert, docker };
}

export function augmentedPath(current: string | undefined): string {
  const parts = [...EXTRA_PATH, ...(current ?? '').split(path.delimiter).filter(Boolean)];
  return [...new Set(parts)].join(path.delimiter);
}
