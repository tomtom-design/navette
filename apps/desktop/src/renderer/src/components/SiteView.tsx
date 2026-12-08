import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Code2,
  Copy,
  Database,
  FolderInput,
  FolderOpen,
  Gauge,
  Globe,
  Mail,
  Palette,
  Play,
  Plus,
  RotateCw,
  Square,
  SquareTerminal,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { adoptedFrom, DEFAULT_SITES_ROOT } from '../../../shared/adopt';
import type { SiteSetupState } from '../../../shared/adopt';
import { RUNTIME_EDIT_TITLES, runtimeEditBlocker } from '../../../shared/runtime-edit';
import type { RuntimeEditMode } from '../../../shared/runtime-edit';
import type { JobSnapshot, RuntimeSiteStatus, Site } from '../../../shared/types';
import { loadTheme, openRuntimeEdit, openSetup, openShell, openSync, openTheme, restartRuntime, siteUrl, toggleRuntime } from '../lib/actions';
import { capitalize, hostOf, relativeTime, shortDate, tildify } from '../lib/format';
import { activeJobForSite, setState, toast, useStore } from '../lib/store';
import { EnvironmentCard } from './EnvironmentCard';
import { Badge, Button, cx, Group, IconButton, Row, SectionTitle, Spinner, StatusDot } from './ui';

export function SiteHeaderToolbar({ site }: { site: Site }) {
  const status = useStore((s) => s.statuses[site.id]);
  const runtimeJob = useStore((s) => activeJobForSite(s, site.id, 'runtime.'));
  const syncJob = useStore((s) => activeJobForSite(s, site.id, 'sync.'));
  const adoptJob = useStore((s) => activeJobForSite(s, site.id, 'site.adopt'));
  const editJob = useStore((s) => activeJobForSite(s, site.id, 'site.runtime'));
  const setupState = useStore((s) => s.setup[site.id]);
  const notSetUp = setupState !== undefined && setupState !== 'set-up';
  const running = status?.state === 'running';
  const busyLabel = runtimeJob
    ? runtimeJob.kind === 'runtime.stop'
      ? 'Stopping…'
      : runtimeJob.kind === 'runtime.restart'
        ? 'Restarting…'
        : 'Starting…'
    : undefined;
  const hasEnvs = site.environments.some((e) => !(e.host.type === 'wpengine' && !e.host.install));
  const noEnvTitle = site.environments.length ? 'Set the WP Engine install name of an environment first' : 'Add an environment first';

  return (
    <div className="flex items-center gap-1.5">
      <Button
        icon={ArrowDownToLine}
        onClick={() => openSync(site.id, 'pull')}
        disabled={!hasEnvs || !!syncJob}
        title={hasEnvs ? 'Pull from an environment (⇧⌘P)' : noEnvTitle}
      >
        Pull
      </Button>
      <Button
        icon={ArrowUpFromLine}
        onClick={() => openSync(site.id, 'push')}
        disabled={!hasEnvs || !!syncJob}
        title={hasEnvs ? 'Push to an environment (⇧⌘U)' : noEnvTitle}
      >
        Push
      </Button>
      <div className="mx-1 h-4 w-px bg-sep" />
      {adoptJob ? (
        <Button loading className="min-w-[84px]">
          {adoptJob.meta?.reimport ? 'Re-importing…' : 'Setting Up…'}
        </Button>
      ) : editJob ? (
        <Button loading className="min-w-[84px]">
          {editJob.meta?.revert ? 'Restoring…' : 'Changing…'}
        </Button>
      ) : notSetUp ? (
        // A Local site runs from its copy: there is nothing to start before the setup.
        <Button variant="primary" icon={FolderInput} onClick={() => openSetup(site.id)} title="Copy the site from Local and run it with DDEV (⌘R)">
          Set Up in Navette…
        </Button>
      ) : (
        <>
          {running && !runtimeJob && <IconButton icon={RotateCw} label="Restart (⌥⌘R)" onClick={() => void restartRuntime(site.id)} />}
          <Button
            variant={running || runtimeJob ? 'default' : 'primary'}
            icon={runtimeJob ? undefined : running ? Square : Play}
            loading={!!runtimeJob}
            onClick={() => void toggleRuntime(site.id)}
            className="min-w-[84px]"
            title={running ? 'Stop (⌘R)' : 'Start (⌘R)'}
          >
            {busyLabel ?? (running ? 'Stop' : 'Start')}
          </Button>
        </>
      )}
    </div>
  );
}

