/*
 * Recent Syncs of a site: pulls and pushes (unchanged rows), Navette's git deploys from its history,
 * and the deploy workflow's GitHub Actions runs made outside Navette (deploy.runs, fetched when the
 * site is shown and after a deploy, never polled), merged newest first without duplicates
 * (src/shared/recent-syncs.ts). GitHub being unreachable costs one discreet line, never the rows.
 * Runs open on GitHub from main (`actionsRun` shell target: ids only from here). A Navette pull, push or deploy
 * whose log main saved has Show Log (T70: the log viewer, by job id).
 */
import { ArrowDownToLine, ArrowUpFromLine, FileText, Rocket, ShieldOff, Workflow } from 'lucide-react';
import { useEffect } from 'react';
import { deployNoun } from '../../../shared/deploy';
import { hasPlainFtpWarning, PLAIN_FTP_LABEL, PLAIN_FTP_RISK } from '../../../shared/ftp';
import { deployOutcome, recentSyncs, runOutcome } from '../../../shared/recent-syncs';
import type { RecentSyncRow } from '../../../shared/recent-syncs';
import type { Site } from '../../../shared/types';
import { loadDeployRuns, openJobLog, openShell } from '../lib/actions';
import { capitalize, relativeTime } from '../lib/format';
import { useStore } from '../lib/store';
import { SkippedChanges } from './SyncSafetyParts';
import { Badge, cx, Group, SectionTitle, Spinner } from './ui';

const short = (sha: string) => sha.slice(0, 7);

export function RecentSyncs({ site }: { site: Site }) {
  const history = useStore((s) => s.history[site.id]);
  const runs = useStore((s) => s.deployRuns[site.id]);
  // Environments deployed with git: their runs are fetched when the site is shown or these settings change.
  const deployKey = site.environments
    .flatMap((e) => (e.codeDeploy ? [`${e.id}:${e.codeDeploy.repo}:${e.codeDeploy.branch}:${e.codeDeploy.workflow ?? ''}`] : []))
    .join('|');
  useEffect(() => {
    if (deployKey) void loadDeployRuns(site.id);
  }, [site.id, deployKey]);

  const view = recentSyncs(history, deployKey ? runs?.value : undefined);
  const runsLine = !deployKey ? undefined : runs?.error ? `GitHub runs unavailable: ${runs.error}` : view.runsUnavailable;
  const loadingRuns = !!deployKey && !runs?.value && !runs?.error;
  /** "theme", "plugin" or "code": what an environment's deploys send. */
  const nounOf = (envId: string | undefined) => {
    const cd = site.environments.find((e) => e.id === envId)?.codeDeploy;
    return cd ? deployNoun(cd.paths).toLowerCase() : 'code';
  };

  return (
    <div data-recent-syncs>
      <SectionTitle>Recent Syncs</SectionTitle>
      <Group>
        {view.rows.length > 0 ? (
          view.rows.map((row) => <RecentRow key={row.key} row={row} siteId={site.id} noun={nounOf(row.kind === 'run' ? row.envId : row.item.envId)} />)
        ) : loadingRuns ? null : (
          <div className="px-4 py-6 text-center text-[12.5px] text-fg-2">
            {!site.environments.length ? 'Add an environment to pull or push this site.' : deployKey ? 'No pulls, pushes or deploys yet.' : 'No pulls or pushes yet.'}
          </div>
        )}
        {loadingRuns ? (
          <div className="flex h-[30px] items-center gap-2 border-t border-sep px-3 text-[11.5px] text-fg-3 first:border-t-0" data-runs-loading>
            <Spinner className="size-3 text-fg-3" />
            Checking GitHub Actions…
          </div>
        ) : runsLine ? (
          <div className="truncate border-t border-sep px-3 py-1.5 text-[11.5px] text-fg-3 first:border-t-0" title={runsLine} data-runs-unavailable>
            {runsLine}
          </div>
        ) : null}
      </Group>
    </div>
  );
}

