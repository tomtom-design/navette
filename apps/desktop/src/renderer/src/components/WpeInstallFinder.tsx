/*
 * "Find on WP Engine…" next to an install name field (New Site, Add/Edit Environment, T60): the WP Engine
 * API's installs (main's cached list), searchable by install name, WP Engine site or domain. Ordering, the
 * "already added" rows and what a pick fills are pure helpers (shared/wpe-install-list.ts). Without the API,
 * a one-line hint links to Settings › Hosting.
 */
import { Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { WpeInstallChoice } from '../../../shared/types';
import { wpeProblem } from '../../../shared/wpe';
import { filterInstallRows, installRows, pickable } from '../../../shared/wpe-install-list';
import type { InstallListContext, InstallRow } from '../../../shared/wpe-install-list';
import { ApiError, api, errorMessage } from '../lib/api';
import { count } from '../lib/format';
import { envTone } from './EnvironmentCard';
import { Badge, Button, cx, Spinner, TextField } from './ui';
import { HostingLink, WpeSuggestHint } from './WpeSuggestions';

/** `undefined` until main answered (status reads the settings file: no API call). */
function useWpeConfigured(): boolean | undefined {
  const [configured, setConfigured] = useState<boolean>();
  useEffect(() => {
    let live = true;
    api.wpengine.status().then(
      (s) => live && setConfigured(s.configured),
      () => live && setConfigured(false),
    );
    return () => {
      live = false;
    };
  }, []);
  return configured;
}

/**
 * The install name field with "Find on WP Engine…" beside it (API configured) or a hint below it (not
 * configured), and the list the button opens. `context`: the site the environment belongs to (Add/Edit
 * Environment), so its WP Engine site comes first and its other environments' installs can't be picked.
 */
export function WpeInstallFinder({
  field,
  selected,
  context,
  initiallyOpen = false,
  onChoose,
}: {
  field: ReactNode;
  selected: string;
  context?: InstallListContext;
  initiallyOpen?: boolean;
  onChoose: (install: WpeInstallChoice) => void;
}) {
  const configured = useWpeConfigured();
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <>
      <div className="flex items-center gap-1.5">
        {field}
        {configured && (
          <Button size="sm" icon={Search} onClick={() => setOpen((v) => !v)} aria-expanded={open} data-find-on-wpe>
            Find on WP Engine…
          </Button>
        )}
      </div>
      {configured === false && <WpeSuggestHint className="mt-1.5" purpose="find the install" />}
      {configured && open && (
        <InstallList
          selected={selected}
          context={context}
          onChoose={(i) => {
            onChoose(i);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

type Load = { kind: 'loading' } | { kind: 'ready'; installs: WpeInstallChoice[] } | { kind: 'error'; code?: string; message: string };

/** Every install the WP Engine API user sees, filtered locally (one cached call per opening, none per keystroke). */
function InstallList({ selected, context, onChoose }: { selected: string; context?: InstallListContext; onChoose: (i: WpeInstallChoice) => void }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [filter, setFilter] = useState('');
  const fetchInstalls = useCallback(() => {
    setLoad({ kind: 'loading' });
    api.wpengine.listInstalls().then(
      (installs) => setLoad({ kind: 'ready', installs }),
      (err: unknown) => setLoad({ kind: 'error', ...(err instanceof ApiError && err.code ? { code: err.code } : {}), message: errorMessage(err) }),
    );
  }, []);
  useEffect(() => fetchInstalls(), [fetchInstalls]);

  const rows = useMemo(() => (load.kind === 'ready' ? installRows(load.installs, context) : []), [load, context]);
  const shown = filterInstallRows(rows, filter);
  const ownCount = shown.filter((r) => r.ownSite).length;
  const grouped = !!context && ownCount > 0;

  return (
    <div className="mt-2 overflow-hidden rounded-[8px] border border-card-border bg-card" data-wpe-install-list={load.kind}>
      {load.kind === 'error' ? (
        <ListError code={load.code} message={load.message} onRetry={fetchInstalls} />
      ) : load.kind === 'loading' ? (
        <div className="flex items-center gap-2 px-3 py-2.5 text-[12px] text-fg-2">
          <Spinner className="size-3" /> Asking WP Engine…
        </div>
      ) : (
        <>
          <div className="border-b border-sep p-1.5">
            <TextField
              aria-label="Filter installs"
              placeholder={`Filter ${count(load.installs.length)} installs by name or domain`}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                // Inside a form: Enter picks the only match instead of submitting it.
                if (e.key !== 'Enter') return;
                e.preventDefault();
                const only = shown.filter(pickable);
                if (only.length === 1) onChoose(only[0]!.install);
              }}
            />
          </div>
          <div className="scroll-thin max-h-[204px] overflow-y-auto">
            {shown.length === 0 && <div className="px-3 py-2.5 text-[12px] text-fg-2">No install matches.</div>}
            {shown.map((r, n) => (
              <div key={r.install.name}>
                {grouped && (n === 0 || n === ownCount) && <GroupLabel>{n === 0 ? 'This site on WP Engine' : 'Other installs'}</GroupLabel>}
                <InstallItem row={r} selected={r.install.name === selected} last={n === shown.length - 1} onChoose={() => onChoose(r.install)} />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <div className="border-b border-sep bg-fill/60 px-3 py-[3px] text-[10.5px] font-semibold tracking-[0.04em] text-fg-3 uppercase">{children}</div>;
}

function InstallItem({ row: r, selected, last, onChoose }: { row: InstallRow; selected: boolean; last: boolean; onChoose: () => void }) {
  const i = r.install;
  const disabled = !pickable(r);
  return (
    <button
      type="button"
      onClick={onChoose}
      disabled={disabled}
      data-wpe-install={i.name}
      className={cx(
        'flex w-full items-center gap-2.5 px-3 py-[7px] text-left',
        !last && 'border-b border-sep',
        disabled ? 'cursor-default' : selected ? 'bg-accent-soft' : 'hover:bg-fill',
      )}
    >
      <span className={cx('min-w-0 flex-1', disabled && 'opacity-55')}>
        <span className="flex items-center gap-2">
          <span className="font-mono text-[12px] font-semibold">{i.name}</span>
          {i.environment && (
            <Badge tone={envTone(i.environment)} className="tracking-[0.04em] uppercase">
              {i.environment}
            </Badge>
          )}
          {r.best && <span className="text-[11px] font-medium text-accent">Best match</span>}
          {r.addedAs && (
            <span className="truncate text-[11px] text-fg-2" title={`Already added as ${r.addedAs}`}>
              Already added
            </span>
          )}
        </span>
        <span className="block truncate text-[11.5px] text-fg-2">
          {i.siteName ? `${i.siteName} · ` : ''}
          {i.primaryDomain ?? 'No domain'}
          {r.linkedTo && <span className="text-fg-3"> · linked to {r.linkedTo}</span>}
        </span>
      </span>
    </button>
  );
}

function ListError({ code, message, onRetry }: { code: string | undefined; message: string; onRetry: () => void }) {
  const p = wpeProblem(code);
  return (
    <div className="flex items-start gap-3 px-3 py-2.5 text-[12px]" data-wpe-install-error={code ?? 'failed'} title={message}>
      <div className="min-w-0 flex-1 leading-snug">
        <div className="font-medium text-red">{p.title === 'Something went wrong' ? message : p.title}</div>
        <div className="mt-0.5 text-fg-2">
          {p.fix}
          {p.settings && (
            <>
              {' '}
              Open <HostingLink />.
            </>
          )}
        </div>
      </div>
      <Button size="sm" onClick={onRetry}>
        Try Again
      </Button>
    </div>
  );
}
