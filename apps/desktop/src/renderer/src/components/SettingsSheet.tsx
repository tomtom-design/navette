import { ChevronsUpDown, Cloud, Cpu, Globe, Info, LayoutTemplate, Monitor, Moon, Network, SlidersHorizontal, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isGeckoBrowser, knownBrowser } from '../../../shared/browsers';
import type { BrowserChoices, SiteBrowserSetting } from '../../../shared/browsers';
import type { EditorInfo, PerformanceMode, Settings, SettingsPatch, TerminalInfo, ThemePreference } from '../../../shared/types';
import { DEFAULT_SITES_ROOT } from '../../../shared/adopt';
import { HOST_TOOLS_HINT } from '../../../shared/host-tools';
import type { HostToolView, HostToolsView } from '../../../shared/host-tools';
import { openAbout, openShell } from '../lib/actions';
import { api, errorMessage } from '../lib/api';
import { tildify } from '../lib/format';
import { setState, toast, useStore } from '../lib/store';
import type { Sheet as SheetState } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { Badge, Button, CloseButton, cx, Group, Row, Segmented, Sheet, SheetFooter, Spinner, StatusDot, Switch, TextField } from './ui';
import { WpeApiSection } from './WpeApiSettings';
import { ConnectionsTab } from './ConnectionsTab';
import { TemplatesTab } from './TemplatesTab';
import { UpdatesPanel } from './Updates';

type Tab = 'general' | 'runtime' | 'hosting' | 'connections' | 'templates';

