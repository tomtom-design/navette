/*
 * WP Engine environment suggestions (T49): the import's per-site suggestions, the site page's "Found on
 * WP Engine" row, and the quiet lines shown instead when the WP Engine API is not connected or failed.
 * Suggestions are computed in main; the renderer only sends back install names (see shared/wpe-suggest.ts).
 */
import { Check, Cloud, Plus } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { LocalImportPlanItem, Site } from '../../../shared/types';
import { wpeProblem } from '../../../shared/wpe';
import { choiceIsFrom, CONFIDENCE_LABEL, toggleWpeChoice, WPE_ENV_LABEL, wpeSuggestionCard } from '../../../shared/wpe-suggest';
import type { WpeEnvironmentSuggestion, WpeSiteSuggestion, WpeSuggestionChoice } from '../../../shared/wpe-suggest';
import { addSuggestedEnvironments, loadWpeSuggestions, setWpeSuggestionsDismissed } from '../lib/actions';
import { setState, useStore } from '../lib/store';
import { Badge, Button, cx } from './ui';
import type { Tone } from './ui';

const ENV_SHORT: Record<WpeEnvironmentSuggestion['environment'], string> = { production: 'prod', staging: 'stg', development: 'dev' };
const CONFIDENCE_TONE: Record<WpeSiteSuggestion['confidence'], Tone> = { high: 'green', medium: 'orange', low: 'neutral' };

const openHosting = () => setState({ sheet: { kind: 'settings', tab: 'hosting' } });

export function HostingLink() {
  return (
    <button type="button" className="font-medium text-accent hover:underline" onClick={openHosting}>
      Settings › Hosting
    </button>
  );
}

/**
 * "Connect the WP Engine API in Settings › Hosting to get suggestions." (WPE_SUGGEST_HINT, with the link).
 * `purpose`: what the API would do here ("find installs" next to an install name field).
 */
export function WpeSuggestHint({ className, purpose = 'get suggestions' }: { className?: string; purpose?: string }) {
  return (
    <div className={cx('flex items-center gap-2 text-[12px] text-fg-2', className)} data-wpe-hint>
      <Cloud className="size-3.5 shrink-0 text-fg-3" strokeWidth={2} />
      <span>
        Connect the WP Engine API in <HostingLink /> to {purpose}.
      </span>
    </div>
  );
}

