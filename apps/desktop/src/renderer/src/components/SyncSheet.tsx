import {
  AlertOctagon,
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpFromLine,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Cloud,
  Database,
  FileMinus,
  FilePen,
  FilePlus,
  Files,
  FolderInput,
  GitBranch,
  Info,
  Laptop,
  Lock,
  Play,
  Power,
  Replace,
  RotateCw,
  ShieldCheck,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DbTableInfo, Environment, FileChange, JobSnapshot, Site, SyncDirection, SyncPlan, SyncRequest } from '../../../shared/types';
import {
  backupDescription,
  codeDeployedView,
  alwaysExcludedPatterns,
  emptyPlanView,
  fileTotals,
  includedTables,
  isPlanOutOfDate,
  listedFiles,
  planBlockers,
  planOutOfDateNote,
  planWarnings,
  bridgeLine,
  publicUrlView,
  syncProblem,
  wpeApiLine,
} from '../../../shared/sync-view';
import type { EmptyPlanView, PublicUrlView, WarningLevel } from '../../../shared/sync-view';
import {
  KEEP_NEWEST_NOTE,
  keptCollisionsSummary,
  keptCollisionsView,
  keptSameTimeFallback,
  keptTieNote,
  listedEmptyView,
  skipOptions,
  unusableSkipHint,
  unusableSkipOptions,
} from '../../../shared/sync-safety';
import { openActivity, openSetup } from '../lib/actions';
import { OUTSIDE_CLICK_CLOSES, syncSheetClose } from '../lib/sheet-dismiss';
import { api, ApiError, errorMessage } from '../lib/api';
import { bytes, capitalize, count, hostOf, plural } from '../lib/format';
import { localReadiness, StartThenPlan, stoppablePlan } from '../lib/start-then-plan';
import type { StartThenPlanState } from '../lib/start-then-plan';
import { activeJobForSite, getState, setState, useStore, waitForJob } from '../lib/store';
import type { State } from '../lib/store';
import { certificateDetailsOf, plainFtpShown } from '../../../shared/ftp';
import { OP_ACCOUNT_REQUIRED, opAccountsOf } from '../../../shared/op-ref';
import { hostKeyDetailsOf } from '../../../shared/sftp';
import { runtimeProblemHint } from '../../../shared/runtime-problem';
import { siteUrlOf } from '../../../shared/site-url';
import { sshIdentityProblem } from '../../../shared/ssh-identity';
import { ConfirmPhrase, phraseConfirmed } from './Confirmation';
import { SshIdentityErrorBanner } from './ConnectionsTab';
import { envDotClass, hostDetail, hostTypeLabel, isProtected } from './EnvironmentCard';
import { CertificateTrust, PlainFtpLine } from './FtpParts';
import { EnvOpAccountChoice, HostKeyChanged, ProblemBox } from './SftpParts';
import { SiteIgnoreList } from './IgnoreList';
import type { SiteIgnoreListProps } from './IgnoreList';
import { hasProblemDetails, KeptCollisionList, ListedEmptyCallout, NameCollisionActions, SyncProblemDetails } from './SyncSafetyParts';
import { Button, Checkbox, CloseButton, cx, Segmented, Sheet, SheetFooter, Spinner, StatusDot, Switch } from './ui';

type Scope = 'all' | 'wp-content' | 'themes' | 'plugins' | 'uploads' | 'custom';

const SCOPES: Array<{ value: Scope; label: string; paths: string[]; hint: string }> = [
  { value: 'all', label: 'Whole site', paths: [], hint: 'WordPress core, wp-content and root files' },
  { value: 'wp-content', label: 'wp-content', paths: ['wp-content'], hint: 'Themes, plugins, uploads' },
  { value: 'themes', label: 'Themes', paths: ['wp-content/themes'], hint: 'wp-content/themes' },
  { value: 'plugins', label: 'Plugins', paths: ['wp-content/plugins'], hint: 'wp-content/plugins' },
  { value: 'uploads', label: 'Uploads', paths: ['wp-content/uploads'], hint: 'wp-content/uploads' },
  { value: 'custom', label: 'Custom paths…', paths: [], hint: 'One path per line, relative to the docroot' },
];

const syncable = (e: Environment) => !(e.host.type === 'wpengine' && !e.host.install);

/** What a preview overrides of the sheet's choices (their state may not have re-rendered yet). */
interface PreviewOptions {
  /** Delete extraneous files (Push Without Deleting: off). */
  delete?: boolean;
  /** T123: collisions keep-newest (Keep the Newest of Each). */
  keepNewest?: boolean;
}

/** A start or restart of the site in progress (a stop is not: a start would queue behind it). */
function activeStartJob(s: State, siteId: string): JobSnapshot | undefined {
  const job = activeJobForSite(s, siteId, 'runtime.');
  return job && job.kind !== 'runtime.stop' ? job : undefined;
}

/** Latest step title or log line of a job (one-line live progress under a spinner). */
function lastJobLine(s: State, jobId: string | undefined): string | undefined {
  const events = jobId ? s.jobEvents[jobId] : undefined;
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'log') return e.message;
    if (e.type === 'step-start') return e.title;
  }
  return undefined;
}

function defaultEnv(site: Site, direction: SyncDirection): Environment | undefined {
  const envs = site.environments.filter(syncable);
  // Pull usually comes from production; push defaults to the least risky target.
  const prefs = direction === 'pull' ? ['production', 'staging', 'development'] : ['staging', 'development', 'production'];
  for (const p of prefs) {
    const e = envs.find((x) => x.name === p);
    if (e) return e;
  }
  return envs[0];
}

