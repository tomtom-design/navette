/*
 * Deploy an environment's code (theme via the WP Engine GitHub Action): core's read-only plan first
 * (commits to deploy, ahead / behind, uncommitted changes, blockers), typed confirmation for protected
 * environments (same rule and field as a push), then the `site.deploy` job: push (fast-forward only,
 * never forced), wait for the GitHub Actions run, follow it job by job. With nothing new to push, the
 * plan may offer a redeploy instead: the workflow started again on the commit already on GitHub (same
 * confirmation, same job and run UI); when it can't, one line says why. The run opens on GitHub from
 * main (the URL is read from the job there, never sent from here).
 */
import { AlertOctagon, ArrowRight, Check, CheckCircle2, Cloud, ExternalLink, GitBranch, GitCommitHorizontal, Info, Laptop, Rocket, RotateCw, ShieldCheck, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  codeLabel,
  deployErrorHint,
  deployModeOf,
  deployNoun,
  deployRunUrl,
  deploySteps,
  deployStepStates,
  fixCommands,
  nothingNew,
  pushSucceeded,
  readActionsRun,
  redeployLabel,
} from '../../../shared/deploy';
import type { ActionsJob, DeployMode, DeployPlanView, DeployResultView } from '../../../shared/deploy';
import type { Environment, JobSnapshot, Site } from '../../../shared/types';
import { openActivity, openShell } from '../lib/actions';
import { api, ApiError, errorMessage } from '../lib/api';
import { capitalize, plural, tildify } from '../lib/format';
import { activeJobForSite, setState, useStore } from '../lib/store';
import type { State } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { ConfirmPhrase, phraseConfirmed } from './Confirmation';
import { hostDetail, hostTypeLabel, isProtected } from './EnvironmentCard';
import { readProgress, StepList } from './SetupSheet';
import type { StepState } from './SetupSheet';
import { Banner, Endpoint } from './SyncSheet';
import { Badge, Button, CloseButton, cx, Group, Sheet, SheetFooter, Spinner } from './ui';

type ErrorInfo = { message: string; code?: string };
type Phase = 'planning' | 'plan-error' | 'ready' | 'running' | 'done' | 'failed';

const describeError = (err: unknown): ErrorInfo => ({ message: errorMessage(err), ...(err instanceof ApiError && err.code ? { code: err.code } : {}) });
const isActiveJob = (job: JobSnapshot | undefined) => !!job && (job.status === 'queued' || job.status === 'running');
const short = (sha: string | undefined) => (sha ?? '').slice(0, 7);

/** A deploy of this environment already running (the sheet reopened while it runs). */
function activeDeploy(s: State, siteId: string, envId: string): JobSnapshot | undefined {
  const job = activeJobForSite(s, siteId, 'site.deploy');
  return job?.meta?.envId === envId ? job : undefined;
}

/** Latest line of this site's plan job (git fetch, gh auth status) while the plan is built. */
function planLine(s: State, siteId: string): string | undefined {
  const job = Object.values(s.jobs)
    .filter((j) => j.kind === 'deploy.plan' && j.meta?.siteId === siteId)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  const events = job ? s.jobEvents[job.id] : undefined;
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const e = events![i]!;
    if (e.type === 'log') return e.message;
  }
  return undefined;
}

