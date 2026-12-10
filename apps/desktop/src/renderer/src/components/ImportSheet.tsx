import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Download, FolderSearch, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ImportApplyResult, LocalImportPlan, LocalImportPlanItem } from '../../../shared/types';
import { initialImportChoices, wantsWpeSuggestions } from '../../../shared/wpe-suggest';
import type { ImportWpeChoice, WpeSuggestionChoice, WpeSuggestStatus } from '../../../shared/wpe-suggest';
import { selectSite } from '../lib/actions';
import { ApiError, api, errorMessage } from '../lib/api';
import { plural, relativeTime, tildify } from '../lib/format';
import { setState, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { Badge, Button, Checkbox, CloseButton, cx, Sheet, SheetFooter, Spinner } from './ui';
import { DEFAULT_SITES_ROOT } from '../../../shared/adopt';
import { Banner } from './SyncSheet';
import { ChosenWpeEnvironments, ImportWpeSuggestionsRow, WpeSuggestFailed, WpeSuggestHint } from './WpeSuggestions';

/** WP Engine API suggestions for the sites Local gave no environment: asked after the plan shows, never blocking. */
type WpeLoad = { state: 'idle' } | { state: 'loading' } | WpeSuggestStatus;

const ENV_SHORT: Record<string, string> = { production: 'prod', staging: 'stg', development: 'dev' };

export function ImportSheet() {
  const close = () => setState({ sheet: undefined });
  const [plan, setPlan] = useState<LocalImportPlan>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string>();
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<ImportApplyResult>();
  const [wpe, setWpe] = useState<WpeLoad>({ state: 'idle' });
  /** Installs chosen from the WP Engine suggestions, by Local site id (high-confidence matches preselected). */
  const [choices, setChoices] = useState<Record<string, WpeSuggestionChoice>>({});
  /** Bumped by each scan and by Import: a late answer of an older one is ignored. */
  const loads = useRef(0);

  const suggest = useCallback(async (seq: number) => {
    setWpe({ state: 'loading' });
    let next: WpeLoad;
    let p: LocalImportPlan | undefined;
    try {
      const r = await api.import.wpeSuggestions();
      next = r.status;
      p = r.plan;
    } catch (err) {
      next = { state: 'failed', code: (err instanceof ApiError && err.code) || 'WPE_API_FAILED', message: errorMessage(err) };
    }
    if (seq !== loads.current) return;
    if (p) {
      const creatable = new Set(p.items.filter((i) => i.action === 'create').map((i) => i.localSiteId));
      setPlan(p);
      setSelected((sel) => new Set([...sel].filter((id) => creatable.has(id))));
      setChoices(initialImportChoices(p));
    }
    setWpe(next);
  }, []);

  const load = useCallback(async () => {
    const seq = ++loads.current;
    setLoading(true);
    setError(undefined);
    setChoices({});
    setWpe({ state: 'idle' });
    try {
      const p = await api.import.planLocal();
      if (seq !== loads.current) return;
      setPlan(p);
      setSelected(new Set(p.items.filter((i) => i.action === 'create').map((i) => i.localSiteId)));
      if (p.items.some(wantsWpeSuggestions)) void suggest(seq);
    } catch (err) {
      if (seq === loads.current) setError(errorMessage(err));
    } finally {
      if (seq === loads.current) setLoading(false);
    }
  }, [suggest]);

  useEffect(() => {
    void load();
  }, [load]);

  const creatable = useMemo(() => plan?.items.filter((i) => i.action === 'create') ?? [], [plan]);
  /** New sites first (what Import acts on, with their WP Engine suggestions), then the others; plan order within. */
  const rows = useMemo(() => [...(plan?.items ?? [])].sort((a, b) => Number(b.action === 'create') - Number(a.action === 'create')), [plan]);
  const allSelected = creatable.length > 0 && creatable.every((i) => selected.has(i.localSiteId));
  const withoutEnvs = creatable.some((i) => i.environments.length === 0);
  /** The choices sent with Import: selected sites only. */
  const chosen: ImportWpeChoice[] = [...selected].flatMap((id) => {
    const c = choices[id];
    return c?.installs.length ? [{ localSiteId: id, ...c }] : [];
  });

  const apply = async () => {
    loads.current++; // suggestions still on their way are not wanted any more
    setApplying(true);
    setError(undefined);
    try {
      const r = await api.import.applyLocal([...selected], chosen.length ? chosen : undefined);
      setResult(r);
      if (r.created[0]) selectSite(r.created[0].id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.import} width={900} label="Import from Local">
      <div className="flex shrink-0 items-start gap-3.5 border-b border-sep px-5 pt-4 pb-3.5">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-accent-soft text-accent">
          <Download className="size-5" strokeWidth={1.9} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">Import from Local</div>
          <div className="text-[12.5px] text-fg-2">
            Importing only reads Local’s data. When you set a site up, Navette copies it into your Sites folder; Local’s folder stays untouched as a frozen
            backup, so Local keeps working.
          </div>
        </div>
        <Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => void load()} disabled={loading || applying}>
          Rescan
        </Button>
        <CloseButton onClick={close} />
      </div>

      {result ? (
        <ResultView result={result} />
      ) : loading ? (
        <div className="flex min-h-[320px] flex-1 flex-col items-center justify-center gap-3 text-center">
          <Spinner className="size-6" />
          <div className="text-[14px] font-semibold">Reading Local’s sites…</div>
          <div className="text-[12px] text-fg-2">sites.json, push/pull history and logs (read-only)</div>
        </div>
      ) : error && !plan ? (
        <div className="flex min-h-[260px] flex-1 flex-col items-center justify-center gap-3 px-10 text-center">
          <FolderSearch className="size-8 text-fg-3" strokeWidth={1.5} />
          <div className="text-[14px] font-semibold">Local’s data could not be read</div>
          <div className="max-w-[520px] text-[12.5px] text-fg-2">{error}</div>
        </div>
      ) : plan ? (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {plan.warnings.length > 0 && (
            <div className="space-y-1.5 px-5 pt-3">
              {plan.warnings.map((w, i) => (
                <Banner key={i} level="warn" message={w} />
              ))}
            </div>
          )}
          {creatable.length === 0 && (
            <div className="mx-5 mt-3 flex items-center gap-2.5 rounded-[8px] bg-green-soft px-3 py-2 text-[12.5px]">
              <CheckCircle2 className="size-4 text-green" strokeWidth={2} />
              All {plan.items.length} Local sites are already in Navette. Rescan after creating sites in Local.
            </div>
          )}
          {withoutEnvs && wpe.state === 'not-configured' && <WpeSuggestHint className="mx-5 mt-3" />}
          {withoutEnvs && wpe.state === 'failed' && <WpeSuggestFailed code={wpe.code} message={wpe.message} className="mx-5 mt-3" />}
          <table className="mt-2 w-full border-collapse text-[12.5px]">
            <thead className="sticky top-0 z-10 bg-bg/95 backdrop-blur">
              <tr className="h-[30px] border-b border-sep text-left text-[11px] font-semibold text-fg-2">
                <th className="w-[44px] pl-5">
                  <Checkbox
                    checked={allSelected}
                    disabled={creatable.length === 0}
                    onChange={(v) => setSelected(v ? new Set(creatable.map((i) => i.localSiteId)) : new Set())}
                  />
                </th>
                <th className="font-semibold">Site</th>
                <th className="w-[54px] font-semibold">PHP</th>
                <th className="w-[92px] font-semibold">Database</th>
                <th className="w-[250px] font-semibold">WP Engine environments</th>
                <th className="w-[150px] pr-5 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <ImportRow
                  key={item.localSiteId}
                  item={item}
                  choice={choices[item.localSiteId]}
                  onChoice={(c) =>
                    setChoices((all) => {
                      const { [item.localSiteId]: _old, ...rest } = all;
                      return c ? { ...rest, [item.localSiteId]: c } : rest;
                    })
                  }
                  wpeLoading={wpe.state === 'loading'}
                  checked={selected.has(item.localSiteId)}
                  onCheck={(v) =>
                    setSelected((s) => {
                      const n = new Set(s);
                      if (v) n.add(item.localSiteId);
                      else n.delete(item.localSiteId);
                      return n;
                    })
                  }
                  expanded={expanded === item.localSiteId}
                  onToggle={() => setExpanded(expanded === item.localSiteId ? undefined : item.localSiteId)}
                />
              ))}
            </tbody>
          </table>
          {error && <Banner level="danger" message={error} className="mx-5 my-3" />}
        </div>
      ) : null}

      <SheetFooter
        left={
          plan && !result ? (
            <span>
              {tildify(plan.source.sitesJson)} · {plural(plan.summary.sites, 'site')} · {plan.summary.create} new · {plan.summary.skip} already imported
              {plan.summary.needsInstall ? ` · ${plural(plan.summary.needsInstall, 'install')} to confirm later` : ''}
            </span>
          ) : null
        }
      >
        {result ? (
          <Button size="lg" variant="primary" onClick={close} data-autofocus>
            Done
          </Button>
        ) : (
          <>
            <Button size="lg" onClick={close}>
              Cancel
            </Button>
            <Button size="lg" variant="primary" disabled={selected.size === 0 || loading} loading={applying} onClick={() => void apply()}>
              {selected.size ? `Import ${plural(selected.size, 'Site')}` : 'Import'}
            </Button>
          </>
        )}
      </SheetFooter>
    </Sheet>
  );
}