function RecentRow({ row, siteId, noun }: { row: RecentSyncRow; siteId: string; noun: string }) {
  if (row.kind === 'sync') {
    const h = row.item;
    // T121: a pull or push over plain FTP (core's securityWarnings on its history entry, failed ones too).
    const plain = hasPlainFtpWarning(h);
    const lines = !!h.skipped?.length || plain;
    const head = (
      <div className={cx('flex h-[36px] items-center gap-2.5 px-3', !lines && 'border-b border-sep last:border-b-0')} data-recent-row="sync">
        <span className={cx('flex size-6 shrink-0 items-center justify-center rounded-[6px]', h.direction === 'pull' ? 'bg-accent-soft text-accent' : 'bg-orange-soft text-orange')}>
          {h.direction === 'pull' ? <ArrowDownToLine className="size-3.5" strokeWidth={2.2} /> : <ArrowUpFromLine className="size-3.5" strokeWidth={2.2} />}
        </span>
        <span className="min-w-0 flex-1 truncate" title={h.scope ? [h.scope.files && 'Files', h.scope.db && 'Database'].filter(Boolean).join(' + ') : undefined}>
          {h.direction === 'pull' ? 'Pulled from' : 'Pushed to'} <span className="font-medium">{capitalize(h.envName)}</span>
          {h.source === 'local' && <span className="text-fg-3"> · via Local</span>}
        </span>
        {h.status !== 'succeeded' && <Badge tone={h.status === 'failed' ? 'red' : 'neutral'}>{capitalize(h.status)}</Badge>}
        <ShowLog jobId={h.jobId} />
        <When at={h.at} />
      </div>
    );
    if (!lines) return head;
    // Changes the sync skipped because they were not what the preview showed (T81): one expandable line per reason.
    return (
      <div className="border-b border-sep last:border-b-0">
        {head}
        {plain && (
          <div className="-mt-1.5 flex items-center gap-1 pr-3 pb-1.5 pl-[46px] text-[11.5px] font-medium text-red" title={PLAIN_FTP_RISK} data-recent-plain-ftp>
            <ShieldOff className="size-3 shrink-0" strokeWidth={2.2} />
            {PLAIN_FTP_LABEL}
          </div>
        )}
        {!!h.skipped?.length && <SkippedChanges groups={h.skipped} variant="inline" className={cx(!plain && '-mt-1.5', 'pr-3 pb-1.5 pl-[46px]')} />}
      </div>
    );
  }

  const isRun = row.kind === 'run';
  const envName = isRun ? row.envName : row.item.envName;
  const envId = isRun ? row.envId : row.item.envId;
  const sha = isRun ? row.run.sha : row.item.deploy.sha;
  const runId = isRun ? row.run.id : row.item.deploy.runId;
  const outcome = isRun ? runOutcome(row.run) : deployOutcome(row.item);
  const redeploy = !isRun && row.item.deploy.mode === 'redeploy';
  const title = isRun
    ? `${row.run.title} · ${row.run.event === 'push' ? 'pushed' : row.run.event.replace(/_/g, ' ')} · run ${row.run.id}`
    : `${redeploy ? 'Redeployed' : 'Deployed'} ${row.item.deploy.branch} with Navette${runId ? ` · run ${runId}` : ''}`;
  // Two lines (the column is narrow): what happened and its outcome; then who started it and the commit.
  return (
    <div className="flex items-center gap-2.5 border-b border-sep px-3 py-[7px] last:border-b-0" data-recent-row={row.kind}>
      <span className="flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-purple-soft text-purple">
        {isRun ? <Workflow className="size-3.5" strokeWidth={2.2} /> : <Rocket className="size-3.5" strokeWidth={2.2} />}
      </span>
      <div className="min-w-0 flex-1" title={title}>
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate">
            {isRun ? 'Deployed to' : `${redeploy ? 'Redeployed' : 'Deployed'} ${noun} to`} <span className="font-medium">{capitalize(envName)}</span>
          </span>
          {outcome && <Badge tone={outcome.tone}>{outcome.label}</Badge>}
        </div>
        <div className="truncate text-[11.5px] text-fg-3">
          {isRun ? 'via GitHub Actions' : 'with Navette'} ·{' '}
          <span className="selectable font-mono text-[11px]" title={sha}>
            {short(sha)}
          </span>
          {isRun && row.run.title ? ` ${row.run.title}` : !isRun ? ` on ${row.item.deploy.branch}` : ''}
        </div>
      </div>
      {!isRun && <ShowLog jobId={row.item.jobId} />}
      <div className="flex shrink-0 flex-col items-end">
        <When at={row.at} />
        {runId !== undefined && envId && (
          <button
            className="text-[11.5px] text-accent hover:underline"
            onClick={() => void openShell({ kind: 'actionsRun', siteId, envId, runId })}
            title={`Open run ${runId} on GitHub`}
            data-open-run={runId}
          >
            Open run
          </button>
        )}
      </div>
    </div>
  );
}

/** Opens the job's saved log (T70); nothing when main saved none (Local's rows, older syncs, rotated logs). */
function ShowLog({ jobId }: { jobId: string | undefined }) {
  const saved = useStore((s) => (jobId ? !!s.jobLogs[jobId] : false));
  if (!jobId || !saved) return null;
  return (
    <button
      type="button"
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] text-fg-3 hover:bg-fill hover:text-fg"
      onClick={() => openJobLog(jobId)}
      aria-label="Show Log"
      title="Show Log"
      data-show-log={jobId}
    >
      <FileText className="size-3.5" strokeWidth={2} />
    </button>
  );
}

function When({ at }: { at: string }) {
  return (
    <span className="shrink-0 text-right text-[12px] text-fg-2" title={new Date(at).toLocaleString()}>
      {relativeTime(at)}
    </span>
  );
}