export function SettingsSheet({ tab: initialTab }: { tab?: Extract<SheetState, { kind: 'settings' }>['tab'] }) {
  const close = () => setState({ sheet: undefined });
  const [tab, setTab] = useState<Tab>(initialTab ?? 'general');
  const settings = useStore((s) => s.settings);
  const info = useStore((s) => s.info);
  const health = useStore((s) => s.health);
  const [editors, setEditors] = useState<EditorInfo[]>([]);
  const [terminals, setTerminals] = useState<TerminalInfo[]>([]);
  const [browsers, setBrowsers] = useState<BrowserChoices>();

  // Opened again on a given tab while open (Navette › Check for Updates… → General).
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    api.settings.editors().then(setEditors, () => undefined);
    api.settings.terminals().then(setTerminals, () => undefined);
    // Detected again each time Settings opens (T64).
    api.settings.browsers().then(setBrowsers, () => setBrowsers({ installed: [] }));
  }, []);

  const update = async (patch: SettingsPatch) => {
    try {
      const next = await api.settings.update(patch);
      setState({ settings: next });
    } catch (err) {
      toast({ kind: 'error', title: 'Could not save settings', message: errorMessage(err) });
    }
  };

  const TABS: Array<{ id: Tab; label: string; icon: typeof Monitor }> = [
    { id: 'general', label: 'General', icon: SlidersHorizontal },
    { id: 'runtime', label: 'Runtime', icon: Cpu },
    { id: 'hosting', label: 'Hosting', icon: Cloud },
    { id: 'connections', label: 'Connections', icon: Network },
    // T76: site templates New Site can start from.
    { id: 'templates', label: 'Templates', icon: LayoutTemplate },
  ];

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.settings} width={640} label="Settings">
      <div className="relative flex shrink-0 flex-col items-center border-b border-sep bg-group/60 pt-3 pb-2">
        <div className="absolute top-2.5 right-3">
          <CloseButton onClick={close} />
        </div>
        <div className="text-[13px] font-semibold">Settings</div>
        <div className="mt-2.5 flex gap-1">
          {TABS.map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cx(
                  'flex w-[76px] flex-col items-center gap-1 rounded-[7px] py-1.5 text-[11.5px]',
                  tab === t.id ? 'bg-fill-hover text-accent' : 'text-fg-2 hover:bg-fill',
                )}
              >
                <Icon className="size-[18px]" strokeWidth={1.8} />
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="scroll-thin min-h-[380px] flex-1 overflow-y-auto px-6 py-5">
        {tab === 'general' && settings && (
          <div className="space-y-5">
            <Field label="Appearance">
              <Segmented<ThemePreference>
                size="lg"
                value={settings.theme}
                onChange={(theme) => void update({ theme })}
                options={[
                  { value: 'system', label: 'Auto', icon: Monitor },
                  { value: 'light', label: 'Light', icon: Sun },
                  { value: 'dark', label: 'Dark', icon: Moon },
                ]}
              />
            </Field>
            <Field
              label="Site icons"
              hint="The site header and Quick Open show each site’s own icon (WordPress Site Icon, apple-touch-icon or favicon), read from its files; its initials otherwise."
            >
              <label className="flex w-fit items-center gap-2.5 pt-0.5">
                <Switch checked={settings.showSiteIcons} onChange={(showSiteIcons) => void update({ showSiteIcons })} />
                <span className="text-[13px]">Show site icons</span>
              </label>
            </Field>
            <Field
              label="Startup"
              hint={
                info?.isDev
                  ? 'Saved only: a development build never registers itself as a login item.'
                  : 'Navette starts in the menu bar; open the window from there when you need it.'
              }
            >
              <label className="flex w-fit items-center gap-2.5 pt-0.5">
                <Switch checked={settings.openAtLogin} onChange={(openAtLogin) => void update({ openAtLogin })} />
                <span className="text-[13px]">Open Navette at login</span>
              </label>
            </Field>
            <Field
              label="Notifications"
              hint="When a pull, push, deploy, setup or new site ends, or a start fails, while you’re in another app. Click one for its site, and its log if it failed."
            >
              <label className="flex w-fit items-center gap-2.5 pt-0.5">
                <Switch checked={settings.notifyBackgroundJobs} onChange={(notifyBackgroundJobs) => void update({ notifyBackgroundJobs })} />
                <span className="text-[13px]">Notify when long jobs finish in the background</span>
              </label>
            </Field>
            <Field
              label="Updates"
              hint="Release builds check GitHub Releases shortly after launch and every 6 hours, download in the background and install when you quit."
            >
              <label className="flex w-fit items-center gap-2.5 pt-0.5">
                <Switch checked={settings.checkForUpdates} onChange={(checkForUpdates) => void update({ checkForUpdates })} />
                <span className="text-[13px]">Check for updates automatically</span>
              </label>
              <div className="mt-2.5">
                <UpdatesPanel />
              </div>
            </Field>
            <BrowserField value={settings.siteBrowser} choices={browsers} onChange={(siteBrowser) => void update({ siteBrowser })} />
            {/* T74: WP Admin's one-time login link (main asks core for it; off: /wp-admin/ as before). */}
            <Field
              label="WP Admin"
              hint="On a running site set up in Navette, WP Admin opens with a one-time link that logs you in as its first administrator: no password to type. When it can’t, the login page opens and a note says why. Right-click a site › Log In As… for another administrator."
            >
              <label className="flex w-fit items-center gap-2.5 pt-0.5" data-wp-admin-auto-login>
                <Switch checked={settings.wpAdminAutoLogin} onChange={(wpAdminAutoLogin) => void update({ wpAdminAutoLogin })} />
                <span className="text-[13px]">Log in to WP Admin automatically</span>
              </label>
            </Field>
            <Field label="Code editor" hint="Used by “Open in Editor” (⇧⌘E).">
              <Segmented<Settings['editor']>
                size="lg"
                value={settings.editor}
                onChange={(editor) => void update({ editor })}
                options={[
                  { value: 'auto', label: 'Automatic' },
                  ...editors.map((e) => ({ value: e.id, label: e.installed ? e.name : `${e.name} (not installed)`, disabled: !e.installed })),
                ]}
              />
            </Field>
            <Field label="Terminal" hint="Opens the active theme folder and starts agent teams or Claude in a new tab.">
              <div className="flex items-center gap-3">
                <Segmented<Settings['terminal']>
                  size="lg"
                  value={settings.terminal}
                  onChange={(terminal) => void update({ terminal })}
                  options={(terminals.length ? terminals : [{ id: 'warp' as const, name: 'Warp', installed: true }]).map((t) => ({ value: t.id, label: t.name }))}
                />
                {terminals
                  .filter((t) => t.id === settings.terminal)
                  .map((t) => (
                    <span key={t.id} className="inline-flex items-center gap-1.5 text-[12px] text-fg-2">
                      <StatusDot state={t.installed ? 'running' : 'error'} className="size-[7px]" />
                      {t.installed ? 'Installed' : 'Not found in Applications'}
                    </span>
                  ))}
              </div>
            </Field>
            <ClaudeCommandField value={settings.claudeCommand} />
            <SitesFolderField value={settings.sitesRoot} />
            <Field label="Data folder" hint="Site registry and Navette preferences. Override with NAVETTE_DATA_DIR.">
              <div className="flex items-center gap-2">
                <div className="selectable min-w-0 flex-1 truncate rounded-[6px] bg-fill px-2 py-1 font-mono text-[12px]">{info ? tildify(info.dataDir) : ''}</div>
                <Button onClick={() => void openShell({ kind: 'dataDir' })}>Reveal</Button>
              </div>
            </Field>
            <Field label="Engines">
              <div className="flex items-center gap-2 text-[12.5px]">
                {info?.backend === 'demo' ? <Badge tone="orange">Demo</Badge> : <Badge tone="green">Live</Badge>}
                <span className="text-fg-2">
                  {info?.backend === 'demo'
                    ? 'Start/stop, setup and push/pull are simulated (NAVETTE_BACKEND=demo). Sites and imports are real.'
                    : 'DDEV runs the sites; push/pull use SSH + rsync + WP-CLI (NAVETTE_BACKEND=real).'}
                </span>
              </div>
            </Field>
          </div>
        )}

        {tab === 'runtime' && settings && (
          <div className="space-y-5">
            <Group>
              <Row label="DDEV">
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot state={health?.providerInstalled ? 'running' : 'error'} className="size-[7px]" />
                  {health?.providerInstalled ? (health.providerVersion ?? 'Installed') : 'Not installed'}
                </span>
              </Row>
              <Row label="Docker">
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot state={health?.dockerRunning ? 'running' : 'error'} className="size-[7px]" />
                  {health?.dockerRunning ? 'Running' : 'Not running'}
                </span>
              </Row>
              <Row label="Router ports">
                <span className="tabular">
                  HTTP {health?.routerPorts?.http ?? '—'} · HTTPS {health?.routerPorts?.https ?? '—'}
                </span>
                <span className="ml-2 text-[11.5px] text-fg-3">8080/8443 while Local holds 80/443</span>
              </Row>
              <NodeToolsRow />
            </Group>
            {health && health.problems.length > 0 && (
              <div className="space-y-1.5">
                {health.problems.map((p, i) => (
                  <div key={i} className="rounded-[8px] bg-red-soft px-3 py-2 text-[12.5px]">
                    {p.message}
                    {p.fix && <div className="mt-0.5 font-mono text-[11.5px] text-fg-2">{p.fix}</div>}
                  </div>
                ))}
              </div>
            )}
            <Field label="File sharing for new sites" hint="VirtioFS is simpler and lighter; Mutagen serves pages faster on very heavy sites at the cost of a synced copy.">
              <Segmented<PerformanceMode>
                size="lg"
                value={settings.defaultPerformanceMode}
                onChange={(defaultPerformanceMode) => void update({ defaultPerformanceMode })}
                options={[
                  { value: 'none', label: 'VirtioFS (recommended)' },
                  { value: 'mutagen', label: 'Mutagen' },
                ]}
              />
            </Field>
          </div>
        )}

        {tab === 'hosting' && <HostingTab onOpenConnections={() => setTab('connections')} />}
        {tab === 'connections' && <ConnectionsTab />}
        {tab === 'templates' && <TemplatesTab />}
      </div>
      <SheetFooter
        left={
          <span className="inline-flex items-center gap-2.5">
            {info && <span>{`Navette ${info.version} · Electron ${info.electron}`}</span>}
            <button type="button" className="rounded-[3px] font-medium text-accent hover:underline" onClick={() => openAbout(tab)}>
              About Navette
            </button>
          </span>
        }
      >
        <Button size="lg" variant="primary" onClick={close}>
          Done
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

