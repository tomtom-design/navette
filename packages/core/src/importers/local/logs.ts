import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { isNotFound } from '../../util/fs.js';

/*
 * Local's main-process log (`~/Library/Logs/local-lightning*.log`, JSON lines, rotated at ~1 MB,
 * ~10 files per series) records the rsync/ssh commands of every push/pull, e.g.
 *   'local+rsync+acmestg@acmestg.ssh.wpengine.net:/sites/acmestg/...', '/Users/me/LocalSites/acme/app/public/'
 * That is the only place on disk where Local exposes the real WP Engine SSH install name.
 * Coverage is limited to the rotation window (recent pushes/pulls only).
 */

export const LOCAL_LOG_FILE_RE = /^local-lightning(?:-verbose)?\d*\.log$/;

const SSH_INSTALL_RE = /(?<![a-z0-9])([a-z][a-z0-9]{2,13})@\1\.ssh\.wpengine\.net/g;
const PULL_DB_RE = /Pulling database for site (\S+) from ([A-Za-z0-9.-]+)/;
const SEARCH_REPLACE_RE = /search-replace\s+(?:--\S+\s+)*(\S+)\s+(\S+)/;
const DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

export interface LogSiteRef {
  localSiteId: string;
  /** Absolute site root (e.g. /Users/me/LocalSites/acme). */
  root: string;
  /** Local domain (e.g. acme.local). */
  domain?: string | undefined;
}

export type LogObservation =
  | { kind: 'ssh-install'; localSiteId: string; install: string; ts: number | undefined; file: string }
  | {
      kind: 'remote-domain';
      localSiteId: string;
      domain: string;
      via: 'pull' | 'push';
      ts: number | undefined;
      file: string;
    };

export interface LogScanResult {
  logsDir: string;
  files: string[];
  observations: LogObservation[];
  /** Install names seen in commands that could not be tied to a site. */
  unattributedInstalls: string[];
}

export async function scanLocalLogs(logsDir: string, sites: readonly LogSiteRef[]): Promise<LogScanResult> {
  let entries: string[];
  try {
    entries = await readdir(logsDir);
  } catch (err) {
    if (isNotFound(err)) return { logsDir, files: [], observations: [], unattributedInstalls: [] };
    throw err;
  }
  const files = entries.filter((f) => LOCAL_LOG_FILE_RE.test(f)).sort().map((f) => path.join(logsDir, f));
  // Longest roots first so nested paths attribute to the most specific site.
  const roots = [...sites].sort((a, b) => b.root.length - a.root.length);
  const byId = new Map(sites.map((s) => [s.localSiteId, s]));
  const byDomain = new Map(sites.filter((s) => s.domain).map((s) => [s.domain!.toLowerCase(), s]));
  const observations: LogObservation[] = [];
  const unattributed = new Set<string>();
  const seen = new Set<string>();

  const push = (o: LogObservation): void => {
    const key = JSON.stringify(o);
    if (seen.has(key)) return;
    seen.add(key);
    observations.push(o);
  };

  for (const file of files) {
    const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes('wpengine') && !line.includes('Pulling database') && !line.includes('search-replace')) continue;
      const { message, ts } = parseLogLine(line);

      if (message.includes('.ssh.wpengine.net')) {
        const site = roots.find((s) => message.includes(s.root + '/') || message.endsWith(s.root));
        for (const m of message.matchAll(SSH_INSTALL_RE)) {
          const install = m[1]!;
          if (site) push({ kind: 'ssh-install', localSiteId: site.localSiteId, install, ts, file });
          else unattributed.add(install);
        }
      }

      const pull = PULL_DB_RE.exec(message);
      if (pull && byId.has(pull[1]!) && DOMAIN_RE.test(pull[2]!)) {
        push({ kind: 'remote-domain', localSiteId: pull[1]!, domain: pull[2]!.toLowerCase(), via: 'pull', ts, file });
      }

      const sr = SEARCH_REPLACE_RE.exec(message);
      if (sr) {
        const a = hostOf(sr[1]!);
        const b = hostOf(sr[2]!);
        const localA = a ? byDomain.get(a) : undefined;
        const localB = b ? byDomain.get(b) : undefined;
        if (localA && b && !localB && DOMAIN_RE.test(b)) {
          push({ kind: 'remote-domain', localSiteId: localA.localSiteId, domain: b, via: 'push', ts, file });
        } else if (localB && a && !localA && DOMAIN_RE.test(a)) {
          push({ kind: 'remote-domain', localSiteId: localB.localSiteId, domain: a, via: 'pull', ts, file });
        }
      }
    }
  }
  // Commands without a local path (e.g. remote `wp db export`) are fine if the same install was
  // attributed through another command.
  const attributed = new Set(observations.flatMap((o) => (o.kind === 'ssh-install' ? [o.install] : [])));
  const unattributedInstalls = [...unattributed].filter((i) => !attributed.has(i)).sort();
  return { logsDir, files, observations, unattributedInstalls };
}

function parseLogLine(line: string): { message: string; ts: number | undefined } {
  try {
    const o = JSON.parse(line) as { message?: unknown; timestamp?: unknown };
    const message = typeof o.message === 'string' ? o.message : line;
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : undefined;
    return { message, ts: ts !== undefined && !Number.isNaN(ts) ? ts : undefined };
  } catch {
    return { message: line, ts: undefined };
  }
}

function hostOf(token: string): string | undefined {
  const t = token.replace(/^['"]+|['"]+$/g, '').replace(/^(?:https?:)?\/\//i, '');
  const host = t.split('/')[0]?.toLowerCase();
  return host && host.length > 0 ? host : undefined;
}
