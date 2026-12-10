/*
 * Delete Site / Remove from Navette (T72). Main decides which (a site set up in Navette is deleted; anything
 * else only leaves Navette's list), lists the steps and checks the folder (sites.deletePlan); the sheet asks
 * for the site's name, then follows the `site.delete` job. The renderer sends the site id and the name typed,
 * never a path. When main cannot tell whether the site is set up (`unknown`, T101), the sheet only says why:
 * neither Delete nor Remove from Navette. T117: a delete that got past `ddev delete` and stopped (main's
 * `resume`) is said plainly, in one sentence, with Try Again (the delete resumes: the export read back again,
 * the site not started again) and Remove from Navette (the folder and its export stay); right after the
 * failure in the same sheet, or when it opens again later.
 */
import { Archive, CheckCircle2, CircleHelp, CircleMinus, Container, Database, FileCheck2, FolderX, RotateCcw, ScanSearch, ShieldCheck, Square, Trash2, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { deleteNameConfirmed, deleteSteps, EXPORT_FILE_PATTERN, resumeSentence } from '../../../shared/delete-site';
import type { DeleteSiteMode, DeleteSitePlanView, DeleteSiteResult, DeleteStepId } from '../../../shared/delete-site';
import { openActivity, openJobLog } from '../lib/actions';
import { api, ApiError, errorMessage } from '../lib/api';
import { bytes, tildify } from '../lib/format';
import { activeJobForSite, setState, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { ConfirmPhrase } from './Confirmation';
import { readProgress, Section, StepList } from './SetupSheet';
import { Banner } from './SyncSheet';
import { Badge, Button, CloseButton, cx, Group, Sheet, SheetFooter, Spinner } from './ui';

type Phase = 'confirm' | 'running' | 'done' | 'failed';

/** What each step of a delete does, as the sheet lists it before anything runs. */
const STEP_DETAILS: Partial<Record<DeleteStepId, { icon: LucideIcon; title: (plan: DeleteSitePlanView) => string; detail?: (plan: DeleteSitePlanView) => string }>> = {
  export: {
    icon: Database,
    title: () => `Export its database into the site folder as ${EXPORT_FILE_PATTERN}`,
    detail: () => 'The site starts first if it is stopped: its database is only readable while it runs.',
  },
  stop: { icon: Square, title: () => 'Stop the site' },
  'remove-ddev': { icon: Container, title: () => 'Remove its DDEV project, with its containers and its database volume' },
  trash: { icon: Trash2, title: () => 'Move the site folder to the Trash', detail: (p) => tildify(p.root) },
  forget: { icon: CircleMinus, title: () => 'Remove it from Navette' },
};

export function DeleteSiteSheet({ siteId }: { siteId: string }) {
  const live = useStore((s) => s.sites.find((x) => x.id === siteId));
  // Kept once the site has left the list (a finished delete): the sheet still says what happened.
  const [site] = useState(live);
  const runningJob = useStore((s) => activeJobForSite(s, siteId, 'site.delete'));
  const close = () => setState({ sheet: undefined });

  const [plan, setPlan] = useState<DeleteSitePlanView>();
  const [planError, setPlanError] = useState<string>();
  const [typed, setTyped] = useState('');
  /** The job this sheet follows (a running one is joined when the sheet opens). */
  const [jobId, setJobId] = useState<string | undefined>(runningJob?.id);
  /** What that job does: a delete, or a removal from Navette's list (T117: also for a set-up site whose delete stopped). */
  const [runMode, setRunMode] = useState<DeleteSiteMode | undefined>(runningJob ? (runningJob.meta?.action === 'remove' ? 'remove' : 'delete') : undefined);
  const [submitting, setSubmitting] = useState<DeleteSiteMode>();
  const [runError, setRunError] = useState<{ message: string; code?: string }>();
  const job = useStore((s) => (jobId ? s.jobs[jobId] : undefined));
  const events = useStore((s) => (jobId ? s.jobEvents[jobId] : undefined));
  const logSaved = useStore((s) => (jobId ? !!s.jobLogs[jobId] : false));

  // Asked again once a job this sheet follows fails (T117: a delete stopped after `ddev delete` can resume).
  const failed = job?.status === 'failed';
  useEffect(() => {
    let current = true;
    api.sites.deletePlan(siteId).then(
      (p) => current && setPlan(p),
      (err: unknown) => current && !failed && setPlanError(errorMessage(err)),
    );
    return () => {
      current = false;
    };
  }, [siteId, failed]);

  if (!site) return null;
  const mode = plan?.mode ?? (runningJob?.meta?.action === 'remove' ? 'remove' : undefined);
  const phase: Phase = !jobId ? 'confirm' : !job || job.status === 'queued' || job.status === 'running' ? 'running' : job.status === 'succeeded' ? 'done' : 'failed';
  const runSteps = runMode ? deleteSteps(runMode) : (plan?.steps ?? []);
  const confirmed = deleteNameConfirmed(site.name, typed);
  const busy = plan?.busy ? `Wait for “${plan.busy}” to finish.` : undefined;
  const blocked = plan?.refusal ? plan.refusal.message : busy;
  /** T117: a delete that got past `ddev delete` and stopped: Try Again and Remove from Navette, in the form or after a failure here. */
  const resume = plan?.resume;
  const resumable = !!resume && mode === 'delete';
  const offersResume = !!resume && (phase === 'confirm' || phase === 'failed');
  const canRun = !!plan && !blocked && confirmed && !submitting;
  /** Remove from Navette after a stopped delete: only another job of the site blocks it (a folder rule only refuses the Trash). */
  const canRemove = !!plan && !!resume && !busy && confirmed && !submitting;
  const title = mode === 'remove' ? 'Remove from Navette' : 'Delete Site';
  const action = mode === 'remove' ? 'Remove from Navette' : 'Delete Site';
  /** Main cannot tell whether the site is set up: neither action is offered. */
  const unknown = mode === 'unknown';
  const neutral = mode === 'remove' || unknown;

  /** `remove` for a set-up site whose delete stopped (T117): main checks its record and DDEV again. */
  const run = async (what: DeleteSiteMode = mode === 'remove' ? 'remove' : 'delete') => {
    if (what === 'delete' ? !canRun : mode === 'remove' ? !canRun : !canRemove) return;
    setSubmitting(what);
    setRunError(undefined);
    try {
      const snap = await api.sites.delete(siteId, { confirmName: typed, ...(what === 'remove' && mode === 'delete' ? { action: 'remove' as const } : {}) });
      setRunMode(what);
      setJobId(snap.id);
    } catch (err) {
      setRunError({ message: errorMessage(err), ...(err instanceof ApiError && err.code ? { code: err.code } : {}) });
    } finally {
      setSubmitting(undefined);
    }
  };
  // Enter in the name field: Try Again (or the one action offered).
  const submit = () => void run();

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.delete} width={640} label={`${title} · ${site.name}`}>
      <div className={cx('shrink-0 border-b border-sep px-5 pt-4 pb-4', neutral ? 'bg-fill/60' : 'bg-red-soft/50')} data-delete-sheet={mode ?? 'loading'}>
        <div className="flex items-center gap-3">
          <div className={cx('flex size-9 shrink-0 items-center justify-center rounded-[9px] text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]', neutral ? 'bg-fg-3' : 'bg-red-dot')}>
            {unknown ? (
              <CircleHelp className="size-[18px]" strokeWidth={1.9} />
            ) : mode === 'remove' ? (
              <CircleMinus className="size-[18px]" strokeWidth={1.9} />
            ) : (
              <Trash2 className="size-[18px]" strokeWidth={1.9} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] leading-tight font-semibold">{title}</div>
            <div className="truncate text-[12.5px] text-fg-2">
              {site.name} · {unknown ? 'Navette cannot tell whether it is set up' : mode === 'remove' ? 'Nothing is deleted on disk' : 'The site folder goes to the Trash'}
            </div>
          </div>
          {plan?.demo && <Badge tone="orange">Demo: nothing is deleted</Badge>}
          <CloseButton onClick={close} />
        </div>
      </div>

      {phase === 'confirm' ? (
        <div className="scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4" data-delete-plan={plan ? 'ready' : planError ? 'error' : 'loading'}>
          {!plan ? (
            planError ? (
              <Banner level="danger" message={planError} />
            ) : (
              <div className="flex min-h-[200px] items-center justify-center gap-2 text-[12.5px] text-fg-2">
                <Spinner /> Checking the site…
              </div>
            )
          ) : (
            <>
              {resume && <Banner level="warn" message={resumeSentence(resume)} data-delete-resume={resume.stage} />}
              {(blocked || runError) && (
                <div className="space-y-2" data-delete-refusal={plan.refusal?.rule ?? (plan.busy ? 'busy' : runError?.code ?? '')}>
                  {blocked && <Banner level="danger" message={resumable && plan.refusal ? `Try Again: ${blocked}` : blocked} />}
                  {runError && <Banner level="danger" message={runError.message} />}
                </div>
              )}
              {plan.mode === 'delete' ? resumable ? <ResumePlan plan={plan} /> : <DeletePlan plan={plan} /> : plan.mode === 'remove' ? <RemovePlan plan={plan} /> : <UnknownPlan />}
            </>
          )}
        </div>
      ) : (
        <RunView
          siteName={site.name}
          mode={runMode ?? (mode === 'remove' ? 'remove' : 'delete')}
          phase={phase}
          result={job?.result as DeleteSiteResult | undefined}
          error={job?.error}
          steps={runSteps}
          progress={readProgress(events, runSteps)}
          resume={phase === 'failed' ? resume : undefined}
          {...(phase === 'failed' && runError ? { notice: runError.message } : {})}
        />
      )}

      <SheetFooter
        // The site's name on a row of its own: a long name still fits the field. After a failure here, only when not typed yet (a joined job).
        top={
          plan && ((phase === 'confirm' && (!blocked || (resumable && !busy))) || (phase === 'failed' && offersResume && !confirmed && !busy)) ? (
            <ConfirmPhrase wide phrase={site.name} value={typed} onChange={setTyped} onSubmit={submit} />
          ) : undefined
        }
        left={
          phase === 'confirm' ? null : (
            <span>
              {phase === 'running' ? 'Keeps running if you close this sheet. ' : ''}
              {jobId && (
                <button className="text-accent hover:underline" onClick={() => openActivity(jobId)}>
                  Show in Activity
                </button>
              )}
            </span>
          )
        }
      >
        {phase === 'confirm' && unknown ? (
          <Button size="lg" variant="primary" onClick={close} data-autofocus>
            Close
          </Button>
        ) : offersResume && resumable ? (
          <>
            {phase === 'failed' && logSaved && jobId ? (
              <Button size="lg" onClick={() => openJobLog(jobId)}>
                Show Log
              </Button>
            ) : (
              <Button size="lg" onClick={close}>
                {phase === 'failed' ? 'Close' : 'Cancel'}
              </Button>
            )}
            <span title={busy ?? (confirmed ? 'Its folder and its database export stay where they are' : `Type ${site.name} to confirm`)} className="inline-flex">
              <Button size="lg" icon={CircleMinus} disabled={!canRemove} loading={submitting === 'remove'} onClick={() => void run('remove')} data-delete-remove-after>
                Remove from Navette
              </Button>
            </span>
            <span title={blocked ?? (confirmed ? undefined : `Type ${site.name} to confirm`)} className="inline-flex">
              <Button size="lg" variant="danger" icon={RotateCcw} disabled={!canRun} loading={submitting === 'delete'} onClick={() => void run('delete')} data-delete-confirm data-delete-retry>
                Try Again
              </Button>
            </span>
          </>
        ) : phase === 'failed' && offersResume && mode === 'remove' ? (
          <>
            {logSaved && jobId && (
              <Button size="lg" onClick={() => openJobLog(jobId)}>
                Show Log
              </Button>
            )}
            <span title={blocked ?? (confirmed ? undefined : `Type ${site.name} to confirm`)} className="inline-flex">
              <Button size="lg" variant="danger" icon={CircleMinus} disabled={!canRun} loading={submitting === 'remove'} onClick={() => void run('remove')} data-delete-confirm>
                Remove from Navette
              </Button>
            </span>
          </>
        ) : phase === 'confirm' ? (
          <>
            <Button size="lg" onClick={close}>
              Cancel
            </Button>
            {/* Wrapper: a disabled button shows no tooltip. */}
            <span title={blocked ?? (confirmed ? undefined : `Type ${site.name} to confirm`)} className="inline-flex">
              <Button size="lg" variant="danger" icon={mode === 'remove' ? CircleMinus : Trash2} disabled={!canRun} loading={!!submitting} onClick={() => void run()} data-delete-confirm>
                {action}
              </Button>
            </span>
          </>
        ) : phase === 'failed' && logSaved && jobId ? (
          <>
            <Button size="lg" onClick={() => openJobLog(jobId)}>
              Show Log
            </Button>
            <Button size="lg" variant="primary" onClick={close} data-autofocus>
              Close
            </Button>
          </>
        ) : (
          <Button size="lg" variant={phase === 'running' ? 'default' : 'primary'} onClick={close} data-autofocus>
            {phase === 'done' ? 'Done' : 'Close'}
          </Button>
        )}
      </SheetFooter>
    </Sheet>
  );
}

function DeletePlan({ plan }: { plan: DeleteSitePlanView }) {
  const actions = plan.steps.filter((s) => STEP_DETAILS[s.id]);
  return (
    <>
      <Section title="Navette will">
        <Group>
          <ol data-delete-steps>
            {actions.map((step, i) => {
              const d = STEP_DETAILS[step.id]!;
              const Icon = d.icon;
              const detail = d.detail?.(plan);
              return (
                <li key={step.id} data-delete-step={step.id} className="flex items-start gap-2.5 border-b border-sep px-3 py-2 last:border-b-0">
                  <span className="tabular mt-px w-3.5 shrink-0 text-right text-[12px] text-fg-3">{i + 1}</span>
                  <Icon className={cx('mt-px size-4 shrink-0', step.id === 'trash' ? 'text-red' : 'text-fg-2')} strokeWidth={1.9} />
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px]">{d.title(plan)}</div>
                    {detail && <div className={cx('mt-0.5 text-[12px] leading-snug text-fg-2', step.id === 'trash' && 'selectable font-mono text-[11.5px] break-all')}>{detail}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
        </Group>
      </Section>
      <Kept plan={plan} />
    </>
  );
}

/** T117: what Try Again does after a delete stopped past `ddev delete`, and what Remove from Navette leaves. */
function ResumePlan({ plan }: { plan: DeleteSitePlanView }) {
  const r = plan.resume!;
  const file = r.exportFile.split('/').pop()!;
  const rows: Array<{ id: string; icon: LucideIcon; title: string; detail?: string; mono?: boolean }> = [
    { id: 'check', icon: ScanSearch, title: 'Check the site folder again: the same folder as when the delete started' },
    { id: 'export', icon: FileCheck2, title: `Read its database export back: ${file} (${bytes(r.exportBytes)})`, detail: 'Not exported again: the site is not started again.' },
    { id: 'trash', icon: Trash2, title: 'Move the site folder to the Trash', detail: tildify(plan.root), mono: true },
    { id: 'forget', icon: CircleMinus, title: 'Remove it from Navette' },
  ];
  return (
    <>
      <Section title="Try Again will">
        <Group>
          <ol data-delete-steps data-delete-resume-steps>
            {rows.map((row, i) => {
              const Icon = row.icon;
              return (
                <li key={row.id} data-delete-step={row.id} className="flex items-start gap-2.5 border-b border-sep px-3 py-2 last:border-b-0">
                  <span className="tabular mt-px w-3.5 shrink-0 text-right text-[12px] text-fg-3">{i + 1}</span>
                  <Icon className={cx('mt-px size-4 shrink-0', row.id === 'trash' ? 'text-red' : 'text-fg-2')} strokeWidth={1.9} />
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px]">{row.title}</div>
                    {row.detail && <div className={cx('mt-0.5 text-[12px] leading-snug text-fg-2', row.mono && 'selectable font-mono text-[11.5px] break-all')}>{row.detail}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
        </Group>
      </Section>
      <div className="flex items-start gap-3 rounded-[10px] border border-card-border bg-card px-4 py-3 shadow-[var(--card-shadow)]" data-delete-remove-option>
        <CircleMinus className="mt-0.5 size-5 shrink-0 text-fg-2" strokeWidth={1.9} />
        <div className="min-w-0 text-[12.5px] leading-snug">
          <div className="text-[13px] font-medium">Or Remove from Navette</div>
          <div className="mt-0.5 text-fg-2">
            Navette only removes {plan.siteName} from its list: its folder stays where it is, with <span className="selectable font-mono text-[11.5px] text-fg">{file}</span>.
          </div>
        </div>
      </div>
      <Kept plan={plan} />
    </>
  );
}

function RemovePlan({ plan }: { plan: DeleteSitePlanView }) {
  const where = tildify(plan.root);
  const what = plan.resume
    ? plan.resume.stage === 'trashed'
      ? `Its folder is already in the Trash, with its database export ${plan.resume.exportFile.split('/').pop()!}.`
      : `Its DDEV project was removed by the delete that stopped; its database export is ${plan.resume.exportFile.split('/').pop()!}.`
    : plan.removeReason === 'local'
      ? `It was never set up in Navette: it still lives in Local, whose folder ${where} stays as it is. You can import it from Local again any time.`
      : plan.removeReason === 'foreign-ddev'
        ? `Its folder ${where} and its DDEV project, which Navette did not write, stay as they are.`
        : `Its folder ${where} stays as it is.`;
  return (
    <>
      <div className="flex items-start gap-3 rounded-[10px] border border-card-border bg-card px-4 py-3 shadow-[var(--card-shadow)]" data-delete-remove={plan.removeReason ?? ''}>
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-green" strokeWidth={1.9} />
        <div className="min-w-0 text-[12.5px] leading-snug">
          <div className="text-[13px] font-medium">Nothing is deleted on disk</div>
          <div className="mt-0.5 text-fg-2">Navette only removes {plan.siteName} from its list. {what}</div>
        </div>
      </div>
      <Kept plan={plan} />
    </>
  );
}

/** `unknown` (T101): the reason is the banner above; nothing was changed, nothing is offered. */
function UnknownPlan() {
  return (
    <div className="flex items-start gap-3 rounded-[10px] border border-card-border bg-card px-4 py-3 shadow-[var(--card-shadow)]" data-delete-unknown>
      <ShieldCheck className="mt-0.5 size-5 shrink-0 text-green" strokeWidth={1.9} />
      <div className="min-w-0 text-[12.5px] leading-snug">
        <div className="text-[13px] font-medium">Nothing was changed</div>
        <div className="mt-0.5 text-fg-2">Once Navette can read the site folder again, this sheet offers Delete Site or Remove from Navette, whichever fits.</div>
      </div>
    </div>
  );
}

function Kept({ plan }: { plan: DeleteSitePlanView }) {
  return (
    <Section title="Kept">
      <div className="space-y-1.5 px-0.5 text-[12.5px] leading-snug text-fg-2">
        <div className="flex items-start gap-2">
          <Archive className="mt-px size-3.5 shrink-0" strokeWidth={2} />
          <span>Navette’s backups and sync history of this site stay in its data folder.</span>
        </div>
        {plan.copiedFrom && (
          <div className="flex items-start gap-2">
            <FolderX className="mt-px size-3.5 shrink-0" strokeWidth={2} />
            <span>
              The Local site it was copied from, <span className="selectable font-mono text-[11.5px] text-fg">{tildify(plan.copiedFrom)}</span>, stays untouched.
            </span>
          </div>
        )}
        {plan.mode === 'delete' && !plan.resume && (
          <div className="flex items-start gap-2">
            <ShieldCheck className="mt-px size-3.5 shrink-0" strokeWidth={2} />
            <span>If a step fails before the Trash, the site stays as it is, listed in Navette.</span>
          </div>
        )}
      </div>
    </Section>
  );
}

function RunView({
  siteName,
  mode,
  phase,
  result,
  error,
  steps,
  progress,
  resume,
  notice,
}: {
  siteName: string;
  mode: 'delete' | 'remove';
  phase: Exclude<Phase, 'confirm'>;
  result?: DeleteSiteResult;
  error?: { message: string; code?: string | undefined };
  steps: DeleteSitePlanView['steps'];
  progress: ReturnType<typeof readProgress>;
  /** T117: after a failure, what an earlier step already did (main's plan, asked again). */
  resume?: DeleteSitePlanView['resume'];
  /** T117: why Try Again / Remove from Navette did not start (main refused it). */
  notice?: string;
}) {
  const headline =
    phase === 'running'
      ? mode === 'remove'
        ? `Removing ${siteName} from Navette…`
        : `Deleting ${siteName}…`
      : phase === 'done'
        ? mode === 'remove'
          ? `${siteName} was removed from Navette`
          : `${siteName} was moved to the Trash`
        : mode === 'remove'
          ? `${siteName} was not removed`
          : `${siteName} was not deleted`;
  return (
    <div className="scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4" data-delete-phase={phase}>
      <div className="flex items-center gap-3.5">
        <div
          className={cx(
            'flex size-11 shrink-0 items-center justify-center rounded-[12px]',
            phase === 'done' ? 'bg-green-soft text-green' : phase === 'failed' ? 'bg-red-soft text-red' : 'bg-fill text-fg-2',
          )}
        >
          {phase === 'running' ? <Spinner className="size-5" /> : phase === 'done' ? <CheckCircle2 className="size-6" strokeWidth={1.9} /> : <X className="size-6" strokeWidth={2.2} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">{headline}</div>
          {phase === 'done' && result?.exportFile && (
            <div className="mt-0.5 text-[12.5px] leading-snug text-fg-2" data-delete-export>
              {result.demo ? 'Demo: nothing was written nor moved. ' : ''}Its database is in{' '}
              <span className="selectable font-mono text-[11.5px] text-fg">{result.exportFile.split('/').pop()}</span>
              {result.exportBytes ? ` (${bytes(result.exportBytes)})` : ''}
              {mode === 'remove' ? ', in its folder, which stays where it is.' : `, inside the folder in the Trash${result.resumed ? ' (the export made before, not made again)' : ''}.`}
            </div>
          )}
          {phase === 'done' && mode === 'remove' && !result?.exportFile && <div className="mt-0.5 text-[12.5px] text-fg-2">Nothing was deleted on disk.</div>}
        </div>
      </div>
      {resume && <Banner level="warn" message={resumeSentence(resume)} data-delete-resume={resume.stage} />}
      {notice && <Banner level="danger" message={notice} data-delete-run-error />}
      {phase === 'failed' && error && (
        <div className="rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug" role="alert" data-delete-error={error.code ?? ''}>
          <div className="selectable">{error.message}</div>
          {error.code && <div className="selectable mt-1.5 font-mono text-[11px] text-fg-2">{error.code}</div>}
        </div>
      )}
      {steps.length > 0 && <StepList steps={steps} progress={progress} failed={phase === 'failed'} />}
    </div>
  );
}
