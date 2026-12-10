import { useCallback, useEffect, useRef, useState } from 'react';
import icon from '../../../../resources/icon.png';
import { openReleaseNotes, openShell } from '../lib/actions';
import { setState, useStore } from '../lib/store';
import type { Sheet as SheetState } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { CloseButton, Sheet } from './ui';

/**
 * About Navette (app menu › About Navette, Settings › About Navette). The "Made by" link sends the
 * `vendorSite` shell target: main opens its fixed URL, this page never sends one. Release Notes (T88)
 * opens over it.
 */
export function AboutSheet({ back }: { back?: Extract<SheetState, { kind: 'about' }>['back'] }) {
  const version = useStore((s) => s.info?.version);
  const close = useCallback(() => setState({ sheet: back }), [back]);
  const body = useRef<HTMLDivElement>(null);
  // Captured on the first render, before the sheet takes focus: focus goes back there on close.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));

  useEffect(() => {
    // Tab and Shift+Tab cycle inside the sheet (it is modal).
    const onKey = (e: KeyboardEvent) => {
      const dialog = body.current?.closest<HTMLElement>('[role="dialog"]');
      if (e.key !== 'Tab' || !dialog) return;
      const items = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled)')];
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) return;
      const active = document.activeElement;
      const wrap = !dialog.contains(active) ? first : e.shiftKey ? (active === first || active === dialog ? last : undefined) : active === last ? first : undefined;
      if (wrap) {
        e.preventDefault();
        wrap.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.about} width={340} label="About Navette">
      <div ref={body} className="relative flex flex-col items-center px-7 pt-8 pb-7 text-center" data-about>
        <div className="absolute top-2.5 right-3">
          <CloseButton onClick={close} />
        </div>
        <img src={icon} alt="" width={96} height={96} draggable={false} className="size-24 select-none" />
        <h2 className="mt-3 text-[17px] font-semibold tracking-[-0.01em]">Navette</h2>
        <div className="selectable tabular mt-0.5 text-[12px] text-fg-2" data-about-version>
          {version ? `Version ${version}` : ' '}
        </div>
        {/* T88: Release Notes over this sheet (closing it comes back here). */}
        <button type="button" role="link" onClick={openReleaseNotes} className="mt-1 rounded-[3px] text-[12px] font-medium text-accent hover:underline" data-about-release-notes>
          Release Notes
        </button>
        <p className="mt-3.5 text-[12.5px] leading-snug text-balance text-fg-2">Local WordPress sites on DDEV, with push and pull to WP Engine, SSH and SFTP hosts.</p>
        <div className="mt-5 w-full space-y-1 border-t border-sep pt-4 text-[12px] text-fg-2">
          <div>
            Made by{' '}
            <button
              type="button"
              role="link"
              aria-label="tom & tom (tomtom.design)"
              title="tomtom.design"
              onClick={() => void openShell({ kind: 'vendorSite' })}
              className="rounded-[3px] font-medium text-accent hover:underline"
            >
              tom &amp; tom
            </button>
          </div>
          <div>MIT License</div>
          <div>© 2026 tom &amp; tom</div>
        </div>
      </div>
    </Sheet>
  );
}