export function DeploySheet({ siteId, envId }: { siteId: string; envId: string }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const env = site?.environments.find((e) => e.id === envId);
  const close = () => setState({ sheet: undefined });

  const [plan, setPlan] = useState<DeployPlanView>();
  const [planError, setPlanError] = useState<ErrorInfo>();
  const [planKey, setPlanKey] = useState(0);
  const [confirmation, setConfirmation] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [runError, setRunError] = useState<ErrorInfo>();
  const [jobId, setJobId] = useState<string>();
  /** Mode of the job started here (until the store has its snapshot). */
  const [startedMode, setStartedMode] = useState<DeployMode>();
  const running = useStore((s) => activeDeploy(s, siteId, envId));
  // Reopened while a deploy of this environment runs: follow that job.
  const followed = jobId ?? running?.id;
  const job = useStore((s) => (followed ? s.jobs[followed] : undefined));
  const events = useStore((s) => (followed ? s.jobEvents[followed] : undefined));
  const line = useStore((s) => (plan || planError ? undefined : planLine(s, siteId)));
  // Keep following that job once it has finished.
  useEffect(() => {
    if (!jobId && running) setJobId(running.id);
  }, [jobId, running]);

  useEffect(() => {
    if (followed) return;
    let live = true;
    setPlan(undefined);
    setPlanError(undefined);
    setConfirmation('');
    api.deploy.plan(siteId, envId).then(
      (p) => live && setPlan(p),
      (err: unknown) => live && setPlanError(describeError(err)),
    );
    return () => {
      live = false;
    };
    // `followed` only gates the first plan: Back re-plans through planKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteId, envId, planKey]);

  const phase: Phase = followed
    ? !job || isActiveJob(job)
      ? 'running'
      : job.status === 'succeeded'
        ? 'done'
        : 'failed'
    : planError
      ? 'plan-error'
      : plan
        ? 'ready'
        : 'planning';

  if (!site || !env) return null;
  const cd = env.codeDeploy;
  const noun = deployNoun(cd?.paths);
  const prot = isProtected(env);
  const blocked = !!plan?.blockers.length;
  const confirmed = !plan?.requiresConfirmation || phraseConfirmed(plan.confirmationPhrase, confirmation);
  const branch = plan?.branch ?? (typeof job?.meta?.branch === 'string' ? job.meta.branch : cd?.branch) ?? '';
  const repo = plan?.repo ?? (typeof job?.meta?.repo === 'string' ? job.meta.repo : cd?.repo) ?? '';
  const runUrl = followed ? deployRunUrl(job, events, repo) : undefined;
  const runMode: DeployMode = job ? deployModeOf(job) : (startedMode ?? 'push');
  // Nothing to push: a redeploy, when the plan offers one, is the only action. An engine without redeploy keeps the plain deploy.
  const upToDate = !!plan?.redeploy && nothingNew(plan);
  const redeploy = upToDate && plan?.redeploy?.available ? plan.redeploy : undefined;
  const primary: DeployMode = redeploy ? 'redeploy' : 'push';

  const deploy = async (mode: DeployMode) => {
    if (!plan || blocked || !confirmed) return;
    setSubmitting(true);
    setRunError(undefined);
    try {
      const opts = { ...(plan.requiresConfirmation ? { confirmation } : {}), ...(mode === 'redeploy' ? { redeploy: true as const } : {}) };
      const snap = await api.deploy.run(plan.id, Object.keys(opts).length ? opts : undefined);
      setStartedMode(mode);
      setJobId(snap.id);
    } catch (err) {
      setRunError(describeError(err));
      // An expired or changed plan is rebuilt (so is one whose redeploy is no longer possible).
      if (err instanceof ApiError && (err.code === 'PLAN_EXPIRED' || err.code === 'PLAN_NOT_FOUND' || err.code === 'DEPLOY_REDEPLOY_UNAVAILABLE')) setPlanKey((k) => k + 1);
    } finally {
      setSubmitting(false);
    }
  };

  const again = () => {
    setJobId(undefined);
    setStartedMode(undefined);
    setRunError(undefined);
    setPlanKey((k) => k + 1);
  };

  const openRun = () => {
    if (followed) void openShell({ kind: 'deployRun', siteId, jobId: followed });
  };

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.deploy} width={780} label={`Deploy ${noun} · ${site.name}`}>
      <div className={cx('relative shrink-0 border-b border-sep px-5 pt-4 pb-4', prot ? 'bg-red-soft/50' : 'bg-accent-soft/40')}>
        <div className="flex items-center gap-3">
          <div className={cx('flex size-9 shrink-0 items-center justify-center rounded-[9px] text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]', prot ? 'bg-red-dot' : 'bg-accent')}>
            <Rocket className="size-[18px]" strokeWidth={1.9} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] leading-tight font-semibold">
              Deploy {noun} to {capitalize(env.name)}
            </div>
            <div className="truncate text-[12.5px] text-fg-2">{site.name} · Navette pushes with git, GitHub Actions deploys</div>
          </div>
          {plan?.demo && <Badge tone="orange">Demo</Badge>}
          <CloseButton onClick={close} />
        </div>
        <Route env={env} branch={branch} repo={repo} plan={plan} paths={cd?.paths} onGitHub={followed ? runMode === 'redeploy' : upToDate} />
      </div>

      {phase === 'planning' ? (
        <div className="flex min-h-[300px] flex-1 flex-col items-center justify-center gap-3 px-5 py-10 text-center" data-deploy-phase="planning">
          <Spinner className="size-6" />
          <div className="text-[14px] font-semibold">Checking what to deploy…</div>
          <div className="max-w-[460px] truncate font-mono text-[11.5px] text-fg-2">{line ?? 'Reading the local branch and fetching GitHub (nothing is pushed)'}</div>
        </div>
      ) : phase === 'plan-error' ? (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-deploy-phase="plan-error" data-deploy-error={planError?.code ?? ''}>
          <ErrorBox error={planError!} />
        </div>
      ) : phase === 'ready' ? (
        <PlanView plan={plan!} site={site} env={env} runError={runError} upToDate={upToDate} />
      ) : (
        <RunView
          phase={phase}
          mode={runMode}
          job={job}
          branch={branch}
          envName={env.name}
          progress={readProgress(events, deploySteps(branch, runMode))}
          actions={readActionsRun(events)}
          runUrl={runUrl}
          onOpenRun={openRun}
        />
      )}

      <SheetFooter
        left={
          phase === 'ready' && plan?.requiresConfirmation && !blocked && (!upToDate || redeploy) ? (
            <ConfirmPhrase phrase={plan.confirmationPhrase ?? ''} value={confirmation} onChange={setConfirmation} onSubmit={() => void deploy(primary)} />
          ) : phase === 'ready' || phase === 'planning' || phase === 'plan-error' ? (
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="size-3.5" strokeWidth={2} /> Fast-forward pushes only: Navette never force-pushes.
            </span>
          ) : (
            <span>
              {phase === 'running' ? 'Keeps running if you close this sheet. ' : ''}
              {followed && (
                <button className="text-accent hover:underline" onClick={() => openActivity(followed)}>
                  Show in Activity
                </button>
              )}
            </span>
          )
        }
      >
        {phase === 'running' ? (
          <>
            <Button size="lg" onClick={() => followed && void api.jobs.cancel(followed)}>
              Stop Following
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
            {runUrl && (
              <Button size="lg" variant="primary" icon={ExternalLink} onClick={openRun} data-autofocus>
                Open Run on GitHub
              </Button>
            )}
          </>
        ) : phase === 'failed' ? (
          <>
            <Button size="lg" onClick={close}>
              Close
            </Button>
            {runUrl ? (
              <Button size="lg" variant="primary" icon={ExternalLink} onClick={openRun} data-autofocus>
                Open Run on GitHub
              </Button>
            ) : (
              <Button size="lg" variant="primary" icon={RotateCw} onClick={again} data-autofocus>
                Check Again
              </Button>
            )}
          </>
        ) : phase === 'plan-error' ? (
          <>
            <Button size="lg" onClick={close}>
              Cancel
            </Button>
            {(planError?.code === 'DEPLOY_NOT_CONFIGURED' || planError?.code === 'DEPLOY_NO_CHECKOUT') && (
              <Button size="lg" onClick={() => setState({ sheet: { kind: 'env', siteId, envId } })}>
                Edit Environment…
              </Button>
            )}
            <Button size="lg" variant="primary" icon={RotateCw} onClick={again} data-autofocus>
              Check Again
            </Button>
          </>
        ) : upToDate && !redeploy ? (
          // Nothing new and no redeploy possible: the plan says why, nothing to run.
          <>
            <Button size="lg" icon={RotateCw} onClick={again}>
              Check Again
            </Button>
            <Button size="lg" variant="primary" onClick={close} data-autofocus>
              Close
            </Button>
          </>
        ) : (
          <>
            <Button size="lg" onClick={close}>
              Cancel
            </Button>
            {blocked && (
              <Button size="lg" icon={RotateCw} onClick={again}>
                Check Again
              </Button>
            )}
            {/* Wrapper: a disabled button shows no tooltip. */}
            <span title={blocked ? 'This deploy has blocking problems (see above)' : !confirmed ? 'Type the confirmation phrase' : undefined} className="inline-flex">
              <Button
                size="lg"
                variant={prot ? 'danger' : 'primary'}
                icon={redeploy ? RotateCw : Rocket}
                disabled={phase !== 'ready' || blocked || !confirmed}
                loading={submitting}
                onClick={() => void deploy(primary)}
                {...(redeploy ? { 'data-deploy-redeploy': true } : { 'data-deploy-run': true })}
              >
                {redeploy ? redeployLabel(redeploy) : `Deploy to ${capitalize(env.name)}`}
              </Button>
            </span>
          </>
        )}
      </SheetFooter>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// Header route: local branch → GitHub → environment
// ---------------------------------------------------------------------------

function Arrow({ tone }: { tone: 'red' | 'accent' }) {
  const color = tone === 'red' ? 'var(--red-dot)' : 'var(--accent)';
  return (
    <div className="relative flex w-[34px] shrink-0 items-center justify-center">
      <span className="flex size-6 items-center justify-center rounded-full text-white shadow-[0_1px_3px_rgb(0_0_0/0.25)]" style={{ background: color }}>
        <ArrowRight className="size-3.5" strokeWidth={2.6} />
      </span>
    </div>
  );
}

function Route({ env, branch, repo, plan, paths, onGitHub }: { env: Environment; branch: string; repo: string; plan?: DeployPlanView; paths?: string[]; onGitHub?: boolean }) {
  const prot = isProtected(env);
  const slash = repo.indexOf('/');
  return (
    <div className="mt-4 flex items-center">
      <Endpoint
        icon={Laptop}
        caption="From"
        title={plan ? `${branch} · ${short(plan.localSha)}` : branch}
        subtitle={paths?.length ? codeLabel(paths) : plan?.checkout ? tildify(plan.checkout) : 'Your Mac'}
        emphasis={false}
        tone="neutral"
      />
      <Arrow tone={prot ? 'red' : 'accent'} />
      <Endpoint
        icon={GitBranch}
        caption={onGitHub ? 'Already on GitHub' : 'Push to GitHub'}
        title={slash > 0 ? repo.slice(slash + 1) : repo}
        subtitle={slash > 0 ? `${repo.slice(0, slash)} · ${branch}` : branch}
        emphasis={false}
        tone="neutral"
      />
      <Arrow tone={prot ? 'red' : 'accent'} />
      <Endpoint
        icon={Cloud}
        caption="Deploys to"
        title={capitalize(env.name)}
        subtitle={`${hostTypeLabel(env)} · ${hostDetail(env) ?? ''}`}
        locked={prot}
        emphasis
        tone={prot ? 'red' : 'accent'}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Plan preview
// ---------------------------------------------------------------------------

function PlanView({ plan, site, env, runError, upToDate }: { plan: DeployPlanView; site: Site; env: Environment; runError?: ErrorInfo; upToDate: boolean }) {
  const more = plan.ahead - plan.commits.length;
  const prot = isProtected(env);
  const redeploy = upToDate && plan.redeploy?.available ? plan.redeploy : undefined;
  // Nothing new and no redeploy: nothing will run, so no protection banner.
  const warnProtected = prot && plan.blockers.length === 0 && (!upToDate || !!redeploy);
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-deploy-phase="ready" data-deploy-blocked={plan.blockers.length > 0 ? 'yes' : 'no'}>
      {(plan.blockers.length > 0 || plan.warnings.length > 0 || warnProtected) && (
        <div className="mb-4 space-y-2">
          {plan.blockers.map((b) => (
            <div key={b} className="rounded-[8px] bg-red-soft px-3 py-2 text-[12.5px] leading-snug" data-deploy-blocker>
              <div className="flex items-start gap-2.5">
                <AlertOctagon className="mt-px size-4 shrink-0 text-red" strokeWidth={2} />
                <div className="min-w-0 flex-1">
                  <div>Cannot deploy: {b}</div>
                  <Commands text={b} />
                </div>
              </div>
            </div>
          ))}
          {warnProtected && (
            <Banner
              level="danger"
              message={
                redeploy
                  ? `${capitalize(env.name)} is protected: the GitHub Action deploys ${short(redeploy.sha)} to it again as soon as the workflow starts.`
                  : `${capitalize(env.name)} is protected: the GitHub Action deploys these commits to it as soon as they are pushed.`
              }
            />
          )}
          {plan.warnings.map((w) => (
            <Banner key={w} level={/uncommitted|diverged|Several/i.test(w) ? 'warn' : 'info'} message={w} />
          ))}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2.5">
        <Tile
          label="To deploy"
          value={plural(plan.ahead, 'commit')}
          sub={upToDate ? `${short(plan.localSha)} is already on GitHub` : plan.remoteSha ? `on top of ${short(plan.remoteSha)}` : `${plan.branch} is new on GitHub`}
          tone={plan.ahead > 0 ? 'accent' : 'neutral'}
        />
        <Tile label="Behind GitHub" value={plural(plan.behind, 'commit')} sub={plan.behind > 0 ? 'Pull first' : 'Up to date'} tone={plan.behind > 0 ? 'red' : 'green'} />
        <Tile label="Workflow" value={plan.workflow ?? 'Any'} sub={plan.dirty ? 'Uncommitted changes stay local' : 'Working tree clean'} tone={plan.dirty ? 'yellow' : 'neutral'} mono />
      </div>

      {upToDate ? (
        <UpToDate plan={plan} envName={env.name} />
      ) : (
        <div className="mt-5">
          <div className="mb-1.5 flex items-baseline justify-between px-0.5">
            <span className="text-[13px] font-semibold">Commits to deploy</span>
            <span className="text-[11.5px] text-fg-2">
              {site.name} · {plan.branch}
            </span>
          </div>
          <Group>
            {plan.commits.length === 0 ? (
              <div className="px-3.5 py-3 text-[12px] text-fg-2" data-deploy-nothing-new>
                Nothing new: origin/{plan.branch} is already at {short(plan.localSha)}. The deploy follows the GitHub Actions run of this commit.
              </div>
            ) : (
              <ol className="py-1">
                {plan.commits.map((c) => (
                  <li key={c.sha} className="flex h-[26px] items-center gap-2.5 px-3.5" data-deploy-commit>
                    <GitCommitHorizontal className="size-3.5 shrink-0 text-fg-3" strokeWidth={2} />
                    <span className="selectable shrink-0 font-mono text-[11.5px] text-accent">{short(c.sha)}</span>
                    <span className="selectable min-w-0 flex-1 truncate text-[12.5px]" title={c.subject}>
                      {c.subject}
                    </span>
                  </li>
                ))}
                {more > 0 && <li className="px-3.5 pt-0.5 pb-1 pl-[38px] text-[12px] text-fg-2">and {plural(more, 'more commit')}</li>}
              </ol>
            )}
          </Group>
        </div>
      )}
      {runError && <ErrorBox error={runError} mode={redeploy ? 'redeploy' : 'push'} className="mt-4" />}
    </div>
  );
}

/**
 * Nothing new to push: the commit GitHub already has, and either what a redeploy does (the workflow
 * started again on it) or, in one plain line, why Navette can't start it.
 */
function UpToDate({ plan, envName }: { plan: DeployPlanView; envName: string }) {
  const r = plan.redeploy!;
  return (
    <div className="mt-5" data-deploy-up-to-date={r.available ? 'redeploy' : r.reason}>
      <div className="mb-1.5 flex items-baseline justify-between px-0.5">
        <span className="text-[13px] font-semibold">Nothing new to push</span>
        <span className="truncate pl-3 text-[11.5px] text-fg-2">
          {plan.repo} · {plan.branch}
        </span>
      </div>
      <Group>
        <div className="flex h-[30px] items-center gap-2.5 px-3.5 pt-1">
          <GitCommitHorizontal className="size-3.5 shrink-0 text-fg-3" strokeWidth={2} />
          <span className="selectable shrink-0 font-mono text-[11.5px] text-accent">{short(r.available ? r.sha : plan.localSha)}</span>
          <span className="selectable min-w-0 flex-1 truncate text-[12.5px]" title={r.available ? r.subject : undefined}>
            {r.available ? r.subject : `origin/${plan.branch} is already at this commit`}
          </span>
        </div>
        <div className="px-3.5 pt-0.5 pb-2.5 pl-[38px] text-[12px] leading-snug text-fg-2">
          {r.available ? (
            <>
              Redeploy starts <span className="font-mono text-[11.5px] text-fg">{r.workflow}</span> again on {r.branch}: GitHub Actions deploys this commit to {capitalize(envName)}{' '}
              once more.
            </>
          ) : (
            'GitHub already has this commit: commit a change to deploy it.'
          )}
        </div>
      </Group>
      {!r.available && (
        <div className="mt-2.5 flex items-start gap-2 px-0.5 text-[12.5px] leading-snug text-fg-2" data-redeploy-unavailable={r.reason}>
          <Info className="mt-px size-4 shrink-0 text-fg-3" strokeWidth={2} />
          <span className="selectable min-w-0">{r.message}</span>
        </div>
      )}
    </div>
  );
}

function Commands({ text }: { text: string }) {
  const cmds = fixCommands(text);
  if (cmds.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-2" data-deploy-fix>
      In Terminal:
      {cmds.map((c) => (
        <code key={c} className="selectable rounded-[4px] bg-card px-1.5 py-px font-mono text-[11.5px] text-fg">
          {c}
        </code>
      ))}
    </div>
  );
}

function Tile({ label, value, sub, tone, mono }: { label: string; value: string; sub: string; tone: 'accent' | 'red' | 'green' | 'yellow' | 'neutral'; mono?: boolean }) {
  const dot = { accent: 'bg-accent', red: 'bg-red-dot', green: 'bg-green-dot', yellow: 'bg-yellow', neutral: 'bg-fg-3' }[tone];
  return (
    <div className="rounded-[10px] border border-card-border bg-card px-3 py-2.5 shadow-[var(--card-shadow)]">
      <div className="flex items-center gap-2 text-[12px] text-fg-2">
        <span className={cx('size-2 rounded-full', dot)} />
        {label}
      </div>
      <div className={cx('mt-1.5 truncate leading-none font-semibold', mono ? 'font-mono text-[15px]' : 'tabular text-[20px]')} title={value}>
        {value}
      </div>
      <div className="mt-1 truncate text-[11.5px] text-fg-2">{sub}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Running / done / failed
// ---------------------------------------------------------------------------

function RunView({
  phase,
  mode,
  job,
  branch,
  envName,
  progress: fromEvents,
  actions,
  runUrl,
  onOpenRun,
}: {
  phase: 'running' | 'done' | 'failed';
  mode: DeployMode;
  job?: JobSnapshot;
  branch: string;
  envName: string;
  progress: ReturnType<typeof readProgress>;
  actions: ReturnType<typeof readActionsRun>;
  runUrl?: string;
  onOpenRun: () => void;
}) {
  const steps = deploySteps(branch, mode);
  const re = mode === 'redeploy';
  const error = job?.error;
  // A failed GitHub Actions run fails "Follow the deploy" (core reports it after that step ended).
  const progress = { ...fromEvents, states: deployStepStates(fromEvents.states, error?.code) };
  const cancelled = job?.status === 'cancelled';
  const result = job?.result as DeployResultView | undefined;
  const sha = result?.pushedSha ?? (typeof job?.meta?.sha === 'string' ? job.meta.sha : undefined);
  // On GitHub: pushed (deploy), or the workflow started on the commit it already had (redeploy).
  const reached = pushSucceeded(error) || progress.states[re ? 'start' : 'push'] === 'done';
  const activeIndex = steps.findIndex((s) => progress.states[s.id] === 'active');
  const doneCount = steps.filter((s) => progress.states[s.id] === 'done').length;
  const failed = phase === 'failed';
  const failedJobs = Array.isArray(error?.details?.failedJobs) ? error.details.failedJobs.filter((j): j is string => typeof j === 'string') : [];

  const noun = re ? 'redeploy' : 'deploy';
  const heading =
    phase === 'running'
      ? `${re ? 'Redeploying' : 'Deploying'} ${sha ? short(sha) : branch} to ${capitalize(envName)}…`
      : phase === 'done'
        ? `${short(sha)} is ${re ? 'redeployed' : 'deployed'} to ${capitalize(envName)}`
        : cancelled
          ? `Stopped following the ${noun}`
          : error?.code === 'DEPLOY_RUN_FAILED'
            ? `The ${noun} failed on GitHub`
            : error?.code === 'DEPLOY_NO_RUN'
              ? re
                ? 'Workflow started, but no GitHub Actions run appeared'
                : 'Pushed, but no GitHub Actions run started'
              : error?.code === 'DEPLOY_NOT_FAST_FORWARD'
                ? 'GitHub refused the push'
                : error?.code === 'DEPLOY_REDEPLOY_UNAVAILABLE'
                  ? 'GitHub changed since the check'
                  : `The ${noun} didn’t finish`;

  const detail =
    phase === 'running'
      ? activeIndex >= 0
        ? `Step ${activeIndex + 1} of ${steps.length} · ${steps[activeIndex]!.title}`
        : 'Starting…'
      : phase === 'done'
        ? `GitHub Actions finished ${actions.workflow ? `“${actions.workflow}”` : 'the run'} successfully.${result?.demo ? ` Demo backend: nothing was ${re ? 'started' : 'pushed'}.` : ''}`
        : reached
          ? `${short(sha)} ${re ? 'stays' : 'is'} on ${branch} on GitHub${cancelled ? ': its GitHub Actions run continues there' : failedJobs.length ? `. Failed: ${failedJobs.join(', ')}` : ''}.`
          : re
            ? 'Nothing was started on GitHub.'
            : 'Nothing was pushed.';

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-deploy-phase={phase} data-deploy-error={error?.code ?? ''}>
      <div className="mb-4 flex items-center gap-3.5">
        <div
          className={cx(
            'flex size-11 shrink-0 items-center justify-center rounded-[12px]',
            phase === 'done' ? 'bg-green-soft text-green' : failed ? (cancelled ? 'bg-fill text-fg-2' : 'bg-red-soft text-red') : 'bg-accent-soft text-accent',
          )}
        >
          {phase === 'done' ? <CheckCircle2 className="size-6" strokeWidth={1.9} /> : failed ? <X className="size-6" strokeWidth={2.2} /> : <Rocket className="size-6" strokeWidth={1.8} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">{heading}</div>
          <div className="text-[12.5px] leading-snug text-fg-2">{detail}</div>
        </div>
        {runUrl && phase === 'running' && (
          <Button size="md" icon={ExternalLink} onClick={onOpenRun} data-deploy-run-url>
            Open Run on GitHub
          </Button>
        )}
        {!failed && phase !== 'running' && (
          <span className="tabular shrink-0 text-[12px] text-fg-2">
            {doneCount}/{steps.length}
          </span>
        )}
      </div>
      {failed && error && !cancelled && <ErrorBox error={{ message: error.message, ...(error.code ? { code: error.code } : {}) }} mode={mode} className="mb-4" />}
      <StepList
        steps={steps}
        progress={progress}
        failed={failed}
        wrap
        detail={(step, state) => (step.id === 'follow' && (state === 'active' || state === 'done' || state === 'failed') && actions.jobs.length > 0 ? <ActionsJobs jobs={actions.jobs} /> : undefined)}
      />
    </div>
  );
}

function ActionsJobs({ jobs }: { jobs: ActionsJob[] }) {
  return (
    <ul className="mt-1.5 space-y-1" data-actions-jobs>
      {jobs.map((j) => {
        const state: StepState | 'queued' =
          j.status === 'completed' ? (j.conclusion === 'success' || j.conclusion === 'skipped' ? 'done' : 'failed') : j.status === 'in_progress' ? 'active' : 'queued';
        const Icon: LucideIcon | undefined = state === 'done' ? Check : state === 'failed' ? X : undefined;
        return (
          <li key={j.name} className="flex items-center gap-2 text-[12px]" data-actions-job={j.name} data-actions-state={state}>
            {state === 'active' ? (
              <Spinner className="size-3.5 text-accent" />
            ) : Icon ? (
              <span className={cx('flex size-3.5 items-center justify-center rounded-full', state === 'done' ? 'bg-green-soft text-green' : 'bg-red-soft text-red')}>
                <Icon className="size-2.5" strokeWidth={3.2} />
              </span>
            ) : (
              <span className="size-3.5 rounded-full border-[1.5px] border-fg-3/60" />
            )}
            <span className="font-mono text-[11.5px] text-fg">{j.name}</span>
            <span className="min-w-0 truncate text-fg-2">
              {j.status === 'completed' ? j.conclusion : j.step ? `Step ${j.step.index} of ${j.step.total}: ${j.step.name}` : j.status.replace('_', ' ')}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Error message + code, with what to do about it and the commands it names. */
function ErrorBox({ error, mode, className }: { error: ErrorInfo; mode?: DeployMode; className?: string }) {
  const hint = deployErrorHint(error.code, mode);
  return (
    <div className={cx('rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)} data-deploy-error-box={error.code ?? ''}>
      {hint && <div className="mb-1 font-medium">{hint}</div>}
      <div className={cx('selectable break-words', hint && 'text-fg-2')}>{error.message}</div>
      <Commands text={error.message} />
      {error.code && <div className="selectable mt-1.5 font-mono text-[11px] text-fg-2">{error.code}</div>}
    </div>
  );
}

