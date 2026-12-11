/*
 * Recent Syncs of a site: its pulls and pushes (Navette's and Local's), Navette's git deploys (history
 * entries of kind `deploy`) and the deploy workflow's GitHub Actions runs made outside Navette
 * (deploy.runs), merged newest first. A run Navette started is in both lists: the history entry wins
 * (same run id). T173: a restore (history kind `restore`: local backups, or a push's backups on the remote) is a row of
 * its own, never a pull or push, and the environment cards' last pull or push (lastSyncByEnv) ignores it. Pure: shared by the renderer and the tests.
 */
import type { DeployRun, SiteDeployRuns } from './deploy.js';
import type { SyncHistoryItem } from './types.js';

export type DeployHistoryItem = SyncHistoryItem & { kind: 'deploy'; deploy: NonNullable<SyncHistoryItem['deploy']> };

export type RecentSyncRow =
  /** A pull or push (unchanged rows). */
  | { kind: 'sync'; key: string; at: string; item: SyncHistoryItem }
  /** A Navette deploy (history entry of kind `deploy`). */
  | { kind: 'deploy'; key: string; at: string; item: DeployHistoryItem }
  /** T173: a restore (history entry of kind `restore`; direction pull: local backups, push: on the remote). */
  | { kind: 'restore'; key: string; at: string; item: SyncHistoryItem }
  /** A run of the deploy workflow started outside Navette (a git push from a terminal, GitHub's Run workflow…). */
  | { kind: 'run'; key: string; at: string; envId: string; envName: string; run: DeployRun };

export interface RecentSyncsView {
  rows: RecentSyncRow[];
  /** One discreet line when an environment's runs could not be listed (gh missing, no access…). */
  runsUnavailable?: string;
}

/** Rows shown. */
export const RECENT_SYNCS_LIMIT = 7;

/** Not worth a line: the environment simply has no git deploy (any more). */
const QUIET_RUN_ERRORS = new Set(['DEPLOY_NO_CODE_DEPLOY']);

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

const isDeployItem = (item: SyncHistoryItem): item is DeployHistoryItem => item.kind === 'deploy' && !!item.deploy;

/** History and runs merged newest first, runs Navette started (same id as a history entry) dropped, at most `limit` rows. */
export function recentSyncs(history: readonly SyncHistoryItem[] | undefined, runs: SiteDeployRuns | undefined, limit = RECENT_SYNCS_LIMIT): RecentSyncsView {
  const rows: RecentSyncRow[] = [];
  const seen = new Set<number>();
  for (const item of history ?? []) {
    if (isDeployItem(item)) {
      if (item.deploy.runId !== undefined) seen.add(item.deploy.runId);
      rows.push({ kind: 'deploy', key: `h:${item.id}`, at: item.at, item });
    } else if (item.kind === 'restore') {
      rows.push({ kind: 'restore', key: `h:${item.id}`, at: item.at, item });
    } else {
      rows.push({ kind: 'sync', key: `h:${item.id}`, at: item.at, item });
    }
  }
  let runsUnavailable: string | undefined;
  for (const env of runs?.envs ?? []) {
    if (env.error && !QUIET_RUN_ERRORS.has(env.error.code)) runsUnavailable ??= `GitHub runs unavailable: ${env.error.message}`;
    for (const run of env.runs) {
      // History wins: GitHub lists Navette's own deploys too. Two environments on one branch list a run twice.
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      rows.push({ kind: 'run', key: `r:${run.id}`, at: run.finishedAt ?? run.startedAt, envId: env.envId, envName: env.envName, run });
    }
  }
  // Newest first; ties keep their order (history before runs).
  const sorted = rows.map((row, i) => ({ row, i, t: time(row.at) })).sort((a, b) => b.t - a.t || a.i - b.i);
  return { rows: sorted.slice(0, limit).map((x) => x.row), ...(runsUnavailable ? { runsUnavailable } : {}) };
}

/**
 * The environment cards' "Pulled …" / "Pushed …": each environment's newest pull or push (by envId, else name), from a
 * history newest first. Only rows without a kind: a git deploy is neither, and a restore (T173) put back the state from
 * before a pull (local backups) or a push (on the remote, engine T136), so it never counts as one.
 */
export function lastSyncByEnv(history: readonly SyncHistoryItem[] | undefined): Record<string, SyncHistoryItem> {
  const out: Record<string, SyncHistoryItem> = {};
  for (const h of history ?? []) {
    if (h.kind !== undefined) continue;
    const key = h.envId ?? h.envName;
    out[key] ??= h;
  }
  return out;
}

export type OutcomeTone = 'red' | 'neutral' | 'accent';

/**
 * Badge of a GitHub Actions run, null when it succeeded (no badge, like a succeeded sync): "Running"
 * or "Queued" until it completes, "Failed", "Timed out", "Cancelled", else GitHub's conclusion in words.
 */
export function runOutcome(run: Pick<DeployRun, 'status' | 'conclusion'>): { label: string; tone: OutcomeTone } | null {
  if (run.status !== 'completed') return { label: run.status === 'in_progress' ? 'Running' : 'Queued', tone: 'accent' };
  switch (run.conclusion) {
    case 'success':
      return null;
    case 'failure':
    case 'startup_failure':
      return { label: 'Failed', tone: 'red' };
    case 'timed_out':
      return { label: 'Timed out', tone: 'red' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
    case null:
      return { label: 'Unknown', tone: 'neutral' };
    default: {
      const words = run.conclusion.replace(/_/g, ' ');
      return { label: words.charAt(0).toUpperCase() + words.slice(1), tone: 'neutral' };
    }
  }
}

/** Badge of a Navette deploy (its job's outcome), null when it succeeded. */
export function deployOutcome(item: Pick<SyncHistoryItem, 'status'>): { label: string; tone: OutcomeTone } | null {
  if (item.status === 'succeeded') return null;
  return item.status === 'failed' ? { label: 'Failed', tone: 'red' } : { label: 'Cancelled', tone: 'neutral' };
}
