/*
 * New Site sheet: a blank WordPress, or a copy of an environment (WP Engine install or SSH host),
 * created in the sites folder and run with DDEV. The form is planned again (debounced) on every
 * change; the plan stays in main. The admin password is generated here, sent once with
 * `sites.create`, and never comes back.
 */
import { CheckCircle2, ChevronsUpDown, CloudDownload, Copy, Eye, EyeOff, Globe, Lock, Plus, RefreshCw, RotateCw, Search, ShieldCheck, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SITES_ROOT, folderNameProblem } from '../../../shared/adopt';
import {
  adminUserProblem,
  COMMON_LOCALES,
  generatePassword,
  INSTALL_RE,
  localeProblem,
  nameProblem as siteNameProblem,
  newSiteErrorHint,
  newSiteSteps,
  passwordProblem,
  slugify,
  slugProblem,
} from '../../../shared/new-site';
import type { NewSiteChoicesView, NewSiteDraft, NewSitePlanView } from '../../../shared/new-site';
import { dbLabel, webserverLabel } from '../../../shared/runtime-edit';
import { sshIdentityOf } from '../../../shared/ssh-identity';
import type { SshIdentityMode } from '../../../shared/ssh-identity';
import type { EnvironmentInput, Host, JobEvent, JobSnapshot, WpeInstallChoice } from '../../../shared/types';
import { isEmail } from '../../../shared/wpe';
import { api, ApiError, errorMessage } from '../lib/api';
import { PLAN_DEBOUNCE_MS, usePlanner } from '../lib/debounced-plan';
import { openActivity, openShell, refreshSites, selectSite } from '../lib/actions';
import { bytes, capitalize, count, hostOf, tildify } from '../lib/format';
import { isActive, setState, useStore } from '../lib/store';
import { envTone } from './EnvironmentCard';
import { readProgress, Section, StepList } from './SetupSheet';
import type { PlannedStep, StepState } from './SetupSheet';
import { Banner } from './SyncSheet';
import { Badge, Button, CloseButton, cx, Group, Segmented, Sheet, SheetFooter, Spinner, Switch, TextField } from './ui';

type Mode = 'blank' | 'environment';
type EnvName = 'production' | 'staging' | 'development';
type Phase = 'configure' | 'running' | 'done' | 'failed';
interface Failure {
  message: string;
  code?: string;
}

const ENV_NAMES: readonly EnvName[] = ['production', 'staging', 'development'];
/** Closes the sheet. */
const closeSheet = () => setState({ sheet: undefined });
const describe = (err: unknown): Failure => ({ message: errorMessage(err), ...(err instanceof ApiError && err.code ? { code: err.code } : {}) });

