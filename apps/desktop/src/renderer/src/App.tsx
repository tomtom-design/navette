import { AlertCircle, CheckCircle2, Download, Info, Layers, PanelLeft, Plus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AboutSheet } from './components/AboutSheet';
import { ActivityDrawer } from './components/ActivityDrawer';
import { BackupsSheet } from './components/Backups';
import { DatabaseImportAlert } from './components/Database';
import { DeleteSiteSheet } from './components/DeleteSiteSheet';
import { DeploySheet } from './components/DeploySheet';
import { EnvironmentSheet } from './components/EnvironmentSheet';
import { ImportSheet } from './components/ImportSheet';
import { LoginAsSheet } from './components/LoginAsSheet';
import { LogViewerSheet } from './components/LogViewerSheet';
import { NewSiteSheet } from './components/NewSiteSheet';
import { FirstRunChecklist, MainPrerequisiteBanner } from './components/Prerequisites';
import { QuickOpen } from './components/QuickOpen';
import { ReleaseNotesSheet, UpdateNotesSheet, WhatsNewSheet } from './components/ReleaseNotes';
import { RuntimeSheet } from './components/RuntimeSheet';
import { SettingsSheet } from './components/SettingsSheet';
import { SetupSheet } from './components/SetupSheet';
import { Sidebar } from './components/Sidebar';
import { SiteHeaderToolbar, SiteView } from './components/SiteView';
import { SiteUpdatesSheet, UpdatesOverviewSheet } from './components/SiteUpdates';
import { SyncSheet } from './components/SyncSheet';
import { Badge, Button, cx, EmptyState, IconButton, Spinner } from './components/ui';
import { bootstrap, openNewSite } from './lib/actions';
import { errorMessage } from './lib/api';
import { installDebugHook } from './lib/debug';
import { closeOverSheet, dismissToast, setState, useStore } from './lib/store';
import { installScreenshotDriver } from './lib/screenshot';
import { prerequisitesNeedAttention } from '../../shared/prerequisites';

