import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isNotFound } from '../../util/fs.js';

/*
 * Local leaves the last transferred WP Engine DB dump at `<docroot>/_wpeprivate/autoload.sql`.
 * After a pull it is the *remote* DB, which usually contains WP Engine paths
 * (`/nas/content/live/<install>`) and default domains (`<install>.wpenginepowered.com`).
 * After a push it is the local DB, and copied sites can carry another site's installs, so these
 * are weak hints only: they are reported as candidates and never auto-assigned.
 */

const NAS_RE = /\/nas\/content\/(?:live|staging)\/([a-z][a-z0-9]{2,13})(?![a-z0-9])/g;
const WPE_DOMAIN_RE = /(?<![a-z0-9.-])([a-z][a-z0-9]{2,13})\.(?:wpengine|wpenginepowered)\.com(?![a-z0-9])/g;
/** WP Engine service hostnames that are not installs. */
const RESERVED = new Set(['www', 'my', 'api', 'updates', 'downloads', 'support', 'status', 'help', 'wpengine']);
const OVERLAP = 128;

export interface DumpInstallHint {
  install: string;
  /** Occurrences in the dump. */
  count: number;
  kind: 'nas-path' | 'domain';
}

export interface DumpScanResult {
  file: string;
  mtimeMs: number;
  sizeBytes: number;
  hints: DumpInstallHint[];
}

/** Scan `<docroot>/_wpeprivate/autoload.sql` if present (streamed, read-only). */
export async function scanWpeDump(docroot: string): Promise<DumpScanResult | undefined> {
  const file = path.join(docroot, '_wpeprivate', 'autoload.sql');
  let st;
  try {
    st = await stat(file);
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
  if (!st.isFile()) return undefined;

  const counts = new Map<string, DumpInstallHint>();
  const add = (install: string, kind: DumpInstallHint['kind']): void => {
    if (RESERVED.has(install)) return;
    const key = `${kind}:${install}`;
    const h = counts.get(key) ?? { install, count: 0, kind };
    h.count++;
    counts.set(key, h);
  };

  // Matches are counted by start index within [from, limit); the last OVERLAP chars are carried
  // to the next chunk (plus one char of look-behind context) so no match is cut at a boundary.
  const scan = (buf: string, from: number, limit: number): void => {
    for (const [re, kind] of [
      [NAS_RE, 'nas-path'],
      [WPE_DOMAIN_RE, 'domain'],
    ] as const) {
      for (const m of buf.matchAll(re)) {
        if (m.index >= from && m.index < limit) add(m[1]!, kind);
      }
    }
  };
  let buf = '';
  let from = 0;
  const stream = createReadStream(file, { encoding: 'latin1', highWaterMark: 1 << 20 });
  for await (const chunk of stream as AsyncIterable<string>) {
    buf += chunk;
    const limit = buf.length - OVERLAP;
    if (limit > from) {
      scan(buf, from, limit);
      buf = buf.slice(limit - 1);
      from = 1;
    }
  }
  scan(buf, from, buf.length);
  const hints = [...counts.values()].sort((a, b) => b.count - a.count);
  return { file, mtimeMs: st.mtimeMs, sizeBytes: st.size, hints };
}
