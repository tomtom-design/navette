import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, Ban, Check, CircleDashed, Copy, FileText, Inbox, Loader2, MinusCircle, X, XCircle } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { certificateDetailsOf, plainFtpShown } from '../../../shared/ftp';
import { isListedSavedLog } from '../../../shared/job-logs';
import type { JobLogHeader } from '../../../shared/job-logs';
import { OP_ACCOUNT_REQUIRED, opAccountsOf } from '../../../shared/op-ref';
import { hostKeyDetailsOf } from '../../../shared/sftp';
import { isListedInActivity } from '../../../shared/site-jobs';
import { runtimeProblem } from '../../../shared/runtime-problem';
import { databaseProblem } from '../../../shared/database';
import { isNothingToDo, isPlanOutOfDate, isSyncResult, syncDirectionOf, syncProblem } from '../../../shared/sync-view';
import { syncSkippedGroups } from '../../../shared/sync-safety';
import { jobBackups } from '../../../shared/sync-backups';
import type { JobEvent, JobSnapshot } from '../../../shared/types';
import { openJobLog } from '../lib/actions';
import { api, errorMessage } from '../lib/api';
import { bytes, clockTime, duration, relativeTime } from '../lib/format';
import { addJobEvents, isActive, jobSummary, setState, toast, useStore } from '../lib/store';
import { CertificateTrust, PlainFtpLine } from './FtpParts';
import { EnvOpAccountChoice, HostKeyChanged, ProblemBox } from './SftpParts';
import { hasProblemDetails, SkippedChanges, SyncProblemDetails } from './SyncSafetyParts';
import { SyncBackupsBox } from './SyncBackups';
import { Button, cx, IconButton, Segmented } from './ui';

