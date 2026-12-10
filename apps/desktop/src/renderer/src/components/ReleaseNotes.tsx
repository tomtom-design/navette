/*
 * Release notes in the window (T88): Help › Release Notes (the bundled CHANGELOG.md, every version newest
 * first), What's New after an update (the versions since the one last seen), and a downloaded update's notes
 * before Restart to Update (electron-updater's, parsed in main). All of it is plain text from
 * src/shared/release-notes.ts drawn as React text: headings, bullets, `code` and **bold**, never HTML. The
 * only link is the `releasePage` shell target (main builds the GitHub URL; this page sends a version at most).
 */
import { ArrowUpRight, FileText, RotateCw } from 'lucide-react';
import { Fragment, useCallback, useEffect } from 'react';
import type { ReactNode } from 'react';
import icon from '../../../../resources/icon.png';
import { inlineTokens, releaseDateLabel, whatsNewVersions } from '../../../shared/release-notes';
import type { ReleaseBlock, ReleaseVersion } from '../../../shared/release-notes';
import { dismissWhatsNew, openShell, restartToUpdate } from '../lib/actions';
import { bundledReleaseNotes } from '../lib/changelog';
import { setState, updateStatus, useStore } from '../lib/store';
import type { Sheet as SheetState } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { Badge, Button, CloseButton, Sheet, SheetFooter } from './ui';
import type { Tone } from './ui';

/** Keep a Changelog's section names, tinted; any other title (Requirements…) stays neutral. */
const SECTION_TONES: Record<string, Tone> = {
  Added: 'green',
  Changed: 'accent',
  Deprecated: 'yellow',
  Removed: 'red',
  Fixed: 'orange',
  Security: 'red',
};

/** One paragraph or bullet: text, `code` and **bold** runs (a link keeps its text only). */
function Inline({ text }: { text: string }) {
  return (
    <>
      {inlineTokens(text).map((t, i) =>
        t.kind === 'code' ? (
          <code key={i} className="rounded-[4px] bg-fill px-[4px] py-px font-mono text-[11.5px] text-fg">
            {t.text}
          </code>
        ) : t.kind === 'strong' ? (
          <strong key={i} className="font-semibold text-fg">
            {t.text}
          </strong>
        ) : (
          <Fragment key={i}>{t.text}</Fragment>
        ),
      )}
    </>
  );
}

function Block({ block }: { block: ReleaseBlock }) {
  switch (block.kind) {
    case 'paragraph':
      return (
        <p className="text-[13px] leading-[1.5] text-fg-2">
          <Inline text={block.text} />
        </p>
      );
    case 'subheading':
      return (
        <h5 className="pt-1 text-[12.5px] font-semibold text-fg">
          <Inline text={block.text} />
        </h5>
      );
    case 'bullets':
      return (
        <ul className="space-y-1.5">
          {block.items.map((item, i) => (
            <li key={i} className="relative pl-[15px] text-[13px] leading-[1.5] text-fg">
              <span aria-hidden className="absolute top-[0.64em] left-[3px] size-[4px] rounded-full bg-fg-3" />
              <Inline text={item} />
            </li>
          ))}
        </ul>
      );
  }
}

