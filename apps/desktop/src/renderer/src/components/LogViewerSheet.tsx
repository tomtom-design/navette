/*
 * Saved job log viewer (T70): a finished job's log as main saved it (Recent Syncs and the Activity drawer's
 * Show Log, also for jobs of an earlier launch). Asked by job id only (`logs.read`: its last 5,000 lines);
 * Copy and Reveal in Finder run in main (`logs.copy`, `logs.reveal`), which holds the file's path.
 * Search filters the lines (or only highlights them, "All Lines") as you type; ⌘F focuses it.
 * Over another sheet (T112: a Test Connection's log over the environment sheet), `onClose` closes only the log.
 */
import { AlertTriangle, Ban, Check, Copy, FileX2, FolderSearch, Search, X, XCircle } from 'lucide-react';
import { Fragment, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { FTP_TEST_JOB_KIND } from '../../../shared/ftp';
import { LOG_READ_MAX_LINES } from '../../../shared/job-logs';
import type { JobLogHeader, JobLogLevel, JobLogLine, JobLogView } from '../../../shared/job-logs';
import { runtimeProblem } from '../../../shared/runtime-problem';
import { isNothingToDo, syncDirectionOf, syncProblem } from '../../../shared/sync-view';
import { ApiError, api, errorMessage } from '../lib/api';
import { capitalize, clockTime, count, duration, plural, shortDate } from '../lib/format';
import { setState, toast, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { ProblemBox } from './SftpParts';
import { Button, CloseButton, cx, Segmented, Sheet, SheetFooter, Spinner } from './ui';

const LEVEL_TEXT: Record<JobLogLevel, string> = {
  debug: 'text-fg-3',
  info: 'text-fg',
  warn: 'text-yellow',
  error: 'text-red',
};

const LEVEL_TAG: Record<JobLogLevel, string> = {
  debug: 'text-fg-3',
  info: 'text-fg-3',
  warn: 'text-yellow',
  error: 'text-red',
};

const GONE = 'This log is no longer available.';

export function LogViewerSheet({ jobId, onClose }: { jobId: string; /** Over another sheet: close only this one (default: close the sheet). */ onClose?: () => void }) {
  const saved = useStore((s) => s.jobLogs[jobId]);
  const [view, setView] = useState<JobLogView | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string>();
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'matches' | 'all'>('matches');
  const [selection, setSelection] = useState(false);
  const [copying, setCopying] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const close = onClose ?? (() => setState({ sheet: undefined }));

  const gone = () => {
    setView(null);
    // Rotated or deleted: its Show Log buttons go too.
    setState((s) => {
      if (!s.jobLogs[jobId]) return {};
      const jobLogs = { ...s.jobLogs };
      delete jobLogs[jobId];
      return { jobLogs };
    });
  };

  useEffect(() => {
    let live = true;
    api.logs
      .read(jobId)
      .then((v) => {
        if (!live) return;
        if (v) setView(v);
        else gone();
      })
      .catch((err: unknown) => live && setLoadError(errorMessage(err)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per job
  }, [jobId]);

  // ⌘F: the search field (the sheet is modal: the window's own ⌘F has nothing else to find).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.altKey && !e.ctrlKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Copy copies the selection when there is one in the log, else the whole log.
  useEffect(() => {
    const onChange = () => {
      const sel = window.getSelection();
      const inside = !!sel && !sel.isCollapsed && !!bodyRef.current && bodyRef.current.contains(sel.anchorNode) && sel.toString().trim().length > 0;
      setSelection(inside);
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, []);

  const header = view?.header ?? saved;
  const lines = useMemo(() => view?.lines ?? [], [view]);
  const needle = useDeferredValue(query.trim().toLowerCase());
  const matching = useMemo(() => (needle ? lines.filter((l) => l.text.toLowerCase().includes(needle)) : lines), [lines, needle]);
  const shown = needle && mode === 'matches' ? matching : lines;

  // The end first (where a failure is), then the first match of a new search.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || !view) return;
    if (!needle) el.scrollTop = el.scrollHeight;
    else if (mode === 'matches') el.scrollTop = 0;
    else el.querySelector('mark')?.scrollIntoView({ block: 'center' });
  }, [view, needle, mode]);

  const copy = async () => {
    const text = selection ? (window.getSelection()?.toString() ?? '') : '';
    setCopying(true);
    try {
      const res = await api.logs.copy(jobId, text ? { selection: text } : undefined);
      toast({ kind: 'info', title: text ? 'Selection copied' : 'Log copied', message: plural(res.lines, 'line') }, 1800);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'JOB_LOG_NOT_FOUND') gone();
      else toast({ kind: 'error', title: 'Could not copy the log', message: errorMessage(err) });
    } finally {
      setCopying(false);
    }
  };

  const reveal = async () => {
    try {
      await api.logs.reveal(jobId);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'JOB_LOG_NOT_FOUND') gone();
      else toast({ kind: 'error', title: 'Could not show the log in Finder', message: errorMessage(err) });
    }
  };

  const phase = loadError ? 'error' : view === undefined ? 'loading' : view === null ? 'missing' : 'ready';

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['job-log']} width={820} label="Job Log">
      <div className="shrink-0 border-b border-sep px-5 pt-4 pb-3.5" data-job-log={phase}>
        <div className="flex items-center gap-3">
          <StatusTile header={header} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] leading-tight font-semibold" title={header?.title}>
              {header?.title ?? 'Job Log'}
            </div>
            <div className="truncate text-[12.5px] text-fg-2">{header ? subtitle(header) : ' '}</div>
          </div>
          <CloseButton onClick={close} />
        </div>
        {phase === 'ready' && header?.error && <ErrorBox header={header} />}
      </div>

      {phase === 'ready' ? (
        <>
          <div className="flex shrink-0 items-center gap-2.5 px-5 pt-3 pb-2">
            <SearchField inputRef={searchRef} value={query} onChange={setQuery} />
            {needle ? (
              <>
                <span className="tabular shrink-0 text-[12px] text-fg-2" data-log-matches={matching.length}>
                  {matching.length === 0 ? 'No matches' : `${plural(matching.length, 'matching line')}`}
                </span>
                <Segmented<'matches' | 'all'>
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'matches', label: 'Matches' },
                    { value: 'all', label: 'All Lines' },
                  ]}
                />
              </>
            ) : (
              <span className="tabular shrink-0 text-[12px] text-fg-3">{plural(lines.length, 'line')}</span>
            )}
          </div>
          <div className="px-5 pb-4">
            <div
              ref={bodyRef}
              // A failed job's box (up to four lines with a step timeout's server, T109) takes room from the lines, never the footer.
              className={`scroll-thin selectable ${header?.error ? 'h-[min(500px,calc(100vh-390px))]' : 'h-[min(500px,calc(100vh-330px))]'} min-h-[160px] overflow-y-auto rounded-[8px] border border-card-border bg-log py-1.5 font-mono text-[11.5px] leading-[19px]`}
              data-log-body
            >
              {shown.length === 0 ? (
                <div className="px-3 text-fg-3">{lines.length === 0 ? 'No output.' : 'No line matches.'}</div>
              ) : (
                shown.map((l, i) => <LogRow key={i} line={l} needle={needle} />)
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="flex h-[220px] flex-col items-center justify-center gap-2 px-10 text-center text-[13px] text-fg-2">
          {phase === 'loading' ? (
            <Spinner className="size-5" />
          ) : phase === 'missing' ? (
            <>
              <FileX2 className="size-6 text-fg-3" strokeWidth={1.6} />
              <p data-job-log-missing>{GONE}</p>
            </>
          ) : (
            <>
              <AlertTriangle className="size-6 text-red" strokeWidth={1.8} />
              <p>Could not read this log: {loadError}</p>
            </>
          )}
        </div>
      )}

      <SheetFooter
        left={
          phase === 'ready' && view?.truncated
            ? `Showing the last ${count(LOG_READ_MAX_LINES)} lines. Reveal in Finder for the whole log.`
            : phase === 'ready' && header?.endedAt
              ? `Saved ${shortDate(header.endedAt)} at ${clockTime(header.endedAt).slice(0, 5)}`
              : undefined
        }
      >
        {phase === 'ready' && (
          <>
            <Button icon={FolderSearch} onClick={() => void reveal()}>
              Reveal in Finder
            </Button>
            {/* Keeps the text selection: the button never takes it away on mouse down. */}
            <Button icon={Copy} loading={copying} onMouseDown={(e) => e.preventDefault()} onClick={() => void copy()}>
              {selection ? 'Copy Selection' : 'Copy All'}
            </Button>
          </>
        )}
        <Button variant="primary" onClick={close}>
          Done
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