const DEFAULT_CLAUDE_COMMAND = 'claude --dangerously-skip-permissions';

/** Saved on Enter or blur; main refuses anything but `claude` + plain flags. */
function ClaudeCommandField({ value }: { value: string }) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string>();
  useEffect(() => setDraft(value), [value]);

  const save = async (next: string) => {
    if (next.trim() === value) {
      setDraft(value);
      setError(undefined);
      return;
    }
    try {
      setState({ settings: await api.settings.update({ claudeCommand: next }) });
      setError(undefined);
    } catch (err) {
      // IPC validation: "settings.update: ✖ <message>\n  → at [0].claudeCommand": keep the message.
      setError(errorMessage(err).replace(/^settings\.update:\s*/, '').replace(/^✖\s*/, '').split('\n')[0]);
    }
  };

  return (
    <Field label="Claude command" hint={error ? undefined : 'Runs in the theme folder when it has no agent teams (.teams/teams.json). claude followed by flags only.'}>
      <div className="flex items-center gap-2">
        <TextField
          mono
          aria-label="Claude command"
          aria-invalid={!!error}
          className={cx(error && 'border-red-dot')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void save(draft)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save(draft);
            if (e.key === 'Escape' && draft !== value) {
              e.stopPropagation();
              setDraft(value);
              setError(undefined);
            }
          }}
        />
        {value !== DEFAULT_CLAUDE_COMMAND && (
          <Button onClick={() => void save(DEFAULT_CLAUDE_COMMAND)} title={DEFAULT_CLAUDE_COMMAND}>
            Reset
          </Button>
        )}
      </div>
      {error && <div className="mt-1.5 text-[11.5px] leading-snug text-red">{error}</div>}
    </Field>
  );
}