/** Versions, newest first: "Navette x.y.z", its date, then its sections (Added, Changed, Fixed…). */
export function ReleaseNotesList({ versions, installed }: { versions: readonly ReleaseVersion[]; installed?: string }) {
  return (
    <div className="selectable divide-y divide-sep">
      {versions.map((v) => {
        const date = releaseDateLabel(v.date);
        return (
          <section key={v.version} data-release-version={v.version} aria-label={`Navette ${v.version}`} className="py-5 first:pt-4 last:pb-2">
            <header className="flex items-center gap-2">
              <h3 className="text-[15px] font-semibold tracking-[-0.01em]">
                Navette <span className="tabular">{v.version}</span>
              </h3>
              {v.version === installed && <Badge tone="accent">Installed</Badge>}
              {date && <span className="tabular ml-auto shrink-0 text-[12px] text-fg-3">{date}</span>}
            </header>
            <div className="mt-3 space-y-4">
              {v.sections.map((section, i) => (
                <div key={i} data-release-section={section.title ?? ''}>
                  {section.title && (
                    <div className="mb-2">
                      <Badge tone={SECTION_TONES[section.title] ?? 'neutral'}>{section.title}</Badge>
                    </div>
                  )}
                  <div className="space-y-2">
                    {section.blocks.map((block, j) => (
                      <Block key={j} block={block} />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** Title row of the Release Notes and update sheets: the app icon, a title and one line under it. */
function Header({ title, subtitle, onClose }: { title: string; subtitle: ReactNode; onClose: () => void }) {
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 pt-4 pb-3.5">
      <img src={icon} alt="" width={40} height={40} draggable={false} className="size-10 shrink-0 select-none" />
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-[15px] leading-tight font-semibold">{title}</h2>
        <div className="truncate text-[12.5px] text-fg-2">{subtitle}</div>
      </div>
      <CloseButton onClick={onClose} />
    </div>
  );
}

function GitHubLink({ version, children }: { version?: string; children: ReactNode }) {
  return (
    <button
      type="button"
      role="link"
      title="Opens Navette’s releases on GitHub"
      onClick={() => void openShell({ kind: 'releasePage', ...(version ? { version } : {}) })}
      className="inline-flex items-center gap-0.5 rounded-[3px] font-medium text-accent hover:underline"
      data-release-page={version ?? ''}
    >
      {children}
      <ArrowUpRight className="size-3" strokeWidth={2.2} />
    </button>
  );
}

/** Help › Release Notes: every version of the bundled CHANGELOG.md, newest first. */
export function ReleaseNotesSheet({ back }: { back?: Extract<SheetState, { kind: 'release-notes' }>['back'] }) {
  const installed = useStore((s) => s.info?.version);
  const versions = bundledReleaseNotes();
  const close = useCallback(() => setState({ sheet: back }), [back]);
  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['release-notes']} width={640} label="Release Notes">
      <Header title="Release Notes" subtitle={installed ? `Every version of Navette, newest first. Installed: ${installed}.` : 'Every version of Navette, newest first.'} onClose={close} />
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6" data-release-notes={versions.length ? 'ready' : 'empty'}>
        {versions.length ? (
          <ReleaseNotesList versions={versions} {...(installed ? { installed } : {})} />
        ) : (
          <div className="py-12 text-center text-[13px] text-fg-2">This build has no release notes.</div>
        )}
      </div>
      <SheetFooter left={<GitHubLink>All Releases on GitHub</GitHubLink>}>
        <Button size="lg" variant="primary" onClick={close}>
          Done
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

/** "What's New in Navette <v>": the first launch after an update. Any way out records this version as seen. */
export function WhatsNewSheet({ from }: { from?: string }) {
  const version = useStore((s) => s.info?.version) ?? '';
  const versions = whatsNewVersions(bundledReleaseNotes(), version, from);
  const more = versions.length > 1 ? ` · ${versions.length} versions` : '';
  return (
    <Sheet onClose={dismissWhatsNew} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['whats-new']} width={580} label={`What’s New in Navette ${version}`}>
      <div className="shrink-0 px-8 pt-7 pb-5 text-center" data-whats-new={from ?? ''}>
        <img src={icon} alt="" width={64} height={64} draggable={false} className="mx-auto size-16 select-none" />
        <h2 className="mt-2.5 text-[18px] font-semibold tracking-[-0.015em]">What’s New in Navette {version}</h2>
        <p className="mt-1 text-[12.5px] text-fg-2">{from ? `Updated from ${from}${more}` : 'Here’s what changed in this version.'}</p>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto border-t border-sep px-7">
        <ReleaseNotesList versions={versions} />
      </div>
      <SheetFooter left="Find them again in Help › Release Notes.">
        <Button size="lg" variant="primary" onClick={dismissWhatsNew} data-autofocus>
          Continue
        </Button>
      </SheetFooter>
    </Sheet>
  );
}

/**
 * A downloaded update's notes (electron-updater's; every release after this one), with Restart to Update.
 * Without notes: a link to the release page on GitHub. Closes itself when no update is ready any more.
 */
export function UpdateNotesSheet({ back }: { back?: Extract<SheetState, { kind: 'update-notes' }>['back'] }) {
  const status = useStore(updateStatus);
  const state = status?.state;
  const ready = state?.kind === 'ready' ? state : undefined;
  const close = useCallback(() => setState({ sheet: back }), [back]);
  useEffect(() => {
    if (!ready) close();
  }, [ready, close]);
  if (!ready || !status) return null;
  const notes = ready.notes ?? [];
  const allowed = status.restart?.allowed ?? false;
  const reason = status.restart?.reason;
  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['update-notes']} width={640} label={`What’s New in Navette ${ready.version}`}>
      <Header title={`What’s New in Navette ${ready.version}`} subtitle="Downloaded: it installs when you quit Navette, or now with Restart to Update." onClose={close} />
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6" data-update-notes={notes.length ? 'ready' : 'missing'}>
        {notes.length ? (
          <ReleaseNotesList versions={notes} />
        ) : (
          <div className="flex flex-col items-center px-10 py-12 text-center">
            <div className="mb-3 flex size-12 items-center justify-center rounded-[14px] bg-fill">
              <FileText className="size-6 text-fg-3" strokeWidth={1.7} />
            </div>
            <div className="text-[13px] font-semibold">No release notes came with this update</div>
            <div className="mt-1 text-[12.5px] text-fg-2">They’re on its release page on GitHub.</div>
            <div className="mt-3 text-[12.5px]">
              <GitHubLink version={ready.version}>View Navette {ready.version} on GitHub</GitHubLink>
            </div>
          </div>
        )}
      </div>
      <SheetFooter left={!allowed && reason ? reason : notes.length ? <GitHubLink version={ready.version}>View on GitHub</GitHubLink> : undefined}>
        <Button size="lg" onClick={close}>
          Later
        </Button>
        <Button size="lg" variant="primary" icon={RotateCw} onClick={() => void restartToUpdate()} disabled={!allowed} title={reason ?? 'Quit Navette, install the update and open it again'}>
          Restart to Update
        </Button>
      </SheetFooter>
    </Sheet>
  );
}
