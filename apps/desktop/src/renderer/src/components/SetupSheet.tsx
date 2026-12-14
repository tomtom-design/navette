import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Database,
  FolderInput,
  Globe,
  HardDrive,
  Laptop,
  RotateCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { adoptedFrom, DB_SOURCE_LABELS, DEFAULT_SITES_ROOT, folderNameProblem, LOCAL_DB_SOURCES, setupErrorHint } from '../../../shared/adopt';
import type { AdoptPlan, LocalDbSource, SetupOptions } from '../../../shared/adopt';
import type { JobEvent, JobSnapshot, Site } from '../../../shared/types';
import { openActivity, openShell } from '../lib/actions';
import { api, ApiError, errorMessage } from '../lib/api';
import { PLAN_DEBOUNCE_MS, usePlanner } from '../lib/debounced-plan';
import { bytes, capitalize, count, hostOf, shortDate, tildify } from '../lib/format';
import { activeJobForSite, setState, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { Banner, Endpoint } from './SyncSheet';
import { Badge, Button, CloseButton, cx, Group, Sheet, SheetFooter, Spinner, TextField } from './ui';

export type StepState = 'pending' | 'active' | 'done' | 'failed' | 'cancelled';

/** A step of a job's plan; the job's top-level `step-start` titles match `title`. */
export interface PlannedStep {
  id: string;
  title: string;
}

export interface Progress {
  states: Partial<Record<string, StepState>>;
  files?: { current: number; total: number };
  lastLine?: string;
}

/** Step states, copy progress and the latest line of an adopt job, from its events. */
export function readProgress(events: JobEvent[] | undefined, steps: readonly PlannedStep[]): Progress {
  const out: Progress = { states: {} };
  if (!events) return out;
  const byStepId = new Map<string, string>();
  for (const e of events) {
    if (e.type === 'step-start' && !e.parentStepId) {
      const step = steps.find((s) => s.title === e.title);
      if (step) {
        byStepId.set(e.stepId, step.id);
        out.states[step.id] = 'active';
      }
    } else if (e.type === 'step-end') {
      const id = byStepId.get(e.stepId);
      if (id) out.states[id] = e.status === 'succeeded' || e.status === 'skipped' ? 'done' : e.status === 'cancelled' ? 'cancelled' : 'failed';
    } else if (e.type === 'progress' && e.unit === 'file' && e.total) {
      out.files = { current: e.current, total: e.total };
    } else if (e.type === 'log' && e.level !== 'debug') {
      out.lastLine = e.message;
    }
  }
  return out;
}

const describeError = (err: unknown) => ({ message: errorMessage(err), ...(err instanceof ApiError && err.code ? { code: err.code } : {}) });

export function SetupSheet({ siteId, reimport: reimportProp }: { siteId: string; reimport?: boolean }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const setupState = useStore((s) => s.setup[siteId]);
  const sitesRoot = useStore((s) => s.settings?.sitesRoot) ?? DEFAULT_SITES_ROOT;
  const runningJob = useStore((s) => activeJobForSite(s, siteId, 'site.adopt'));
  const close = () => setState({ sheet: undefined });

  const [reimport, setReimport] = useState(!!reimportProp);
  const [folderName, setFolderName] = useState(site?.slug ?? '');
  const [dbSource, setDbSource] = useState<LocalDbSource>('auto');
  const [plan, setPlan] = useState<AdoptPlan>();
  const [planning, setPlanning] = useState(true);
  const [planError, setPlanError] = useState<{ message: string; code?: string }>();
  const [planKey, setPlanKey] = useState(0);
  /** The adopt job this sheet follows (a running one is joined when the sheet opens). */
  const [jobId, setJobId] = useState<string | undefined>(runningJob?.id);
  const [submitting, setSubmitting] = useState(false);
  const [runError, setRunError] = useState<{ message: string; code?: string }>();
  const job = useStore((s) => (jobId ? s.jobs[jobId] : undefined));
  const events = useStore((s) => (jobId ? s.jobEvents[jobId] : undefined));

  const nameProblem = reimport ? undefined : folderNameProblem(folderName);
  const alreadySetUp = (plan?.setup ?? setupState) === 'set-up';

  // Dry run on open and after every change, once typing pauses (the folder name); only the latest
  // request's answer counts. While it runs the plan on screen is stale (Set Up Site waits), but the
  // form stays as it is: the folder name keeps focus and caret.
  const planner = usePlanner<{ siteId: string; opts: SetupOptions }, AdoptPlan>({
    run: (r) => api.setup.plan(r.siteId, r.opts),
    onResult: (p) => {
      setPlan(p);
      setPlanError(undefined);
      setPlanning(false);
    },
    onError: (err) => {
      setPlanError(describeError(err));
      setPlanning(false);
    },
  });
  const firstPlan = useRef(true);
  useEffect(() => {
    if (nameProblem) {
      planner.cancel();
      setPlanning(false);
      return;
    }
    setPlanning(true);
    planner.request({ siteId, opts: { dbSource, ...(reimport ? {} : { folderName }) } }, firstPlan.current ? 0 : PLAN_DEBOUNCE_MS);
    firstPlan.current = false;
  }, [planner, siteId, folderName, dbSource, reimport, nameProblem, planKey]);

  const run = async () => {
    setSubmitting(true);
    setRunError(undefined);
    try {
      const snap = await api.setup.run(siteId, { dbSource, ...(reimport ? { reimport: true } : { folderName }) });
      setJobId(snap.id);
    } catch (err) {
      setRunError(describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (!site) return null;
  const phase: 'configure' | 'running' | 'done' | 'failed' = !job
    ? jobId
      ? 'running' // announced, not in the store yet
      : 'configure'
    : job.status === 'queued' || job.status === 'running'
      ? 'running'
      : job.status === 'succeeded'
        ? 'done'
        : 'failed';
  const steps = plan?.steps ?? [];
  const blockers = plan?.blockers ?? [];
  // "<destination> already exists" is shown under the folder name field instead.
  const shownBlockers = blockers.filter((b) => !(plan?.copy?.destinationExists && b.startsWith(plan.copy.destination)));
  const canRun = !!plan && !planning && !planError && !nameProblem && blockers.length === 0 && (!alreadySetUp || reimport) && !submitting;
  const showAlreadySetUp = phase === 'configure' && alreadySetUp && !reimport;
  const title = reimport ? 'Re-import Database from Local' : 'Set Up in Navette';

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.setup} width={720} label={`${title} · ${site.name}`}>
      <div className="relative shrink-0 border-b border-sep bg-accent-soft/40 px-5 pt-4 pb-4">
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
            {reimport ? <Database className="size-[18px]" strokeWidth={1.9} /> : <FolderInput className="size-[18px]" strokeWidth={1.9} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] leading-tight font-semibold">{title}</div>
            <div className="truncate text-[12.5px] text-fg-2">
              {site.name} ·{' '}
              {reimport
                ? 'Local’s tables replace the same tables in the DDEV database'
                : setupState === 'foreign-ddev'
                  ? 'DDEV project found, not managed by Navette'
                  : 'Copy the site from Local and run it with DDEV'}
            </div>
          </div>
          {planning && plan && phase === 'configure' && !showAlreadySetUp && (
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-fg-2">
              <Spinner className="size-3" /> Checking…
            </span>
          )}
          <CloseButton onClick={close} />
        </div>
        {!reimport && <CopyRoute site={site} plan={plan} folderName={folderName} sitesRoot={sitesRoot} />}
      </div>

      {showAlreadySetUp ? (
        <AlreadySetUp site={site} onReimport={() => setReimport(true)} />
      ) : phase === 'configure' ? (
        <div className="scroll-thin min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4" data-setup-plan={plan ? 'ready' : 'loading'}>
          {!plan ? (
            planError ? (
              <ErrorBox message={planError.message} code={planError.code} />
            ) : (
              <div className="flex min-h-[260px] items-center justify-center gap-2 text-[12.5px] text-fg-2">
                <Spinner /> Measuring the site…
              </div>
            )
          ) : (
            <>
              {/* A failed re-plan shows above the form, never instead of it (the folder name keeps its focus). */}
              {(planError || shownBlockers.length > 0 || plan.warnings.length > 0 || runError) && (
                <div className="space-y-2">
                  {runError && <ErrorBox message={runError.message} code={runError.code} />}
                  {planError ? (
                    <ErrorBox message={planError.message} code={planError.code} />
                  ) : (
                    <>
                      {shownBlockers.map((b, i) => (
                        <Banner key={`b${i}`} level="danger" message={capitalize(b)} />
                      ))}
                      {plan.warnings.map((w, i) => (
                        <Banner key={`w${i}`} level={reimport ? 'danger' : 'warn'} message={capitalize(w)} />
                      ))}
                    </>
                  )}
                </div>
              )}
              {!reimport && plan.copy && (
                <CopySection
                  copy={plan.copy}
                  folderName={folderName}
                  nameProblem={nameProblem}
                  sitesRoot={sitesRoot}
                  onFolderName={setFolderName}
                  onSubmit={() => canRun && void run()}
                />
              )}
              {!reimport && !plan.copy && nameProblem && <Banner level="danger" message={nameProblem} />}
              <DbSection plan={plan} value={dbSource} onChange={setDbSource} />
              <div className="grid grid-cols-2 gap-3">
                <ChangesCard plan={plan} reimport={reimport} />
                <StepList steps={steps} progress={{ states: {} }} compact />
              </div>
            </>
          )}
        </div>
      ) : (
        <RunView
          site={site}
          job={job}
          steps={steps}
          progress={readProgress(events, steps)}
          phase={phase}
          reimport={reimport}
          destination={plan?.copy?.destination}
        />
      )}

      <SheetFooter left={<FooterNote phase={phase} reimport={reimport} jobId={jobId} showAlreadySetUp={showAlreadySetUp} />}>
        {showAlreadySetUp ? (
          <Button size="lg" variant="primary" onClick={close} data-autofocus>
            Done
          </Button>
        ) : phase === 'configure' ? (
          <>
            <Button size="lg" onClick={reimportProp || !reimport ? close : () => setReimport(false)}>
              {reimport && !reimportProp ? 'Back' : 'Cancel'}
            </Button>
            {/* Wrapper: a disabled button shows no tooltip. */}
            <span title={blockers[0] ?? nameProblem} className="inline-flex">
              <Button size="lg" variant={reimport ? 'danger' : 'primary'} disabled={!canRun} loading={submitting} onClick={() => void run()} data-autofocus>
                {reimport ? 'Re-import Database' : 'Set Up Site'}
              </Button>
            </span>
          </>
        ) : phase === 'running' ? (
          <>
            <Button size="lg" onClick={() => jobId && void api.jobs.cancel(jobId)}>
              Stop
            </Button>
            <Button size="lg" onClick={close}>
              Close
            </Button>
          </>
        ) : phase === 'done' ? (
          <>
            <Button size="lg" onClick={close}>
              Done
            </Button>
            <Button
              size="lg"
              variant="primary"
              icon={Globe}
              data-autofocus
              onClick={() => {
                const url = (job?.result as { url?: unknown } | undefined)?.url;
                if (typeof url === 'string') void openShell({ kind: 'url', siteId, url });
                close();
              }}
            >
              Open Site
            </Button>
          </>
        ) : (
          <>
            <Button
              size="lg"
              onClick={() => {
                setJobId(undefined);
                setPlanKey((k) => k + 1);
              }}
            >
              Back
            </Button>
            <Button size="lg" variant="primary" icon={RotateCw} loading={submitting} onClick={() => void run()} data-autofocus>
              Retry
            </Button>
          </>
        )}
      </SheetFooter>
    </Sheet>
  );
}

function FooterNote({ phase, reimport, jobId, showAlreadySetUp }: { phase: string; reimport: boolean; jobId?: string; showAlreadySetUp: boolean }) {
  if (showAlreadySetUp) return null;
  if (phase === 'configure') {
    return (
      <span className="inline-flex items-center gap-1.5">
        <ShieldCheck className="size-3.5" strokeWidth={2} />
        {reimport ? 'Only the DDEV database changes. Local is only read.' : 'Nothing is copied until you click Set Up Site. Local is only read.'}
      </span>
    );
  }
  return (
    <span>
      {phase === 'running' ? 'Keeps running if you close this sheet. ' : ''}
      {jobId && (
        <button className="text-accent hover:underline" onClick={() => openActivity(jobId)}>
          Show in Activity
        </button>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Configure
// ---------------------------------------------------------------------------

function CopyRoute({ site, plan, folderName, sitesRoot }: { site: Site; plan?: AdoptPlan; folderName: string; sitesRoot: string }) {
  const source = plan?.copy?.source ?? `${site.root}/app`;
  const destination = plan?.copy?.destination ?? `${tildify(sitesRoot)}/${folderName}`;
  return (
    <div className="mt-4 flex items-center gap-2">
      <Endpoint icon={Laptop} caption="From" title="Local’s folder" subtitle={tildify(source)} emphasis={false} tone="neutral" status={<Badge>Read only</Badge>} />
      <div className="relative flex w-[64px] shrink-0 items-center justify-center">
        <div className="h-[2px] w-full rounded-full bg-accent/60" />
        <span className="absolute flex size-7 items-center justify-center rounded-full bg-accent text-white shadow-[0_1px_3px_rgb(0_0_0/0.25)]">
          <ArrowRight className="size-4" strokeWidth={2.4} />
        </span>
      </div>
      <Endpoint icon={HardDrive} caption="To" title="Sites folder" subtitle={tildify(destination)} emphasis tone="accent" status={<Badge tone="accent">New copy</Badge>} />
    </div>
  );
}

export function Section({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between px-0.5">
        <h3 className="text-[11px] font-semibold tracking-[0.02em] text-fg-2 uppercase">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cx('flex min-h-[36px] items-start gap-4 border-b border-sep px-3.5 py-2 last:border-b-0', className)}>
      <div className="w-[104px] shrink-0 pt-[3px] text-fg-2">{label}</div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function CopySection({
  copy,
  folderName,
  nameProblem,
  sitesRoot,
  onFolderName,
  onSubmit,
}: {
  copy: NonNullable<AdoptPlan['copy']>;
  folderName: string;
  nameProblem?: string;
  sitesRoot: string;
  onFolderName: (v: string) => void;
  onSubmit: () => void;
}) {
  const clone = copy.method === 'clone';
  return (
    <Section
      title="Copy"
      right={
        <button className="text-[11.5px] text-accent hover:underline" onClick={() => setState({ sheet: { kind: 'settings', tab: 'general' } })}>
          Change Sites Folder…
        </button>
      }
    >
      <Group>
        <Field label="Folder name">
          <div className="flex items-center gap-2">
            <div className="w-[230px] shrink-0">
            <TextField
              mono
              aria-label="Folder name"
              aria-invalid={!!nameProblem || copy.destinationExists}
              value={folderName}
              maxLength={64}
              onChange={(e) => onFolderName(e.target.value.toLowerCase())}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSubmit();
              }}
              className={cx((nameProblem || copy.destinationExists) && 'border-red-dot focus:border-red-dot')}
            />
            </div>
            <span className="truncate text-[12px] text-fg-2">in {tildify(sitesRoot)}</span>
          </div>
          {nameProblem ? (
            <div className="mt-1.5 text-[11.5px] text-red">{nameProblem}</div>
          ) : copy.destinationExists ? (
            <div className="mt-1.5 flex items-center gap-2 text-[11.5px]">
              <span className="text-red">This folder already exists. Navette never overwrites it.</span>
              {copy.suggestedFolderName && (
                <Button size="sm" onClick={() => onFolderName(copy.suggestedFolderName!)}>
                  Use {copy.suggestedFolderName}
                </Button>
              )}
            </div>
          ) : null}
        </Field>
        <Field label="Size">
          <div className="flex items-baseline justify-between gap-3">
            <span className="tabular">
              {bytes(copy.bytes)} <span className="text-fg-2">· {count(copy.files)} files</span>
            </span>
            <span className={cx('tabular text-[12px]', copy.enoughSpace ? 'text-fg-2' : 'text-red')}>
              {bytes(copy.freeBytes)} free{copy.enoughSpace ? '' : ' · not enough for a full copy'}
            </span>
          </div>
        </Field>
        <Field label="Method">
          <div className="flex items-center gap-2">
            <Badge tone={clone ? 'green' : 'orange'} icon={Copy}>
              {clone ? 'APFS clone' : 'Full copy'}
            </Badge>
            <span className="text-[12.5px] text-fg-2">
              {clone ? 'Near-instant, and no extra disk space until files change.' : `Writes ${bytes(copy.bytes)}; the copy and Local’s folder take space separately.`}
            </span>
          </div>
        </Field>
        <Field label="Good to know">
            <ul className="space-y-1 text-[12px] leading-snug text-fg-2">
              {copy.notes.map((n, i) => (
                <li key={i}>{capitalize(n)}</li>
              ))}
              <li>
                Only <span className="font-mono text-[11.5px]">app/</span> is copied
                {copy.excluded.length > 0 ? (
                  <>
                    , without <span className="font-mono text-[11.5px]">{copy.excluded.join(', ')}</span>
                  </>
                ) : null}
                . Local’s folder becomes a frozen backup.
              </li>
            </ul>
        </Field>
      </Group>
    </Section>
  );
}

function DbSection({ plan, value, onChange }: { plan: AdoptPlan; value: LocalDbSource; onChange: (v: LocalDbSource) => void }) {
  const sources = new Map(plan.dbSources.map((s) => [s.method, s]));
  const resolved = plan.dbMethod ? DB_SOURCE_LABELS[plan.dbMethod].title : undefined;
  return (
    <Section title="Database source" right={<span className="text-[11.5px] text-fg-3">Extracted read-only: Local is never written</span>}>
      <Group>
        {LOCAL_DB_SOURCES.map((id) => {
          const info = id === 'auto' ? undefined : sources.get(id);
          const available = id === 'auto' ? plan.dbSources.some((s) => s.available) : info?.available === true;
          const detail = id === 'auto' ? (value === 'auto' && resolved ? `Best available now: ${resolved}` : DB_SOURCE_LABELS.auto.hint) : (info?.detail ?? DB_SOURCE_LABELS[id].hint);
          const active = value === id;
          return (
            <label
              key={id}
              className={cx('flex items-start gap-2.5 border-b border-sep px-3.5 py-2 last:border-b-0', available ? 'cursor-default' : 'opacity-55')}
              title={available ? undefined : detail}
            >
              <input
                type="radio"
                name="db-source"
                checked={active}
                disabled={!available && !active}
                onChange={() => onChange(id)}
                className="mt-[2px] size-3.5 accent-[var(--accent)]"
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-[13px]">
                  {DB_SOURCE_LABELS[id].title}
                  {!available && <Badge>Unavailable</Badge>}
                  {id !== 'auto' && value === 'auto' && plan.dbMethod === id && <Badge tone="accent">Chosen</Badge>}
                </span>
                <span className="block truncate text-[11.5px] text-fg-2">{detail}</span>
                {info?.warning && (active || (value === 'auto' && plan.dbMethod === id)) && (
                  <span className="mt-0.5 block text-[11.5px] leading-snug text-yellow">{info.warning}</span>
                )}
              </span>
            </label>
          );
        })}
      </Group>
    </Section>
  );
}

/** What Set Up writes, or (re-import) what changes: `ddev import-db --no-drop`, like Import Database… (T179). Exported for its test. */
export function ChangesCard({ plan, reimport }: { plan: AdoptPlan; reimport: boolean }) {
  const rel = (p: string) => (p.startsWith(plan.approot + '/') ? p.slice(plan.approot.length + 1) : tildify(p));
  const from = plan.localDomain;
  const to = hostOf(plan.targetUrl);
  return (
    <Section title="What changes">
      <Group className="space-y-2.5 px-3.5 py-3 text-[12.5px] leading-snug">
        <div className="flex items-start gap-2">
          <ShieldCheck className="mt-px size-4 shrink-0 text-green" strokeWidth={2} />
          <span>
            <span className="font-medium">Local’s folder is not modified.</span> <span className="text-fg-2">Local keeps working with it.</span>
          </span>
        </div>
        <div className="flex items-start gap-2">
          <FolderInput className="mt-px size-4 shrink-0 text-fg-2" strokeWidth={2} />
          <span className="min-w-0">
            {reimport
              ? 'Only the DDEV database of the copy changes: Local’s tables replace the same tables, and tables that aren’t in Local are kept.'
              : 'Written in the copy only:'}
            {!reimport && (
              <span className="mt-1 block space-y-px font-mono text-[11px] text-fg-2">
                {plan.writes.map((w) => (
                  <span key={w} className="block truncate" title={w}>
                    {rel(w)}
                  </span>
                ))}
              </span>
            )}
          </span>
        </div>
        <div className="flex items-start gap-2">
          <Globe className="mt-px size-4 shrink-0 text-fg-2" strokeWidth={2} />
          <span className="min-w-0 text-fg-2">
            URLs rewritten: <span className="font-mono text-[11px] text-fg">{from}</span> → <span className="font-mono text-[11px] text-fg">{to}</span>
          </span>
        </div>
      </Group>
    </Section>
  );
}

export function StepList({
  steps,
  progress,
  compact,
  failed,
  detail,
  wrap,
}: {
  steps: readonly PlannedStep[];
  progress: Progress;
  compact?: boolean;
  failed?: boolean;
  /** Long titles wrap instead of being truncated (narrow columns). */
  wrap?: boolean;
  /** Extra line under the active step (e.g. a pull's transfer progress); replaces the last log line. */
  detail?: (step: PlannedStep, state: StepState) => React.ReactNode;
}) {
  return (
    <Section title={compact ? 'Steps' : 'Progress'}>
      <Group>
        <ol>
          {steps.map((step, i) => {
            const state: StepState = progress.states[step.id] ?? 'pending';
            const files = step.id === 'copy' && state === 'active' ? progress.files : undefined;
            const extra = detail?.(step, state);
            return (
              <li
                key={step.id}
                data-step={step.id}
                data-step-state={state}
                className={cx('flex items-start gap-2.5 border-b border-sep px-3 last:border-b-0', compact ? 'py-[5px]' : 'py-2')}
              >
                <StepIcon state={state} index={i + 1} failed={failed} />
                <div className="min-w-0 flex-1">
                  <div className={cx(!wrap && 'truncate', compact ? 'text-[12px]' : 'text-[13px]', state === 'pending' && !compact ? 'text-fg-2' : 'text-fg', state === 'active' && 'font-medium')}>
                    {step.title}
                  </div>
                  {files && (
                    <div className="mt-1.5 flex items-center gap-2.5">
                      <div className="h-[5px] flex-1 overflow-hidden rounded-full bg-fill-strong">
                        <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${Math.min(100, (files.current / files.total) * 100)}%` }} />
                      </div>
                      <span className="tabular shrink-0 text-[11px] text-fg-2">
                        {count(files.current)} of {count(files.total)} files
                      </span>
                    </div>
                  )}
                  {extra}
                  {state === 'active' && !compact && progress.lastLine && !files && !extra && (
                    <div className="mt-0.5 truncate font-mono text-[11px] text-fg-3">{progress.lastLine}</div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </Group>
    </Section>
  );
}

function StepIcon({ state, index, failed }: { state: StepState; index: number; failed?: boolean }) {
  const base = 'mt-px flex size-[18px] shrink-0 items-center justify-center rounded-full';
  if (state === 'done')
    return (
      <span className={cx(base, 'bg-green-soft text-green')}>
        <Check className="size-3" strokeWidth={3} />
      </span>
    );
  if (state === 'active') return failed ? <span className={cx(base, 'border-[1.5px] border-fg-3/50')} /> : <Spinner className="mt-px size-[18px] text-accent" />;
  if (state === 'failed' || state === 'cancelled')
    return (
      <span className={cx(base, state === 'failed' ? 'bg-red-soft text-red' : 'bg-fill text-fg-2')}>
        <X className="size-3" strokeWidth={3} />
      </span>
    );
  return <span className={cx(base, 'border-[1.5px] border-fg-3/50 text-[10px] font-semibold text-fg-3')}>{index}</span>;
}

// ---------------------------------------------------------------------------
// Running / done / failed
// ---------------------------------------------------------------------------

function RunView({
  site,
  job,
  steps,
  progress,
  phase,
  reimport,
  destination,
}: {
  site: Site;
  job?: JobSnapshot;
  steps: AdoptPlan['steps'];
  progress: Progress;
  phase: 'running' | 'done' | 'failed';
  reimport: boolean;
  destination?: string;
}) {
  const result = job?.result as { url?: string; root?: string; demo?: boolean } | undefined;
  const error = job?.error;
  const cancelled = job?.status === 'cancelled';
  const verifyFailed = error?.code === 'ADOPT_VERIFY_FAILED';
  const root = result?.root ?? destination;
  const activeIndex = steps.findIndex((s) => progress.states[s.id] === 'active');
  const doneCount = steps.filter((s) => progress.states[s.id] === 'done').length;

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-setup-phase={phase}>
      <div className="mb-4 flex items-center gap-3.5">
        <div
          className={cx(
            'flex size-11 shrink-0 items-center justify-center rounded-[12px]',
            phase === 'done' ? 'bg-green-soft text-green' : phase === 'failed' ? (cancelled ? 'bg-fill text-fg-2' : 'bg-red-soft text-red') : 'bg-accent-soft text-accent',
          )}
        >
          {phase === 'running' ? (
            reimport ? <Database className="size-6" strokeWidth={1.8} /> : <FolderInput className="size-6" strokeWidth={1.8} />
          ) : phase === 'done' ? (
            <CheckCircle2 className="size-6" strokeWidth={1.9} />
          ) : (
            <X className="size-6" strokeWidth={2.2} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">
            {phase === 'running'
              ? reimport
                ? `Re-importing ${site.name}’s database…`
                : `Setting up ${site.name}…`
              : phase === 'done'
                ? reimport
                  ? 'Database re-imported'
                  : `${site.name} is set up`
                : cancelled
                  ? 'Setup stopped'
                  : verifyFailed
                    ? `${site.name} is set up, but the check failed`
                    : 'Setup didn’t finish'}
          </div>
          <div className="text-[12.5px] leading-snug text-fg-2">
            {phase === 'running' ? (
              activeIndex >= 0 ? (
                `Step ${activeIndex + 1} of ${steps.length} · ${steps[activeIndex]!.title}`
              ) : (
                'Starting…'
              )
            ) : phase === 'done' ? (
              <>
                Running at <span className="selectable text-fg">{hostOf(result?.url)}</span>
                {root && !reimport ? (
                  <>
                    {' '}
                    from <span className="selectable font-mono text-[11.5px] text-fg">{tildify(root)}</span>
                  </>
                ) : null}
                . Local’s folder stays as it was: a frozen backup.
                {result?.demo && ' Demo backend: nothing was copied/changed.'}
              </>
            ) : verifyFailed ? (
              'The site runs from its copy, but its home page did not answer 200. Open it to see what WordPress says.'
            ) : (
              'Navette removed what this attempt created. Local’s folder was not modified.'
            )}
          </div>
        </div>
        {phase !== 'failed' && steps.length > 0 && (
          <span className="tabular shrink-0 text-[12px] text-fg-2">
            {doneCount}/{steps.length}
          </span>
        )}
      </div>
      {phase === 'failed' && error && !cancelled && <ErrorBox message={error.message} code={error.code} className="mb-4" />}
      <StepList steps={steps} progress={progress} failed={phase === 'failed'} />
    </div>
  );
}

/** Error message + code, with what to do about it when the code is known. */
function ErrorBox({ message, code, className }: { message: string; code?: string; className?: string }) {
  const help = setupErrorHint(code);
  return (
    <div className={cx('rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)} data-setup-error={code ?? ''}>
      {help && <div className="mb-1 font-medium">{help.hint}</div>}
      <div className={cx('selectable', help && 'text-fg-2')}>{message}</div>
      <div className="mt-1.5 flex items-center gap-2">
        {code && <span className="selectable font-mono text-[11px] text-fg-2">{code}</span>}
        {help?.action === 'sites-folder' && (
          <Button size="sm" className="ml-auto" onClick={() => setState({ sheet: { kind: 'settings', tab: 'general' } })}>
            Change Sites Folder…
          </Button>
        )}
      </div>
    </div>
  );
}

function AlreadySetUp({ site, onReimport }: { site: Site; onReimport: () => void }) {
  const from = adoptedFrom(site);
  return (
    <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center px-10 py-8 text-center">
      <CheckCircle2 className="mb-3 size-10 text-green" strokeWidth={1.6} />
      <div className="text-[15px] font-semibold">{site.name} is set up in Navette</div>
      <div className="mt-1 max-w-[480px] text-[12.5px] leading-snug text-fg-2">
        It runs from <span className="font-mono text-[11.5px] text-fg">{tildify(site.root)}</span>
        {from ? (
          <>
            , copied from <span className="font-mono text-[11.5px] text-fg">{tildify(from.localRoot)}</span>
            {from.adoptedAt ? ` on ${shortDate(from.adoptedAt)}` : ''}
          </>
        ) : null}
        .
      </div>
      <div className="mt-5 rounded-[10px] border border-card-border bg-card px-4 py-3 text-left shadow-[var(--card-shadow)]">
        <div className="text-[13px] font-medium">Re-import the database from Local</div>
        <div className="mt-0.5 max-w-[420px] text-[12px] leading-snug text-fg-2">
          Imports Local’s database into this copy again: its tables replace the same tables, and tables that aren’t in Local are kept. Files are
          not copied again.
        </div>
        <Button className="mt-2.5" icon={Database} onClick={onReimport}>
          Re-import Database from Local…
        </Button>
      </div>
    </div>
  );
}