export function NewSiteSheet({ mode: initialMode }: { mode?: Mode }) {
  const sitesRoot = useStore((s) => s.settings?.sitesRoot) ?? DEFAULT_SITES_ROOT;
  // A creation still running (sheet closed and opened again): follow it instead of a new form.
  const running = useStore((s) => Object.values(s.jobs).find((j) => j.kind === 'site.create' && isActive(j)));

  const [mode, setMode] = useState<Mode>(initialMode ?? (running?.meta?.source === 'environment' ? 'environment' : 'blank'));
  // Site
  const [name, setName] = useState('');
  const [slugInput, setSlugInput] = useState<string>();
  const [folderInput, setFolderInput] = useState<string>();
  // Blank WordPress
  const [locale, setLocale] = useState('en_US');
  const [adminUser, setAdminUser] = useState('admin');
  const [adminEmail, setAdminEmail] = useState('you@example.com');
  const [password, setPassword] = useState(() => generatePassword());
  const [showPassword, setShowPassword] = useState(false);
  const [copied, setCopied] = useState(false);
  // From an environment
  const [envName, setEnvName] = useState<EnvName>('production');
  const [hostType, setHostType] = useState<'wpengine' | 'ssh'>('wpengine');
  const [install, setInstall] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [user, setUser] = useState('');
  const [root, setRoot] = useState('');
  const [identity, setIdentity] = useState<SshIdentityMode>();
  const [protect, setProtect] = useState(true);
  // Runtime
  const [choices, setChoices] = useState<NewSiteChoicesView>();
  const [php, setPhp] = useState<string>();
  const [webserver, setWebserver] = useState<'nginx-fpm' | 'apache-fpm'>('nginx-fpm');
  const [database, setDatabase] = useState<string>(); // "mysql:8.0"

  const [plan, setPlan] = useState<NewSitePlanView>();
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<Failure>();
  const [planKey, setPlanKey] = useState(0);
  const [jobId, setJobId] = useState<string | undefined>(running?.id);
  const [submitting, setSubmitting] = useState(false);
  const [runError, setRunError] = useState<Failure>();
  const job = useStore((s) => (jobId ? s.jobs[jobId] : undefined));
  const events = useStore((s) => (jobId ? s.jobEvents[jobId] : undefined));

  useEffect(() => {
    api.sites.newChoices().then(
      (c) => {
        setChoices(c);
        setPhp((v) => v ?? c.defaults.php);
        setWebserver(c.defaults.webserver === 'apache-fpm' ? 'apache-fpm' : 'nginx-fpm');
        setDatabase((v) => v ?? `${c.defaults.database.type}:${c.defaults.database.version}`);
      },
      () => undefined,
    );
  }, []);

  const derivedSlug = name.trim() ? slugify(name) : '';
  const slug = slugInput ?? derivedSlug;
  const folderName = folderInput ?? slug;

  const environment = useMemo((): EnvironmentInput => {
    const ssh = identity ? { ssh: { identity } } : {};
    const h: Host =
      hostType === 'wpengine'
        ? { type: 'wpengine', ...(install ? { install } : {}), ...ssh }
        : { type: 'ssh', host, user, root, ...(port ? { port: Number(port) } : {}), ...ssh };
    return { name: envName, host: h, protected: protect };
  }, [hostType, install, host, user, root, port, identity, envName, protect]);

  /** Field problems, by field (shown under the field once it has a value; any of them holds the plan). */
  const problems = useMemo(() => {
    const p: Partial<Record<string, string>> = {};
    const set = (k: string, v: string | undefined) => v && (p[k] = v);
    set('name', siteNameProblem(name));
    if (name.trim() || slugInput !== undefined) set('slug', slugProblem(slug));
    if (slug || folderInput !== undefined) set('folder', folderNameProblem(folderName));
    if (mode === 'blank') {
      set('locale', localeProblem(locale));
      set('adminUser', adminUserProblem(adminUser));
      if (!isEmail(adminEmail)) p.adminEmail = 'Enter a valid email address.';
    } else if (hostType === 'wpengine') {
      if (install && !INSTALL_RE.test(install)) p.install = '3 to 14 lowercase letters and digits, starting with a letter.';
    } else {
      if (!host) p.host = 'Enter the host.';
      else if (port && !(Number(port) >= 1 && Number(port) <= 65535)) p.host = 'Invalid port.';
      if (!user) p.user = 'Enter the SSH user.';
      if (!root.startsWith('/')) p.root = 'The WordPress root must be an absolute path.';
    }
    return p;
  }, [name, slugInput, slug, folderInput, folderName, mode, locale, adminUser, adminEmail, hostType, install, host, port, user, root]);
  const formProblem = Object.values(problems)[0];
  const pwProblem = mode === 'blank' ? passwordProblem(password) : undefined;

  const draft = useMemo((): NewSiteDraft | undefined => {
    if (formProblem || !php || !database) return undefined;
    const [dbType, dbVersion] = database.split(':') as ['mysql' | 'mariadb', string];
    return {
      name: name.trim(),
      slug,
      folderName,
      runtime: { php, webserver, database: { type: dbType, version: dbVersion } },
      source: mode === 'blank' ? { kind: 'blank', locale, admin: { user: adminUser, email: adminEmail } } : { kind: 'environment', environment },
    };
  }, [formProblem, php, database, name, slug, folderName, webserver, mode, locale, adminUser, adminEmail, environment]);
  const draftKey = draft ? JSON.stringify(draft) : '';

  // Plan on open (once the runtime choices are in) and again after every change, once typing pauses;
  // only the latest request's answer counts. The form stays as it is meanwhile (fields keep focus).
  const planner = usePlanner<NewSiteDraft, NewSitePlanView>({
    run: (d) => api.sites.planNew(d),
    onResult: (p) => {
      setPlan(p);
      setPlanError(undefined);
      setPlanning(false);
    },
    onError: (err) => {
      setPlanError(describe(err));
      setPlanning(false);
    },
  });
  const firstPlan = useRef(true);
  useEffect(() => {
    if (!draft || jobId) {
      planner.cancel();
      setPlanning(false);
      return;
    }
    setPlanning(true);
    planner.request(draft, firstPlan.current ? 0 : PLAN_DEBOUNCE_MS);
    firstPlan.current = false;
    // draftKey stands for the draft (a new object on every render of the same values).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planner, draftKey, planKey, jobId]);

  const current = plan && draft && !planning ? plan : undefined;
  const blockers = current?.blockers ?? [];
  const folderTaken = current?.suggestedFolderName ? blockers.find((b) => b.startsWith(current.root)) : undefined;
  const slugTaken = blockers.find((b) => b.includes(`slug "${slug}"`) || b.includes(`project named "${slug}"`));
  const shownBlockers = blockers.filter((b) => b !== folderTaken && b !== slugTaken);
  // After a failed re-plan the plan on screen is an older one: never create from it.
  const canCreate = !!current && !planError && blockers.length === 0 && !pwProblem && !submitting;

  const create = async (planId: string) => {
    setSubmitting(true);
    setRunError(undefined);
    try {
      const snap = await api.sites.create(planId, mode === 'blank' ? { adminPassword: password } : {});
      setJobId(snap.id);
    } catch (err) {
      setRunError(describe(err));
      setPlanKey((k) => k + 1); // a plan is single use: get a fresh one
    } finally {
      setSubmitting(false);
    }
  };

  /** Retry after a failure (core removed what it created): plan the same form again, then create. */
  const retry = async () => {
    if (!draft) return back();
    setSubmitting(true);
    try {
      const p = await api.sites.planNew(draft);
      setPlan(p);
      if (p.blockers.length) return back();
      const snap = await api.sites.create(p.id, mode === 'blank' ? { adminPassword: password } : {});
      setJobId(snap.id);
    } catch (err) {
      setRunError(describe(err));
      back();
    } finally {
      setSubmitting(false);
    }
  };

  function back() {
    setJobId(undefined);
    setPlanKey((k) => k + 1);
  }

  const phase: Phase = !jobId ? 'configure' : !job || isActive(job) ? 'running' : job.status === 'succeeded' ? 'done' : 'failed';
  const runKind: Mode = job?.meta?.source === 'environment' ? 'environment' : job?.meta?.source === 'blank' ? 'blank' : mode;
  const steps = phase === 'configure' ? (current?.steps ?? newSiteSteps(mode)) : newSiteSteps(runKind);
  const result = job?.result as { site?: { id: string; name: string; root: string }; url?: string; warnings?: string[]; demo?: boolean } | undefined;
  const siteId = result?.site?.id ?? (typeof job?.meta?.siteId === 'string' ? job.meta.siteId : undefined);

  const showInNavette = async () => {
    await refreshSites();
    if (siteId) selectSite(siteId);
    closeSheet();
  };

  return (
    <Sheet onClose={closeSheet} width={800} label="New Site">
      <div className="relative shrink-0 border-b border-sep bg-accent-soft/40 px-5 py-3.5">
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
            {mode === 'blank' ? <Plus className="size-[19px]" strokeWidth={2.1} /> : <CloudDownload className="size-[18px]" strokeWidth={1.9} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] leading-tight font-semibold">New Site</div>
            <div className="truncate text-[12.5px] text-fg-2">
              {mode === 'blank' ? 'A fresh WordPress, run with DDEV' : 'A local copy of a WP Engine install or an SSH host'}
            </div>
          </div>
          {phase === 'configure' && (
            <Segmented<Mode>
              size="lg"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'blank', label: 'Blank WordPress' },
                { value: 'environment', label: 'From an Environment' },
              ]}
            />
          )}
          <CloseButton onClick={closeSheet} />
        </div>
      </div>

      {phase === 'configure' ? (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-new-site-plan={current ? (blockers.length ? 'blocked' : 'ready') : draft ? 'loading' : 'incomplete'}>
          {(runError || planError || shownBlockers.length > 0 || (current?.warnings.length ?? 0) > 0) && (
            <div className="mb-4 space-y-2">
              {runError && <ErrorBox failure={runError} />}
              {planError && !runError && <ErrorBox failure={planError} />}
              {shownBlockers.map((b, i) => (
                <Banner key={`b${i}`} level="danger" message={capitalize(b)} />
              ))}
              {current?.warnings.map((w, i) => (
                <Banner key={`w${i}`} level="warn" message={capitalize(w)} />
              ))}
            </div>
          )}
          <div className="grid grid-cols-[minmax(0,1fr)_268px] items-start gap-4">
            <div className="space-y-4">
              <Section
                title="Site"
                right={
                  <button className="text-[11.5px] text-accent hover:underline" onClick={() => setState({ sheet: { kind: 'settings', tab: 'general' } })}>
                    Change Sites Folder…
                  </button>
                }
              >
                <Group>
                  <FieldRow label="Name" problem={name ? problems.name : undefined}>
                    <TextField
                      aria-label="Name"
                      value={name}
                      maxLength={200}
                      placeholder="Bluebird Pottery"
                      onChange={(e) => setName(e.target.value)}
                      data-autofocus
                    />
                  </FieldRow>
                  <FieldRow
                    label="Slug"
                    problem={problems.slug ?? (slugTaken ? capitalize(slugTaken) : undefined)}
                    note={!problems.slug && !slugTaken && slug ? `${slug}.ddev.site · DDEV project name` : undefined}
                  >
                    <TextField
                      mono
                      aria-label="Slug"
                      aria-invalid={!!problems.slug || !!slugTaken}
                      value={slug}
                      maxLength={63}
                      placeholder="bluebird-pottery"
                      onChange={(e) => setSlugInput(e.target.value.toLowerCase())}
                      className={cx((problems.slug || slugTaken) && 'border-red-dot focus:border-red-dot')}
                    />
                  </FieldRow>
                  <FieldRow label="Folder" problem={problems.folder}>
                    <div className="flex items-center gap-2">
                      <div className="w-[180px] shrink-0">
                        <TextField
                          mono
                          aria-label="Folder name"
                          aria-invalid={!!problems.folder || !!folderTaken}
                          value={folderName}
                          maxLength={64}
                          placeholder="bluebird-pottery"
                          onChange={(e) => setFolderInput(e.target.value.toLowerCase())}
                          className={cx((problems.folder || folderTaken) && 'border-red-dot focus:border-red-dot')}
                        />
                      </div>
                      <span className="truncate text-[12px] text-fg-2" title={tildify(sitesRoot)}>
                        in {tildify(sitesRoot)}
                      </span>
                    </div>
                    {folderTaken && !problems.folder && (
                      <div className="mt-1.5 flex items-center gap-2 text-[11.5px]" data-new-site-folder-taken>
                        <span className="text-red" title="Navette never overwrites a folder.">
                          This folder already exists.
                        </span>
                        <Button size="sm" onClick={() => setFolderInput(current!.suggestedFolderName)}>
                          Use {current!.suggestedFolderName}
                        </Button>
                      </div>
                    )}
                  </FieldRow>
                </Group>
              </Section>

              {mode === 'blank' ? (
                <Section title="WordPress">
                  <Group>
                    <FieldRow label="Language" problem={problems.locale}>
                      <div className="w-[180px]">
                        <TextField mono aria-label="Language" list="navette-locales" value={locale} maxLength={32} onChange={(e) => setLocale(e.target.value.trim())} />
                      </div>
                      <datalist id="navette-locales">
                        {COMMON_LOCALES.map((l) => (
                          <option key={l.code} value={l.code}>
                            {l.label}
                          </option>
                        ))}
                      </datalist>
                    </FieldRow>
                    <FieldRow label="Admin user" problem={problems.adminUser}>
                      <TextField aria-label="Admin user" value={adminUser} maxLength={60} onChange={(e) => setAdminUser(e.target.value)} />
                    </FieldRow>
                    <FieldRow label="Admin email" problem={adminEmail ? problems.adminEmail : undefined}>
                      <TextField aria-label="Admin email" type="email" value={adminEmail} maxLength={254} onChange={(e) => setAdminEmail(e.target.value.trim())} />
                    </FieldRow>
                    <FieldRow label="Password" problem={pwProblem} note={pwProblem ? undefined : 'Sent once to WordPress; Navette does not keep it.'}>
                      <div className="flex items-center gap-1.5">
                        <div className="relative min-w-0 flex-1">
                          <TextField
                            mono
                            aria-label="Admin password"
                            type={showPassword ? 'text' : 'password'}
                            autoComplete="new-password"
                            value={password}
                            maxLength={1000}
                            onChange={(e) => setPassword(e.target.value)}
                            className="pr-7"
                            data-admin-password
                          />
                          <button
                            type="button"
                            className="absolute top-1/2 right-1.5 -translate-y-1/2 text-fg-3 hover:text-fg"
                            aria-label={showPassword ? 'Hide password' : 'Show password'}
                            title={showPassword ? 'Hide password' : 'Show password'}
                            onClick={() => setShowPassword((v) => !v)}
                          >
                            {showPassword ? <EyeOff className="size-3.5" strokeWidth={2} /> : <Eye className="size-3.5" strokeWidth={2} />}
                          </button>
                        </div>
                        <Button size="sm" icon={RefreshCw} title="Generate a strong password" onClick={() => setPassword(generatePassword())}>
                          Generate
                        </Button>
                        <Button
                          size="sm"
                          icon={copied ? CheckCircle2 : Copy}
                          title="Copy the password"
                          aria-label="Copy password"
                          onClick={() => {
                            void navigator.clipboard.writeText(password).then(() => {
                              setCopied(true);
                              setTimeout(() => setCopied(false), 1400);
                            });
                          }}
                        />
                      </div>
                    </FieldRow>
                  </Group>
                </Section>
              ) : (
                <EnvironmentSection
                  envName={envName}
                  onEnvName={(n) => {
                    setEnvName(n);
                    setProtect(n === 'production');
                  }}
                  hostType={hostType}
                  onHostType={setHostType}
                  install={install}
                  onInstall={setInstall}
                  host={host}
                  onHost={setHost}
                  port={port}
                  onPort={setPort}
                  user={user}
                  onUser={setUser}
                  root={root}
                  onRoot={setRoot}
                  identity={identity}
                  onIdentity={setIdentity}
                  protect={protect}
                  onProtect={setProtect}
                  problems={problems}
                />
              )}

              <Section title="Runtime">
                <Group>
                  <FieldRow label="PHP">
                    <PopupSelect aria-label="PHP version" value={php ?? ''} onChange={setPhp} disabled={!choices}>
                      {(choices?.php ?? []).map((v) => (
                        <option key={v} value={v}>
                          PHP {v}
                          {v === choices?.defaults.php ? ' (default)' : ''}
                        </option>
                      ))}
                    </PopupSelect>
                  </FieldRow>
                  <FieldRow label="Web server">
                    <Segmented
                      value={webserver}
                      onChange={setWebserver}
                      options={(choices?.webservers ?? ['nginx-fpm', 'apache-fpm']).map((w) => ({ value: w, label: webserverLabel(w) }))}
                    />
                  </FieldRow>
                  <FieldRow label="Database">
                    <PopupSelect aria-label="Database" value={database ?? ''} onChange={setDatabase} disabled={!choices}>
                      {(choices?.databases ?? []).map((d) => (
                        <optgroup key={d.type} label={dbLabel(d.type)}>
                          {d.versions.map((v) => (
                            <option key={v} value={`${d.type}:${v}`}>
                              {dbLabel(d.type)} {v}
                              {d.type === choices?.defaults.database.type && v === choices.defaults.database.version ? ' (default)' : ''}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </PopupSelect>
                  </FieldRow>
                </Group>
              </Section>
            </div>

            <div className="space-y-4">
              <Summary plan={current} planning={planning || (!!draft && !current && !planError)} incomplete={!draft} sitesRoot={sitesRoot} folderName={folderName} mode={mode} />
              <StepList steps={steps} progress={{ states: {} }} compact wrap />
            </div>
          </div>
        </div>
      ) : (
        <RunView job={job} events={events} steps={steps} phase={phase} kind={runKind} name={result?.site?.name ?? current?.name ?? name} planWarnings={current?.warnings ?? []} />
      )}

      <SheetFooter left={<FooterNote phase={phase} jobId={jobId} demo={!!(current?.demo || result?.demo)} />}>
        {phase === 'configure' ? (
          <>
            <Button size="lg" onClick={closeSheet}>
              Cancel
            </Button>
            {/* Wrapper: a disabled button shows no tooltip. */}
            <span title={blockers[0] ?? formProblem ?? pwProblem} className="inline-flex">
              <Button size="lg" variant="primary" disabled={!canCreate} loading={submitting} onClick={() => current && void create(current.id)} data-new-site-create>
                Create Site
              </Button>
            </span>
          </>
        ) : phase === 'running' ? (
          <>
            <Button size="lg" onClick={() => jobId && void api.jobs.cancel(jobId)}>
              Stop
            </Button>
            <Button size="lg" onClick={closeSheet}>
              Close
            </Button>
          </>
        ) : phase === 'done' ? (
          <>
            <Button size="lg" onClick={() => void showInNavette()}>
              Show in Navette
            </Button>
            <Button
              size="lg"
              variant="primary"
              icon={Globe}
              data-autofocus
              onClick={() => {
                if (siteId && result?.url) void openShell({ kind: 'url', siteId, url: result.url });
                void showInNavette();
              }}
            >
              Open Site
            </Button>
          </>
        ) : (
          <>
            <Button size="lg" onClick={back}>
              Back
            </Button>
            <Button size="lg" variant="primary" icon={RotateCw} loading={submitting} onClick={() => void retry()} data-autofocus>
              Retry
            </Button>
          </>
        )}
      </SheetFooter>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// Form pieces
// ---------------------------------------------------------------------------

function FieldRow({ label, problem, note, children }: { label: string; problem?: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-[38px] items-start gap-3 border-b border-sep px-3.5 py-[7px] last:border-b-0">
      <div className="w-[92px] shrink-0 pt-[4px] text-[13px] text-fg-2">{label}</div>
      <div className="min-w-0 flex-1">
        {children}
        {problem ? <div className="mt-1 text-[11.5px] text-red">{problem}</div> : note ? <div className="mt-1 text-[11.5px] text-fg-3">{note}</div> : null}
      </div>
    </div>
  );
}

/** Native popup (a real macOS menu), drawn like an NSPopUpButton. */
function PopupSelect({
  value,
  onChange,
  disabled,
  children,
  ...rest
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  children: React.ReactNode;
  'aria-label': string;
}) {
  return (
    <div className="relative inline-flex min-w-[170px]">
      <select
        {...rest}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-[24px] w-full appearance-none rounded-[6px] border border-input-border bg-raised pr-7 pl-2.5 text-[13px] text-fg shadow-[0_0.5px_1px_rgb(0_0_0/0.12)] focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] disabled:opacity-50 dark:bg-fill-strong"
      >
        {children}
      </select>
      <span className="pointer-events-none absolute top-[3px] right-[3px] flex h-[18px] w-[16px] items-center justify-center rounded-[4px] bg-accent text-white">
        <ChevronsUpDown className="size-3" strokeWidth={2.4} />
      </span>
    </div>
  );
}

function EnvironmentSection(p: {
  envName: EnvName;
  onEnvName: (v: EnvName) => void;
  hostType: 'wpengine' | 'ssh';
  onHostType: (v: 'wpengine' | 'ssh') => void;
  install: string;
  onInstall: (v: string) => void;
  host: string;
  onHost: (v: string) => void;
  port: string;
  onPort: (v: string) => void;
  user: string;
  onUser: (v: string) => void;
  root: string;
  onRoot: (v: string) => void;
  identity: SshIdentityMode | undefined;
  onIdentity: (v: SshIdentityMode | undefined) => void;
  protect: boolean;
  onProtect: (v: boolean) => void;
  problems: Partial<Record<string, string>>;
}) {
  const [wpeConfigured, setWpeConfigured] = useState(false);
  const [picker, setPicker] = useState(false);
  const idInfo = sshIdentityOf(p.hostType, p.identity ? { identity: p.identity } : undefined);
  useEffect(() => {
    api.wpengine.status().then(
      (s) => setWpeConfigured(s.configured),
      () => undefined,
    );
  }, []);
  return (
    <Section title="Environment">
      <Group>
        <FieldRow label="Copy from">
          <Segmented<EnvName> value={p.envName} onChange={p.onEnvName} options={ENV_NAMES.map((n) => ({ value: n, label: capitalize(n) }))} />
        </FieldRow>
        <FieldRow label="Host">
          <Segmented
            value={p.hostType}
            onChange={(v) => {
              p.onHostType(v);
              p.onIdentity(undefined);
            }}
            options={[
              { value: 'wpengine', label: 'WP Engine' },
              { value: 'ssh', label: 'SSH + WP-CLI' },
            ]}
          />
        </FieldRow>
        {p.hostType === 'wpengine' ? (
          <FieldRow
            label="Install"
            problem={p.problems.install}
            note={p.install ? undefined : 'From the WP Engine User Portal; the summary shows the SSH endpoint.'}
          >
            <div className="flex items-center gap-1.5">
              <TextField mono aria-label="Install name" value={p.install} maxLength={14} placeholder="mysite" onChange={(e) => p.onInstall(e.target.value.trim().toLowerCase())} />
              {wpeConfigured && (
                <Button size="sm" icon={Search} onClick={() => setPicker((v) => !v)} aria-expanded={picker} data-find-on-wpe>
                  Find on WP Engine…
                </Button>
              )}
            </div>
            {picker && (
              <InstallList
                selected={p.install}
                onChoose={(i) => {
                  p.onInstall(i.name);
                  if (ENV_NAMES.includes(i.environment as EnvName)) p.onEnvName(i.environment as EnvName);
                  setPicker(false);
                }}
              />
            )}
          </FieldRow>
        ) : (
          <>
            <FieldRow label="Host" problem={p.host ? p.problems.host : undefined}>
              <div className="flex gap-1.5">
                <TextField mono aria-label="SSH host" value={p.host} placeholder="ssh.example.com" onChange={(e) => p.onHost(e.target.value.trim())} />
                <TextField mono aria-label="SSH port" value={p.port} placeholder="22" onChange={(e) => p.onPort(e.target.value.replace(/\D/g, ''))} className="w-[60px] shrink-0" />
              </div>
            </FieldRow>
            <FieldRow label="User" problem={p.user || p.host ? p.problems.user : undefined}>
              <TextField mono aria-label="SSH user" value={p.user} placeholder="deploy" onChange={(e) => p.onUser(e.target.value.trim())} />
            </FieldRow>
            <FieldRow label="WordPress root" problem={p.root ? p.problems.root : undefined}>
              <TextField mono aria-label="WordPress root" value={p.root} placeholder="/var/www/html" onChange={(e) => p.onRoot(e.target.value.trim())} />
            </FieldRow>
          </>
        )}
        <FieldRow
          label="SSH key"
          note={idInfo.mode === 'navette' ? 'Navette’s own key from 1Password (Settings › Connections).' : 'Your ~/.ssh/config, keys and agent, like ssh in Terminal.'}
        >
          <label className="flex w-fit items-center gap-2.5 pt-[2px]">
            <Switch checked={idInfo.mode === 'system'} onChange={(on) => p.onIdentity(on === (idInfo.defaultMode === 'system') ? undefined : on ? 'system' : 'navette')} />
            <span className="text-[12.5px]">Use my ~/.ssh/config</span>
          </label>
        </FieldRow>
        <FieldRow label="Protection">
          <label className="flex w-fit items-center gap-2.5 pt-[2px]">
            <Switch checked={p.protect} onChange={p.onProtect} />
            <span className="inline-flex items-center gap-1 text-[12.5px]">
              <Lock className="size-3 text-fg-2" strokeWidth={2.2} /> Typed confirmation before every push
            </span>
          </label>
        </FieldRow>
      </Group>
    </Section>
  );
}

/** Every install the WP Engine API user sees (WP Engine job `wpe.installs`). */
function InstallList({ selected, onChoose }: { selected: string; onChoose: (i: WpeInstallChoice) => void }) {
  const [installs, setInstalls] = useState<WpeInstallChoice[]>();
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState('');
  useEffect(() => {
    api.wpengine.listInstalls().then(setInstalls, (err: unknown) => setError(errorMessage(err)));
  }, []);
  const q = filter.trim().toLowerCase();
  const shown = (installs ?? []).filter((i) => !q || i.name.includes(q) || (i.siteName ?? '').toLowerCase().includes(q) || (i.primaryDomain ?? '').includes(q));
  return (
    <div className="mt-2 overflow-hidden rounded-[8px] border border-card-border bg-card" data-wpe-install-list={installs ? 'ready' : error ? 'error' : 'loading'}>
      {error ? (
        <div className="px-3 py-2.5 text-[12px] text-red">{error}</div>
      ) : !installs ? (
        <div className="flex items-center gap-2 px-3 py-2.5 text-[12px] text-fg-2">
          <Spinner className="size-3" /> Asking WP Engine…
        </div>
      ) : (
        <>
          <div className="border-b border-sep p-1.5">
            <TextField aria-label="Filter installs" placeholder={`Filter ${count(installs.length)} installs`} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </div>
          <div className="scroll-thin max-h-[188px] overflow-y-auto">
            {shown.length === 0 && <div className="px-3 py-2.5 text-[12px] text-fg-2">No install matches.</div>}
            {shown.map((i) => (
              <button
                key={i.name}
                type="button"
                onClick={() => onChoose(i)}
                className={cx('flex w-full items-center gap-2.5 border-b border-sep px-3 py-[7px] text-left last:border-b-0', i.name === selected ? 'bg-accent-soft' : 'hover:bg-fill')}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-[12px] font-semibold">{i.name}</span>
                    {i.environment && (
                      <Badge tone={envTone(i.environment)} className="tracking-[0.04em] uppercase">
                        {i.environment}
                      </Badge>
                    )}
                  </span>
                  <span className="block truncate text-[11.5px] text-fg-2">
                    {i.siteName ? `${i.siteName} · ` : ''}
                    {i.primaryDomain ?? 'No domain'}
                    {i.usedBy && <span className="text-fg-3"> · linked to {i.usedBy}</span>}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Summary({
  plan,
  planning,
  incomplete,
  sitesRoot,
  folderName,
  mode,
}: {
  plan?: NewSitePlanView;
  planning: boolean;
  incomplete: boolean;
  sitesRoot: string;
  folderName: string;
  mode: Mode;
}) {
  const rt = plan?.runtime;
  const rows: Array<[string, React.ReactNode]> = plan
    ? [
        ['URL', <span className="selectable font-mono text-[11.5px]">{hostOf(plan.url)}</span>],
        ['Folder', <FolderValue root={plan.root} />],
        ['Runtime', `PHP ${rt!.php} · ${webserverLabel(rt!.webserver ?? 'nginx-fpm')} · ${dbLabel(rt!.database.type)} ${rt!.database.version}`],
        [
          'Source',
          plan.source.kind === 'blank' ? (
            `WordPress ${plan.source.wpVersion} · ${plan.source.locale}`
          ) : (
            <>
              {capitalize(plan.source.envName)}
              <span className="block truncate font-mono text-[11px] text-fg-2" title={plan.source.label}>
                {plan.source.label}
              </span>
            </>
          ),
        ],
      ]
    : [['Folder', <FolderValue root={`${sitesRoot.replace(/\/+$/, '')}/${folderName || '…'}`} />]];
  return (
    <Section
      title="Summary"
      right={
        planning ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-fg-2">
            <Spinner className="size-3" /> Checking…
          </span>
        ) : null
      }
    >
      <Group className="px-3.5 py-2.5">
        <dl className="space-y-1.5 text-[12.5px] leading-snug">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt className="text-[11px] text-fg-3">{k}</dt>
              <dd className="break-words">{v}</dd>
            </div>
          ))}
        </dl>
        {!plan && (
          <div className="mt-2 text-[12px] text-fg-2">
            {incomplete ? (mode === 'blank' ? 'Name the site to see what Navette will create.' : 'Name the site and its environment to see the plan.') : 'Checking…'}
          </div>
        )}
      </Group>
    </Section>
  );
}

/** `harbor-bakery` over `in ~/LocalSites/_wordpress` (a full path wraps badly in the narrow column). */
function FolderValue({ root }: { root: string }) {
  const cut = root.lastIndexOf('/');
  return (
    <span className="selectable block min-w-0" title={tildify(root)}>
      <span className="block truncate font-mono text-[11.5px]">{root.slice(cut + 1)}</span>
      <span className="block truncate text-[11.5px] text-fg-2">in {tildify(root.slice(0, cut))}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Running / done / failed
// ---------------------------------------------------------------------------

interface SubProgress {
  title?: string;
  bar?: { current: number; total: number; label: string };
}

/** What the active step is doing (nested step, transfer / table progress): the pull's sub-progress. */
function readSubProgress(events: JobEvent[] | undefined, steps: readonly PlannedStep[]): SubProgress {
  const out: SubProgress = {};
  if (!events) return out;
  const top = new Set<string>();
  for (const e of events) {
    if (e.type === 'step-start' && !e.parentStepId && steps.some((s) => s.title === e.title)) {
      top.add(e.stepId);
      delete out.title;
      delete out.bar;
    } else if (e.type === 'step-start' && e.parentStepId) {
      out.title = e.title;
      delete out.bar;
    } else if (e.type === 'progress' && e.total && (e.unit === 'bytes' || e.unit === 'tables')) {
      out.bar = {
        current: e.current,
        total: e.total,
        label: e.unit === 'bytes' ? `${bytes(e.current)} of ${bytes(e.total)}` : `${count(e.current)} of ${count(e.total)} tables`,
      };
    }
  }
  return out;
}

function RunView({
  job,
  events,
  steps,
  phase,
  kind,
  name,
  planWarnings,
}: {
  job?: JobSnapshot;
  events?: JobEvent[];
  steps: readonly PlannedStep[];
  phase: Exclude<Phase, 'configure'>;
  kind: Mode;
  name: string;
  planWarnings: string[];
}) {
  const progress = readProgress(events, steps);
  const sub = readSubProgress(events, steps);
  const result = job?.result as { url?: string; site?: { root?: string }; warnings?: string[]; demo?: boolean } | undefined;
  const error = job?.error;
  const cancelled = job?.status === 'cancelled';
  const activeIndex = steps.findIndex((s) => progress.states[s.id] === 'active');
  const doneCount = steps.filter((s) => progress.states[s.id] === 'done').length;
  const warnings = [...new Set([...planWarnings, ...(result?.warnings ?? [])])];
  const siteName = name || 'The site';

  const detail = (step: PlannedStep, state: StepState) => {
    if (state !== 'active' || phase !== 'running' || (!sub.title && !sub.bar)) return null;
    return (
      <div className="mt-1" data-step-detail={step.id}>
        {sub.title && <div className="truncate text-[11.5px] text-fg-2">{sub.title}</div>}
        {sub.bar && (
          <div className="mt-1 flex items-center gap-2.5">
            <div className="h-[5px] flex-1 overflow-hidden rounded-full bg-fill-strong">
              <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${Math.min(100, (sub.bar.current / sub.bar.total) * 100)}%` }} />
            </div>
            <span className="tabular shrink-0 text-[11px] text-fg-2">{sub.bar.label}</span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4" data-new-site-phase={phase}>
      <div className="mb-4 flex items-center gap-3.5">
        <div
          className={cx(
            'flex size-11 shrink-0 items-center justify-center rounded-[12px]',
            phase === 'done' ? 'bg-green-soft text-green' : phase === 'failed' ? (cancelled ? 'bg-fill text-fg-2' : 'bg-red-soft text-red') : 'bg-accent-soft text-accent',
          )}
        >
          {phase === 'running' ? (
            kind === 'blank' ? (
              <Plus className="size-6" strokeWidth={1.9} />
            ) : (
              <CloudDownload className="size-6" strokeWidth={1.8} />
            )
          ) : phase === 'done' ? (
            <CheckCircle2 className="size-6" strokeWidth={1.9} />
          ) : (
            <X className="size-6" strokeWidth={2.2} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold">
            {phase === 'running' ? `Creating ${siteName}…` : phase === 'done' ? `${siteName} is ready` : cancelled ? 'Site creation stopped' : 'The site was not created'}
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
                {result?.site?.root ? (
                  <>
                    {' '}
                    from <span className="selectable font-mono text-[11.5px] text-fg">{tildify(result.site.root)}</span>
                  </>
                ) : null}
                .{result?.demo && ' Demo backend: nothing was created on disk or in DDEV.'}
              </>
            ) : (
              'Navette removed the folder and the DDEV project this attempt created.'
            )}
          </div>
        </div>
        {phase !== 'failed' && (
          <span className="tabular shrink-0 text-[12px] text-fg-2">
            {doneCount}/{steps.length}
          </span>
        )}
      </div>
      {phase === 'failed' && error && !cancelled && <ErrorBox failure={{ message: error.message, ...(error.code ? { code: error.code } : {}) }} className="mb-4" />}
      {phase === 'done' && warnings.length > 0 && (
        <div className="mb-4 space-y-2">
          {warnings.map((w, i) => (
            <Banner key={i} level="warn" message={capitalize(w)} />
          ))}
        </div>
      )}
      <StepList steps={steps} progress={progress} failed={phase === 'failed'} detail={detail} />
    </div>
  );
}

function ErrorBox({ failure, className }: { failure: Failure; className?: string }) {
  const help = newSiteErrorHint(failure.code);
  return (
    <div className={cx('rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)} data-new-site-error={failure.code ?? ''}>
      {help && <div className="mb-1 font-medium">{help.hint}</div>}
      <div className={cx('selectable', help && 'text-fg-2')}>{failure.message}</div>
      <div className="mt-1.5 flex items-center gap-2">
        {failure.code && <span className="selectable font-mono text-[11px] text-fg-2">{failure.code}</span>}
        {help?.action === 'connections' && (
          <Button size="sm" className="ml-auto" onClick={() => setState({ sheet: { kind: 'settings', tab: 'connections' } })}>
            Open Connections…
          </Button>
        )}
      </div>
    </div>
  );
}

function FooterNote({ phase, jobId, demo }: { phase: Phase; jobId?: string; demo: boolean }) {
  if (phase === 'configure') {
    return (
      <span className="inline-flex items-center gap-1.5">
        <ShieldCheck className="size-3.5" strokeWidth={2} />
        {demo ? 'Demo backend: nothing is created on disk or in DDEV.' : 'Nothing is created until you click Create Site. Environments are only read.'}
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
