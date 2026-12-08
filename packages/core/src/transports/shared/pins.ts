/*
 * Navette-owned pin files (never ~/.ssh): SFTP host keys (`sftp_known_hosts.json`) and FTPS certificates
 * (`ftp_tls_pins.json`). JSON validated with zod, written atomically with mode 0600; a missing file is an
 * empty one, a damaged one is an error (a pin must never be silently dropped).
 */
import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import { atomicWriteFile, isNotFound } from '../../util/fs.js';

/** Key of a pin: `[host]:port`. */
export function pinId(host: string, port: number): string {
  return `[${host}]:${port}`;
}

/** Read a pin file: `empty()` when it does not exist, `invalid(err)` thrown when it cannot be read or parsed. */
export async function readPinFile<T>(file: string, schema: z.ZodType<T>, empty: () => T, invalid: (err: unknown) => Error): Promise<T> {
  try {
    return schema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (err) {
    if (isNotFound(err)) return empty();
    throw invalid(err);
  }
}

export async function writePinFile(file: string, data: unknown): Promise<void> {
  await atomicWriteFile(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}
