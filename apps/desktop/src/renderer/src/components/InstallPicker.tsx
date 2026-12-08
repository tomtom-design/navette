import { AlertTriangle, Check, Cloud, KeyRound, SearchX } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { WpeInstallChoice, WpeInstallLookup } from '../../../shared/types';
import { WPE_NOT_CONFIGURED, wpeProblem } from '../../../shared/wpe';
import { ApiError, api, errorMessage } from '../lib/api';
import { capitalize } from '../lib/format';
import { setState, toast, useStore } from '../lib/store';
import { envTone } from './EnvironmentCard';
import { Badge, Button, CloseButton, cx, Sheet, SheetFooter, Spinner } from './ui';

type Load = { kind: 'loading' } | { kind: 'ready'; lookup: WpeInstallLookup } | { kind: 'error'; code?: string; message: string };

/** "Find on WP Engine…": installs of the environment's WP Engine site (WP Engine API, through main), pick one. */
export function InstallPickerSheet({ siteId, envId }: { siteId: string; envId: string }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const env = site?.environments.find((e) => e.id === envId);
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [selected, setSelected] = useState<string>();
  const [saving, setSaving] = useState(false);
  const close = useCallback(() => setState({ sheet: undefined }), []);

  const fetchInstalls = useCallback(async () => {
    setLoad({ kind: 'loading' });
    try {
      const lookup = await api.wpengine.installs(siteId, envId);
      setLoad({ kind: 'ready', lookup });
      const best = lookup.installs.find((i) => i.recommended) ?? lookup.installs.find((i) => !i.usedBy);
      setSelected(best?.name);
    } catch (err) {
      setLoad({ kind: 'error', ...(err instanceof ApiError && err.code ? { code: err.code } : {}), message: errorMessage(err) });
    }
  }, [siteId, envId]);

  useEffect(() => {
    void fetchInstalls();
  }, [fetchInstalls]);

  const link = async (install: string) => {
    if (!site || !env || env.host.type !== 'wpengine') return;
    setSaving(true);
    try {
      await api.sites.update(site.id, { updateEnvironments: [{ id: env.id, patch: { host: { ...env.host, install } } }] });
      toast({ kind: 'success', title: `${capitalize(env.name)} linked to ${install}` }, 2600);
      close();
    } catch (err) {
      toast({ kind: 'error', title: 'Could not save the install name', message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  const openSettings = () => setState({ sheet: { kind: 'settings', tab: 'hosting' } });
  const installs = load.kind === 'ready' ? load.lookup.installs : [];
  const chosen = installs.find((i) => i.name === selected);

  return (
    <Sheet onClose={close} width={540} label="Find on WP Engine">
      <div className="flex shrink-0 items-start gap-3 border-b border-sep px-5 pt-4 pb-3.5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
          <Cloud className="size-[18px]" strokeWidth={1.8} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold">Find on WP Engine</div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-fg-2">
            Choose the install for
            {env && (
              <Badge tone={envTone(env.name)} className="uppercase tracking-[0.04em]">
                {env.name}
              </Badge>
            )}
            <span className="truncate">of {site?.name ?? 'this site'}</span>
          </div>
        </div>
        <CloseButton onClick={close} />
      </div>

      <div className="scroll-thin min-h-[232px] flex-1 overflow-y-auto px-5 py-4" data-install-picker={load.kind}>
        {load.kind === 'loading' && (
          <Centered icon={undefined} title="Asking WP Engine…">
            Listing the installs of this WP Engine site. 1Password may ask you to approve with Touch ID.
          </Centered>
        )}

        {load.kind === 'error' &&
          (load.code === WPE_NOT_CONFIGURED ? (
            <Centered
              icon={KeyRound}
              title="Connect the WP Engine API"
              actions={
                <Button variant="primary" onClick={openSettings}>
                  Open Settings…
                </Button>
              }
            >
              Navette looks up install names with your WP Engine API credentials. Add them once in Settings › Hosting.
            </Centered>
          ) : (
            <ErrorState code={load.code} message={load.message} onRetry={() => void fetchInstalls()} onSettings={openSettings} />
          ))}

        {load.kind === 'ready' && !load.lookup.wpeSiteId && (
          <Centered icon={SearchX} title="No WP Engine site to look up">
            Local didn’t record which WP Engine site {env ? capitalize(env.name).toLowerCase() : 'this environment'} belongs to. Type the install name on the card
            instead (WP Engine User Portal › Sites).
          </Centered>
        )}

        {load.kind === 'ready' && load.lookup.wpeSiteId && installs.length === 0 && (
          <Centered icon={SearchX} title="No installs found">
            WP Engine lists no install for this site. Check that the API user can access it, or type the install name on the card.
          </Centered>
        )}

        {installs.length > 0 && (
          <div role="radiogroup" aria-label="WP Engine installs" className="overflow-hidden rounded-[10px] border border-card-border bg-card shadow-[var(--card-shadow)]">
            {installs.map((i) => (
              <InstallRow key={i.name} install={i} selected={i.name === selected} onSelect={() => setSelected(i.name)} onChoose={() => void link(i.name)} />
            ))}
          </div>
        )}
        {installs.length > 0 && (
          <div className="mt-2.5 px-0.5 text-[11.5px] leading-snug text-fg-3">
            From the WP Engine API{installs[0]?.siteName ? ` · site “${installs[0].siteName}”` : ''}. Navette connects over SSH as{' '}
            <span className="font-mono">{chosen ? `${chosen.name}@${chosen.name}.ssh.wpengine.net` : 'install@install.ssh.wpengine.net'}</span>.
          </div>
        )}
      </div>

      <SheetFooter>
        <Button size="lg" onClick={close}>
          Cancel
        </Button>
        <Button size="lg" variant="primary" disabled={!chosen} loading={saving} onClick={() => chosen && void link(chosen.name)}>
          Use Install
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

function InstallRow({ install: i, selected, onSelect, onChoose }: { install: WpeInstallChoice; selected: boolean; onSelect: () => void; onChoose: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      onDoubleClick={onChoose}
      className={cx(
        'flex w-full items-center gap-3 border-b border-sep px-3.5 py-2.5 text-left last:border-b-0',
        selected ? 'bg-accent-soft' : 'hover:bg-fill',
      )}
    >
      <span
        className={cx(
          'flex size-4 shrink-0 items-center justify-center rounded-full border',
          selected ? 'border-accent bg-accent text-white' : 'border-input-border bg-input',
        )}
      >
        {selected && <Check className="size-2.5" strokeWidth={3.5} />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className={cx('font-mono text-[12.5px] font-semibold', i.usedBy && 'text-fg-2')}>{i.name}</span>
          {i.environment && (
            <Badge tone={envTone(i.environment)} className="uppercase tracking-[0.04em]">
              {i.environment}
            </Badge>
          )}
          {i.recommended && <span className="text-[11px] font-medium text-accent">Best match</span>}
        </div>
        <div className="mt-0.5 truncate text-[12px] text-fg-2">
          {i.primaryDomain ?? 'No domain'}
          {i.usedBy && <span className="text-fg-3"> · already linked to {i.usedBy}</span>}
        </div>
      </div>
    </button>
  );
}

function Centered({ icon: Icon, title, children, actions }: { icon: LucideIcon | undefined; title: string; children?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="flex min-h-[200px] flex-col items-center justify-center px-6 text-center">
      {Icon ? (
        <div className="mb-3 flex size-11 items-center justify-center rounded-[12px] bg-fill">
          <Icon className="size-[22px] text-fg-2" strokeWidth={1.7} />
        </div>
      ) : (
        <Spinner className="mb-3 size-6" />
      )}
      <div className="text-[13.5px] font-semibold">{title}</div>
      {children && <div className="mt-1 max-w-[400px] text-[12.5px] leading-snug text-fg-2">{children}</div>}
      {actions && <div className="mt-4 flex gap-2">{actions}</div>}
    </div>
  );
}

function ErrorState({ code, message, onRetry, onSettings }: { code: string | undefined; message: string; onRetry: () => void; onSettings: () => void }) {
  const p = wpeProblem(code);
  return (
    <Centered
      icon={AlertTriangle}
      title={p.title}
      actions={
        <>
          {p.settings && <Button onClick={onSettings}>Open Settings…</Button>}
          <Button variant="primary" onClick={onRetry}>
            Try Again
          </Button>
        </>
      }
    >
      {p.fix}
      <div className="selectable mt-2 text-[11.5px] break-words text-fg-3">{message}</div>
    </Centered>
  );
}
