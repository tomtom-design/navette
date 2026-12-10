/*
 * A site's ignore list in the sync sheet (T123, engine T122): the `.navette-ignore` paths every pull and push of the
 * site leaves out, under the preview's "Always excluded" line. Listed (patterns too, read-only: they are edited in the
 * file), with Remove on each path and a field to add one. A change previews again (`onChanged`). Site id and relative
 * paths only: main finds the file and checks each path (shared/ignore-list.ts). T127: a path at the top of the site
 * folder is added only after a second click ("Add Anyway") under what it costs; refusals in plain words.
 */
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ignoreErrorText, ignorePathProblem, isTopLevelIgnorePath, NAVETTE_IGNORE_FILE, normalizeIgnoreInput, topLevelIgnoreWarning } from '../../../shared/ignore-list';
import type { IgnoreListView } from '../../../shared/ignore-list';
import { api, errorMessage } from '../lib/api';
import { Button, TextField } from './ui';

/** Entries named in the collapsed line before "and N more". */
const SUMMARY_SHOWN = 2;

export interface SiteIgnoreListProps {
  siteId: string;
  /** Expanded (kept by the sheet across previews). */
  open: boolean;
  onToggle: () => void;
  /** The list changed: the sheet previews again. */
  onChanged: () => void;
  /** The plan is being run: nothing to change any more. */
  disabled?: boolean;
}

export function SiteIgnoreList({ siteId, open, onToggle, onChanged, disabled }: SiteIgnoreListProps) {
  const [list, setList] = useState<IgnoreListView>();
  const [loadError, setLoadError] = useState<string>();
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  /** The path being removed, or `add`. */
  const [busy, setBusy] = useState<string>();
  /** T127: the top-level path whose cost is shown: the next Add ("Add Anyway") confirms it. */
  const [confirmTop, setConfirmTop] = useState<string>();

  useEffect(() => {
    let live = true;
    api.sync.ignoreList(siteId).then(
      (l) => live && setList(l),
      (err: unknown) => live && setLoadError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, [siteId]);

  const entries = list?.entries ?? [];
  const names = entries.map((e) => e.path ?? e.text);
  const summary = !list
    ? loadError
      ? 'unavailable'
      : '…'
    : names.length === 0
      ? 'nothing yet'
      : `${names.slice(0, SUMMARY_SHOWN).join(', ')}${names.length > SUMMARY_SHOWN ? ` and ${names.length - SUMMARY_SHOWN} more` : ''}`;

  const add = async () => {
    const path = normalizeIgnoreInput(text);
    const problem = ignorePathProblem(path);
    if (problem) {
      setError(problem);
      return;
    }
    const top = isTopLevelIgnorePath(path);
    if (top && confirmTop !== path) {
      setConfirmTop(path);
      setError(undefined);
      return;
    }
    setBusy('add');
    setError(undefined);
    try {
      const r = await api.sync.ignoreAdd(siteId, path, top ? { topLevel: true } : undefined);
      setList(r.list);
      setText('');
      setConfirmTop(undefined);
      if (r.added) onChanged();
      else setError(`${path} is already skipped.`);
    } catch (err) {
      setError(ignoreErrorText(err, path));
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async (path: string) => {
    setBusy(path);
    setError(undefined);
    try {
      const r = await api.sync.ignoreRemove(siteId, path);
      setList(r.list);
      if (r.removed) onChanged();
    } catch (err) {
      setError(ignoreErrorText(err, path));
    } finally {
      setBusy(undefined);
    }
  };

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="border-t border-sep bg-group/40 px-3.5 py-2 text-[11.5px] text-fg-2" data-ignore-list={list ? entries.length : 'loading'}>
      <button type="button" className="flex min-w-0 items-center gap-1 text-left hover:text-fg" aria-expanded={open} onClick={onToggle}>
        <Chevron className="size-3 shrink-0" strokeWidth={2.2} />
        <span className="min-w-0 truncate">Skipped for this site: {summary}</span>
      </button>
      {open && (
        <div className="mt-1.5 pl-4" data-ignore-editor>
          <div className="leading-snug">
            Every pull and push of this site leaves these out ({NAVETTE_IGNORE_FILE} in the site folder). Nothing on the server changes.
          </div>
          {loadError && (
            <div className="selectable mt-1 break-words text-red" role="alert">
              {loadError}
            </div>
          )}
          {entries.length > 0 && (
            <div className="mt-1.5 space-y-[1px]">
              {entries.map((e) => (
                <div key={e.line} className="flex min-h-[24px] min-w-0 items-center gap-2" data-ignore-entry={e.path ?? e.text}>
                  <span className="selectable min-w-0 flex-1 font-mono text-[11.5px] leading-[16px] text-fg [overflow-wrap:anywhere]">{e.path ?? e.text}</span>
                  {e.path !== undefined ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={disabled || (busy !== undefined && busy !== e.path)}
                      loading={busy === e.path}
                      onClick={() => void remove(e.path!)}
                      aria-label={`Remove ${e.path}`}
                    >
                      Remove
                    </Button>
                  ) : (
                    <span className="shrink-0 text-[11px] text-fg-3" title={`A pattern: edit ${NAVETTE_IGNORE_FILE} in the site folder to change it`}>
                      pattern
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          <form
            className="mt-1.5 flex items-center gap-2"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (!busy && !disabled) void add();
            }}
          >
            <TextField
              mono
              aria-label="Path to skip"
              placeholder="wp-content/uploads/cache/"
              value={text}
              disabled={disabled || !list}
              onChange={(ev) => {
                setText(ev.target.value);
                setError(undefined);
                setConfirmTop(undefined);
              }}
              className="h-[24px] min-w-0 flex-1"
            />
            <Button size="sm" type="submit" disabled={disabled || !list || !text.trim() || (busy !== undefined && busy !== 'add')} loading={busy === 'add'}>
              {confirmTop ? 'Add Anyway' : 'Add'}
            </Button>
          </form>
          {confirmTop && (
            <div className="mt-1 leading-snug text-fg" data-ignore-top-level>
              {topLevelIgnoreWarning(confirmTop, false)}
            </div>
          )}
          {error && (
            <div className="selectable mt-1 break-words text-red" role="alert" data-ignore-error>
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
