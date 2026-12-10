import { ArrowRight, CheckCircle2, Database, Globe, KeyRound, LogIn, Replace, RotateCw, Server, ShieldCheck, Timer, Undo2, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  compareVersions,
  dbLabel,
  describeEndpoint,
  hostnameOf,
  isDdevSiteHostname,
  isNoopChange,
  localHostnameProblem,
  normalizeHostname,
  readablePairs,
  restorableSnapshot,
  RUNTIME_EDIT_TITLES,
  runtimeErrorHint,
  splitDatabaseSwitchNote,
} from '../../../shared/runtime-edit';
import type {
  DatabaseType,
  RuntimeChange,
  RuntimeChangePlanView,
  RuntimeChoicesView,
  RuntimeEditMode,
  RuntimeEndpoint,
  Webserver,
} from '../../../shared/runtime-edit';
import type { JobSnapshot, Site } from '../../../shared/types';
import { openActivity, openShell } from '../lib/actions';
import { api, ApiError, errorMessage } from '../lib/api';
import { PLAN_DEBOUNCE_MS, usePlanner } from '../lib/debounced-plan';
import { capitalize, plural } from '../lib/format';
import { setState, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { Field, readProgress, Section, StepList } from './SetupSheet';
import type { Progress } from './SetupSheet';
import { Banner, Endpoint } from './SyncSheet';
import { Badge, Button, CloseButton, cx, Group, Segmented, Sheet, SheetFooter, Spinner, TextField } from './ui';

type ErrorInfo = { message: string; code?: string };
type Phase = 'configure' | 'running' | 'done' | 'failed' | 'reverting' | 'reverted' | 'revert-failed';

const describeError = (err: unknown): ErrorInfo => ({ message: errorMessage(err), ...(err instanceof ApiError && err.code ? { code: err.code } : {}) });

const MODE_ICONS: Record<RuntimeEditMode, LucideIcon> = { php: Server, database: Database, localUrl: Globe };

const isActiveJob = (job: JobSnapshot | undefined) => !!job && (job.status === 'queued' || job.status === 'running');

function endpointOfSite(site: Site): RuntimeEndpoint {
  return { php: site.runtime.php, webserver: site.runtime.webserver, database: { ...site.runtime.database }, localUrl: site.localUrl };
}

/** Core's warnings the plan cards already say in their own words (admin prompt, database method). */
function isFoldedWarning(w: string): boolean {
  return (
    (w.includes('/etc/hosts') && w.includes('administrator password')) ||
    w.startsWith("DDEV's migrate-database") ||
    w.includes('is exported in full') ||
    w.startsWith('post GUIDs keep the old URL')
  );
}

export function RuntimeSheet({ siteId, mode: initialMode }: { siteId: string; mode: RuntimeEditMode }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const close = () => setState({ sheet: undefined });

  const [mode, setMode] = useState<RuntimeEditMode>(initialMode);
  const [choices, setChoices] = useState<RuntimeChoicesView>();
  const [choicesError, setChoicesError] = useState<ErrorInfo>();
  // Selections start from the site as it is.
  const [php, setPhp] = useState(site?.runtime.php ?? '');
  const [webserver, setWebserver] = useState<Webserver>(site?.runtime.webserver ?? 'nginx-fpm');
  const [dbType, setDbType] = useState<DatabaseType>(site?.runtime.database.type ?? 'mysql');
  const [dbVersion, setDbVersion] = useState(site?.runtime.database.version ?? '');
  const [hostname, setHostname] = useState(site ? hostnameOf(site.localUrl) : '');

  const [plan, setPlan] = useState<RuntimeChangePlanView>();
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<ErrorInfo>();
  const [planKey, setPlanKey] = useState(0);
  /** The plan the job ran from (steps, from → to, revert steps). */
  const [applied, setApplied] = useState<RuntimeChangePlanView>();
  const [jobId, setJobId] = useState<string>();
  const [revertJobId, setRevertJobId] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [runError, setRunError] = useState<ErrorInfo>();
  const job = useStore((s) => (jobId ? s.jobs[jobId] : undefined));
  const events = useStore((s) => (jobId ? s.jobEvents[jobId] : undefined));
  const revertJob = useStore((s) => (revertJobId ? s.jobs[revertJobId] : undefined));
  const revertEvents = useStore((s) => (revertJobId ? s.jobEvents[revertJobId] : undefined));

  useEffect(() => {
    let live = true;
    api.runtime.choices(siteId).then(
      (c) => live && setChoices(c),
      (err: unknown) => live && setChoicesError(describeError(err)),
    );
    return () => {
      live = false;
    };
  }, [siteId]);

  const current = site ? endpointOfSite(site) : undefined;
  const change: RuntimeChange =
    mode === 'php' ? { kind: 'php', php, webserver } : mode === 'database' ? { kind: 'database', type: dbType, version: dbVersion } : { kind: 'localUrl', hostname: normalizeHostname(hostname) };
  const changeKey = JSON.stringify(change);
  const hostProblem = mode === 'localUrl' ? localHostnameProblem(hostname) : undefined;
  const noop = !current || isNoopChange(change, current);

  const phase: Phase = revertJobId
    ? !revertJob || isActiveJob(revertJob)
      ? 'reverting'
      : revertJob.status === 'succeeded'
        ? 'reverted'
        : 'revert-failed'
    : jobId
      ? !job || isActiveJob(job)
        ? 'running'
        : job.status === 'succeeded'
          ? 'done'
          : 'failed'
      : 'configure';

  // Read-only plan after every change, once typing pauses (a hostname, clicking through versions);
  // only the latest request's answer counts.
  const planner = usePlanner<{ siteId: string; change: RuntimeChange }, RuntimeChangePlanView>({
    run: (r) => api.runtime.planChange(r.siteId, r.change),
    onResult: (p) => {
      setPlan(p);
      setPlanError(undefined);
      setPlanning(false);
    },
    onError: (err) => {
      setPlan(undefined);
      setPlanError(describeError(err));
      setPlanning(false);
    },
  });
  const firstPlan = useRef(true);
  useEffect(() => {
    if (phase !== 'configure') {
      planner.cancel();
      return;
    }
    if (hostProblem || noop) {
      planner.cancel();
      setPlan(undefined);
      setPlanError(undefined);
      setPlanning(false);
      return;
    }
    setPlanning(true);
    planner.request({ siteId, change: JSON.parse(changeKey) as RuntimeChange }, firstPlan.current ? 0 : PLAN_DEBOUNCE_MS);
    firstPlan.current = false;
    // `phase` only gates: going back to configure bumps planKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planner, siteId, changeKey, hostProblem, noop, planKey]);

  const start = async (p: RuntimeChangePlanView) => {
    const snap = await api.runtime.applyChange(siteId, p.id);
    setApplied(p);
    setRevertJobId(undefined);
    setJobId(snap.id);
  };

  const apply = async () => {
    if (!plan) return;
    setSubmitting(true);
    setRunError(undefined);
    try {
      await start(plan);
    } catch (err) {
      setRunError(describeError(err));
      setPlanKey((k) => k + 1); // an expired preview is rebuilt
    } finally {
      setSubmitting(false);
    }
  };

  /** Same change again from a fresh plan (e.g. after the macOS dialog was cancelled). */
  const retry = async () => {
    if (!applied) return;
    setSubmitting(true);
    setRunError(undefined);
    try {
      const fresh = await api.runtime.planChange(siteId, applied.change);
      setPlan(fresh);
      if (fresh.blockers.length) {
        backToConfigure();
        return;
      }
      await start(fresh);
    } catch (err) {
      setRunError(describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const restore = async () => {
    if (!applied) return;
    setSubmitting(true);
    setRunError(undefined);
    try {
      const snap = await api.runtime.revertChange(siteId, applied.id);
      setRevertJobId(snap.id);
    } catch (err) {
      setRunError(describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const backToConfigure = () => {
    setJobId(undefined);
    setRevertJobId(undefined);
    setPlanKey((k) => k + 1);
  };

  const pickDbType = (type: DatabaseType) => {
    setDbType(type);
    if (!site) return;
    if (type === site.runtime.database.type) setDbVersion(site.runtime.database.version);
    else {
      const versions = choices?.databases.find((d) => d.type === type)?.versions ?? [];
      setDbVersion(versions[versions.length - 1] ?? '');
    }
  };

  if (!site || !current) return null;
  const blockers = plan?.blockers ?? [];
  const canApply = !!plan && !planning && !hostProblem && !noop && blockers.length === 0 && !submitting;
  const target: RuntimeEndpoint = planFor(plan, change) ? plan!.to : targetOf(current, change);
  const title = RUNTIME_EDIT_TITLES[mode];
  const Icon = MODE_ICONS[mode];

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.runtime} width={720} label={`${title} · ${site.name}`}>
      <div className="relative shrink-0 border-b border-sep bg-accent-soft/40 px-5 pt-4 pb-4">
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
            <Icon className="size-[18px]" strokeWidth={1.9} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] leading-tight font-semibold">{title}</div>
            <div className="truncate text-[12.5px] text-fg-2">{site.name} · DDEV applies it, with a database snapshot first</div>
          </div>
          {phase === 'configure' && (
            <Segmented<RuntimeEditMode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'php', label: 'PHP' },
                { value: 'database', label: 'Database' },
                { value: 'localUrl', label: 'Local URL' },
              ]}
            />
          )}
          <CloseButton onClick={close} />
        </div>
        <Route mode={applied && phase !== 'configure' ? applied.change.kind : mode} from={applied && phase !== 'configure' ? applied.from : current} to={applied && phase !== 'configure' ? applied.to : target} phase={phase} />
      </div>

      {phase === 'configure' ? (
        <div className="scroll-thin min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4" data-runtime-plan={planning ? 'loading' : plan ? 'ready' : 'idle'} data-runtime-mode={mode}>
          {choicesError ? (
            <ErrorBox error={choicesError} />
          ) : !choices ? (
            <div className="flex min-h-[200px] items-center justify-center gap-2 text-[12.5px] text-fg-2">
              <Spinner /> Asking DDEV what it supports…
            </div>
          ) : (
            <>
              {mode === 'php' && <PhpPicker choices={choices} current={current} php={php} webserver={webserver} onPhp={setPhp} onWebserver={setWebserver} />}
              {mode === 'database' && <DatabasePicker choices={choices} current={current} type={dbType} version={dbVersion} onType={pickDbType} onVersion={setDbVersion} />}
              {mode === 'localUrl' && (
                <HostnamePicker
                  choices={choices}
                  value={hostname}
                  problem={hostProblem}
                  onChange={setHostname}
                  onSubmit={() => canApply && void apply()}
                />
              )}
              <PlanView plan={planFor(plan, change) ? plan : undefined} planning={planning} error={planError} runError={runError} noop={noop && !hostProblem} mode={mode} defaultHostname={choices.defaultHostname} />
            </>
          )}
        </div>
      ) : (
        <RunView
          site={site}
          plan={applied}
          phase={phase}
          job={phase === 'reverting' || phase === 'reverted' || phase === 'revert-failed' ? revertJob : job}
          progress={
            phase === 'reverting' || phase === 'reverted' || phase === 'revert-failed'
              ? readProgress(revertEvents, applied?.revertSteps ?? [])
              : readProgress(events, applied?.steps ?? [])
          }
          runError={runError}
        />
      )}

      <SheetFooter left={<FooterNote phase={phase} jobId={revertJobId ?? jobId} />}>
        <Footer
          phase={phase}
          job={job}
          revertJob={revertJob}
          submitting={submitting}
          canApply={canApply}
          disabledReason={hostProblem ?? blockers[0] ?? (noop ? 'Nothing to change' : undefined)}
          onClose={close}
          onApply={() => void apply()}
          onRetry={() => void retry()}
          onRestore={() => void restore()}
          onBack={backToConfigure}
          onCancelJob={() => {
            const id = revertJobId ?? jobId;
            if (id) void api.jobs.cancel(id);
          }}
          onOpenSite={() => {
            const url = phase === 'done' ? (job?.result as { url?: unknown } | undefined)?.url : site.localUrl;
            if (typeof url === 'string') void openShell({ kind: 'url', siteId, url });
            close();
          }}
        />
      </SheetFooter>
    </Sheet>
  );
}

/** The plan answers the change currently picked (not a previous selection still on screen). */
function planFor(plan: RuntimeChangePlanView | undefined, change: RuntimeChange): boolean {
  if (!plan || plan.change.kind !== change.kind) return false;
  return JSON.stringify(plan.change) === JSON.stringify(change) || (change.kind === 'php' && plan.change.kind === 'php' && plan.change.php === change.php && (plan.change.webserver ?? plan.from.webserver) === change.webserver);
}

/** What the site would look like after the picked change (before the plan answers). */
function targetOf(current: RuntimeEndpoint, change: RuntimeChange): RuntimeEndpoint {
  switch (change.kind) {
    case 'php':
      return { ...current, php: change.php, webserver: change.webserver ?? current.webserver };
    case 'database':
      return { ...current, database: { type: change.type, version: change.version } };
    case 'localUrl': {
      let port = '';
      try {
        port = new URL(current.localUrl).port;
      } catch {
        // keep no port
      }
      return { ...current, localUrl: change.hostname ? `https://${change.hostname}${port && port !== '443' ? `:${port}` : ''}` : current.localUrl };
    }
  }
}

// ---------------------------------------------------------------------------
// Header route: now → after
// ---------------------------------------------------------------------------

function Route({ mode, from, to, phase }: { mode: RuntimeEditMode; from: RuntimeEndpoint; to: RuntimeEndpoint; phase: Phase }) {
  const Icon = MODE_ICONS[mode];
  const sub = (e: RuntimeEndpoint) =>
    mode === 'php'
      ? e.webserver === 'nginx-fpm'
        ? 'nginx + PHP-FPM'
        : 'Apache + PHP-FPM'
      : mode === 'database'
        ? 'Database server'
        : isDdevSiteHostname(hostnameOf(e.localUrl))
          ? 'Resolves by itself (ddev.site)'
          : 'Needs a line in /etc/hosts';
  // While restoring, the route reads backwards: from the change that was tried to the previous setup.
  const back = phase === 'reverting' || phase === 'reverted' || phase === 'revert-failed';
  const left = back ? to : from;
  const right = back ? from : to;
  return (
    <div className="mt-4 flex items-center gap-2">
      <Endpoint icon={Icon} caption={back ? 'Tried' : phase === 'done' ? 'Before' : 'Now'} title={describeEndpoint(left, mode).replace(/ · .*$/, '')} subtitle={sub(left)} emphasis={false} tone="neutral" />
      <div className="relative flex w-[64px] shrink-0 items-center justify-center">
        <div className="h-[2px] w-full rounded-full bg-accent/60" />
        <span className="absolute flex size-7 items-center justify-center rounded-full bg-accent text-white shadow-[0_1px_3px_rgb(0_0_0/0.25)]">
          <ArrowRight className="size-4" strokeWidth={2.4} />
        </span>
      </div>
      <Endpoint
        icon={Icon}
        caption={phase === 'done' || phase === 'reverted' ? 'Now' : back ? 'Back to' : 'After'}
        title={describeEndpoint(right, mode).replace(/ · .*$/, '')}
        subtitle={sub(right)}
        emphasis
        tone="accent"
        status={phase === 'done' ? <Badge tone="green">Applied</Badge> : phase === 'reverted' ? <Badge tone="green">Restored</Badge> : undefined}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pickers
// ---------------------------------------------------------------------------

function VersionChips({
  label,
  versions,
  value,
  current,
  onChange,
  disabled,
}: {
  label: string;
  versions: string[];
  value: string;
  current?: string;
  onChange: (v: string) => void;
  disabled?: (v: string) => string | undefined;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {versions.map((v) => {
        const why = disabled?.(v);
        const active = v === value;
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={!!why}
            title={why ?? (v === current ? 'Current version' : undefined)}
            onClick={() => onChange(v)}
            data-version={v}
            className={cx(
              'tabular inline-flex h-[26px] min-w-[46px] items-center justify-center gap-1 rounded-[6px] border px-2 text-[12.5px] font-medium transition-colors disabled:opacity-35',
              active ? 'border-accent bg-accent text-white shadow-[0_0.5px_1px_rgb(0_0_0/0.2)]' : 'border-card-border bg-raised text-fg enabled:hover:bg-fill dark:border-transparent dark:bg-fill-hover',
            )}
          >
            {v}
            {v === current && <span className={cx('size-[5px] rounded-full', active ? 'bg-white' : 'bg-green-dot')} aria-label="current" />}
          </button>
        );
      })}
    </div>
  );
}

function PhpPicker({
  choices,
  current,
  php,
  webserver,
  onPhp,
  onWebserver,
}: {
  choices: RuntimeChoicesView;
  current: RuntimeEndpoint;
  php: string;
  webserver: Webserver;
  onPhp: (v: string) => void;
  onWebserver: (v: Webserver) => void;
}) {
  return (
    <Section title="PHP" right={<span className="text-[11.5px] text-fg-3">The dot marks the current version</span>}>
      <Group>
        <Field label="Version">
          <VersionChips label="PHP version" versions={choices.php} value={php} current={current.php} onChange={onPhp} />
        </Field>
        <Field label="Web server">
          <Segmented<Webserver>
            value={webserver}
            onChange={onWebserver}
            options={choices.webservers.map((w) => ({ value: w, label: w === 'nginx-fpm' ? 'nginx + PHP-FPM' : 'Apache + PHP-FPM' }))}
          />
        </Field>
      </Group>
    </Section>
  );
}

function DatabasePicker({
  choices,
  current,
  type,
  version,
  onType,
  onVersion,
}: {
  choices: RuntimeChoicesView;
  current: RuntimeEndpoint;
  type: DatabaseType;
  version: string;
  onType: (t: DatabaseType) => void;
  onVersion: (v: string) => void;
}) {
  const versions = choices.databases.find((d) => d.type === type)?.versions ?? [];
  const cur = current.database;
  return (
    <Section title="Database" right={<span className="text-[11.5px] text-fg-3">Versions this DDEV offers on this Mac</span>}>
      <Group>
        <Field label="Server">
          <Segmented<DatabaseType> value={type} onChange={onType} options={choices.databases.map((d) => ({ value: d.type, label: dbLabel(d.type) }))} />
        </Field>
        <Field label="Version">
          <VersionChips
            label={`${dbLabel(type)} version`}
            versions={versions}
            value={version}
            current={type === cur.type ? cur.version : undefined}
            onChange={onVersion}
            disabled={(v) =>
              type === cur.type && compareVersions(v, cur.version) < 0
                ? `Downgrading ${dbLabel(cur.type)} ${cur.version} is refused: a database written by a newer server may not load into an older one`
                : undefined
            }
          />
        </Field>
      </Group>
    </Section>
  );
}

function HostnamePicker({
  choices,
  value,
  problem,
  onChange,
  onSubmit,
}: {
  choices: RuntimeChoicesView;
  value: string;
  problem?: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
}) {
  const host = normalizeHostname(value);
  const testName = choices.defaultHostname.replace(/\.ddev\.site$/, '.test');
  const shown = host !== '' && !problem;
  return (
    <Section title="Local URL">
      <Group>
        <Field label="Hostname">
          <div className="flex items-center gap-2">
            <div className="w-[300px] shrink-0">
              <TextField
                mono
                aria-label="Hostname"
                aria-invalid={!!problem}
                value={value}
                maxLength={253}
                placeholder={choices.defaultHostname}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSubmit();
                }}
                className={cx(problem && 'border-red-dot focus:border-red-dot')}
                data-autofocus
              />
            </div>
            {host !== choices.defaultHostname && (
              <Button size="sm" onClick={() => onChange(choices.defaultHostname)}>
                Use {choices.defaultHostname}
              </Button>
            )}
            {host === choices.defaultHostname && testName !== choices.defaultHostname && (
              <Button size="sm" onClick={() => onChange(testName)}>
                Use {testName}
              </Button>
            )}
          </div>
          {problem ? (
            <div className="mt-1.5 text-[11.5px] text-red" data-hostname-problem>
              {capitalize(problem)}.
            </div>
          ) : shown ? (
            <div className="mt-1.5 text-[11.5px] text-fg-2">
              {isDdevSiteHostname(host) ? (
                <>
                  <span className="font-medium text-green">No password needed:</span> every *.ddev.site name already points to this Mac.
                </>
              ) : (
                <>
                  <span className="font-medium text-yellow">Needs /etc/hosts:</span> macOS asks for an administrator password once to add {host}. Navette never sees it.
                </>
              )}
            </div>
          ) : null}
          <div className="mt-1 text-[11.5px] text-fg-3">
            {choices.defaultHostname} keeps working whatever you choose. Never .local: macOS resolves it over Bonjour, slowly.
          </div>
        </Field>
      </Group>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function PlanView({
  plan,
  planning,
  error,
  runError,
  noop,
  mode,
  defaultHostname,
}: {
  plan?: RuntimeChangePlanView;
  planning: boolean;
  error?: ErrorInfo;
  runError?: ErrorInfo;
  noop: boolean;
  mode: RuntimeEditMode;
  defaultHostname?: string;
}) {
  if (error) return <ErrorBox error={error} />;
  if (noop) {
    const what = { php: 'a PHP version or web server', database: 'a database server or version', localUrl: 'a hostname' }[mode];
    return <Banner level="info" message={`Pick ${what} different from the current one to see what changes.`} />;
  }
  if (!plan) {
    return planning ? (
      <div className="flex min-h-[120px] items-center justify-center gap-2 text-[12.5px] text-fg-2">
        <Spinner /> Checking the change…
      </div>
    ) : null;
  }
  const { note: switchNote, rest } = splitDatabaseSwitchNote(plan.warnings);
  const warnings = rest.filter((w) => !isFoldedWarning(w));
  return (
    <div className={cx('space-y-4 transition-opacity', planning && 'opacity-60')} data-runtime-blocked={plan.blockers.length > 0 ? 'yes' : 'no'}>
      {(plan.blockers.length > 0 || warnings.length > 0 || switchNote || runError) && (
        <div className="space-y-2">
          {runError && <ErrorBox error={runError} />}
          {plan.blockers.map((b, i) => (
            <Banner key={`b${i}`} level="danger" message={capitalize(b)} />
          ))}
          {switchNote && <Banner level="info" message={switchNote} />}
          {warnings.map((w, i) => (
            <Banner key={`w${i}`} level="warn" message={capitalize(w)} />
          ))}
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-3">
        <WhatHappens plan={plan} defaultHostname={defaultHostname} />
        <StepList steps={plan.steps} progress={{ states: {} }} compact />
      </div>
    </div>
  );
}

function Item({ icon: Icon, tone, title, children }: { icon: LucideIcon; tone?: 'green' | 'yellow'; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <Icon className={cx('mt-px size-4 shrink-0', tone === 'green' ? 'text-green' : tone === 'yellow' ? 'text-yellow' : 'text-fg-2')} strokeWidth={2} />
      <span className="min-w-0">
        <span className="font-medium">{title}</span>
        {children && <span className="block text-fg-2">{children}</span>}
      </span>
    </div>
  );
}

function WhatHappens({ plan, defaultHostname }: { plan: RuntimeChangePlanView; defaultHostname?: string }) {
  const kind = plan.change.kind;
  const host = hostnameOf(plan.to.localUrl);
  const pairs = plan.searchReplace ? readablePairs(plan.searchReplace) : [];
  const toDb = `${dbLabel(plan.to.database.type)} ${plan.to.database.version}`;
  return (
    <div data-runtime-what>
      <Section title="What happens">
        <Group className="space-y-2.5 px-3.5 py-3 text-[12.5px] leading-snug">
          <Item icon={ShieldCheck} tone="green" title="Database snapshot first">
            Saved in .ddev/db_snapshots before anything changes. If the change fails, Restore Previous Setup uses it.
          </Item>
          {kind === 'php' && (
            <Item icon={RotateCw} title="The site restarts">
              DDEV rebuilds the web container with PHP {plan.to.php}: about a minute, longer the first time a version is added.
            </Item>
          )}
          {kind === 'database' && (
            <Item icon={Timer} title={plan.method === 'migrate-database' ? 'DDEV migrates the database' : 'Export, new volume, import'}>
              {plan.method === 'migrate-database'
                ? `DDEV's migrate-database exports it, recreates the volume for ${toDb} and imports it.`
                : `The whole database is exported, its volume recreated for ${toDb}, then imported.`}{' '}
              The site is down meanwhile: about as long as exporting and importing the database once, a few minutes for most sites.
            </Item>
          )}
          {kind === 'localUrl' && (
            <>
              <Item icon={RotateCw} title="The site restarts">
                DDEV serves the site at {host}
                {defaultHostname && defaultHostname !== host ? `; ${defaultHostname} keeps working too` : ''}.
              </Item>
              {plan.requiresAdmin ? (
                <Item icon={KeyRound} tone="yellow" title="Administrator password">
                  macOS will ask for an administrator password to add {host} to /etc/hosts. Cancel it and nothing changes.
                </Item>
              ) : !isDdevSiteHostname(host) ? (
                <Item icon={KeyRound} tone="green" title="No password needed">
                  {host} is already in /etc/hosts.
                </Item>
              ) : null}
            {pairs.length > 0 && (
                <Item icon={Replace} title={`URLs rewritten in the database (${plural(pairs.length, 'pattern')})`}>
                  <span className="mt-1 block space-y-px font-mono text-[11px]">
                    {pairs.slice(0, 2).map((p) => (
                      <span key={p.from} className="block truncate" title={`${p.from} → ${p.to}`}>
                        {p.from} <span className="text-fg-3">→</span> <span className="text-fg">{p.to}</span>
                      </span>
                    ))}
                    {pairs.length > 2 && <span className="block text-fg-3">+ {pairs.length - 2} more (escaped and encoded forms)</span>}
                  </span>
                  <span className="mt-1 block">Post GUIDs keep the old URL, as WordPress expects.</span>
                </Item>
              )}
                <Item icon={LogIn} title="Log in to WordPress again">
                Login cookies belong to the old address: WP Admin asks for your WordPress password once at the new one.
              </Item>
            </>
          )}
        </Group>
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Running / done / failed / revert
// ---------------------------------------------------------------------------

function RunView({
  site,
  plan,
  phase,
  job,
  progress,
  runError,
}: {
  site: Site;
  plan?: RuntimeChangePlanView;
  phase: Exclude<Phase, 'configure'>;
  job?: JobSnapshot;
  progress: Progress;
  runError?: ErrorInfo;
}) {
  const reverting = phase === 'reverting' || phase === 'reverted' || phase === 'revert-failed';
  const steps = (reverting ? plan?.revertSteps : plan?.steps) ?? [];
  const kind = plan?.change.kind ?? 'php';
  const error = job?.error;
  const cancelled = job?.status === 'cancelled';
  const adminCancelled = error?.code === 'RUNTIME_ADMIN_CANCELLED';
  const snapshot = restorableSnapshot(error);
  const result = job?.result as { url?: string; demo?: boolean } | undefined;
  const activeIndex = steps.findIndex((s) => progress.states[s.id] === 'active');
  const doneCount = steps.filter((s) => progress.states[s.id] === 'done').length;
  const failed = phase === 'failed' || phase === 'revert-failed';
  const ok = phase === 'done' || phase === 'reverted';
  const what = { php: 'PHP', database: 'the database', localUrl: 'the local URL' }[kind];
  const after = plan ? describeEndpoint(plan.to, kind) : '';
  const before = plan ? describeEndpoint(plan.from, kind) : '';

  const heading =
    phase === 'running'
      ? `Changing ${what}…`
      : phase === 'done'
        ? kind === 'localUrl'
          ? `${site.name} is now at ${after}`
          : `${site.name} now runs ${after}`
        : phase === 'reverting'
          ? 'Restoring the previous setup…'
          : phase === 'reverted'
            ? 'Previous setup restored'
            : phase === 'revert-failed'
              ? 'The restore didn’t finish'
              : adminCancelled
                ? 'Cancelled in the macOS dialog'
                : cancelled
                  ? 'Change stopped'
                  : 'The change didn’t finish';

  const detail =
    phase === 'running' || phase === 'reverting' ? (
      activeIndex >= 0 ? (
        `Step ${activeIndex + 1} of ${steps.length} · ${steps[activeIndex]!.title}`
      ) : (
        'Starting…'
      )
    ) : phase === 'done' ? (
      <>
        A snapshot of the database was taken first.
        {result?.demo && ' Demo backend: nothing was changed on disk or in DDEV.'}
      </>
    ) : phase === 'reverted' ? (
      <>
        Back to {before}, with the database as it was before the change.
        {result?.demo && ' Demo backend: nothing was changed on disk or in DDEV.'}
      </>
    ) : adminCancelled ? (
      `Nothing was changed: ${hostnameOf(plan?.to.localUrl ?? '')} was not added to /etc/hosts. Try again and enter an administrator password in the macOS dialog.`
    ) : snapshot ? (
      <>
        The database was saved first. Restore Previous Setup puts {before} back and restores that snapshot.
      </>
    ) : phase === 'revert-failed' ? (
      'The snapshot is still there: try the restore again, or check the site in Activity.'
    ) : (
      'Nothing was changed.'
    );

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-runtime-phase={phase} data-runtime-error={error?.code ?? ''}>
      <div className="mb-4 flex items-center gap-3.5">
        <div
          className={cx(
            'flex size-11 shrink-0 items-center justify-center rounded-[12px]',
            ok ? 'bg-green-soft text-green' : failed ? (cancelled || adminCancelled ? 'bg-fill text-fg-2' : 'bg-red-soft text-red') : 'bg-accent-soft text-accent',
          )}
        >
          {ok ? (
            <CheckCircle2 className="size-6" strokeWidth={1.9} />
          ) : failed ? (
            adminCancelled ? (
              <KeyRound className="size-6" strokeWidth={1.8} />
            ) : (
              <X className="size-6" strokeWidth={2.2} />
            )
          ) : reverting ? (
            <Undo2 className="size-6" strokeWidth={1.8} />
          ) : (
            (() => {
              const I = MODE_ICONS[kind];
              return <I className="size-6" strokeWidth={1.8} />;
            })()
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">{heading}</div>
          <div className="text-[12.5px] leading-snug text-fg-2">{detail}</div>
        </div>
        {!failed && steps.length > 0 && (
          <span className="tabular shrink-0 text-[12px] text-fg-2">
            {doneCount}/{steps.length}
          </span>
        )}
      </div>
      {runError && <ErrorBox error={runError} className="mb-4" />}
      {failed && error && !cancelled && !adminCancelled && <ErrorBox error={{ message: error.message, ...(error.code ? { code: error.code } : {}) }} className="mb-4" hideHint={!!snapshot} />}
      <StepList steps={steps} progress={progress} failed={failed} />
    </div>
  );
}

function Footer({
  phase,
  job,
  revertJob,
  submitting,
  canApply,
  disabledReason,
  onClose,
  onApply,
  onRetry,
  onRestore,
  onBack,
  onCancelJob,
  onOpenSite,
}: {
  phase: Phase;
  job?: JobSnapshot;
  revertJob?: JobSnapshot;
  submitting: boolean;
  canApply: boolean;
  disabledReason?: string;
  onClose: () => void;
  onApply: () => void;
  onRetry: () => void;
  onRestore: () => void;
  onBack: () => void;
  onCancelJob: () => void;
  onOpenSite: () => void;
}) {
  switch (phase) {
    case 'configure':
      return (
        <>
          <Button size="lg" onClick={onClose}>
            Cancel
          </Button>
          {/* Wrapper: a disabled button shows no tooltip. */}
          <span title={canApply ? undefined : disabledReason} className="inline-flex">
            <Button size="lg" variant="primary" disabled={!canApply} loading={submitting} onClick={onApply} data-runtime-apply>
              Apply Change
            </Button>
          </span>
        </>
      );
    case 'running':
    case 'reverting':
      return (
        <>
          <Button size="lg" onClick={onCancelJob}>
            Stop
          </Button>
          <Button size="lg" onClick={onClose}>
            Close
          </Button>
        </>
      );
    case 'done':
    case 'reverted':
      return (
        <>
          <Button size="lg" onClick={onClose}>
            Done
          </Button>
          <Button size="lg" variant="primary" icon={Globe} onClick={onOpenSite} data-autofocus>
            Open Site
          </Button>
        </>
      );
    case 'failed': {
      const snapshot = restorableSnapshot(job?.error);
      return (
        <>
          <Button size="lg" onClick={onBack}>
            Back
          </Button>
          {snapshot ? (
            <Button size="lg" variant="primary" icon={Undo2} loading={submitting} onClick={onRestore} data-autofocus data-runtime-restore>
              Restore Previous Setup
            </Button>
          ) : (
            <Button size="lg" variant="primary" icon={RotateCw} loading={submitting} onClick={onRetry} data-autofocus>
              {job?.error?.code === 'RUNTIME_ADMIN_CANCELLED' ? 'Try Again' : 'Retry'}
            </Button>
          )}
        </>
      );
    }
    case 'revert-failed':
      return (
        <>
          <Button size="lg" onClick={onClose}>
            Close
          </Button>
          <Button size="lg" variant="primary" icon={Undo2} loading={submitting} onClick={onRestore} data-autofocus disabled={!restorableSnapshot(revertJob?.error) && !restorableSnapshot(job?.error)}>
            Try Restore Again
          </Button>
        </>
      );
  }
}

function FooterNote({ phase, jobId }: { phase: Phase; jobId?: string }) {
  if (phase === 'configure') {
    return (
      <span className="inline-flex items-center gap-1.5">
        <ShieldCheck className="size-3.5" strokeWidth={2} />
        Nothing changes until you click Apply Change. The database is saved first.
      </span>
    );
  }
  return (
    <span>
      {phase === 'running' || phase === 'reverting' ? 'Keeps running if you close this sheet. ' : ''}
      {jobId && (
        <button className="text-accent hover:underline" onClick={() => openActivity(jobId)}>
          Show in Activity
        </button>
      )}
    </span>
  );
}

/** Error message + code, with what to do about it when the code is known. */
function ErrorBox({ error, className, hideHint }: { error: ErrorInfo; className?: string; hideHint?: boolean }) {
  const hint = hideHint ? undefined : runtimeErrorHint(error.code);
  return (
    <div className={cx('rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)} data-runtime-error-box={error.code ?? ''}>
      {hint && <div className="mb-1 font-medium">{hint}</div>}
      <div className={cx('selectable', hint && 'text-fg-2')}>{error.message}</div>
      {error.code && <div className="selectable mt-1.5 font-mono text-[11px] text-fg-2">{error.code}</div>}
    </div>
  );
}
