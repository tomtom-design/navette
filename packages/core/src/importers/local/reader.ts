import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../../errors.js';
import { isNotFound } from '../../util/fs.js';
import { LocalConnectEventSchema, LocalSiteRecordSchema } from './raw.js';
import type { LocalConnectEvent, LocalSiteRecord } from './raw.js';

export interface LocalSitesReadResult {
  sitesJsonPath: string;
  sites: LocalSiteRecord[];
  /** Records that could not be parsed (kept out of the import, reported as warnings). */
  invalid: Array<{ key: string; error: string }>;
}

/** Read and validate Local's `sites.json` (strictly read-only). */
export async function readLocalSites(localDir: string): Promise<LocalSitesReadResult> {
  const sitesJsonPath = path.join(localDir, 'sites.json');
  let text: string;
  try {
    text = await readFile(sitesJsonPath, 'utf8');
  } catch (err) {
    if (isNotFound(err)) {
      throw new NavetteError('LOCAL_NOT_FOUND', `Local sites.json not found at ${sitesJsonPath}`, { cause: err });
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new NavetteError('LOCAL_CORRUPT', `Local sites.json is not valid JSON (${sitesJsonPath})`, { cause: err });
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new NavetteError('LOCAL_CORRUPT', `Local sites.json is not an object keyed by site id (${sitesJsonPath})`);
  }
  const sites: LocalSiteRecord[] = [];
  const invalid: LocalSitesReadResult['invalid'] = [];
  for (const [key, value] of Object.entries(raw)) {
    const res = LocalSiteRecordSchema.safeParse(value);
    if (res.success) sites.push(res.data);
    else invalid.push({ key, error: z.prettifyError(res.error) });
  }
  return { sitesJsonPath, sites, invalid };
}

export interface ConnectEventsReadResult {
  /** Local site id → events, newest first. */
  bySite: Map<string, LocalConnectEvent[]>;
  files: string[];
  invalidFiles: Array<{ file: string; error: string }>;
}

/** Read every `connect-events-<siteId>.json` (push/pull history per site). */
export async function readConnectEvents(localDir: string): Promise<ConnectEventsReadResult> {
  const bySite = new Map<string, LocalConnectEvent[]>();
  const files: string[] = [];
  const invalidFiles: ConnectEventsReadResult['invalidFiles'] = [];
  let entries: string[];
  try {
    entries = await readdir(localDir);
  } catch (err) {
    if (isNotFound(err)) return { bySite, files, invalidFiles };
    throw err;
  }
  for (const name of entries.sort()) {
    const m = /^connect-events-(.+)\.json$/.exec(name);
    if (!m) continue;
    const file = path.join(localDir, name);
    files.push(file);
    try {
      const parsed = z.array(LocalConnectEventSchema).safeParse(JSON.parse(await readFile(file, 'utf8')));
      if (!parsed.success) {
        invalidFiles.push({ file, error: z.prettifyError(parsed.error) });
        continue;
      }
      bySite.set(m[1]!, [...parsed.data].sort((a, b) => b.timestamp - a.timestamp));
    } catch (err) {
      invalidFiles.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { bySite, files, invalidFiles };
}