export function SyncSheet({
  siteId,
  direction: initialDirection,
  envId: initialEnvId,
  autoPreview,
}: {
  siteId: string;
  direction: SyncDirection;
  envId?: string;
  /** Jump straight to the preview with the default scope (quick actions, screenshots). */
  autoPreview?: boolean;
}) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const hints = useStore((s) => s.hints[siteId]);
  const wpePrimaryDomains = useStore((s) => s.wpePrimaryDomains[siteId]);
  const runtimeState = useStore((s) => s.statuses[siteId]?.state);
  const setupState = useStore((s) => s.setup[siteId]);
  const startJob = useStore((s) => activeStartJob(s, siteId));
  const close = () => setState({ sheet: undefined });

  const [direction, setDirection] = useState<SyncDirection>(initialDirection);
  const [envId, setEnvId] = useState<string | undefined>(() => {
    const preset = site?.environments.find((e) => e.id === initialEnvId && syncable(e));
    return (preset ?? (site ? defaultEnv(site, initialDirection) : undefined))?.id;
  });
  const [withFiles, setWithFiles] = useState(true);
  const [scope, setScope] = useState<Scope>('wp-content');
  const [customPaths, setCustomPaths] = useState('');
  const [deleteExtra, setDeleteExtra] = useState(false);
  /** T123: a pull keeps the newest of names that are one file on this Mac (Keep the Newest of Each); off on a new direction or environment. */
  const [keepNewest, setKeepNewest] = useState(false);
  /** T123: the preview's "Skipped for this site" list is open (kept across previews). */
  const [ignoreOpen, setIgnoreOpen] = useState(false);
  const [withDb, setWithDb] = useState(true);
  const [dbMode, setDbMode] = useState<'full' | 'tables'>('full');
  const [tables, setTables] = useState<DbTableInfo[]>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** Last preview built (kept on Back so the engine's SSH session survives a re-preview). */
  const [plan, setPlan] = useState<SyncPlan>();
  const [running, setRunning] = useState(false);
  /** Execution error (preview errors live in the flow state). */
  const [error, setError] = useState<string>();
  /** The preview was refused as out of date when run (PLAN_EXPIRED, SYNC_PLAN_STALE…): why, over the new one (T109). */
  const [staleNote, setStaleNote] = useState<string>();
  const [confirmation, setConfirmation] = useState('');
  /** "Use <url>" of a www alias (T107): saving the environment, or why it was not saved. */
  const [urlSaving, setUrlSaving] = useState(false);
  const [urlError, setUrlError] = useState<string>();

  // Start-then-plan: the preview needs the local site running (see lib/start-then-plan.ts).
  const [flow, setFlow] = useState<StartThenPlanState<SyncPlan>>({ phase: 'idle' });
  const [flowCtl] = useState(
    () =>
      new StartThenPlan<SyncPlan>(
        {
          runtimeState: () => getState().statuses[siteId]?.state,
          setupState: () => getState().setup[siteId],
          start: () => api.runtime.start(siteId),
          waitForJob: (jobId, signal) => waitForJob(jobId, signal),
          activeStartJob: () => activeStartJob(getState(), siteId)?.id,
        },
        (s) => {
          setFlow(s);
          if (s.phase === 'ready') setPlan(s.plan);
        },
      ),
  );
  // Closing the sheet stops waiting, and a preview being built in main (T125); a start already queued keeps running
  // (it shows in Activity). Once closed, no preview starts any more (T127: flowCtl.close, and preview() below).
  const sheetOpen = useRef(true);
  useEffect(() => {
    sheetOpen.current = true;
    flowCtl.open();
    return () => {
      sheetOpen.current = false;
      flowCtl.close();
    };
  }, [flowCtl]);

  const ready = flow.phase === 'ready' ? flow.plan : undefined;
  const step: 'configure' | 'preview' =
    flow.phase === 'starting' || flow.phase === 'planning' || flow.phase === 'ready' || (flow.phase === 'error' && flow.stage === 'start') ? 'preview' : 'configure';
  // T124: Escape closes the first screen only; while the sheet works, X and Back say what closing does.
  const ways = syncSheetClose({ step, flow: flow.phase, running, direction });
  // Menu commands that replace sheets (Settings…, Import from Local…) leave it open while it works, as an unsaved form.
  useEffect(() => {
    if (!ways.holdsWork) return;
    setState({ sheetUnsaved: true });
    return () => setState({ sheetUnsaved: false });
  }, [ways.holdsWork]);
  const readiness = localReadiness(runtimeState, setupState);
  const cannotStart = readiness === 'cannot-start';
  const needsStart = !cannotStart && (readiness === 'needs-start' || (flow.phase === 'needs-start' && flow.cause === 'unreachable'));
  const planFlowError = flow.phase === 'error' && flow.stage === 'plan' ? flow.error : undefined;
  const planError = planFlowError?.message;
  // Navette's SSH key missing / agent down (core's preflight): say how to fix it, not the raw message.
  const identityProblem = planFlowError ? sshIdentityProblem(planFlowError) : undefined;
  const env = site?.environments.find((e) => e.id === envId);
  // SFTP: a changed host key (fingerprints + "Trust the New Key"); FTP: an untrusted or changed certificate
  // ("Trust This Certificate…"); DB bridge and secret errors in plain words.
  const hostKey = hostKeyDetailsOf(planFlowError);
  const certificate = certificateDetailsOf(planFlowError);
  // Core's safety refusals (T81) list what they found: the names this Mac would merge, the file not backed up.
  const planProblem = syncProblem(planFlowError?.code, env?.host.type, { direction, envName: env?.name, details: planFlowError?.details, message: planFlowError?.message });

  // A preview holds an SSH session on the engine side: drop it when it is replaced or the sheet
  // closes without running it.
  const executedPlan = useRef<string>(undefined);
  useEffect(() => {
    const id = plan?.id;
    if (!id) return;
    return () => {
      if (executedPlan.current !== id) void api.sync.discard(id).catch(() => undefined);
    };
  }, [plan?.id]);

  useEffect(() => {
    if (!env || dbMode !== 'tables') return;
    let live = true;
    api.sync
      .tables({ siteId, envId: env.id, direction })
      .then((t) => {
        if (!live) return;
        setTables(t);
        setPicked((prev) => (prev.size ? prev : new Set(t.filter((x) => !/actionscheduler|_logs?$/.test(x.name)).map((x) => x.name))));
      })
      .catch(() => live && setTables([]));
    return () => {
      live = false;
    };
  }, [siteId, env, direction, dbMode]);

  const paths = useMemo(() => {
    if (scope === 'custom') {
      return customPaths
        .split('\n')
        .map((l) => l.trim().replace(/^\/+/, ''))
        .filter(Boolean);
    }
    return SCOPES.find((s) => s.value === scope)!.paths;
  }, [scope, customPaths]);

  const customInvalid = scope === 'custom' && (paths.length === 0 || paths.some((p) => p.split('/').includes('..')));
  const canPreview = !!env && (withFiles || withDb) && !(withFiles && customInvalid) && !(withDb && dbMode === 'tables' && picked.size === 0);

  /**
   * `opts.delete`: overrides Delete extraneous files (Push Without Deleting builds its preview before the switch
   * re-renders); `opts.keepNewest` likewise for Keep the Newest of Each (T123: a pull only).
   */
  const request = (opts: PreviewOptions = {}): SyncRequest | undefined => {
    if (!env) return undefined;
    const r: SyncRequest = { siteId, envId: env.id, direction };
    const collisions = direction === 'pull' && (opts.keepNewest ?? keepNewest) ? { collisions: 'keep-newest' as const } : {};
    if (withFiles) r.files = { paths, delete: opts.delete ?? deleteExtra, ...collisions };
    if (withDb) r.db = dbMode === 'full' ? { mode: 'full' } : { mode: 'tables', include: [...picked] };
    return r;
  };

  /** Build the preview; with `start`, start the local site first (only ever on a click). Never once the sheet closed (T127). */
  const preview = async (start = false, opts: PreviewOptions = {}) => {
    if (!sheetOpen.current) return;
    const r = request(opts);
    if (!r || !canPreview) return;
    setError(undefined);
    setUrlError(undefined);
    setStaleNote(undefined);
    setConfirmation('');
    // T125: closing the sheet, Back or another preview while main builds this one stops it there (its job is cancelled).
    const buildPlan = stoppablePlan(
      (previewId) => api.sync.plan(r, { previewId }),
      (previewId) => api.sync.cancelPlan(previewId),
      () => `preview_${crypto.randomUUID()}`,
    );
    await (start ? flowCtl.startAndPlan(buildPlan) : flowCtl.preview(buildPlan));
  };

  const run = async () => {
    if (!ready) return;
    setRunning(true);
    setError(undefined);
    try {
      executedPlan.current = ready.id;
      const job = await api.sync.execute(ready.id, ready.requiresConfirmation ? { confirmation } : undefined);
      // Closed with X meanwhile: the run goes on in Activity, and a sheet opened since stays.
      if (sheetOpen.current) close();
      openActivity(job.id);
    } catch (err) {
      executedPlan.current = undefined;
      setRunning(false);
      // Out of date (expired, gone, or stale for core: URL, backup point, file list): nothing ran, so preview again,
      // unless the sheet closed meanwhile (T127: no preview nobody could stop or discard; closing stops one under way).
      if (err instanceof ApiError && isPlanOutOfDate(err.code) && request() && canPreview) {
        if (!sheetOpen.current) return;
        const note = planOutOfDateNote(err.code, err.message);
        await preview();
        if (sheetOpen.current) setStaleNote(note);
        return;
      }
      setError(errorMessage(err));
    }
  };

  useEffect(() => {
    if (autoPreview) void preview();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on open
  }, []);

  // The site the DB bridge found (SFTP / FTP, T107): its www alias offers "Use <url>", another site Edit Environment.
  const publicUrl = ready ? publicUrlView(ready, env) : undefined;

  /** "Use <url>": the environment's Public URL becomes the address the site answers at, its Site URL the remote home, then plan again. */
  const applyAnsweringUrl = async () => {
    if (publicUrl?.relation !== 'www-alias' || !env || urlSaving) return;
    setUrlSaving(true);
    setUrlError(undefined);
    try {
      await api.sites.update(siteId, { updateEnvironments: [{ id: env.id, patch: publicUrl.patch }] });
    } catch (err) {
      setUrlError(`${capitalize(env.name)} wasn’t updated: ${errorMessage(err)}`);
      return;
    } finally {
      setUrlSaving(false);
    }
    // Closed meanwhile: no preview nobody would discard.
    if (sheetOpen.current) await preview();
  };

  /**
   * "Push Without Deleting" (engine T116): core refuses a push that deletes into a folder that may be another site's;
   * the same push without deletes only warns there (unprotected). Delete extraneous files goes off, then preview again.
   */
  const previewWithoutDeleting = async () => {
    if (publicUrl?.relation !== 'mismatch' || !publicUrl.withoutDeleting) return;
    setDeleteExtra(false);
    await preview(false, { delete: false });
  };

  /** T123: "Keep the Newest of Each": the same pull, previewed again with collisions keep-newest. */
  const previewKeepingNewest = async () => {
    setKeepNewest(true);
    await preview(false, { keepNewest: true });
  };

  /** T123: Skip a Folder… added a folder to the site's ignore list, or the list was edited: preview again (unless closed meanwhile). */
  const previewAfterIgnoreChange = async () => {
    if (sheetOpen.current) await preview();
  };

  /** The preview's "Skipped for this site" list (T123). */
  const ignoreList: Omit<SiteIgnoreListProps, 'disabled'> = {
    siteId,
    open: ignoreOpen,
    onToggle: () => setIgnoreOpen(!ignoreOpen),
    onChanged: () => void previewAfterIgnoreChange(),
  };

  /** Edit Environment replaces this sheet: a preview holds no edits (its plan is discarded on close). */
  const editEnvironment = () => {
    if (env) setState({ sheet: { kind: 'env', siteId, envId: env.id } });
  };

  if (!site) return null;
  const prot = env ? isProtected(env) : false;
  const dangerous = direction === 'push' && prot;
  const confirmed = !ready?.requiresConfirmation || phraseConfirmed(ready.confirmationPhrase, confirmation);
  const blocked = !!ready?.blockers.length;
  // Core found nothing to do (T93): the preview says so and Push / Pull stays disabled.
  const empty = ready ? emptyPlanView(ready) : undefined;
  // T121: "FTP (not encrypted)" in red, from the plan's securityWarnings, else the environment's settings. Above the
  // typed confirmation of a push to a protected environment (where the phrase is typed), else in the preview.
  const plainFtp = !!ready && plainFtpShown(ready, env);
  const plainFtpAtPhrase = plainFtp && !!ready?.requiresConfirmation && !empty;
  const envs = site.environments;
  const starting = flow.phase === 'starting' || !!startJob;

  return (
    <Sheet onClose={() => ways.escape && close()} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.sync} width={720} label={`${capitalize(direction)} ${site.name}`}>
      {/* Header: direction + route */}
      <div className={cx('relative shrink-0 border-b border-sep px-5 pt-4 pb-4', dangerous ? 'bg-red-soft/50' : direction === 'push' ? 'bg-orange-soft/40' : 'bg-accent-soft/40')}>
        <div className="flex items-center gap-3">
          <Segmented<SyncDirection>
            size="lg"
            value={direction}
            onChange={(d) => {
              setDirection(d);
              setKeepNewest(false);
              flowCtl.reset();
              setPlan(undefined);
              setTables(undefined);
              setPicked(new Set());
              if (!initialEnvId && site) setEnvId(defaultEnv(site, d)?.id);
            }}
            options={[
              { value: 'pull', label: 'Pull', icon: ArrowDownToLine },
              { value: 'push', label: 'Push', icon: ArrowUpFromLine },
            ]}
          />
          <div className="min-w-0 flex-1 truncate text-[13px] text-fg-2">
            {direction === 'pull' ? 'Bring a remote copy into your Mac' : 'Send your local work to a server'} · <span className="text-fg">{site.name}</span>
          </div>
          <CloseButton onClick={close} hint={ways.closeHint} />
        </div>
        <Route
          site={site}
          env={env}
          direction={direction}
          dangerous={dangerous}
          urlHint={
            env
              ? siteUrlOf(env, {
                  hints: hints?.[env.id],
                  wpePrimaryDomain: env.host.type === 'wpengine' && env.host.install ? wpePrimaryDomains?.[env.host.install] : undefined,
                }).url || undefined
              : undefined
          }
          localState={starting ? 'starting' : cannotStart ? 'not-set-up' : needsStart ? (runtimeState === 'paused' ? 'paused' : 'stopped') : undefined}
        />
      </div>

      {step === 'configure' ? (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {cannotStart ? (
            <LocalNotice kind="cannot-start" siteName={site.name} direction={direction} />
          ) : needsStart ? (
            <LocalNotice
              kind={starting ? 'starting' : flow.phase === 'needs-start' && flow.cause === 'unreachable' ? 'unreachable' : 'stopped'}
              siteName={site.name}
              direction={direction}
              scope={{ files: withFiles, db: withDb }}
              {...(flow.phase === 'needs-start' && flow.detail ? { detail: flow.detail } : {})}
            />
          ) : null}

          {/* Environment picker */}
          <Label>Environment</Label>
          <div className="mb-5 flex flex-wrap gap-2">
            {envs.map((e) => {
              const ok = syncable(e);
              const active = e.id === envId;
              return (
                <button
                  key={e.id}
                  disabled={!ok}
                  onClick={() => {
                    setEnvId(e.id);
                    setKeepNewest(false);
                    setTables(undefined);
                    setPicked(new Set());
                  }}
                  title={ok ? undefined : 'Set the WP Engine install name first'}
                  className={cx(
                    'flex min-w-[150px] items-center gap-2.5 rounded-[8px] border px-3 py-2 text-left transition-colors disabled:opacity-45',
                    active ? 'border-accent bg-accent-soft shadow-[0_0_0_1px_var(--accent)]' : 'border-card-border bg-card enabled:hover:bg-fill',
                  )}
                >
                  <span className={cx('size-2 rounded-full', envDotClass(e.name))} />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1 text-[13px] font-medium">
                      {capitalize(e.name)}
                      {isProtected(e) && <Lock className="size-3 text-fg-2" strokeWidth={2.2} />}
                    </span>
                    <span className="block truncate font-mono text-[11px] text-fg-2">{hostDetail(e) ?? 'install not set'}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-3">
            {/* Files */}
            <OptionCard icon={Files} title="Files" checked={withFiles} onCheck={setWithFiles}>
              <div className="space-y-0.5">
                {SCOPES.map((s) => (
                  <label key={s.value} className={cx('flex items-center gap-2 rounded-[6px] px-1.5 py-[3px]', !withFiles && 'opacity-45')}>
                    <input
                      type="radio"
                      name="scope"
                      disabled={!withFiles}
                      checked={scope === s.value}
                      onChange={() => setScope(s.value)}
                      className="size-3.5 accent-[var(--accent)]"
                    />
                    <span className="text-[13px]">{s.label}</span>
                  </label>
                ))}
              </div>
              {scope === 'custom' && withFiles && (
                <textarea
                  value={customPaths}
                  onChange={(e) => setCustomPaths(e.target.value)}
                  placeholder={'wp-content/themes/my-theme\nwp-content/languages'}
                  spellCheck={false}
                  rows={3}
                  className="mt-2 w-full resize-none rounded-[6px] border border-input-border bg-input px-2 py-1.5 font-mono text-[11.5px] text-fg placeholder:text-fg-3 focus:border-accent"
                />
              )}
              {direction === 'pull' && keepNewest && (
                <Checkbox
                  className={cx('mt-2.5 border-t border-sep pt-2.5', !withFiles && 'opacity-45')}
                  checked
                  disabled={!withFiles}
                  onChange={setKeepNewest}
                  label={<span className="text-[12px] font-medium">Keep the newest of names that are one file on this Mac</span>}
                  description={<span className="text-[12px] leading-snug">The others are left out of the pull and listed. Nothing on the server changes.</span>}
                />
              )}
              <div className={cx('mt-3 flex items-start gap-2.5 border-t border-sep pt-3', !withFiles && 'opacity-45')}>
                <Switch checked={deleteExtra} onChange={setDeleteExtra} disabled={!withFiles} tone="red" />
                <div className="text-[12px] leading-snug">
                  <div className="font-medium text-fg">Delete extraneous files</div>
                  <div className="text-fg-2">
                    Remove files on {direction === 'pull' ? 'your Mac' : env ? capitalize(env.name) : 'the server'} that don’t exist on{' '}
                    {direction === 'pull' ? (env ? capitalize(env.name) : 'the server') : 'your Mac'}.
                  </div>
                </div>
              </div>
            </OptionCard>

            {/* Database */}
            <OptionCard icon={Database} title="Database" checked={withDb} onCheck={setWithDb}>
              <Segmented<'full' | 'tables'>
                value={dbMode}
                onChange={setDbMode}
                className="w-full"
                options={[
                  { value: 'full', label: 'Entire database', disabled: !withDb },
                  { value: 'tables', label: 'Select tables', disabled: !withDb },
                ]}
              />
              {dbMode === 'full' ? (
                <p className={cx('mt-2.5 text-[12px] leading-snug text-fg-2', !withDb && 'opacity-45')}>
                  Every table is replaced on {direction === 'pull' ? 'your Mac' : env ? capitalize(env.name) : 'the server'}. URLs are rewritten automatically
                  (serialization-safe search-replace).
                </p>
              ) : (
                <div className={cx('mt-2 max-h-[176px] overflow-y-auto rounded-[6px] border border-sep scroll-thin', !withDb && 'opacity-45')}>
                  {!tables ? (
                    <div className="flex items-center gap-2 px-2.5 py-2 text-[12px] text-fg-2">
                      <Spinner /> Loading tables…
                    </div>
                  ) : (
                    tables.map((t) => (
                      <div key={t.name} className="flex items-center gap-2 border-b border-sep px-2 py-[3px] last:border-b-0">
                        <Checkbox
                          checked={picked.has(t.name)}
                          disabled={!withDb}
                          onChange={(v) =>
                            setPicked((p) => {
                              const n = new Set(p);
                              if (v) n.add(t.name);
                              else n.delete(t.name);
                              return n;
                            })
                          }
                          label={<span className="font-mono text-[11.5px]">{t.name}</span>}
                          className="min-w-0 flex-1"
                        />
                        <span className="tabular text-[11px] text-fg-3">{bytes(t.bytes)}</span>
                      </div>
                    ))
                  )}
                </div>
              )}
              {dbMode === 'tables' && tables && (
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-fg-2">
                  <span>
                    {picked.size} of {tables.length} selected
                  </span>
                  <span className="flex gap-2">
                    <button className="text-accent hover:underline" onClick={() => setPicked(new Set(tables.map((t) => t.name)))}>
                      All
                    </button>
                    <button className="text-accent hover:underline" onClick={() => setPicked(new Set())}>
                      None
                    </button>
                  </span>
                </div>
              )}
            </OptionCard>
          </div>
          {identityProblem ? (
            <SshIdentityErrorBanner problem={identityProblem} className="mt-4" />
          ) : hostKey && planFlowError?.code === 'SFTP_HOSTKEY_MISMATCH' && env ? (
            <HostKeyChanged className="mt-4" siteId={siteId} target={{ envId: env.id }} details={hostKey} onTrusted={() => void preview()} />
          ) : certificate && (planFlowError?.code === 'FTP_TLS_UNTRUSTED' || planFlowError?.code === 'FTP_TLS_PIN_MISMATCH') ? (
            <CertificateTrust className="mt-4" siteId={siteId} code={planFlowError.code} details={certificate} onTrusted={() => void preview()} />
          ) : planFlowError?.code === OP_ACCOUNT_REQUIRED ? (
            // Several 1Password accounts signed in: "Use <account>" saves ?account= on the environment, then Preview again.
            <EnvOpAccountChoice
              className="mt-4"
              siteId={siteId}
              env={env}
              accounts={opAccountsOf(planFlowError)}
              detail={planError}
              retry="Preview again."
              data-sync-problem={OP_ACCOUNT_REQUIRED}
            />
          ) : planProblem ? (
            // The colliding names replace core's message (it lists the same names, fewer of them); so does a step timeout's title.
            <ProblemBox
              className="mt-4"
              problem={planProblem}
              detail={planProblem.collisions || planProblem.replacesMessage ? undefined : planError}
              data-sync-problem={planFlowError?.code ?? ''}
              after={
                planProblem.collisions && (
                  // T123: keep the newest of each (a pull of files only), or skip a folder for the site; either previews again.
                  <NameCollisionActions
                    siteId={siteId}
                    options={planProblem.skipOptions ?? []}
                    hint={planProblem.skipHint}
                    resolvable={direction === 'pull' && planProblem.resolvable === true && withFiles}
                    onKeepNewest={() => void previewKeepingNewest()}
                    onSkipped={() => void previewAfterIgnoreChange()}
                  />
                )
              }
            >
              {hasProblemDetails(planProblem) && <SyncProblemDetails problem={planProblem} />}
            </ProblemBox>
          ) : (
            planError && <Banner level="danger" message={planError} className="mt-4" />
          )}
        </div>
      ) : flow.phase === 'starting' ? (
        <StartProgress siteName={site.name} jobId={flow.jobId} />
      ) : flow.phase === 'error' ? (
        <StartFailed siteName={site.name} message={flow.error.message} code={flow.error.code} jobId={flow.jobId} />
      ) : (
        <PlanPreview
          plan={ready}
          planning={flow.phase === 'planning'}
          afterStart={flow.phase === 'planning' && flow.afterStart}
          siteId={siteId}
          siteName={site.name}
          plainFtp={plainFtp && !plainFtpAtPhrase}
          error={error}
          staleNote={staleNote}
          ignoreList={{ ...ignoreList, disabled: running }}
          onSkippedFolder={() => void previewAfterIgnoreChange()}
          publicUrl={{
            view: publicUrl,
            saving: urlSaving,
            error: urlError,
            disabled: running,
            onUse: () => void applyAnsweringUrl(),
            onEdit: editEnvironment,
            onWithoutDeleting: () => void previewWithoutDeleting(),
          }}
        />
      )}

      <SheetFooter
        top={step !== 'configure' && flow.phase === 'ready' && plainFtpAtPhrase ? <PlainFtpLine /> : undefined}
        left={
          step === 'configure' ? (
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="size-3.5" strokeWidth={2} /> Nothing changes until you run the reviewed plan.
            </span>
          ) : flow.phase === 'starting' ? (
            <span>The preview is built as soon as the site is running.</span>
          ) : empty ? (
            <span className="inline-flex items-center gap-1.5">
              <CheckCheck className="size-3.5" strokeWidth={2} /> Both sides already match: nothing to {direction}.
            </span>
          ) : ready?.requiresConfirmation ? (
            <ConfirmPhrase
              phrase={ready.confirmationPhrase ?? ''}
              value={confirmation}
              onChange={setConfirmation}
              onSubmit={() => {
                if (!running) void run();
              }}
            />
          ) : ready ? (
            <span>
              {plural(ready.files ? ready.files.counts.add + ready.files.counts.update + ready.files.counts.delete : 0, 'file change')}
              {ready.db ? ` · ${plural(includedTables(ready.db).length, 'table')}` : ''}
            </span>
          ) : null
        }
      >
        {step === 'configure' ? (
          <>
            <Button size="lg" onClick={close}>
              Cancel
            </Button>
            {cannotStart ? (
              <Button size="lg" variant="primary" onClick={() => openSetup(siteId)} data-autofocus>
                Set Up in Navette…
              </Button>
            ) : needsStart ? (
              <Button size="lg" variant="primary" icon={Play} disabled={!canPreview} onClick={() => void preview(true)} data-autofocus>
                Start Site and {capitalize(direction)}
              </Button>
            ) : (
              <Button size="lg" variant="primary" disabled={!canPreview} onClick={() => void preview()} data-autofocus>
                Preview {capitalize(direction)}
              </Button>
            )}
          </>
        ) : flow.phase === 'error' ? (
          <>
            <Button size="lg" onClick={() => flowCtl.reset()}>
              Back
            </Button>
            <Button size="lg" variant="primary" icon={RotateCw} onClick={() => void preview(true)} data-autofocus>
              Retry
            </Button>
          </>
        ) : (
          <>
            <Button size="lg" onClick={() => flowCtl.reset()} disabled={running || urlSaving} title={ways.backHint}>
              Back
            </Button>
            {/* Wrapper: a disabled button shows no tooltip. */}
            <span title={blocked ? 'This plan has blocking problems (see the preview)' : empty ? empty.reason : undefined} className="inline-flex">
              <Button
                size="lg"
                variant={direction === 'pull' ? 'primary' : dangerous ? 'danger' : 'push'}
                icon={direction === 'pull' ? ArrowDownToLine : ArrowUpFromLine}
                disabled={!ready || !confirmed || blocked || !!empty || urlSaving}
                loading={running}
                onClick={() => void run()}
              >
                {direction === 'pull' ? `Pull from ${capitalize(env?.name ?? '')}` : `Push to ${capitalize(env?.name ?? '')}`}
              </Button>
            </span>
          </>
        )}
      </SheetFooter>
    </Sheet>
  );
}

function Label({ children }: { children: string }) {
  return <div className="mb-2 text-[11px] font-semibold tracking-[0.02em] text-fg-2 uppercase">{children}</div>;
}

function OptionCard({
  icon: Icon,
  title,
  checked,
  onCheck,
  children,
}: {
  icon: LucideIcon;
  title: string;
  checked: boolean;
  onCheck: (v: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <div className={cx('rounded-[10px] border bg-card p-3 shadow-[var(--card-shadow)] transition-colors', checked ? 'border-card-border' : 'border-card-border')}>
      <div className="mb-2.5 flex items-center gap-2">
        <Checkbox checked={checked} onChange={onCheck} ariaLabel={title} />
        <Icon className="size-4 text-fg-2" strokeWidth={1.8} />
        <span className="text-[13px] font-semibold">{title}</span>
      </div>
      {children}
    </div>
  );
}

type LocalState = 'stopped' | 'paused' | 'starting' | 'not-set-up';

function Route({
  site,
  env,
  direction,
  dangerous,
  urlHint,
  localState,
}: {
  site: Site;
  env?: Environment;
  direction: SyncDirection;
  dangerous: boolean;
  urlHint?: string;
  /** Shown on the Local endpoint when the site is not running. */
  localState?: LocalState;
}) {
  const remote = (
    <Endpoint
      icon={Cloud}
      caption={direction === 'pull' ? 'From' : 'To'}
      title={env ? capitalize(env.name) : 'Choose an environment'}
      subtitle={env ? `${hostTypeLabel(env)} · ${urlHint ? hostOf(urlHint) : (hostDetail(env) ?? '')}` : ''}
      locked={!!env && isProtected(env)}
      emphasis={direction === 'push'}
      tone={dangerous ? 'red' : direction === 'push' ? 'orange' : 'neutral'}
    />
  );
  const local = (
    <Endpoint
      icon={Laptop}
      caption={direction === 'pull' ? 'To' : 'From'}
      title="Local"
      subtitle={hostOf(site.localUrl)}
      emphasis={direction === 'pull'}
      tone={direction === 'pull' ? 'accent' : 'neutral'}
      {...(localState ? { status: <LocalStateLabel state={localState} /> } : {})}
    />
  );
  const color = dangerous ? 'var(--red-dot)' : direction === 'push' ? 'var(--orange-dot)' : 'var(--accent)';
  return (
    <div className="mt-4 flex items-center gap-2">
      {direction === 'pull' ? remote : local}
      <div className="relative flex w-[64px] shrink-0 items-center justify-center">
        <div
          className="h-[2px] w-full rounded-full opacity-70"
          style={{ backgroundImage: `repeating-linear-gradient(90deg, ${color} 0 8px, transparent 8px 12px)`, animation: 'flow 0.9s linear infinite', backgroundSize: '24px 2px' }}
        />
        <span className="absolute flex size-7 items-center justify-center rounded-full text-white shadow-[0_1px_3px_rgb(0_0_0/0.25)]" style={{ background: color }}>
          <ArrowRight className="size-4" strokeWidth={2.4} />
        </span>
      </div>
      {direction === 'pull' ? local : remote}
    </div>
  );
}

export function Endpoint({
  icon: Icon,
  caption,
  title,
  subtitle,
  locked,
  status,
  emphasis,
  tone,
}: {
  icon: LucideIcon;
  caption: string;
  title: string;
  subtitle: string;
  locked?: boolean;
  /** Small state label after the title (e.g. the local site is stopped). */
  status?: React.ReactNode;
  emphasis: boolean;
  tone: 'red' | 'orange' | 'accent' | 'neutral';
}) {
  return (
    <div
      className={cx(
        'flex min-w-0 flex-1 items-center gap-3 rounded-[10px] border bg-card px-3 py-2.5 shadow-[var(--card-shadow)]',
        emphasis && tone === 'red' && 'border-red-dot/70 shadow-[0_0_0_1px_var(--red-dot)]',
        emphasis && tone === 'orange' && 'border-orange-dot/70',
        emphasis && tone === 'accent' && 'border-accent/60',
        !emphasis && 'border-card-border',
      )}
    >
      <div
        className={cx(
          'flex size-9 shrink-0 items-center justify-center rounded-[9px]',
          tone === 'red' ? 'bg-red-soft text-red' : tone === 'orange' ? 'bg-orange-soft text-orange' : tone === 'accent' ? 'bg-accent-soft text-accent' : 'bg-fill text-fg-2',
        )}
      >
        <Icon className="size-[18px]" strokeWidth={1.8} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[10.5px] font-semibold tracking-[0.05em] text-fg-3 uppercase">{caption}</div>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[14px] leading-[18px] font-semibold">{title}</span>
          {locked && (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold text-red" title="Protected: pushing requires a typed confirmation">
              <Lock className="size-3" strokeWidth={2.4} />
              Protected
            </span>
          )}
          {status}
        </div>
        <div className="truncate text-[12px] text-fg-2">{subtitle}</div>
      </div>
    </div>
  );
}

function LocalStateLabel({ state }: { state: LocalState }) {
  const label = { stopped: 'Stopped', paused: 'Paused', starting: 'Starting…', 'not-set-up': 'Not set up' }[state];
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-semibold text-fg-2">
      {state === 'starting' ? <Spinner className="size-3 text-orange" /> : <StatusDot state="stopped" />}
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Local site not running: start-then-plan states
// ---------------------------------------------------------------------------

/** What the preview reads on the local side, in words ("its database and files"). */
function scopeWords(scope: { files: boolean; db: boolean }): string {
  if (scope.files && scope.db) return 'its database and files';
  return scope.db ? 'its database' : 'its files';
}

/** Top of the configure step when the local site is not running (or cannot be started). */
function LocalNotice({
  kind,
  siteName,
  direction,
  scope = { files: true, db: true },
  detail,
}: {
  kind: 'stopped' | 'unreachable' | 'starting' | 'cannot-start';
  siteName: string;
  direction: SyncDirection;
  scope?: { files: boolean; db: boolean };
  detail?: string;
}) {
  const blocked = kind === 'cannot-start';
  const title = {
    stopped: `${siteName} is stopped`,
    unreachable: `${siteName} isn’t running`,
    starting: `${siteName} is starting…`,
    'cannot-start': `${siteName} isn’t set up in Navette yet`,
  }[kind];
  return (
    <div
      data-local-notice={kind}
      className="mb-5 flex items-start gap-3 rounded-[10px] border border-card-border bg-card px-3.5 py-3 shadow-[var(--card-shadow)]"
    >
      <div className={cx('flex size-8 shrink-0 items-center justify-center rounded-[8px]', blocked ? 'bg-accent-soft text-accent' : 'bg-orange-soft text-orange')}>
        {kind === 'starting' ? (
          <Spinner className="size-4 text-orange" />
        ) : blocked ? (
          <FolderInput className="size-4" strokeWidth={2} />
        ) : (
          <Power className="size-4" strokeWidth={2.2} />
        )}
      </div>
      <div className="min-w-0 flex-1 pt-px">
        <div className="text-[13px] leading-[18px] font-semibold">{title}</div>
        <div className="mt-0.5 text-[12px] leading-snug text-fg-2">
          {blocked
            ? `Navette runs its own copy of the site, made from Local’s folder (which stays untouched). Set it up first, then ${direction}.`
            : `Navette needs the local site running to read ${scopeWords(scope)}. It starts first, then the preview is built.`}
        </div>
        {detail && (
          <div className="selectable mt-1.5 truncate font-mono text-[11px] text-fg-3" title={detail}>
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}

/** Two-step indicator for "start, then preview". */
function StartSteps({ siteName, active }: { siteName: string; active: 'start' | 'plan' }) {
  const item = (state: 'done' | 'active' | 'pending', label: string) => (
    <span className={cx('inline-flex items-center gap-1.5', state === 'pending' ? 'text-fg-3' : 'text-fg-2')}>
      {state === 'done' ? (
        <span className="flex size-4 items-center justify-center rounded-full bg-green-soft text-green">
          <Check className="size-2.5" strokeWidth={3.2} />
        </span>
      ) : state === 'active' ? (
        <Spinner className="size-4 text-accent" />
      ) : (
        <span className="size-4 rounded-full border-[1.5px] border-fg-3/60" />
      )}
      {label}
    </span>
  );
  return (
    <div className="mt-6 flex items-center gap-3 text-[12px]">
      {item(active === 'start' ? 'active' : 'done', `Start ${siteName}`)}
      <span className="h-px w-8 bg-sep" />
      {item(active === 'plan' ? 'active' : 'pending', 'Build preview')}
    </div>
  );
}

function StartProgress({ siteName, jobId }: { siteName: string; jobId?: string }) {
  const line = useStore((s) => lastJobLine(s, jobId));
  return (
    <div className="flex min-h-[300px] flex-1 flex-col items-center justify-center gap-3 px-5 py-10 text-center" data-start-progress>
      <Spinner className="size-6" />
      <div className="text-[14px] font-semibold">Starting {siteName}…</div>
      <div className="max-w-[460px] truncate font-mono text-[11.5px] text-fg-2">{line ?? 'Starting the DDEV containers'}</div>
      <StartSteps siteName={siteName} active="start" />
    </div>
  );
}

function StartFailed({ siteName, message, code, jobId }: { siteName: string; message: string; code?: string; jobId?: string }) {
  // Docker down (T79): what to do rather than DDEV's words.
  const hint = runtimeProblemHint(code);
  return (
    <div className="flex min-h-[300px] flex-1 flex-col items-center justify-center px-8 py-10 text-center" data-start-failed={code ?? ''}>
      <div className="mb-3 flex size-11 items-center justify-center rounded-[12px] bg-red-soft text-red">
        <AlertOctagon className="size-6" strokeWidth={1.9} />
      </div>
      <div className="text-[14px] font-semibold">Couldn’t start {siteName}</div>
      {hint && <div className="mt-1.5 max-w-[520px] text-[12.5px] leading-snug">{hint}</div>}
      <div className="selectable mt-1.5 max-w-[520px] text-[12.5px] leading-snug break-words whitespace-pre-wrap text-fg-2">{message}</div>
      {jobId && (
        <Button variant="plain" size="sm" className="mt-2" onClick={() => openActivity(jobId)}>
          Show Log
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/** The preview's box for the site the DB bridge found (publicUrlView) and what its buttons do. */
interface PublicUrlNoticeProps {
  view: PublicUrlView | undefined;
  /** "Use <url>" is saving the environment. */
  saving: boolean;
  /** Why "Use <url>" did not save. */
  error?: string | undefined;
  /** The plan is being run: nothing to change any more. */
  disabled: boolean;
  onUse: () => void;
  onEdit: () => void;
  /** "Push Without Deleting" (the mismatch box's `withoutDeleting`): Delete extraneous files off, then preview again. */
  onWithoutDeleting: () => void;
}

function PlanPreview({
  plan,
  planning,
  afterStart,
  siteId,
  siteName,
  plainFtp,
  error,
  staleNote,
  ignoreList,
  onSkippedFolder,
  publicUrl,
}: {
  plan?: SyncPlan;
  planning: boolean;
  /** The site was just started for this preview: show the second of the two steps. */
  afterStart?: boolean;
  siteId: string;
  siteName: string;
  /** The environment is plain FTP: the red line (T121; at the typed confirmation instead when the push asks for one). */
  plainFtp: boolean;
  error?: string;
  /** This preview replaces one refused as out of date when run (T109): why, first thing. */
  staleNote?: string | undefined;
  /** T123: the site's ignore list under "Always excluded". */
  ignoreList: SiteIgnoreListProps;
  /** T123: Skip a Folder… in the keep-newest section added a folder: preview again. */
  onSkippedFolder: () => void;
  publicUrl: PublicUrlNoticeProps;
}) {
  const planLine = useStore((s) => {
    if (!planning) return undefined;
    const job = Object.values(s.jobs)
      .filter((j) => j.kind === 'sync.plan' && j.meta?.siteId === siteId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!job) return undefined;
    const events = s.jobEvents[job.id] ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.type === 'log') return e.message;
      if (e.type === 'step-start') return e.title;
    }
    return undefined;
  });

  if (planning || !plan) {
    return (
      <div className="flex min-h-[300px] flex-1 flex-col items-center justify-center gap-3 px-5 py-10 text-center">
        <Spinner className="size-6" />
        <div className="text-[14px] font-semibold">Building preview…</div>
        <div className="max-w-[460px] truncate font-mono text-[11.5px] text-fg-2">{planLine ?? 'Comparing both sides (dry run, nothing is changed)'}</div>
        {afterStart && <StartSteps siteName={siteName} active="plan" />}
      </div>
    );
  }

  const empty = emptyPlanView(plan);
  if (empty) return <EmptyPlan plan={plan} view={empty} plainFtp={plainFtp} error={error} staleNote={staleNote} publicUrl={publicUrl} ignoreList={ignoreList} />;

  const f = plan.files;
  const totals = f ? fileTotals(f) : undefined;
  const changeCount = totals ? totals.add.count + totals.update.count + totals.delete.count : 0;
  const listed = f ? listedFiles(f) : [];
  const db = plan.db;
  const tables = db ? includedTables(db) : [];
  const wpe = wpeApiLine(plan);
  const bridge = bridgeLine(plan);
  const code = codeDeployedView(plan);
  // The server listed a source folder as empty (T81): local files would be deleted, first thing in the preview.
  const listedEmpty = listedEmptyView(plan);
  // T123: a keep-newest pull's sets (files only) can still be skipped by folder (T127: never a folder core can't write).
  const keptSkipSource = f?.nameCollisions ? { groups: f.nameCollisions.groups.map((g) => g.paths), folderGroups: [], folders: f.nameCollisions.folders } : undefined;
  const keptSkipOptions = keptSkipSource ? skipOptions(keptSkipSource) : [];
  const keptSkipHint = keptSkipSource ? unusableSkipHint(unusableSkipOptions(keptSkipSource)) : undefined;
  // T127: the sets core kept by name order (same time); never presented as the newest. T129: from the groups' `tie`
  // (engine T128), core's tie lines only for a plan without it, and then a note when core stopped after 50 lines.
  const sameTime = f?.nameCollisions ? keptSameTimeFallback(f.nameCollisions.groups, plan.warnings) : new Set<string>();
  const sameTimeSets = f?.nameCollisions ? keptCollisionsView(f.nameCollisions.groups, sameTime).filter((v) => v.sameTime).length : 0;
  const tieNote = f?.nameCollisions ? keptTieNote(f.nameCollisions.groups, plan.warnings) : undefined;
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-plan-ready={plan.id}>
      {staleNote && <Banner level="info" message={staleNote} className="mb-3" data-plan-stale />}
      {listedEmpty && <ListedEmptyCallout view={listedEmpty} className="mb-2" />}
      <PlanNotices plan={plan} publicUrl={publicUrl} />

      <div className="grid grid-cols-3 gap-2.5">
        <Tile icon={FilePlus} tone="green" label="New files" value={totals ? count(totals.add.count) : '—'} sub={totals ? bytes(totals.add.bytes) : 'Files not included'} />
        <Tile
          icon={FilePen}
          tone="accent"
          label="Changed files"
          value={totals ? count(totals.update.count) : '—'}
          sub={totals ? bytes(totals.update.bytes) : 'Files not included'}
        />
        {db ? (
          <Tile icon={Database} tone="purple" label="Database" value={plural(tables.length, 'table')} sub={bytes(db.includedBytes)} />
        ) : (
          <Tile icon={FileMinus} tone="red" label="Deleted files" value={totals ? count(totals.delete.count) : '—'} sub={f?.delete ? 'Delete extraneous files' : 'Delete is off'} />
        )}
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-[8px] bg-green-soft px-3 py-2 text-[12px]">
        <ShieldCheck className="size-3.5 shrink-0 text-green" strokeWidth={2.2} />
        <span className="text-fg">{backupDescription(plan)}</span>
      </div>
      {wpe && (
        <div className={cx('mt-1.5 flex items-center gap-2 rounded-[8px] px-3 py-2 text-[12px]', wpe.state === 'on' ? 'bg-green-soft' : 'bg-fill')} data-wpe-plan={wpe.state}>
          <Cloud className={cx('size-3.5 shrink-0', wpe.state === 'on' ? 'text-green' : 'text-fg-2')} strokeWidth={2.2} />
          <span className={cx('min-w-0 flex-1', wpe.state === 'on' ? 'text-fg' : 'text-fg-2')}>{wpe.text}</span>
          {wpe.settings && (
            <button type="button" className="shrink-0 font-medium text-accent hover:underline" onClick={() => setState({ sheet: { kind: 'settings', tab: 'hosting' } })}>
              Set Up…
            </button>
          )}
        </div>
      )}

      {bridge && (
        <div className="mt-1.5 flex items-center gap-2 rounded-[8px] bg-fill px-3 py-2 text-[12px]" data-sftp-bridge>
          <Database className="size-3.5 shrink-0 text-fg-2" strokeWidth={2.2} />
          <span className="min-w-0 flex-1 text-fg-2">{bridge}</span>
        </div>
      )}
      {plainFtp && <PlainFtpLine className="mt-1.5" />}

      {code && (
        <div className="mt-1.5 rounded-[8px] bg-fill px-3 py-2 text-[12px]" data-code-deployed>
          <div className="flex items-start gap-2">
            <GitBranch className="mt-px size-3.5 shrink-0 text-fg-2" strokeWidth={2.2} />
            <div className="min-w-0 flex-1">
              <div className="text-fg">{code.title}</div>
              <div className="selectable mt-0.5 font-mono text-[11px] leading-relaxed text-fg-2">{code.paths.join('  ')}</div>
              <div className="mt-0.5 truncate text-[11.5px] text-fg-2" title={`${code.repo} · ${code.branch}`}>
                From <span className="selectable font-mono text-[11px]">{code.repo}</span> ({code.branch}): use Deploy on the environment.
              </div>
            </div>
          </div>
        </div>
      )}

      {f?.nameCollisions && f.nameCollisions.groups.length > 0 && (
        // T123: a keep-newest pull: per set, the file kept and the ones left out; Skip a Folder… is still there.
        <Section title="Same name on this Mac" right={keptCollisionsSummary(f.nameCollisions.groups.length, sameTimeSets)}>
          <div className="border-b border-sep px-3.5 py-2 text-[12px] leading-snug text-fg-2" data-keep-newest-note>
            {KEEP_NEWEST_NOTE}
          </div>
          <KeptCollisionList groups={f.nameCollisions.groups} sameTime={sameTime} />
          {tieNote && (
            <div className="border-t border-sep px-3.5 py-1.5 text-[11.5px] leading-snug text-fg-2" data-kept-tie-note>
              {tieNote}
            </div>
          )}
          {(keptSkipOptions.length > 0 || keptSkipHint) && (
            <div className="border-t border-sep px-3.5 pt-0.5 pb-2">
              <NameCollisionActions
                siteId={siteId}
                options={keptSkipOptions}
                resolvable={false}
                disabled={ignoreList.disabled}
                onSkipped={onSkippedFolder}
                hint={keptSkipHint}
              />
            </div>
          )}
        </Section>
      )}

      {f && (
        <Section
          title="Files"
          right={`${f.truncated ? `first ${count(listed.length)} of ${plural(changeCount, 'change')}` : plural(changeCount, 'change')} · ${f.paths.length ? f.paths.join(', ') : 'whole site'}`}
        >
          {listed.length === 0 ? (
            <div className="px-3.5 py-3 text-[12px] text-fg-2">Both sides already match.</div>
          ) : (
            <>
              <FileGroup action="update" files={listed} />
              <FileGroup action="add" files={listed} />
              <FileGroup action="delete" files={listed} />
            </>
          )}
          <Excludes excludes={alwaysExcludedPatterns(f)} ignoreList={ignoreList} />
        </Section>
      )}

      {db && (
        <>
          <Section title="Database" right={`${db.mode === 'full' ? 'Entire database' : 'Selected tables'} · ${bytes(db.includedBytes)}`}>
            <TableList tables={tables} />
            {db.dropLocalTables && db.dropLocalTables.length > 0 && (
              <div className="border-t border-sep px-3.5 py-2 text-[11.5px] text-fg-2">
                Local tables dropped (not on {plan.env.name}): <span className="selectable font-mono">{db.dropLocalTables.join(', ')}</span>
              </div>
            )}
          </Section>
          {db.searchReplace.length > 0 && (
            <Section title="Search-replace" right={`${db.searchReplace.length} patterns`}>
              <div className="px-3.5 py-2">
                {db.searchReplace.map((p, i) => (
                  <div key={i} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 py-[3px] font-mono text-[11.5px]">
                    <span className="selectable truncate text-fg-2" title={p.from}>
                      {p.from}
                    </span>
                    <Replace className="size-3 text-fg-3" strokeWidth={2} />
                    <span className="selectable truncate" title={p.to}>
                      {p.to}
                    </span>
                  </div>
                ))}
              </div>
            </Section>
          )}
        </>
      )}

      {error && <Banner level="danger" message={error} className="mt-4" />}
    </div>
  );
}

/**
 * Blockers, then the site the DB bridge found (www alias or another site, T107), then the plan's warnings (most
 * severe first), above a preview.
 */
function PlanNotices({ plan, publicUrl }: { plan: SyncPlan; publicUrl: PublicUrlNoticeProps }) {
  const view = publicUrl.view;
  const blockers = planBlockers(plan, view);
  const warnings = planWarnings(plan, view);
  if (blockers.length + warnings.length === 0 && !view) return null;
  return (
    <div className="mb-4 space-y-2">
      {blockers.map((b, i) => (
        <Banner key={`b${i}`} level="danger" message={`Cannot run: ${b}`} />
      ))}
      {view?.relation === 'mismatch' && <SiteMismatch view={view} disabled={publicUrl.disabled} onEdit={publicUrl.onEdit} onWithoutDeleting={publicUrl.onWithoutDeleting} />}
      {view?.relation === 'www-alias' && (
        <WwwAlias view={view} saving={publicUrl.saving} error={publicUrl.error} disabled={publicUrl.disabled} onUse={publicUrl.onUse} />
      )}
      {warnings.map((w, i) => (
        <Banner key={i} level={w.level} message={w.message} />
      ))}
    </div>
  );
}

/** The same site with and without www: a neutral row, "Use <url>" saves it on the environment and plans again. */
function WwwAlias({
  view,
  saving,
  error,
  disabled,
  onUse,
}: {
  view: Extract<PublicUrlView, { relation: 'www-alias' }>;
  saving: boolean;
  error?: string | undefined;
  disabled: boolean;
  onUse: () => void;
}) {
  return (
    <div className="rounded-[8px] bg-fill px-3 py-2 text-[12.5px] leading-snug" role="status" data-public-url="www-alias">
      <div className="flex items-start gap-2.5">
        <Info className="mt-px size-4 shrink-0 text-fg-2" strokeWidth={2} />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-fg">{view.title}</div>
          <div className="mt-0.5 text-[12px] text-fg-2">{view.detail}</div>
          {error && (
            <div className="selectable mt-1 text-[11.5px] break-words text-red" role="alert" data-public-url-error>
              {error}
            </div>
          )}
        </div>
        <Button size="sm" className="mt-px" loading={saving} disabled={disabled} onClick={onUse} data-public-url-use={view.url}>
          {view.action}
        </Button>
      </div>
    </div>
  );
}

/**
 * Another site at the root (or the public URL is wrong): both URLs side by side and Edit Environment, never a
 * one-click fix of the environment. Red when it blocks the run (database step, a push that deletes, a protected
 * environment), yellow for a files-only plan; a push refused for its deletes also offers Push Without Deleting.
 */
function SiteMismatch({
  view,
  disabled,
  onEdit,
  onWithoutDeleting,
}: {
  view: Extract<PublicUrlView, { relation: 'mismatch' }>;
  disabled: boolean;
  onEdit: () => void;
  onWithoutDeleting: () => void;
}) {
  const Icon = view.blocks ? AlertOctagon : AlertTriangle;
  return (
    <div
      className={cx('rounded-[8px] px-3 py-2.5 text-[12.5px] leading-snug', view.blocks ? 'bg-red-soft' : 'bg-yellow-soft')}
      role="alert"
      data-public-url="mismatch"
      data-blocks={view.blocks ? 'true' : 'false'}
    >
      <div className="flex items-start gap-2.5">
        <Icon className={cx('mt-px size-4 shrink-0', view.blocks ? 'text-red' : 'text-yellow')} strokeWidth={2} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-fg">{view.title}</div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <UrlCell label="Public URL (environment)" url={view.publicUrl} data-url="public" />
            <UrlCell label="The server reports" url={view.detectedUrl} data-url="detected" />
          </div>
          <div className="mt-2 flex items-end gap-3">
            <div className="min-w-0 flex-1 text-[12px] text-fg">{view.detail}</div>
            <div className="flex shrink-0 gap-2">
              {view.withoutDeleting && (
                <Button size="sm" disabled={disabled} onClick={onWithoutDeleting} data-public-url-without-deleting>
                  {view.withoutDeleting}
                </Button>
              )}
              <Button size="sm" disabled={disabled} onClick={onEdit} data-public-url-edit>
                {view.action}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function UrlCell({ label, url, ...data }: { label: string; url: string; [data: `data-${string}`]: string }) {
  return (
    <div className="min-w-0 rounded-[6px] bg-card/70 px-2.5 py-1.5 shadow-[var(--card-shadow)]" {...data}>
      <div className="text-[10.5px] font-semibold tracking-[0.04em] text-fg-3 uppercase">{label}</div>
      <div className="selectable truncate font-mono text-[11.5px] text-fg" title={url}>
        {url}
      </div>
    </div>
  );
}

/**
 * A preview core found nothing to do for (T93, `plan.planEmpty`): one sentence instead of the change list,
 * then what was compared (files and their scope, the database left out, code GitHub deploys left out).
 */
function EmptyPlan({
  plan,
  view,
  plainFtp,
  error,
  staleNote,
  publicUrl,
  ignoreList,
}: {
  plan: SyncPlan;
  view: EmptyPlanView;
  /** T127: plain FTP: the red line here too (the preview connected and sent the password unencrypted). */
  plainFtp: boolean;
  error?: string | undefined;
  staleNote?: string | undefined;
  publicUrl: PublicUrlNoticeProps;
  ignoreList: SiteIgnoreListProps;
}) {
  const code = view.leftOut;
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-plan-ready={plan.id} data-plan-empty={plan.direction}>
      {staleNote && <Banner level="info" message={staleNote} className="mb-3" data-plan-stale />}
      <PlanNotices plan={plan} publicUrl={publicUrl} />
      {plainFtp && <PlainFtpLine className="mb-3" />}

      <div className="flex flex-col items-center px-6 pt-5 pb-1 text-center" role="status">
        <div className="mb-3 flex size-11 items-center justify-center rounded-[12px] bg-green-soft text-green">
          <CheckCheck className="size-6" strokeWidth={2} />
        </div>
        <div className="max-w-[560px] text-[14px] leading-[19px] font-semibold text-balance" data-plan-empty-title>
          {view.title}
        </div>
        <div className="mt-1.5 max-w-[500px] text-[12.5px] leading-snug text-pretty text-fg-2">{view.detail}</div>
      </div>

      <Section title="Compared" right="Dry run · nothing was changed">
        {view.compared.map((c) => (
          <div key={c.label} className="flex items-start gap-2.5 border-t border-sep px-3.5 py-2 first:border-t-0" data-compared={c.label}>
            {c.label === 'Files' ? (
              <Files className="mt-px size-3.5 shrink-0 text-fg-2" strokeWidth={2} />
            ) : (
              <Database className="mt-px size-3.5 shrink-0 text-fg-2" strokeWidth={2} />
            )}
            <span className="w-[68px] shrink-0 text-[12.5px] font-medium">{c.label}</span>
            <div className="min-w-0 flex-1">
              <div className={cx('text-[12.5px]', c.label === 'Files' ? 'selectable font-mono text-[11.5px] leading-[18px]' : 'text-fg-2')}>{c.value}</div>
              {c.detail && <div className="mt-0.5 text-[11.5px] text-fg-2">{c.detail}</div>}
            </div>
          </div>
        ))}
        {code && (
          <div className="flex items-start gap-2.5 border-t border-sep px-3.5 py-2" data-code-deployed>
            <GitBranch className="mt-px size-3.5 shrink-0 text-fg-2" strokeWidth={2} />
            <span className="w-[68px] shrink-0 text-[12.5px] font-medium">Left out</span>
            <div className="min-w-0 flex-1">
              <div className="selectable font-mono text-[11.5px] leading-[18px]">{code.paths.join('  ')}</div>
              <div className="mt-0.5 text-[11.5px] leading-snug text-fg-2">
                {code.text} from <span className="selectable font-mono text-[11px]">{code.repo}</span> ({code.branch}): use Deploy on the environment.
              </div>
            </div>
          </div>
        )}
        {plan.files && <Excludes excludes={alwaysExcludedPatterns(plan.files)} ignoreList={ignoreList} />}
      </Section>

      {error && <Banner level="danger" message={error} className="mt-4" />}
    </div>
  );
}

export function Banner({ level, message, className, ...rest }: { level: WarningLevel; message: string; className?: string } & Record<`data-${string}`, unknown>) {
  const Icon = level === 'danger' ? AlertOctagon : level === 'warn' ? AlertTriangle : Info;
  return (
    <div
      {...rest}
      className={cx(
        'flex items-start gap-2.5 rounded-[8px] px-3 py-2 text-[12.5px] leading-snug',
        level === 'danger' && 'bg-red-soft text-fg',
        level === 'warn' && 'bg-yellow-soft text-fg',
        level === 'info' && 'bg-fill text-fg-2',
        className,
      )}
    >
      <Icon className={cx('mt-px size-4 shrink-0', level === 'danger' ? 'text-red' : level === 'warn' ? 'text-yellow' : 'text-fg-2')} strokeWidth={2} />
      <span>{message}</span>
    </div>
  );
}

function Tile({ icon: Icon, tone, label, value, sub }: { icon: LucideIcon; tone: 'green' | 'accent' | 'purple' | 'red'; label: string; value: string; sub: string }) {
  const toneClass = { green: 'bg-green-soft text-green', accent: 'bg-accent-soft text-accent', purple: 'bg-purple-soft text-purple', red: 'bg-red-soft text-red' }[tone];
  return (
    <div className="rounded-[10px] border border-card-border bg-card px-3 py-2.5 shadow-[var(--card-shadow)]">
      <div className="flex items-center gap-2 text-[12px] text-fg-2">
        <span className={cx('flex size-5 items-center justify-center rounded-[5px]', toneClass)}>
          <Icon className="size-3" strokeWidth={2.2} />
        </span>
        {label}
      </div>
      <div className="tabular mt-1.5 text-[20px] leading-none font-semibold">{value}</div>
      <div className="mt-1 truncate text-[11.5px] text-fg-2">{sub}</div>
    </div>
  );
}

function Section({ title, right, children }: { title: string; right?: string; children: React.ReactNode }) {
  return (
    <div className="mt-5">
      <div className="mb-1.5 flex items-baseline justify-between px-0.5">
        <span className="text-[13px] font-semibold">{title}</span>
        {right && <span className="text-[11.5px] text-fg-2">{right}</span>}
      </div>
      <div className="overflow-hidden rounded-[10px] border border-card-border bg-card shadow-[var(--card-shadow)]">{children}</div>
    </div>
  );
}

const ACTION_META = {
  update: { label: 'Changed', icon: FilePen, cls: 'text-accent' },
  add: { label: 'New', icon: FilePlus, cls: 'text-green' },
  delete: { label: 'Deleted', icon: FileMinus, cls: 'text-red' },
} as const;

function FileGroup({ action, files: all_ }: { action: 'add' | 'update' | 'delete'; files: FileChange[] }) {
  const files = useMemo(() => all_.filter((c) => c.action === action), [all_, action]);
  const [open, setOpen] = useState(action !== 'delete' || files.length <= 12);
  const [all, setAll] = useState(false);
  if (files.length === 0) return null;
  const meta = ACTION_META[action];
  const shown = all ? files : files.slice(0, 6);
  const Icon = meta.icon;
  return (
    <div className="border-b border-sep last:border-b-0">
      <button className="flex h-[32px] w-full items-center gap-2 px-3.5 text-left hover:bg-fill/60" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="size-3.5 text-fg-3" strokeWidth={2.2} /> : <ChevronRight className="size-3.5 text-fg-3" strokeWidth={2.2} />}
        <Icon className={cx('size-3.5', meta.cls)} strokeWidth={2} />
        <span className="text-[12.5px] font-medium">{meta.label}</span>
        <span className="tabular text-[12px] text-fg-2">{count(files.length)}</span>
        <span className="flex-1" />
        <span className="tabular text-[11.5px] text-fg-3">{bytes(files.reduce((n, f) => n + f.bytes, 0))}</span>
      </button>
      {open && (
        <div className="pb-1.5">
          {shown.map((f) => (
            <div key={f.path} className="flex h-[22px] items-center gap-2 pr-3.5 pl-[42px]">
              <span className={cx('selectable min-w-0 flex-1 truncate font-mono text-[11.5px]', action === 'delete' && 'text-red line-through decoration-red/40')} title={f.path}>
                {f.path}
              </span>
              <span className="tabular shrink-0 text-[11px] text-fg-3">{bytes(f.bytes)}</span>
            </div>
          ))}
          {files.length > shown.length && (
            <button className="ml-[42px] h-[22px] text-[12px] text-accent hover:underline" onClick={() => setAll(true)}>
              Show all {count(files.length)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function TableList({ tables }: { tables: DbTableInfo[] }) {
  const [all, setAll] = useState(false);
  const sorted = useMemo(() => [...tables].sort((a, b) => b.bytes - a.bytes), [tables]);
  const shown = all ? sorted : sorted.slice(0, 8);
  const max = sorted[0]?.bytes ?? 1;
  return (
    <div className="py-1.5">
      {shown.map((t) => (
        <div key={t.name} className="grid h-[22px] grid-cols-[minmax(0,1fr)_120px_64px] items-center gap-3 px-3.5">
          <span className="selectable truncate font-mono text-[11.5px]">{t.name}</span>
          <span className="h-[4px] overflow-hidden rounded-full bg-fill">
            <span className="block h-full rounded-full bg-purple/70" style={{ width: `${Math.max(3, (t.bytes / max) * 100)}%` }} />
          </span>
          <span className="tabular text-right text-[11px] text-fg-2">{bytes(t.bytes)}</span>
        </div>
      ))}
      {sorted.length > shown.length && (
        <button className="mx-3.5 h-[22px] text-[12px] text-accent hover:underline" onClick={() => setAll(true)}>
          Show all {sorted.length} tables
        </button>
      )}
    </div>
  );
}

/** "Always excluded" (Navette's and the host's rules), then the site's own ignore list, editable (T123). */
function Excludes({ excludes, ignoreList }: { excludes: string[]; ignoreList: SiteIgnoreListProps }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="border-t border-sep bg-group/40 px-3.5 py-2 text-[11.5px] text-fg-2">
        <button className="flex items-center gap-1 hover:text-fg" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown className="size-3" strokeWidth={2.2} /> : <ChevronRight className="size-3" strokeWidth={2.2} />}
          Always excluded: {excludes.slice(0, 3).join(', ')}
          {excludes.length > 3 ? ` and ${excludes.length - 3} more` : ''}
        </button>
        {open && <div className="selectable mt-1.5 pl-4 font-mono leading-relaxed">{excludes.join('  ')}</div>}
      </div>
      <SiteIgnoreList {...ignoreList} />
    </>
  );
}