export function SiteView({ site }: { site: Site }) {
  const status = useStore((s) => s.statuses[site.id]);
  const runtimeJob = useStore((s) => activeJobForSite(s, site.id, 'runtime.'));
  const adoptJob = useStore((s) => activeJobForSite(s, site.id, 'site.adopt'));
  const editJob = useStore((s) => activeJobForSite(s, site.id, 'site.runtime'));
  /** Any job on the site (runtime, setup, sync): runtime edits wait for it. */
  const siteJob = useStore((s) => activeJobForSite(s, site.id));
  const setupState = useStore((s) => s.setup[site.id]);
  const editBlocker = runtimeEditBlocker(setupState, siteJob);
  const history = useStore((s) => s.history[site.id]);
  const hints = useStore((s) => s.hints[site.id]);
  const health = useStore((s) => s.health);
  const running = status?.state === 'running';
  const url = status?.url ?? site.localUrl;

  const lastByEnv = useMemo(() => {
    const out: Record<string, NonNullable<typeof history>[number]> = {};
    for (const h of history ?? []) {
      const key = h.envId ?? h.envName;
      if (!out[key]) out[key] = h;
    }
    return out;
  }, [history]);

  const envs = useMemo(() => {
    const order = ['production', 'staging', 'development'];
    const rank = (n: string) => (order.includes(n) ? order.indexOf(n) : order.length);
    return [...site.environments].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  }, [site.environments]);

  return (
    <div className="mx-auto w-full max-w-[980px] px-8 pt-5 pb-14">
      {/* Hero */}
      <div className="flex items-center gap-4">
        <SiteAvatar site={site} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2.5">
            <h1 className="truncate text-[24px] leading-tight font-bold tracking-[-0.01em]">{site.name}</h1>
            <RuntimeBadge status={status} busy={!!runtimeJob || !!editJob} setup={setupState} settingUp={!!adoptJob} />
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[13px]">
            <button
              className={cx('selectable truncate', running ? 'text-accent hover:underline' : 'text-fg-2')}
              onClick={() => running && void openShell({ kind: 'url', siteId: site.id, url })}
              title={running ? 'Open in browser' : 'Start the site to open it'}
            >
              {url.replace(/^https?:\/\//, '')}
            </button>
            <button
              className="rounded p-0.5 text-fg-3 hover:bg-fill hover:text-fg-2"
              title="Copy URL"
              onClick={() => {
                void navigator.clipboard.writeText(url);
                toast({ kind: 'info', title: 'URL copied' }, 1800);
              }}
            >
              <Copy className="size-3" strokeWidth={2} />
            </button>
            <span className="text-fg-3">·</span>
            <span className="text-fg-2">
              PHP {site.runtime.php} · {site.runtime.database.type === 'mysql' ? 'MySQL' : 'MariaDB'} {site.runtime.database.version} ·{' '}
              {site.runtime.webserver === 'nginx-fpm' ? 'nginx' : 'Apache'}
            </span>
          </div>
        </div>
      </div>

      {((setupState !== undefined && setupState !== 'set-up') || (adoptJob && !adoptJob.meta?.reimport)) && (
        <SetupCallout site={site} state={setupState ?? 'not-set-up'} job={adoptJob} />
      )}

      {/* Quick actions */}
      <div className="mt-5 grid grid-cols-6 gap-2">
        <QuickAction icon={Globe} label="Open Site" hint="⌘O" disabled={!running} onClick={() => void openShell({ kind: 'url', siteId: site.id, url })} />
        <QuickAction
          icon={Gauge}
          label="WP Admin"
          hint="⇧⌘A"
          disabled={!running}
          onClick={() => {
            const u = siteUrl(site.id, '/wp-admin/');
            if (u) void openShell({ kind: 'url', siteId: site.id, url: u });
          }}
        />
        <QuickAction
          icon={Mail}
          label="Mailpit"
          disabled={!running || !status?.mailpitUrl}
          onClick={() =>
            status?.mailpitUrl &&
            void openShell({
              kind: 'url',
              siteId: site.id,
              url: status.mailpitUrl,
            })
          }
        />
        <QuickAction icon={Database} label="Database" disabled={!running} onClick={() => void openShell({ kind: 'dbClient', siteId: site.id })} />
        <QuickAction icon={FolderOpen} label="Finder" hint="⇧⌘F" onClick={() => void openShell({ kind: 'folder', siteId: site.id })} />
        <QuickAction icon={Code2} label="Editor" hint="⇧⌘E" onClick={() => void openShell({ kind: 'editor', siteId: site.id })} />
      </div>
      <ThemeCard site={site} running={running} />

      {/* Environments */}
      <div className="mt-8">
        <SectionTitle
          action={
            <Button variant="ghost" size="sm" icon={Plus} onClick={() => setState({ sheet: { kind: 'env', siteId: site.id } })}>
              Add Environment
            </Button>
          }
        >
          Environments
        </SectionTitle>
        {envs.length === 0 ? (
          <Group className="flex items-center gap-4 px-5 py-5">
            <div className="flex size-10 items-center justify-center rounded-[10px] bg-fill">
              <Globe className="size-5 text-fg-3" strokeWidth={1.7} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-semibold">No remote environment yet</div>
              <div className="text-[12px] text-fg-2">Link a WP Engine install, an SSH host or an SFTP-only host to push and pull.</div>
            </div>
            <Button icon={Plus} onClick={() => setState({ sheet: { kind: 'env', siteId: site.id } })}>
              Add Environment
            </Button>
          </Group>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
            {envs.map((env) => (
              <EnvironmentCard key={env.id} site={site} env={env} last={lastByEnv[env.id] ?? lastByEnv[env.name]} hints={hints?.[env.id]} />
            ))}
          </div>
        )}
      </div>

      {/* Overview + history side by side on wide windows */}
      <div className="mt-8 grid grid-cols-1 gap-x-6 gap-y-8 min-[1180px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div>
          <SectionTitle
            action={
              setupState !== undefined && setupState !== 'set-up' ? <span className="text-[11.5px] text-fg-3">Editable once set up in Navette</span> : undefined
            }
          >
            Overview
          </SectionTitle>
          <Group>
            <Row label="Local URL">
              <div className="flex items-center gap-2">
                <span className="selectable min-w-0 flex-1 truncate">{url}</span>
                <RuntimeEditButton siteId={site.id} mode="localUrl" blocker={editBlocker} />
              </div>
            </Row>
            <CopiedFromRow site={site} />
            <Row label="PHP">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{status?.phpVersion ?? site.runtime.php}</span>
                <RuntimeEditButton siteId={site.id} mode="php" blocker={editBlocker} />
              </div>
            </Row>
            <Row label="Database">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">
                  {site.runtime.database.type === 'mysql' ? 'MySQL' : 'MariaDB'} {site.runtime.database.version}
                  {running && status?.dbHostPort ? <span className="text-fg-2"> · 127.0.0.1:{status.dbHostPort}</span> : null}
                </span>
                {adoptedFrom(site) && (
                  <Button size="sm" variant="ghost" onClick={() => openSetup(site.id, { reimport: true })} title="Re-import the database from Local (replaces the DDEV database)">
                    Re-import…
                  </Button>
                )}
                <RuntimeEditButton siteId={site.id} mode="database" blocker={editBlocker} />
              </div>
            </Row>
            <Row label="Web server">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{site.runtime.webserver === 'nginx-fpm' ? 'nginx + PHP-FPM' : 'Apache + PHP-FPM'}</span>
                <RuntimeEditButton siteId={site.id} mode="php" blocker={editBlocker} />
              </div>
            </Row>
            <Row label="Document root">
              <div className="flex items-center gap-2">
                <span className="selectable truncate font-mono text-[12px]" title={site.docroot}>
                  {tildify(site.docroot)}
                </span>
                <Button size="sm" variant="ghost" onClick={() => void openShell({ kind: 'reveal', siteId: site.id })}>
                  Reveal
                </Button>
              </div>
            </Row>
            <Row label="Runtime">
              <span className="inline-flex items-center gap-1.5">
                <StatusDot state={health?.ok ? 'running' : health ? 'error' : 'stopped'} className="size-[7px]" />
                DDEV {health?.providerVersion ?? ''}
                {health?.routerPorts && (
                  <span className="text-fg-2">
                    · router :{health.routerPorts.http} / :{health.routerPorts.https}
                  </span>
                )}
              </span>
            </Row>
            {site.importedFrom && (
              <Row label="Imported">
                <span className="text-fg-2">
                  From Local
                  {site.importedFrom.localDomain ? ` (${site.importedFrom.localDomain})` : ''}
                  {site.importedFrom.importedAt ? ` · ${relativeTime(site.importedFrom.importedAt)}` : ''}
                </span>
              </Row>
            )}
          </Group>
        </div>

        {/* History */}
        <div>
          <SectionTitle>Recent Syncs</SectionTitle>
          <Group>
            {history && history.length > 0 ? (
              history.slice(0, 7).map((h) => (
                <div key={h.id} className="flex h-[36px] items-center gap-2.5 border-b border-sep px-3 last:border-b-0">
                  <span
                    className={cx(
                      'flex size-6 shrink-0 items-center justify-center rounded-[6px]',
                      h.direction === 'pull' ? 'bg-accent-soft text-accent' : 'bg-orange-soft text-orange',
                    )}
                  >
                    {h.direction === 'pull' ? (
                      <ArrowDownToLine className="size-3.5" strokeWidth={2.2} />
                    ) : (
                      <ArrowUpFromLine className="size-3.5" strokeWidth={2.2} />
                    )}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate"
                    title={h.scope ? [h.scope.files && 'Files', h.scope.db && 'Database'].filter(Boolean).join(' + ') : undefined}
                  >
                    {h.direction === 'pull' ? 'Pulled from' : 'Pushed to'} <span className="font-medium">{capitalize(h.envName)}</span>
                    {h.source === 'local' && <span className="text-fg-3"> · via Local</span>}
                  </span>
                  {h.status !== 'succeeded' && <Badge tone={h.status === 'failed' ? 'red' : 'neutral'}>{capitalize(h.status)}</Badge>}
                  <span className="shrink-0 text-right text-[12px] text-fg-2" title={new Date(h.at).toLocaleString()}>
                    {relativeTime(h.at)}
                  </span>
                </div>
              ))
            ) : (
              <div className="px-4 py-6 text-center text-[12.5px] text-fg-2">
                {site.environments.length ? 'No pulls or pushes yet.' : 'Add an environment to pull or push this site.'}
              </div>
            )}
          </Group>
        </div>
      </div>
    </div>
  );
}

/** Active theme: its folder in Finder, and a terminal tab that starts agent teams or Claude there. */
function ThemeCard({ site, running }: { site: Site; running: boolean }) {
  const info = useStore((s) => s.themes[site.id]);
  const terminalPref = useStore((s) => s.settings?.terminal);
  const claudeCommand = useStore((s) => s.settings?.claudeCommand);
  // Reload when the site starts (WordPress then names the theme) or the launch settings change.
  useEffect(() => {
    void loadTheme(site.id);
  }, [site.id, running, terminalPref, claudeCommand]);

  const theme = info?.theme;
  const terminal = info?.terminal;
  const launch = theme?.launch;
  const displayName = theme ? (theme.name ?? theme.slug) : info ? 'No theme found' : 'Active theme';
  const meta = theme
    ? [
        'Active theme',
        theme.name && theme.name !== theme.slug ? theme.slug : undefined,
        theme.parent ? `child of ${theme.parent.name ?? theme.parent.slug}` : undefined,
        theme.source === 'wp-cli' ? 'set in WordPress' : 'guessed from the theme folders',
      ]
        .filter(Boolean)
        .join(' · ')
    : info
      ? 'Nothing in wp-content/themes yet.'
      : 'Looking for the active theme…';
  const termName = terminal?.name ?? 'Warp';
  const termLabel = launch ? `${launch.label} in ${termName}` : `Open in ${termName}`;
  const termTitle = !theme
    ? undefined
    : !terminal?.installed
      ? `${termName} is not installed (looked in /Applications).`
      : launch
        ? `Opens a ${termName} tab in ${tildify(launch.cwd)} and runs “${launch.command}”`
        : undefined;

  return (
    <Group className="mt-2 flex items-center gap-3 px-3 py-2.5">
      {/* data-theme-card: screenshot mode waits for it to leave `loading`. */}
      <div data-theme-card={theme ? theme.launch.kind : info ? 'none' : 'loading'} className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
        <Palette className="size-[18px]" strokeWidth={1.8} />
      </div>
      <div className="min-w-0 flex-1">
        <div className={cx('truncate text-[13px] font-semibold', !theme && 'text-fg-2')}>{displayName}</div>
        <div className="truncate text-[11.5px] text-fg-2" title={theme ? tildify(theme.path) : undefined}>
          {meta}
        </div>
      </div>
      <Button
        icon={FolderOpen}
        disabled={!theme}
        title={theme ? `Show ${tildify(theme.path)} in Finder` : undefined}
        onClick={() => void openTheme(site.id, 'finder')}
      >
        Theme Folder
      </Button>
      {/* Wrapper: a disabled button shows no tooltip. */}
      <span title={termTitle} className="inline-flex">
        <Button icon={SquareTerminal} disabled={!theme || !terminal?.installed} onClick={() => void openTheme(site.id, 'terminal')}>
          {termLabel}
        </Button>
      </span>
    </Group>
  );
}

/** "Not set up" card: what setup does, or its progress while the job runs. */
function SetupCallout({ site, state, job }: { site: Site; state: SiteSetupState; job: JobSnapshot | undefined }) {
  const sitesRoot = useStore((s) => s.settings?.sitesRoot) ?? DEFAULT_SITES_ROOT;
  const foreign = state === 'foreign-ddev';
  const step = job?.progress?.unit === 'step' ? job.progress : undefined;
  return (
    <Group className="mt-5 flex items-center gap-3.5 px-4 py-3.5">
      <div data-setup-callout={job ? 'running' : state} className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-accent-soft text-accent">
        {job ? <Spinner className="size-5 text-accent" /> : <FolderInput className="size-5" strokeWidth={1.8} />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-semibold">
          {job ? `Setting up ${site.name}…` : foreign ? 'DDEV project found, not managed by Navette' : `${site.name} isn’t set up in Navette yet`}
        </div>
        <div className="mt-0.5 text-[12px] leading-snug text-fg-2">
          {job ? (
            step?.total ? (
              `Step ${Math.min(step.current + 1, step.total)} of ${step.total} · ${step.message ?? ''}`
            ) : (
              (job.progress?.message ?? 'Working…')
            )
          ) : (
            <>
              Navette copies it from Local into <span className="font-mono text-[11.5px] text-fg">{tildify(sitesRoot)}</span> and runs the copy with DDEV.{' '}
              {foreign ? 'Local’s .ddev/ is not copied: the copy gets its own DDEV config. ' : ''}
              Local’s folder stays untouched as a frozen backup.
            </>
          )}
        </div>
      </div>
      {/* The toolbar holds the primary "Set Up in Navette…": this one stays secondary. */}
      <Button size="lg" onClick={() => openSetup(site.id)}>
        {job ? 'Show Progress' : 'Set Up in Navette…'}
      </Button>
    </Group>
  );
}

/** "Edit…" on an Overview row: opens the runtime sheet, or explains (tooltip) why it can't yet. */
function RuntimeEditButton({ siteId, mode, blocker }: { siteId: string; mode: RuntimeEditMode; blocker: string | undefined }) {
  return (
    // Wrapper: a disabled button shows no tooltip.
    <span title={blocker ?? `${RUNTIME_EDIT_TITLES[mode]}…`} className="inline-flex">
      <Button size="sm" variant="ghost" disabled={!!blocker} onClick={() => openRuntimeEdit(siteId, mode)} data-runtime-edit={mode}>
        Edit…
      </Button>
    </span>
  );
}

/** "Copied from ~/LocalSites/x on Dec 7, 2026": the Local folder kept as a frozen backup. */
function CopiedFromRow({ site }: { site: Site }) {
  const from = adoptedFrom(site);
  if (!from) return null;
  return (
    <Row label="Copied from">
      <div className="flex items-center gap-2" data-copied-from>
        <div className="min-w-0 flex-1">
          <div className="selectable truncate font-mono text-[12px]" title={from.localRoot}>
            {tildify(from.localRoot)}
          </div>
          <div className="text-[11.5px] text-fg-2">
            {from.adoptedAt ? `on ${shortDate(from.adoptedAt)} · ` : ''}kept as a frozen backup
          </div>
        </div>
        <Button size="sm" variant="ghost" onClick={() => void openShell({ kind: 'localOriginal', siteId: site.id })} title="Show Local’s folder in Finder">
          Reveal
        </Button>
      </div>
    </Row>
  );
}

function RuntimeBadge({
  status,
  busy,
  setup,
  settingUp,
}: {
  status: RuntimeSiteStatus | undefined;
  busy: boolean;
  setup: SiteSetupState | undefined;
  settingUp: boolean;
}) {
  if (busy || settingUp)
    return (
      <Badge tone="orange">
        <Spinner className="size-2.5 text-orange" /> {settingUp ? 'Setting up' : 'Working'}
      </Badge>
    );
  // The setup state decides "not set up"; DDEV's `missing` alone only means it does not know the project yet.
  if (setup !== undefined && setup !== 'set-up') return <Badge tone="neutral">Not set up</Badge>;
  switch (status?.state) {
    case 'running':
      return <Badge tone="green">Running</Badge>;
    case 'unhealthy':
      return <Badge tone="red">Unhealthy</Badge>;
    case 'missing':
      return setup === 'set-up' ? <Badge tone="neutral">Stopped</Badge> : <Badge tone="neutral">Not set up</Badge>;
    case undefined:
      return null;
    default:
      return <Badge tone="neutral">Stopped</Badge>;
  }
}

function QuickAction({
  icon: Icon,
  label,
  hint,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      title={disabled ? `${label} (start the site first)` : hint ? `${label} (${hint})` : label}
      className="group flex h-[64px] flex-col items-center justify-center gap-1.5 rounded-[10px] border border-card-border bg-card text-[12px] text-fg shadow-[var(--card-shadow)] transition-colors enabled:hover:bg-fill enabled:active:bg-fill-hover disabled:opacity-45"
    >
      <Icon className="size-[18px] text-fg-2 group-enabled:group-hover:text-fg" strokeWidth={1.7} />
      <span className="font-medium">{label}</span>
    </button>
  );
}

export function siteSubtitle(site: Site): string {
  const hosts = site.environments.map((e) => (e.host.type === 'wpengine' ? 'WP Engine' : e.host.type.toUpperCase()));
  return [...new Set(hosts)].join(', ') || hostOf(site.localUrl);
}

/** Monogram tile with a stable per-site hue (designers recognise colours faster than names). */
export function SiteAvatar({ site, size = 52 }: { site: Site; size?: number }) {
  let h = 0;
  for (const ch of site.slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  const words = site.name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const initials = ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? words[0]?.[1] ?? '')).toUpperCase();
  return (
    <div
      aria-hidden
      className="flex shrink-0 items-center justify-center font-semibold text-white shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12),0_1px_2px_rgb(0_0_0/0.12)]"
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.26,
        fontSize: size * 0.36,
        letterSpacing: '-0.02em',
        background: `linear-gradient(145deg, hsl(${hue} 72% 60%), hsl(${(hue + 28) % 360} 68% 46%))`,
      }}
    >
      {initials}
    </div>
  );
}