/** Picked in main (native folder dialog): the renderer never sends a path. */
function SitesFolderField({ value }: { value: string }) {
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<Settings>) => {
    setBusy(true);
    try {
      setState({ settings: await fn() });
    } catch (err) {
      toast({ kind: 'error', title: 'Could not change the sites folder', message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Field label="Sites folder" hint="Set Up in Navette copies Local sites here; Local’s folders stay untouched. Sites already set up keep their folder.">
      <div className="flex items-center gap-2">
        <div className="selectable min-w-0 flex-1 truncate rounded-[6px] bg-fill px-2 py-1 font-mono text-[12px]" data-sites-root>
          {tildify(value)}
        </div>
        <Button onClick={() => void act(() => api.settings.chooseSitesRoot())} disabled={busy}>
          Choose…
        </Button>
        {value !== DEFAULT_SITES_ROOT && (
          <Button onClick={() => void act(() => api.settings.resetSitesRoot())} disabled={busy} title={DEFAULT_SITES_ROOT}>
            Reset to Default
          </Button>
        )}
      </div>
    </Field>
  );
}

/**
 * Settings › Open sites in (T64): System Default or an installed browser, drawn like an NSPopUpButton with the
 * app's icon; the native popup menu is a real <select> laid over it. Hints: a Gecko browser's own certificate
 * store, a chosen browser that is not installed (site links then open in the default browser).
 */
function BrowserField({ value, choices, onChange }: { value: SiteBrowserSetting; choices: BrowserChoices | undefined; onChange: (v: SiteBrowserSetting) => void }) {
  const installed = choices?.installed ?? [];
  const chosen = value === 'system' ? undefined : installed.find((b) => b.bundleId === value);
  const missing = value !== 'system' && choices !== undefined && !chosen;
  const systemName = choices?.systemDefault?.name;
  const name = value === 'system' ? 'System Default' : (chosen?.name ?? knownBrowser(value)?.name ?? value);
  const icon = value === 'system' ? choices?.systemDefault?.icon : chosen?.icon;
  return (
    <Field label="Open sites in">
      <div className="relative inline-flex max-w-full min-w-[230px]" data-site-browser={value}>
        <select
          aria-label="Open sites in"
          value={value}
          onChange={(e) => onChange(e.target.value as SiteBrowserSetting)}
          className="peer absolute inset-0 z-10 w-full cursor-default appearance-none opacity-0"
        >
          <option value="system">{systemName ? `System Default (${systemName})` : 'System Default'}</option>
          {installed.length > 0 && <hr />}
          {installed.map((b) => (
            <option key={b.bundleId} value={b.bundleId}>
              {b.name}
            </option>
          ))}
          {missing && <option value={value}>{`${name} (not installed)`}</option>}
        </select>
        <div
          aria-hidden
          className="flex h-[24px] w-full min-w-0 items-center gap-[7px] rounded-[6px] border border-input-border bg-raised pr-7 pl-[7px] text-[13px] text-fg shadow-[0_0.5px_1px_rgb(0_0_0/0.12)] peer-focus-visible:border-accent peer-focus-visible:shadow-[0_0_0_3px_var(--accent-soft)] dark:bg-fill-strong"
        >
          {icon ? (
            <img src={icon} alt="" className="size-4 shrink-0" data-browser-icon draggable={false} />
          ) : (
            <Globe className="size-[15px] shrink-0 text-fg-3" strokeWidth={1.8} />
          )}
          <span className={cx('truncate', missing && 'text-fg-2')}>{name}</span>
          {value === 'system' && systemName && <span className="-ml-1 shrink-0 truncate text-fg-3">({systemName})</span>}
        </div>
        <span className="pointer-events-none absolute top-[3px] right-[3px] flex h-[18px] w-[16px] items-center justify-center rounded-[4px] bg-accent text-white">
          <ChevronsUpDown className="size-3" strokeWidth={2.4} />
        </span>
      </div>
      <div className="mt-1.5 text-[11.5px] leading-snug text-fg-3">Open Site, WP Admin, Mailpit and environment links. Right-click or ⌥-click one to pick a browser just once.</div>
      {missing && (
        <div className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-snug text-fg-2" data-browser-hint="missing">
          <Info className="mt-px size-3.5 shrink-0 text-orange" strokeWidth={2} />
          <span>{name} isn’t installed: sites open in the default browser.</span>
        </div>
      )}
      {!missing && value !== 'system' && isGeckoBrowser(value) && (
        <div className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-snug text-fg-2" data-browser-hint="gecko">
          <Info className="mt-px size-3.5 shrink-0 text-accent" strokeWidth={2} />
          <span>
            {name} keeps its own certificate store: *.ddev.site may show a certificate warning unless mkcert’s CA is installed for {name} too.
          </span>
        </div>
      )}
    </Field>
  );
}

/** A kept answer comes back at once; past this, main is reading the login shell (up to 15 s): say so. */
const SHELL_READ_NOTICE_MS = 250;

/**
 * Settings › Runtime › Node and npm (T94): where main found them in the PATH of host commands (the login shell's,
 * read at launch), as display strings; Read Again asks the login shell again. Nothing is sent but that flag. While
 * main reads the shell (the one re-read after a launch read that timed out, or Read Again), the row says so.
 */
function NodeToolsRow() {
  const [view, setView] = useState<HostToolsView>();
  const [busy, setBusy] = useState(true);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  const read = async (readAgain: boolean) => {
    setBusy(true);
    const notice = setTimeout(() => setReading(true), SHELL_READ_NOTICE_MS);
    try {
      setView(await (readAgain ? api.settings.hostTools({ readAgain: true }) : api.settings.hostTools()));
      setError(undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      clearTimeout(notice);
      setReading(false);
      setBusy(false);
    }
  };
  useEffect(() => {
    void read(false);
  }, []);

  // Found tools grouped by folder (node and npm usually share one), then the missing ones.
  const found = new Map<string, HostToolView[]>();
  for (const t of view?.tools ?? []) if (t.dir) found.set(t.dir, [...(found.get(t.dir) ?? []), t]);
  const missing = view?.tools.filter((t) => !t.dir) ?? [];
  const label = (t: HostToolView) => (t.version ? `${t.name} ${t.version}` : t.name);

  return (
    <Row label="Node and npm">
      <div
        className="flex items-center gap-3 py-0.5"
        data-host-tools={reading ? 'reading' : busy ? 'loading' : view ? 'ready' : 'error'}
        data-host-tools-source={reading ? undefined : view?.source}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          {reading && (
            <span className="inline-flex items-center gap-1.5 text-fg-2" data-host-tools-reading>
              <Spinner />
              Reading your shell’s PATH…
            </span>
          )}
          {!view && !busy && error && <div className="text-[12px] text-red">{error}</div>}
          {!reading && [...found].map(([dir, tools]) => (
            <div key={dir} className="min-w-0" data-host-tool-dir>
              <span className="inline-flex items-center gap-1.5">
                <StatusDot state="running" className="size-[7px]" />
                <span className="tabular">{tools.map(label).join(' · ')}</span>
              </span>
              <div className="selectable truncate pl-[13px] font-mono text-[11.5px] text-fg-2" title={dir}>
                {dir}
              </div>
            </div>
          ))}
          {!reading && missing.length > 0 && (
            <div data-host-tool-missing={missing.map((t) => t.name).join(' ')}>
              <span className="inline-flex items-center gap-1.5">
                <StatusDot state="error" className="size-[7px]" />
                {found.size ? `${missing.map((t) => t.name).join(' and ')} not found` : 'Not found'}
              </span>
              <div className="mt-0.5 pl-[13px] text-[11.5px] leading-snug text-fg-3">{HOST_TOOLS_HINT}</div>
            </div>
          )}
          {!reading && view?.note && (
            <div className="text-[11.5px] leading-snug text-fg-3" data-host-tools-note>
              {`Login shell’s PATH not used (${view.note}): searched Navette’s default folders.`}
            </div>
          )}
        </div>
        <Button size="sm" onClick={() => void read(true)} loading={busy && !!view && !reading} disabled={busy} title="Read PATH from your login shell again">
          Read Again
        </Button>
      </div>
    </Row>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[150px_1fr] items-start gap-4">
      <div className="pt-1 text-right text-[13px] text-fg-2">{label}</div>
      <div className="min-w-0">
        {children}
        {hint && <div className="mt-1.5 text-[11.5px] leading-snug text-fg-3">{hint}</div>}
      </div>
    </div>
  );
}

function HostingTab({ onOpenConnections }: { onOpenConnections: () => void }) {
  return (
    <div className="space-y-5">
      <WpeApiSection />
      <div className="rounded-[8px] bg-fill px-3 py-2.5 text-[12px] leading-snug text-fg-2" data-hosting-ssh-note>
        SSH to WP Engine uses Navette’s own key by default, offered by 1Password’s SSH agent (Navette never copies a private key). Check it in{' '}
        <button type="button" className="font-medium text-accent hover:underline" onClick={onOpenConnections}>
          Connections
        </button>
        , and make sure its public key is registered in WP Engine’s User Portal › SSH Keys.
      </div>
    </div>
  );
}
