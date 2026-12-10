/*
 * New Site › a site template's job (T76): its steps live (by step id: clone, theme, plugins, mu-plugins,
 * replace, git, commands, activate), then the result card: what was done, what was skipped or not run, why a
 * step failed (a failed commands step links to Settings › Runtime › Node and npm) and what is left to do: the
 * template's own manual steps when it has any, else the ones Navette derives (T115), then the template's notes.
 */
import { Check, CheckCircle2, ListTodo, Minus, StickyNote, Terminal, X } from 'lucide-react';
import { useState } from 'react';
import { TEMPLATE_STEP_ORDER, TEMPLATE_STEP_TITLES, finishedTemplateSteps, templateCard, templateStepStates } from '../../../shared/templates';
import type { TemplateCard, TemplateJobMeta, TemplateStepState } from '../../../shared/templates';
import type { JobEvent, JobSnapshot } from '../../../shared/types';
import { setState } from '../lib/store';
import { Section } from './SetupSheet';
import { Button, cx, Group, Spinner } from './ui';

/** Home folders in a message shown as `~` (core's reasons list the folders it searched). */
export function tildifyText(text: string): string {
  return text.replace(/\/Users\/[^/\s,;:)'"]+/g, '~');
}

const openNodeTools = () => setState({ sheet: { kind: 'settings', tab: 'runtime' } });

/** The template's steps while its job runs (or waits behind the site's creation). */
export function TemplateSteps({ name, job, events }: { name: string; job?: JobSnapshot; events?: JobEvent[] }) {
  const states = templateStepStates(job, events);
  const details = finishedTemplateSteps(job);
  return (
    <Section title={`Template · ${name}`}>
      <Group>
        <ol data-template-steps>
          {TEMPLATE_STEP_ORDER.map((id, i) => {
            const state = states[id];
            const detail = details?.find((s) => s.id === id)?.detail;
            return (
              <li key={id} data-template-step={id} data-step-state={state} className="flex items-start gap-2.5 border-b border-sep px-3 py-2 last:border-b-0">
                <StepMark state={state} index={i + 1} />
                <div className="min-w-0 flex-1">
                  <div className={cx('truncate text-[13px]', state === 'pending' || state === 'not-run' || state === 'skipped' ? 'text-fg-2' : 'text-fg', state === 'active' && 'font-medium')}>
                    {TEMPLATE_STEP_TITLES[id]}
                  </div>
                  {state === 'skipped' && detail && <div className="truncate text-[11.5px] text-fg-3">Skipped: {detail}</div>}
                </div>
              </li>
            );
          })}
        </ol>
      </Group>
    </Section>
  );
}

function StepMark({ state, index }: { state: TemplateStepState; index: number }) {
  const base = 'mt-px flex size-[18px] shrink-0 items-center justify-center rounded-full';
  if (state === 'done')
    return (
      <span className={cx(base, 'bg-green-soft text-green')}>
        <Check className="size-3" strokeWidth={3} />
      </span>
    );
  if (state === 'active') return <Spinner className="mt-px size-[18px] text-accent" />;
  if (state === 'skipped')
    return (
      <span className={cx(base, 'bg-fill text-fg-3')}>
        <Minus className="size-3" strokeWidth={3} />
      </span>
    );
  if (state === 'failed' || state === 'cancelled')
    return (
      <span className={cx(base, state === 'failed' ? 'bg-red-soft text-red' : 'bg-fill text-fg-2')}>
        <X className="size-3" strokeWidth={3} />
      </span>
    );
  return <span className={cx(base, 'border-[1.5px] border-fg-3/50 text-[10px] font-semibold text-fg-3')}>{index}</span>;
}

/** The done state's card. */
export function TemplateResultCard({ meta, job, events }: { meta: TemplateJobMeta; job: JobSnapshot; events?: JobEvent[] }) {
  const card = templateCard(job, events, meta);
  if (!card) return null;
  return <ResultCard card={card} name={meta.templateName} />;
}

function ResultCard({ card, name }: { card: TemplateCard; name: string }) {
  const failed = card.failed;
  return (
    <div
      className="rounded-[10px] border border-card-border bg-card px-3.5 py-3 shadow-[var(--card-shadow)]"
      data-template-card={card.outcome}
      data-template-failed-step={failed?.id ?? ''}
    >
      <div className="flex items-center gap-2">
        {card.outcome === 'applied' ? (
          <CheckCircle2 className="size-4 shrink-0 text-green" strokeWidth={2.1} />
        ) : (
          <X className={cx('size-4 shrink-0', card.outcome === 'failed' ? 'text-red' : 'text-fg-2')} strokeWidth={2.4} />
        )}
        <div className="min-w-0 flex-1 truncate text-[13px] font-semibold">
          {card.outcome === 'applied'
            ? `${name} template applied`
            : card.outcome === 'failed'
              ? `${name} template stopped at “${failed?.title ?? 'a step'}”`
              : `${name} template stopped`}
        </div>
      </div>

      {card.done.length > 0 && (
        <ul className="mt-2 space-y-1" data-template-done>
          {card.done.map((l) => (
            <li key={l.id} className="flex items-start gap-2 text-[12px] leading-snug">
              <Check className="mt-0.5 size-3 shrink-0 text-green" strokeWidth={3} />
              <span className="min-w-0">
                {l.title}
                {l.detail && <span className="selectable block truncate text-[11.5px] text-fg-2">{tildifyText(l.detail)}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {card.skipped.length > 0 && (
        <div className="mt-1.5 text-[11.5px] leading-snug text-fg-3" data-template-skipped>
          Skipped by the template: {card.skipped.map((l) => l.title.toLowerCase()).join(', ')}.
        </div>
      )}

      {failed && (
        <div className="mt-2.5 rounded-[8px] bg-red-soft px-3 py-2 text-[12px] leading-snug" data-template-failure={failed.id}>
          <div className="font-medium">{failed.title} failed. The site works: nothing after this step was done.</div>
          <div className="selectable mt-0.5 break-words text-fg-2">{tildifyText(failed.reason)}</div>
          {failed.nodeTools && (
            <div className="mt-1.5 flex items-center gap-2">
              <span className="text-fg-2">Navette runs the commands with your login shell’s PATH.</span>
              <Button size="sm" icon={Terminal} className="ml-auto" onClick={openNodeTools} data-template-node-tools>
                Check Node and npm…
              </Button>
            </div>
          )}
        </div>
      )}
      {card.notRun.length > 0 && (
        <div className="mt-1.5 text-[11.5px] leading-snug text-fg-3" data-template-not-run>
          Not run: {card.notRun.map((l) => l.title.toLowerCase()).join(', ')}.
        </div>
      )}

      {card.manual.length > 0 && (
        <div className="mt-2.5 border-t border-sep pt-2" data-template-manual={card.manualFrom}>
          <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.02em] text-fg-2 uppercase">
            <ListTodo className="size-3.5" strokeWidth={2.2} />
            Left to do
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[12px] leading-snug">
            {card.manual.map((m, i) => (
              <li key={`${i}:${m}`} className="selectable break-words">
                {m}
              </li>
            ))}
          </ul>
        </div>
      )}
      {card.notes && <TemplateNotes notes={card.notes} separated={card.manual.length === 0} />}
    </div>
  );
}

/** Past this, the notes show their first lines and "Show More". */
const NOTES_SHORT = 280;

/** The template's notes (T115): a short paragraph, its line breaks kept; long notes open on "Show More". */
function TemplateNotes({ notes, separated }: { notes: string; separated: boolean }) {
  const [open, setOpen] = useState(false);
  const long = notes.length > NOTES_SHORT || notes.split('\n').length > 3;
  return (
    <div className={cx('mt-2', separated && 'border-t border-sep pt-2')} data-template-notes>
      <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.02em] text-fg-2 uppercase">
        <StickyNote className="size-3.5" strokeWidth={2.2} />
        Notes
      </div>
      <p className={cx('selectable mt-1 text-[12px] leading-snug break-words whitespace-pre-line text-fg-2', long && !open && 'line-clamp-3')}>{notes}</p>
      {long && (
        <button type="button" className="mt-0.5 text-[11.5px] text-accent hover:underline" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? 'Show Less' : 'Show More'}
        </button>
      )}
    </div>
  );
}