export function App() {
  const [fatal, setFatal] = useState<string>();
  const sitesLoaded = useStore((s) => s.sitesLoaded);
  const sites = useStore((s) => s.sites);
  const site = useStore((s) => s.sites.find((x) => x.id === s.selectedSiteId));
  const sheet = useStore((s) => s.sheet);
  const overSheet = useStore((s) => s.overSheet);
  const quickOpen = useStore((s) => s.quickOpen);
  const activityOpen = useStore((s) => s.activity.open);
  const sidebarHidden = useStore((s) => s.sidebarHidden);
  const info = useStore((s) => s.info);
  // T148: the first-run checklist, once health answered with a problem; gone when all is green.
  const checklist = useStore((s) => prerequisitesNeedAttention(s.health));
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    bootstrap()
      .then(() => {
        installScreenshotDriver();
        installDebugHook();
      })
      .catch((err: unknown) => setFatal(errorMessage(err)));
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setScrolled(false);
  }, [site?.id]);

  // Demo is unmistakable: the window title (and the Window menu / Mission Control) says so too.
  useEffect(() => {
    if (info) document.title = info.backend === 'demo' ? 'Navette (demo)' : 'Navette';
  }, [info]);

  if (fatal) {
    return (
      <div className="flex h-full items-center justify-center bg-bg">
        <EmptyState icon={AlertCircle} title="Navette could not load">
          {fatal}
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="flex h-full">
      {info?.screenshotMode && <FakeTrafficLights />}
      {!sidebarHidden && <Sidebar />}
      <main className="flex min-w-0 flex-1 flex-col border-l border-sep bg-bg">
        <header className={cx('drag flex h-[52px] shrink-0 items-center gap-2 pr-3', sidebarHidden ? 'pl-[84px]' : 'pl-4', scrolled && 'border-b border-sep')}>
          {sidebarHidden && <IconButton icon={PanelLeft} label="Show sidebar (⌃⌘S)" onClick={() => setState({ sidebarHidden: false })} />}
          <div className={cx('flex min-w-0 flex-1 items-center gap-2 transition-opacity duration-150', scrolled ? 'opacity-100' : 'opacity-0')}>
            {site && <span className="truncate text-[13px] font-semibold">{site.name}</span>}
          </div>
          {info?.backend === 'demo' && (
            <Badge tone="orange" className="mr-1">
              Demo: nothing is real
            </Badge>
          )}
          {site && <SiteHeaderToolbar site={site} />}
        </header>
        <div ref={scrollRef} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 64)} className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {!sitesLoaded ? (
            <div className="flex h-full items-center justify-center">
              <Spinner className="size-5" />
            </div>
          ) : sites.length === 0 ? (
            <EmptyState
              icon={Layers}
              title="Bring your sites over"
              // T148: what Navette needs on this Mac, each item with its status, while something needs attention.
              footer={checklist ? <FirstRunChecklist /> : undefined}
              actions={
                <>
                  <Button size="lg" variant="primary" icon={Download} onClick={() => setState({ sheet: { kind: 'import' } })}>
                    Import from Local…
                  </Button>
                  <Button size="lg" icon={Plus} onClick={() => openNewSite()}>
                    New Site…
                  </Button>
                </>
              }
            >
              Navette reads Local’s site list, then copies each site you set up into your Sites folder. Local’s folder stays untouched as a frozen
              backup, so Local keeps working while you switch.
            </EmptyState>
          ) : (
            <>
              {/* T148: while the health check reports a problem (DDEV, Docker, mkcert), above the site. */}
              <MainPrerequisiteBanner className="mx-auto w-full max-w-[980px] px-8 pt-5" />
              {site ? (
                <SiteView site={site} />
              ) : (
                <EmptyState icon={Layers} title="Select a site">
                  Pick a site in the sidebar or press ⌘K.
                </EmptyState>
              )}
            </>
          )}
        </div>
        {activityOpen && <ActivityDrawer />}
      </main>

      {sheet?.kind === 'sync' && <SyncSheet key={`${sheet.siteId}:${sheet.direction}:${sheet.envId ?? ''}`} siteId={sheet.siteId} direction={sheet.direction} envId={sheet.envId} autoPreview={sheet.autoPreview} />}
      {sheet?.kind === 'import' && <ImportSheet />}
      {sheet?.kind === 'settings' && <SettingsSheet tab={sheet.tab} />}
      {sheet?.kind === 'about' && <AboutSheet back={sheet.back} />}
      {sheet?.kind === 'env' && <EnvironmentSheet key={sheet.envId ?? 'new'} siteId={sheet.siteId} envId={sheet.envId} findInstall={sheet.findInstall} />}
      {sheet?.kind === 'setup' && <SetupSheet key={`${sheet.siteId}:${sheet.reimport ? 'reimport' : 'setup'}`} siteId={sheet.siteId} reimport={sheet.reimport} />}
      {sheet?.kind === 'runtime' && <RuntimeSheet key={sheet.siteId} siteId={sheet.siteId} mode={sheet.mode} />}
      {sheet?.kind === 'new-site' && <NewSiteSheet mode={sheet.mode} />}
      {sheet?.kind === 'deploy' && <DeploySheet key={`${sheet.siteId}:${sheet.envId}`} siteId={sheet.siteId} envId={sheet.envId} />}
      {sheet?.kind === 'job-log' && <LogViewerSheet key={sheet.jobId} jobId={sheet.jobId} />}
      {sheet?.kind === 'delete' && <DeleteSiteSheet key={sheet.siteId} siteId={sheet.siteId} />}
      {sheet?.kind === 'login-as' && <LoginAsSheet key={sheet.siteId} siteId={sheet.siteId} />}
      {sheet?.kind === 'release-notes' && <ReleaseNotesSheet back={sheet.back} />}
      {sheet?.kind === 'whats-new' && <WhatsNewSheet {...(sheet.from ? { from: sheet.from } : {})} />}
      {sheet?.kind === 'update-notes' && <UpdateNotesSheet back={sheet.back} />}
      {sheet?.kind === 'site-updates' && <SiteUpdatesSheet key={sheet.siteId} siteId={sheet.siteId} {...(sheet.back ? { back: sheet.back } : {})} />}
      {sheet?.kind === 'updates-overview' && <UpdatesOverviewSheet />}
      {sheet?.kind === 'db-import' && <DatabaseImportAlert key={sheet.choice.id} siteId={sheet.siteId} choice={sheet.choice} />}
      {sheet?.kind === 'backups' && <BackupsSheet key={sheet.siteId} siteId={sheet.siteId} />}
      {/* Over the sheet above, which stays mounted with its edits (T112: a Test Connection's log over the environment sheet). */}
      {sheet && overSheet?.kind === 'job-log' && <LogViewerSheet key={`over:${overSheet.jobId}`} jobId={overSheet.jobId} onClose={closeOverSheet} />}
      {quickOpen && !sheet && <QuickOpen />}
      <Toasts />
    </div>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[340px] flex-col gap-2">
      {toasts.map((t) => {
        const Icon = t.kind === 'error' ? AlertCircle : t.kind === 'success' ? CheckCircle2 : Info;
        return (
          <div
            key={t.id}
            className="anim-toast pointer-events-auto flex items-start gap-2.5 rounded-[10px] border border-card-border bg-raised/95 px-3 py-2.5 shadow-[0_8px_30px_rgb(0_0_0/0.16)] backdrop-blur-xl"
          >
            <Icon className={cx('mt-px size-4 shrink-0', t.kind === 'error' ? 'text-red' : t.kind === 'success' ? 'text-green' : 'text-accent')} strokeWidth={2} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold">{t.title}</div>
              {t.message && <div className="mt-0.5 text-[12px] leading-snug text-fg-2">{t.message}</div>}
              {t.action && (
                <Button
                  size="sm"
                  className="mt-2"
                  onClick={() => {
                    dismissToast(t.id);
                    t.action!.run();
                  }}
                  data-toast-action
                >
                  {t.action.label}
                </Button>
              )}
            </div>
            <button className="rounded p-0.5 text-fg-3 hover:text-fg-2" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
              <X className="size-3" strokeWidth={2.5} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** capturePage() cannot see the native traffic lights: draw stand-ins in screenshot mode only. */
function FakeTrafficLights() {
  return (
    <div className="pointer-events-none fixed top-[19px] left-[19px] z-[70] flex gap-[8px]">
      {['#ff5f57', '#febc2e', '#28c840'].map((c) => (
        <span key={c} className="size-[12px] rounded-full" style={{ background: c, boxShadow: 'inset 0 0 0 0.5px rgb(0 0 0 / 0.12)' }} />
      ))}
    </div>
  );
}