function StatusTile({ header }: { header: JobLogHeader | undefined }) {
  // A sync with nothing to do (T93): neutral, not a failure.
  const status = header && isNothingToDo(header) ? 'nothing-to-do' : header?.status;
  const Icon = status === 'succeeded' || status === 'nothing-to-do' ? Check : status === 'failed' ? XCircle : Ban;
  return (
    <div
      className={cx(
        'flex size-9 shrink-0 items-center justify-center rounded-[9px] shadow-[0_1px_2px_rgb(0_0_0/0.15)]',
        status === 'succeeded' ? 'bg-green-dot text-white' : status === 'failed' ? 'bg-red-dot text-white' : 'bg-fill-strong text-fg-2',
      )}
    >
      <Icon className="size-[18px]" strokeWidth={status === 'succeeded' || status === 'nothing-to-do' ? 2.6 : 2} />
    </div>
  );
}

/** `Atelier Nord · Staging · Failed Dec 9 at 14:30 · 12s` */
function subtitle(h: JobLogHeader): string {
  const outcome = isNothingToDo(h) ? 'Nothing changed' : h.status === 'succeeded' ? 'Finished' : h.status === 'failed' ? 'Failed' : 'Cancelled';
  const when = h.endedAt ? ` ${shortDate(h.endedAt).replace(/, \d{4}$/, '')} at ${clockTime(h.endedAt).slice(0, 5)}` : '';
  return [h.site, h.environment ? capitalize(h.environment) : undefined, `${outcome}${when}`, h.durationMs !== undefined ? duration(h.durationMs) : undefined]
    .filter(Boolean)
    .join(' · ');
}