/** One quiet line when the WP Engine API could not be asked (never blocks anything). */
export function WpeSuggestFailed({ code, message, className }: { code: string; message: string; className?: string }) {
  const problem = wpeProblem(code);
  return (
    <div className={cx('flex items-center gap-2 text-[12px] text-fg-2', className)} data-wpe-suggest-failed title={message}>
      <Cloud className="size-3.5 shrink-0 text-fg-3" strokeWidth={2} />
      <span className="min-w-0 truncate">
        No WP Engine suggestions: {problem.title === 'Something went wrong' ? message : `${problem.title}.`}
        {problem.settings && (
          <>
            {' '}
            Check <HostingLink />.
          </>
        )}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Import from Local
// ---------------------------------------------------------------------------

/** The environments column of an import row: the chosen suggestions, marked as coming from the API. */
export function ChosenWpeEnvironments({ item, choice }: { item: LocalImportPlanItem; choice: WpeSuggestionChoice | undefined }) {
  const suggestion = item.wpeSuggestions?.find((s) => choiceIsFrom(choice, s));
  const chosen = suggestion?.environments.filter((e) => choice!.installs.includes(e.install)) ?? [];
  if (chosen.length === 0) return null;
  return (
    <>
      {chosen.map((e) => (
        <span
          key={e.install}
          title={`${e.install}, from the WP Engine API`}
          className="inline-flex h-[20px] items-center gap-1 rounded-[5px] border border-accent/35 bg-accent-soft px-1.5 text-[11px]"
          data-wpe-chosen={e.install}
        >
          <Cloud className="size-2.5 text-accent" strokeWidth={2.4} />
          <span className="text-fg">{ENV_SHORT[e.environment]}</span>
        </span>
      ))}
    </>
  );
}

/**
 * Under an import row with suggestions: one line per WP Engine site (best first) with its reason and
 * an on/off chip per install. Installs of one WP Engine site only: checking another site's replaces them.
 */
export function ImportWpeSuggestionsRow({
  item,
  choice,
  onChoice,
  dimmed,
}: {
  item: LocalImportPlanItem;
  choice: WpeSuggestionChoice | undefined;
  onChoice: (choice: WpeSuggestionChoice | undefined) => void;
  dimmed: boolean;
}) {
  const suggestions = item.wpeSuggestions ?? [];
  if (suggestions.length === 0) return null;
  return (
    <tr className="border-b border-sep" data-wpe-suggestions={item.localSiteId}>
      <td />
      <td colSpan={5} className={cx('pt-0.5 pr-5 pb-2.5 pl-[18px] transition-opacity', dimmed && 'opacity-55')}>
        <div className="rounded-[8px] border border-card-border bg-card px-3 py-2 shadow-[var(--card-shadow)]">
          {suggestions.map((s, i) => (
            <SuggestionGroup
              key={s.wpeSiteId ?? s.environments.map((e) => e.install).join(',')}
              suggestion={s}
              choice={choice}
              first={i === 0}
              onToggle={(install, on) => onChoice(toggleWpeChoice(choice, s, install, on))}
            />
          ))}
        </div>
      </td>
    </tr>
  );
}

function SuggestionGroup({
  suggestion,
  choice,
  first,
  onToggle,
}: {
  suggestion: WpeSiteSuggestion;
  choice: WpeSuggestionChoice | undefined;
  first: boolean;
  onToggle: (install: string, on: boolean) => void;
}) {
  const mine = choiceIsFrom(choice, suggestion);
  return (
    <div className={cx(!first && 'mt-2 border-t border-sep pt-2')} data-wpe-site={suggestion.wpeSiteId ?? ''}>
      <div className="flex items-center gap-3">
        <div className="flex w-[210px] min-w-0 shrink-0 items-center gap-1.5">
          <span className="truncate text-[12.5px] font-medium">{suggestion.siteName ?? suggestion.environments[0]?.install}</span>
          <Badge tone={CONFIDENCE_TONE[suggestion.confidence]} className="shrink-0">
            {CONFIDENCE_LABEL[suggestion.confidence]}
          </Badge>
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
          {suggestion.environments.map((e) => {
            const on = mine && choice!.installs.includes(e.install);
            return <InstallToggle key={e.install} env={e} on={on} onToggle={() => onToggle(e.install, !on)} />;
          })}
        </div>
      </div>
      <div className="mt-1 text-[11px] leading-snug text-fg-2">
        <span className="inline-flex items-center gap-1 font-medium text-fg">
          <Cloud className="size-3 text-accent" strokeWidth={2.2} />
          From WP Engine API
        </span>{' '}
        · {suggestion.reason}
      </div>
    </div>
  );
}

/** One suggested install, checked or not (a checkbox named "Production theatreodyssee"). */
function InstallToggle({ env, on, onToggle }: { env: WpeEnvironmentSuggestion; on: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={`${WPE_ENV_LABEL[env.environment]} ${env.install}`}
      title={`${env.reason}${env.domain ? ` · ${env.domain}` : ''}`}
      onClick={onToggle}
      className={cx(
        'inline-flex h-[24px] items-center gap-1.5 rounded-[6px] border pr-2 pl-1.5 text-[11.5px] transition-colors',
        on ? 'border-accent/45 bg-accent-soft' : 'border-card-border bg-bg hover:bg-fill',
      )}
    >
      <span
        className={cx(
          'inline-flex size-[13px] shrink-0 items-center justify-center rounded-[3.5px] border',
          on ? 'border-accent bg-accent text-white' : 'border-input-border bg-input',
        )}
      >
        {on && <Check className="size-[9px]" strokeWidth={3.4} />}
      </span>
      <span className="text-fg-2">{ENV_SHORT[env.environment]}</span>
      <span className="font-mono text-fg">{env.install}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Site page
// ---------------------------------------------------------------------------

/**
 * Under "No remote environment yet": "Found on WP Engine: … (Production), … (Staging) — Add" for a high
 * or medium top match (Not Now hides it for this site), the Settings hint when the API is not connected,
 * a quiet line when it failed; nothing otherwise.
 */
export function SiteWpeSuggestion({ site }: { site: Site }) {
  const view = useStore((s) => s.wpeSuggestions[site.id]);
  const dismissedIds = useStore((s) => s.settings?.dismissedWpeSuggestions);
  const dismissed = !!dismissedIds?.includes(site.id);
  const empty = site.environments.length === 0;
  const [adding, setAdding] = useState(false);
  const missing = !view;
  const asked = useRef<string>(undefined);

  // Asked each time the site is shown without environments (main reuses the API's list for a few
  // minutes), and again when the loaded answer was cleared (WP Engine API credentials changed).
  useEffect(() => {
    const key = `${site.id}|${empty}|${dismissed}`;
    if (!empty || dismissed || (asked.current === key && !missing)) return;
    asked.current = key;
    void loadWpeSuggestions(site.id);
  }, [site.id, empty, dismissed, missing]);

  const card = wpeSuggestionCard(site, view, dismissedIds);
  if (card.kind === 'none') return null;
  if (card.kind === 'hint') return <WpeSuggestHint className="border-t border-sep px-5 py-2.5" />;
  if (card.kind === 'failed') return <WpeSuggestFailed code={card.code} message={card.message} className="border-t border-sep px-5 py-2.5" />;

  const { suggestion, environments } = card;
  const add = async () => {
    setAdding(true);
    await addSuggestedEnvironments(site.id, { wpeSiteId: suggestion.wpeSiteId, installs: environments.map((e) => e.install) }, environments);
    setAdding(false);
  };
  return (
    <div className="flex items-center gap-4 border-t border-sep bg-accent-soft/40 px-5 py-3.5" data-wpe-suggestion="ready">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-accent-soft text-accent">
        <Cloud className="size-5" strokeWidth={1.7} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] leading-snug">
          <span className="font-semibold">Found on WP Engine:</span>{' '}
          {environments.map((e, i) => (
            <Fragment key={e.install}>
              {i > 0 && ', '}
              {/* One install and its environment never split across lines. */}
              <span className="whitespace-nowrap">
                <span className="font-mono text-[12px]">{e.install}</span> <span className="text-fg-2">({WPE_ENV_LABEL[e.environment]})</span>
              </span>
            </Fragment>
          ))}
        </div>
        <div className="mt-0.5 truncate text-[11.5px] text-fg-2" title={suggestion.reason}>
          From the WP Engine API · {suggestion.reason}
        </div>
      </div>
      <Button variant="ghost" onClick={() => void setWpeSuggestionsDismissed(site.id, true)} disabled={adding}>
        Not Now
      </Button>
      <Button icon={Plus} loading={adding} onClick={() => void add()}>
        Add
      </Button>
    </div>
  );
}