type LogEvent = Extract<JobEvent, { type: 'log' }>;
/** A line of the log view: a live job's event, or a line of a saved log (T70). */
type ViewLine = Pick<LogEvent, 'level' | 'message'> & { ts?: number; stream?: LogEvent['stream'] };
type StepView = { id: string; title: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'; parent?: string };

const EMPTY: JobEvent[] = [];
/** Saved logs of jobs main no longer keeps (an earlier launch) listed under "Earlier" (T70). */
const EARLIER_MAX = 100;

export function ActivityDrawer() {
  const jobsMap = useStore((s) => s.jobs);
  const selectedId = useStore((s) => s.activity.jobId);
  const [filter, setFilter] = useState<'all' | 'active'>('all');
  const [height, setHeight] = useState(() => Number(localStorage.getItem('navette.activityHeight')) || 340);

  const jobs = useMemo(() => {
    const list = Object.values(jobsMap).filter(isListedInActivity);
    return list.sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || b.createdAt - a.createdAt);
  }, [jobsMap]);
  const visible = filter === 'active' ? jobs.filter(isActive) : jobs;
  // T70: finished jobs of an earlier launch (or evicted since), from their saved logs.
  const savedLogs = useStore((s) => s.jobLogs);
  const earlier = useMemo(
    () =>
      filter === 'active'
        ? []
        : Object.values(savedLogs)
            // T109: an earlier launch's previews only when they failed, like their live jobs.
            .filter((h) => !jobsMap[h.jobId] && isListedSavedLog(h))
            .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
            .slice(0, EARLIER_MAX),
    [savedLogs, jobsMap, filter],
  );
  const selectedEarlier = selectedId && !jobsMap[selectedId] ? earlier.find((h) => h.jobId === selectedId) : undefined;
  const selected = selectedEarlier ? undefined : ((selectedId ? jobsMap[selectedId] : undefined) ?? visible[0]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const onMove = (ev: MouseEvent) => setHeight(Math.min(window.innerHeight - 160, Math.max(200, startH + (startY - ev.clientY))));
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setHeight((h) => {
        localStorage.setItem('navette.activityHeight', String(h));
        return h;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <section style={{ height }} className="anim-drawer relative flex shrink-0 flex-col border-t border-sep bg-bg shadow-[0_-8px_24px_rgb(0_0_0/0.06)]" aria-label="Activity">
      <div onMouseDown={startResize} className="absolute inset-x-0 -top-[3px] z-10 h-[6px] cursor-row-resize" />
      <div className="flex h-[38px] shrink-0 items-center gap-3 border-b border-sep px-3">
        <span className="pl-1 text-[13px] font-semibold">Activity</span>
        <Segmented<'all' | 'active'>
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'active', label: `Running${jobs.filter(isActive).length ? ` · ${jobs.filter(isActive).length}` : ''}` },
          ]}
        />
        <div className="flex-1" />
        <IconButton icon={X} label="Close (⌘J)" onClick={() => setState((s) => ({ activity: { ...s.activity, open: false } }))} />
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="scroll-thin w-[288px] shrink-0 overflow-y-auto border-r border-sep bg-group/50 p-1.5">
          {visible.length === 0 && earlier.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-[12px] text-fg-3">
              <Inbox className="size-6" strokeWidth={1.5} />
              {filter === 'active' ? 'Nothing running' : 'No activity yet'}
            </div>
          ) : (
            <>
              {visible.map((job) => (
                <JobRow key={job.id} job={job} selected={job.id === selected?.id} />
              ))}
              {earlier.length > 0 && (
                <div role="group" aria-label="Earlier" data-activity-earlier>
                  <div className="px-2.5 pt-2.5 pb-1 text-[11px] font-semibold text-fg-3">Earlier</div>
                  {earlier.map((log) => (
                    <EarlierRow key={log.jobId} log={log} selected={log.jobId === selectedEarlier?.jobId} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          {selectedEarlier ? (
            <SavedJobDetail key={selectedEarlier.jobId} log={selectedEarlier} />
          ) : selected ? (
            <JobDetail key={selected.id} job={selected} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-[12px] text-fg-3">Start a site or run a sync to see its log here.</div>
          )}
        </div>
      </div>
    </section>
  );
}

function JobIcon({ job, className }: { job: Pick<JobSnapshot, 'status'> & { error?: { code?: string | undefined } | undefined }; className?: string }) {
  const c = cx('size-4 shrink-0', className);
  // A sync with nothing to do (T93): an outcome, not a failure.
  if (isNothingToDo(job)) {
    return (
      <span className={cx(c, 'flex items-center justify-center rounded-full bg-fill-strong text-fg-2')} data-job-outcome="nothing-to-do">
        <Check className="size-2.5" strokeWidth={3.5} />
      </span>
    );
  }
  switch (job.status) {
    case 'queued':
      return <CircleDashed className={cx(c, 'text-fg-3')} strokeWidth={2} />;
    case 'running':
      return <Loader2 className={cx(c, 'animate-spin text-accent')} strokeWidth={2.2} />;
    case 'succeeded':
      return (
        <span className={cx(c, 'flex items-center justify-center rounded-full bg-green-dot text-white')}>
          <Check className="size-2.5" strokeWidth={3.5} />
        </span>
      );
    case 'failed':
      return <XCircle className={cx(c, 'text-red')} strokeWidth={2.2} />;
    case 'cancelled':
      return <Ban className={cx(c, 'text-fg-3')} strokeWidth={2.2} />;
  }
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function JobRow({ job, selected }: { job: JobSnapshot; selected: boolean }) {
  const site = useStore((s) => (typeof job.meta?.siteId === 'string' ? s.sites.find((x) => x.id === job.meta?.siteId) : undefined));
  const active = isActive(job);
  const now = useNow(active);
  const pct = job.progress?.total ? Math.round((job.progress.current / job.progress.total) * 100) : undefined;
  const elapsed = job.startedAt ? (job.endedAt ?? now) - job.startedAt : 0;
  return (
    <button
      onClick={() => setState((s) => ({ activity: { ...s.activity, jobId: job.id } }))}
      className={cx('flex w-full items-start gap-2.5 rounded-[7px] px-2.5 py-2 text-left', selected ? 'bg-selection text-white' : 'hover:bg-fill')}
    >
      <JobIcon job={job} className={cx('mt-px', selected && job.status !== 'succeeded' && 'text-white')} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium">{job.title}</div>
        <div className={cx('mt-0.5 flex items-center gap-1.5 text-[11px]', selected ? 'text-white/75' : 'text-fg-2')}>
          <span className="truncate">{site?.name && !job.title.includes(site.name) ? `${site.name} · ` : ''}{relativeTime(job.createdAt, now)}</span>
          {job.startedAt && <span className="tabular">· {duration(elapsed)}</span>}
        </div>
        {active && pct !== undefined && (
          <div className={cx('mt-1.5 h-[3px] overflow-hidden rounded-full', selected ? 'bg-white/25' : 'bg-fill-strong')}>
            <div className={cx('h-full rounded-full transition-[width] duration-300', selected ? 'bg-white' : 'bg-accent')} style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
    </button>
  );
}

/** A finished job of an earlier launch, from its saved log's header (T70). */
function EarlierRow({ log, selected }: { log: JobLogHeader; selected: boolean }) {
  return (
    <button
      onClick={() => setState((s) => ({ activity: { ...s.activity, jobId: log.jobId } }))}
      className={cx('flex w-full items-start gap-2.5 rounded-[7px] px-2.5 py-2 text-left', selected ? 'bg-selection text-white' : 'hover:bg-fill')}
    >
      <JobIcon job={log} className={cx('mt-px', selected && log.status !== 'succeeded' && 'text-white')} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium">{log.title}</div>
        <div className={cx('mt-0.5 flex items-center gap-1.5 text-[11px]', selected ? 'text-white/75' : 'text-fg-2')}>
          <span className="truncate">
            {log.site && !log.title.includes(log.site) ? `${log.site} · ` : ''}
            {log.endedAt ? relativeTime(log.endedAt) : ''}
          </span>
          {log.durationMs !== undefined && <span className="tabular">· {duration(log.durationMs)}</span>}
        </div>
      </div>
    </button>
  );
}

/** An earlier launch's job: its saved header and log (main reads it by job id; T70). */
function SavedJobDetail({ log }: { log: JobLogHeader }) {
  const [lines, setLines] = useState<ViewLine[] | null>();
  useEffect(() => {
    let live = true;
    api.logs
      .read(log.jobId)
      .then((v) => live && setLines(v ? v.lines.map((l) => ({ ...(l.ts !== undefined ? { ts: l.ts } : {}), level: l.level, message: l.text })) : null))
      .catch(() => live && setLines(null));
    return () => {
      live = false;
    };
  }, [log.jobId]);
  return (
    <>
      <div className="flex shrink-0 items-center gap-2.5 px-4 pt-2.5 pb-2">
        <JobIcon job={log} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold">{log.title}</div>
          <div className="truncate text-[11.5px] text-fg-2">
            {statusText(log)}
            {log.durationMs !== undefined ? ` · ${duration(log.durationMs)}` : ''}
            {log.endedAt ? ` · ${relativeTime(log.endedAt)}` : ''}
            {log.error && !isNothingToDo(log) ? ` · ${log.error.message}` : ''}
          </div>
        </div>
        <Button size="sm" icon={FileText} onClick={() => openJobLog(log.jobId)} disabled={lines === null}>
          Show Log
        </Button>
      </div>
      {lines === null ? (
        <div className="mx-3 mb-3 flex min-h-0 flex-1 items-center justify-center rounded-[8px] border border-card-border bg-log text-[12px] text-fg-3">
          This log is no longer available.
        </div>
      ) : (
        <LogView lines={lines ?? []} live={false} />
      )}
    </>
  );
}

function deriveSteps(events: JobEvent[]): StepView[] {
  const steps = new Map<string, StepView>();
  for (const e of events) {
    if (e.type === 'step-start') steps.set(e.stepId, { id: e.stepId, title: e.title, status: 'running', ...(e.parentStepId ? { parent: e.parentStepId } : {}) });
    else if (e.type === 'step-end') {
      const s = steps.get(e.stepId);
      if (s) s.status = e.status;
    }
  }
  return [...steps.values()].filter((s) => !s.parent);
}

function JobDetail({ job }: { job: JobSnapshot }) {
  const events = useStore((s) => s.jobEvents[job.id] ?? EMPTY);
  const active = isActive(job);
  const now = useNow(active);
  const steps = useMemo(() => deriveSteps(events), [events]);
  const lines = useMemo(() => events.filter((e): e is LogEvent => e.type === 'log'), [events]);

  // Replay keeps only the latest lines per job: fetch the full buffer once when opened.
  useEffect(() => {
    let live = true;
    api.jobs
      .events(job.id, 0)
      .then((all) => live && addJobEvents(all))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [job.id]);

  const copy = () => {
    const text = lines.map((l) => `${clockTime(l.ts)} ${l.level.toUpperCase().padEnd(5)} ${l.message}`).join('\n');
    navigator.clipboard.writeText(text).then(
      () => toast({ kind: 'info', title: 'Log copied', message: `${lines.length} lines` }, 1800),
      (err: unknown) => toast({ kind: 'error', title: 'Could not copy the log', message: errorMessage(err) }),
    );
  };

  const cancel = async () => {
    try {
      await api.jobs.cancel(job.id);
    } catch (err) {
      toast({ kind: 'error', title: 'Could not cancel', message: errorMessage(err) });
    }
  };

  const pct = job.progress?.total ? Math.min(100, (job.progress.current / job.progress.total) * 100) : undefined;
  const elapsed = job.startedAt ? (job.endedAt ?? now) - job.startedAt : 0;
  const summary = useStore((s) => jobSummary(s, job));
  /** Main saved this finished job's log (T70): the viewer can search and copy all of it. */
  const savedLog = useStore((s) => !!s.jobLogs[job.id]);
  // A sync that failed over SFTP or FTP, or any job that met Docker down (T79): the fix in plain words; a
  // changed host key can be trusted from here, a certificate is shown (it is trusted from Test Connection,
  // where main holds what it saw).
  const siteId = typeof job.meta?.siteId === 'string' ? job.meta.siteId : undefined;
  const envId = typeof job.meta?.envId === 'string' ? job.meta.envId : undefined;
  const env = useStore((s) => s.sites.find((x) => x.id === siteId)?.environments.find((e) => e.id === envId));
  const hostKey = job.kind.startsWith('sync.') && job.error?.code === 'SFTP_HOSTKEY_MISMATCH' ? hostKeyDetailsOf(job.error) : undefined;
  const certificate = job.kind.startsWith('sync.') ? certificateDetailsOf(job.error) : undefined;
  // A sync with nothing to do (T93) reads as a neutral outcome: "Nothing to push: staging already matches".
  const problem =
    job.status === 'failed'
      ? (syncProblem(job.error?.code, env?.host.type, { direction: syncDirectionOf(job.kind), envName: env?.name, details: job.error?.details, message: job.error?.message }) ??
        runtimeProblem(job.error?.code) ??
        databaseProblem(job.error?.code, job.error?.details))
      : undefined;
  const nothingToDo = isNothingToDo(job);
  /** A sync refused as out of date (SYNC_PLAN_STALE, T109): its direction, for "Preview Again". */
  const previewAgainDirection = job.status === 'failed' && isPlanOutOfDate(job.error?.code) ? syncDirectionOf(job.kind) : undefined;
  // A finished pull or push that left changes out because they were not what the preview showed (T81; core's structured list since T110).
  const skipped = useMemo(() => (job.status === 'succeeded' && job.kind.startsWith('sync.') && isSyncResult(job.result) ? syncSkippedGroups(job.result) : []), [job]);
  // T121: a preview, pull or push over plain FTP: its result's securityWarnings, else the environment's settings.
  const plainFtp = job.kind.startsWith('sync.') && plainFtpShown(job.result, env);
  // T141: the backups a finished pull or push made (its history row's, with each file's state; else its result's).
  const history = useStore((s) => (siteId ? s.history[siteId] : undefined));
  const backups = useMemo(() => jobBackups(job, history), [job, history]);

  return (
    <>
      <div className="flex shrink-0 items-center gap-2.5 px-4 pt-2.5 pb-2">
        <JobIcon job={job} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold">{job.title}</div>
          <div className="text-[11.5px] text-fg-2">
            {statusText(job)}
            {job.startedAt ? ` · ${duration(elapsed)}` : ''}
            {summary ? ` · ${summary}` : ''}
            {job.error && !nothingToDo ? ` · ${job.error.message}` : ''}
          </div>
        </div>
        {savedLog && (
          <Button size="sm" icon={FileText} onClick={() => openJobLog(job.id)}>
            Show Log
          </Button>
        )}
        <Button size="sm" icon={Copy} onClick={copy} disabled={lines.length === 0}>
          Copy Log
        </Button>
        {active && (
          <Button size="sm" icon={MinusCircle} onClick={() => void cancel()}>
            Cancel
          </Button>
        )}
      </div>
      {hostKey && siteId && envId ? (
        <HostKeyChanged className="mx-4 mb-2 shrink-0" siteId={siteId} target={{ envId }} details={hostKey} />
      ) : certificate && siteId && (job.error?.code === 'FTP_TLS_UNTRUSTED' || job.error?.code === 'FTP_TLS_PIN_MISMATCH') ? (
        <CertificateTrust className="mx-4 mb-2 shrink-0" siteId={siteId} code={job.error.code} details={certificate} />
      ) : job.kind.startsWith('sync.') && siteId && job.error?.code === OP_ACCOUNT_REQUIRED ? (
        // Several 1Password accounts signed in: "Use <account>" saves ?account= on the environment, then the sync runs again.
        <EnvOpAccountChoice
          className="mx-4 mb-2 shrink-0"
          siteId={siteId}
          env={env}
          accounts={opAccountsOf(job.error)}
          retry="Run the sync again."
          data-job-problem={OP_ACCOUNT_REQUIRED}
        />
      ) : (
        problem && (
          <ProblemBox className="mx-4 mb-2 shrink-0" problem={problem} data-job-problem={job.error?.code ?? ''}>
            {hasProblemDetails(problem) && <SyncProblemDetails problem={problem} />}
            {/* Out of date (SYNC_PLAN_STALE, T109): a new preview of the same direction and environment, like the sync sheet. */}
            {previewAgainDirection && siteId && envId && (
              <Button
                size="sm"
                className="mt-2"
                onClick={() =>
                  setState((s) => ({
                    activity: { ...s.activity, open: false },
                    sheet: { kind: 'sync', siteId, envId, direction: previewAgainDirection, autoPreview: true },
                  }))
                }
              >
                Preview Again
              </Button>
            )}
          </ProblemBox>
        )
      )}
      {skipped.length > 0 && <SkippedChanges className="mx-4 mb-2 shrink-0" groups={skipped} />}
      {backups && siteId && (
        <SyncBackupsBox className="mx-4 mb-2 shrink-0" siteId={siteId} historyId={backups.historyId} items={backups.items} direction={syncDirectionOf(job.kind)} />
      )}
      {plainFtp && <PlainFtpLine className="mx-4 mb-2 shrink-0" />}
      {steps.length > 0 && (
        <div className="flex shrink-0 flex-wrap gap-1.5 px-4 pb-2">
          {steps.map((s, i) => (
            <span
              key={s.id}
              className={cx(
                'inline-flex h-[22px] items-center gap-1.5 rounded-full border px-2 text-[11.5px]',
                s.status === 'running' && 'border-accent/50 bg-accent-soft text-fg',
                s.status === 'succeeded' && 'border-card-border bg-card text-fg-2',
                s.status === 'failed' && 'border-red-dot/40 bg-red-soft text-red',
                (s.status === 'cancelled' || s.status === 'skipped') && 'border-card-border bg-fill text-fg-3',
              )}
            >
              {s.status === 'running' ? (
                <Loader2 className="size-3 animate-spin text-accent" strokeWidth={2.4} />
              ) : s.status === 'succeeded' ? (
                <Check className="size-3 text-green" strokeWidth={3} />
              ) : s.status === 'failed' ? (
                <XCircle className="size-3" strokeWidth={2.4} />
              ) : (
                <Ban className="size-3" strokeWidth={2.4} />
              )}
              <span className="tabular text-fg-3">{i + 1}</span>
              {s.title}
            </span>
          ))}
        </div>
      )}
      {active && pct !== undefined && (
        <div className="mx-4 mb-2 flex shrink-0 items-center gap-2">
          <div className="h-[4px] flex-1 overflow-hidden rounded-full bg-fill-strong">
            <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${pct}%` }} />
          </div>
          <span className="tabular text-[11px] text-fg-2">
            {job.progress!.unit === 'bytes'
              ? `${bytes(job.progress!.current)} of ${bytes(job.progress!.total ?? 0)}`
              : `${job.progress!.current}/${job.progress!.total} ${job.progress!.unit ?? ''}`}
          </span>
        </div>
      )}
      <LogView lines={lines} live={active} />
    </>
  );
}

function statusText(job: Pick<JobSnapshot, 'status'> & { error?: { code?: string | undefined } | undefined }): string {
  if (isNothingToDo(job)) return 'Nothing changed';
  switch (job.status) {
    case 'queued':
      return 'Waiting for another operation on this site';
    case 'running':
      return 'Running';
    case 'succeeded':
      return 'Finished';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

const LEVEL_CLASS: Record<LogEvent['level'], string> = {
  debug: 'text-fg-3',
  info: 'text-fg',
  warn: 'text-yellow',
  error: 'text-red',
};

function LogView({ lines, live }: { lines: ViewLine[]; live: boolean }) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 19,
    overscan: 24,
  });

  useLayoutEffect(() => {
    if (stick && lines.length > 0) virtualizer.scrollToIndex(lines.length - 1, { align: 'end' });
  }, [lines.length, stick, virtualizer]);

  const onScroll = () => {
    const el = parentRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atBottom !== stick) setStick(atBottom);
  };

  return (
    <div className="relative mx-3 mb-3 min-h-0 flex-1 overflow-hidden rounded-[8px] border border-card-border bg-log">
      <div ref={parentRef} onScroll={onScroll} className="scroll-thin selectable h-full overflow-y-auto py-1.5 font-mono text-[11.5px] leading-[19px]">
        {lines.length === 0 ? (
          <div className="px-3 text-fg-3">{live ? 'Waiting for output…' : 'No output.'}</div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((v) => {
              const l = lines[v.index]!;
              return (
                <div key={v.key} className="absolute inset-x-0 flex gap-3 px-3 whitespace-pre" style={{ transform: `translateY(${v.start}px)`, height: 19 }}>
                  <span className="shrink-0 text-fg-3 tabular">{l.ts !== undefined ? clockTime(l.ts) : ''}</span>
                  <span
                    className={cx(
                      'min-w-0 overflow-hidden text-ellipsis',
                      l.stream === 'system' && l.level === 'info' ? 'text-teal' : LEVEL_CLASS[l.level],
                      l.stream === 'stderr' && l.level === 'info' && 'text-orange',
                    )}
                    title={l.message.length > 120 ? l.message : undefined}
                  >
                    {l.stream === 'system' && l.level === 'info' && !l.message.startsWith('$') ? '› ' : ''}
                    <LogMessage message={l.message} />
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {!stick && lines.length > 0 && (
        <button
          onClick={() => setStick(true)}
          className="absolute right-3 bottom-3 inline-flex h-[24px] items-center gap-1 rounded-full bg-accent px-2.5 text-[11.5px] font-medium text-white shadow-[0_2px_8px_rgb(0_0_0/0.2)]"
        >
          <ArrowDown className="size-3" strokeWidth={2.5} />
          {live ? 'Follow output' : 'Jump to end'}
        </button>
      )}
    </div>
  );
}

/** rsync --itemize-changes prefixes get a colour so new / changed / deleted files scan quickly. */
const ITEMIZE = /^(>f\+{9}|>f[.a-z+]{9}|cd\+{9}|\*deleting)(\s+)(.*)$/;

function LogMessage({ message }: { message: string }) {
  const m = ITEMIZE.exec(message);
  if (!m) return <>{message}</>;
  const code = m[1]!;
  const cls = code.startsWith('*') ? 'text-red' : code.includes('+++') ? 'text-green' : 'text-accent';
  return (
    <>
      <span className={cls}>{code}</span>
      {m[2]}
      {m[3]}
    </>
  );
}