function ErrorBox({ header }: { header: JobLogHeader }) {
  const error = header.error!;
  // An FTP Test Connection (T112): its codes in FTP's words, as the form says them.
  const hostType = header.kind === FTP_TEST_JOB_KIND ? 'ftp' : undefined;
  const problem =
    syncProblem(error.code, hostType, { direction: syncDirectionOf(header.kind), envName: header.environment, message: error.message, details: error.details }) ??
    runtimeProblem(error.code);
  // Nothing to do (neutral): its title already says what core's message says.
  if (problem) return <ProblemBox className="mt-3" problem={problem} detail={isNothingToDo(header) || ('replacesMessage' in problem && problem.replacesMessage === true) ? undefined : error.message} />;
  return (
    <div className="mt-3 flex items-start gap-2.5 rounded-[8px] bg-red-soft px-3 py-2 text-[12.5px] leading-snug" role="alert">
      <AlertTriangle className="mt-px size-4 shrink-0 text-red" strokeWidth={2} />
      <div className="selectable min-w-0 break-words">
        {error.message}
        {error.code && <span className="ml-1.5 font-mono text-[11px] text-fg-2">{error.code}</span>}
      </div>
    </div>
  );
}

function SearchField({ inputRef, value, onChange }: { inputRef: React.RefObject<HTMLInputElement | null>; value: string; onChange: (v: string) => void }) {
  return (
    <div className="relative max-w-[340px] flex-1">
      <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" strokeWidth={2} />
      <input
        ref={inputRef}
        type="search"
        aria-label="Search log"
        placeholder="Search"
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Escape clears the search first; a second Escape closes the sheet.
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            onChange('');
          }
        }}
        className="h-[26px] w-full rounded-[7px] border border-input-border bg-input pr-7 pl-7 text-[13px] text-fg placeholder:text-fg-3 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] [&::-webkit-search-cancel-button]:hidden"
      />
      <kbd className={cx('pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 font-sans text-[11px] text-fg-3', value && 'hidden')}>⌘F</kbd>
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
          className="absolute top-1/2 right-1.5 flex size-4 -translate-y-1/2 items-center justify-center rounded-full bg-fg-3 text-bg hover:bg-fg-2"
        >
          <X className="size-2.5" strokeWidth={3} />
        </button>
      )}
    </div>
  );
}

function LogRow({ line, needle }: { line: JobLogLine; needle: string }) {
  const step = line.text.startsWith('▸ ');
  return (
    <div className="flex gap-3 px-3" data-log-line={line.level}>
      <span className="tabular w-[56px] shrink-0 text-fg-3 select-none">{line.ts !== undefined ? clockTime(line.ts) : ''}</span>
      <span className={cx('w-[38px] shrink-0 text-[10.5px] font-semibold tracking-[0.02em] uppercase select-none', LEVEL_TAG[line.level])}>
        {line.ts !== undefined ? line.level : ''}
      </span>
      <span className={cx('min-w-0 flex-1 break-words whitespace-pre-wrap', LEVEL_TEXT[line.level], step && 'font-semibold')}>
        <Highlighted text={line.text} needle={needle} />
      </span>
    </div>
  );
}

/** `text` with every case-insensitive occurrence of `needle` marked (Find's yellow, in both themes). */
function Highlighted({ text, needle }: { text: string; needle: string }): ReactNode {
  if (!needle) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <mark key={at} className="rounded-[2px] bg-yellow-dot text-black">
        {text.slice(at, at + needle.length)}
      </mark>,
    );
    from = at + needle.length;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(from));
  return <Fragment>{parts}</Fragment>;
}