function ImportRow({
  item,
  choice,
  onChoice,
  wpeLoading,
  checked,
  onCheck,
  expanded,
  onToggle,
}: {
  item: LocalImportPlanItem;
  choice: WpeSuggestionChoice | undefined;
  onChoice: (choice: WpeSuggestionChoice | undefined) => void;
  wpeLoading: boolean;
  checked: boolean;
  onCheck: (v: boolean) => void;
  expanded: boolean;
  onToggle: () => void;
}) {
  const site = item.site;
  const canImport = item.action === 'create';
  const details = item.warnings.length + item.notes.length + (item.reason ? 1 : 0);
  return (
    <>
      <tr className={cx('h-[46px] border-b border-sep align-middle', !canImport && 'text-fg-2', expanded && 'bg-fill/50')}>
        <td className="pl-5">
          <Checkbox checked={checked} disabled={!canImport} onChange={onCheck} />
        </td>
        <td className="max-w-0 pr-3">
          <button className="flex w-full min-w-0 items-center gap-1.5 text-left" onClick={details ? onToggle : undefined}>
            {details > 0 ? (
              expanded ? (
                <ChevronDown className="size-3 shrink-0 text-fg-3" strokeWidth={2.4} />
              ) : (
                <ChevronRight className="size-3 shrink-0 text-fg-3" strokeWidth={2.4} />
              )
            ) : (
              <span className="w-3 shrink-0" />
            )}
            <span className="min-w-0">
              <span className={cx('block truncate font-medium', canImport && 'text-fg')}>{item.localName}</span>
              <span className="block truncate font-mono text-[11px] text-fg-3">{tildify(site.root)}</span>
            </span>
          </button>
        </td>
        <td className="tabular">{site.runtime.php}</td>
        <td className="whitespace-nowrap">
          {site.runtime.database.type === 'mysql' ? 'MySQL' : 'MariaDB'} {site.runtime.database.version}
        </td>
        <td className="pr-3">
          <div className="flex flex-wrap gap-1">
            {item.environments.length === 0 ? (
              canImport && choice?.installs.length ? (
                <ChosenWpeEnvironments item={item} choice={choice} />
              ) : canImport && wpeLoading ? (
                <span className="inline-flex items-center gap-1.5 text-fg-3" data-wpe-loading>
                  <Spinner className="size-3 text-fg-3" />
                  Checking WP Engine…
                </span>
              ) : (
                <span className="text-fg-3">None</span>
              )
            ) : (
              item.environments.map((e) => (
                <span
                  key={e.envId}
                  title={e.lastEvent ? `Last ${e.lastEvent.direction} ${relativeTime(e.lastEvent.at)}` : undefined}
                  className={cx(
                    'inline-flex h-[20px] items-center gap-1 rounded-[5px] border px-1.5 text-[11px]',
                    e.install ? 'border-card-border bg-card' : 'border-orange-dot/40 bg-orange-soft/60',
                  )}
                >
                  <span className="text-fg-2">{ENV_SHORT[e.name] ?? e.name}</span>
                  <span className={cx('font-mono', e.install ? 'text-fg' : 'text-orange')}>{e.install ?? '?'}</span>
                </span>
              ))
            )}
          </div>
        </td>
        <td className="pr-5">
          <div className="flex items-center gap-1.5">
            {item.action === 'create' && <Badge tone="accent">New</Badge>}
            {item.action === 'skip' && <Badge>Already imported</Badge>}
            {item.action === 'conflict' && <Badge tone="orange">Conflict</Badge>}
            {item.action === 'error' && <Badge tone="red">Error</Badge>}
            {item.warnings.length > 0 && (
              <span className="inline-flex items-center gap-0.5 text-[11px] text-yellow" title={item.warnings.join('\n')}>
                <AlertTriangle className="size-3" strokeWidth={2.2} />
                {item.warnings.length}
              </span>
            )}
          </div>
        </td>
      </tr>
      {canImport && wantsWpeSuggestions(item) && <ImportWpeSuggestionsRow item={item} choice={choice} onChoice={onChoice} dimmed={!checked} />}
      {expanded && (
        <tr className="border-b border-sep bg-fill/50">
          <td />
          <td colSpan={5} className="pr-5 pb-3 pl-[18px]">
            <ul className="space-y-1 text-[12px]">
              {item.reason && <li className="text-fg-2">{item.reason}</li>}
              {item.warnings.map((w, i) => (
                <li key={`w${i}`} className="flex gap-1.5">
                  <AlertTriangle className="mt-[2px] size-3 shrink-0 text-yellow" strokeWidth={2.2} />
                  {w}
                </li>
              ))}
              {item.notes.map((n, i) => (
                <li key={`n${i}`} className="text-fg-2">
                  {n}
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}

function ResultView({ result }: { result: ImportApplyResult }) {
  const sitesRoot = useStore((s) => s.settings?.sitesRoot) ?? DEFAULT_SITES_ROOT;
  return (
    <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center gap-2 px-10 py-8 text-center">
      <CheckCircle2 className="size-10 text-green" strokeWidth={1.6} />
      <div className="text-[16px] font-semibold">{result.created.length ? `Imported ${plural(result.created.length, 'site')}` : 'Nothing imported'}</div>
      <div className="max-w-[520px] text-[12.5px] text-fg-2">
        {result.created.length
          ? `They are in the sidebar under Not Set Up. Set one up to copy it into ${tildify(sitesRoot)} and run it with DDEV; Local’s folder stays untouched as a frozen backup.`
          : 'Every selected site was skipped.'}
        {result.skipped.length > 0 && ` ${plural(result.skipped.length, 'site')} skipped.`}
      </div>
    </div>
  );
}
