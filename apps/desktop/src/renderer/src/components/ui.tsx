import { Check, Loader2, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

type Variant = 'default' | 'primary' | 'danger' | 'push' | 'ghost' | 'plain';
type Size = 'sm' | 'md' | 'lg';

const VARIANTS: Record<Variant, string> = {
  default:
    'bg-raised text-fg border border-card-border shadow-[0_0.5px_1px_rgb(0_0_0/0.12)] enabled:active:bg-fill-hover dark:bg-fill-hover dark:border-transparent dark:enabled:hover:bg-fill-strong',
  primary: 'bg-accent text-white shadow-[0_0.5px_1px_rgb(0_0_0/0.2)] enabled:hover:brightness-110 enabled:active:brightness-95',
  danger: 'bg-red-dot text-white shadow-[0_0.5px_1px_rgb(0_0_0/0.2)] enabled:hover:brightness-110 enabled:active:brightness-95',
  push: 'bg-orange-dot text-white shadow-[0_0.5px_1px_rgb(0_0_0/0.2)] enabled:hover:brightness-110 enabled:active:brightness-95',
  ghost: 'text-fg-2 enabled:hover:bg-fill enabled:hover:text-fg enabled:active:bg-fill-hover',
  plain: 'text-accent enabled:hover:underline',
};

const SIZES: Record<Size, string> = {
  sm: 'h-[22px] px-2 text-[12px] gap-1 rounded-[5px]',
  md: 'h-[26px] px-2.5 text-[13px] gap-1.5 rounded-[6px]',
  lg: 'h-[30px] px-3.5 text-[13px] gap-1.5 rounded-[7px]',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: LucideIcon;
  loading?: boolean;
}

export function Button({ variant = 'default', size = 'md', icon: Icon, loading, className, children, disabled, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled || loading}
      className={cx(
        'inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-[background,filter,opacity] duration-100 select-none disabled:opacity-45',
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : Icon ? <Icon className="size-3.5" strokeWidth={2} /> : null}
      {children}
    </button>
  );
}

export function IconButton({
  icon: Icon,
  label,
  className,
  active,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { icon: LucideIcon; label: string; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        'inline-flex size-7 items-center justify-center rounded-[6px] text-fg-2 transition-colors enabled:hover:bg-fill enabled:hover:text-fg enabled:active:bg-fill-hover disabled:opacity-40',
        active && 'bg-fill text-fg',
        className,
      )}
      {...rest}
    >
      <Icon className="size-[15px]" strokeWidth={1.9} />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export type Tone = 'neutral' | 'green' | 'orange' | 'red' | 'accent' | 'purple' | 'teal' | 'yellow';

const TONES: Record<Tone, string> = {
  neutral: 'bg-fill text-fg-2',
  green: 'bg-green-soft text-green',
  orange: 'bg-orange-soft text-orange',
  red: 'bg-red-soft text-red',
  accent: 'bg-accent-soft text-accent',
  purple: 'bg-purple-soft text-purple',
  teal: 'bg-teal-soft text-teal',
  yellow: 'bg-yellow-soft text-yellow',
};

export function Badge({ tone = 'neutral', icon: Icon, children, className }: { tone?: Tone; icon?: LucideIcon; children: ReactNode; className?: string }) {
  return (
    <span className={cx('inline-flex h-[18px] items-center gap-1 rounded-full px-1.5 text-[11px] font-semibold whitespace-nowrap', TONES[tone], className)}>
      {Icon && <Icon className="size-3" strokeWidth={2.2} />}
      {children}
    </span>
  );
}

export function StatusDot({ state, className }: { state: 'running' | 'stopped' | 'busy' | 'error'; className?: string }) {
  return (
    <span
      className={cx(
        'inline-block size-2 shrink-0 rounded-full',
        state === 'running' && 'bg-green-dot shadow-[0_0_0_2px_var(--green-soft)]',
        state === 'stopped' && 'border-[1.5px] border-fg-3',
        state === 'busy' && 'dot-pulse bg-orange-dot',
        state === 'error' && 'bg-red-dot',
        className,
      )}
    />
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx('size-3.5 animate-spin text-fg-2', className)} strokeWidth={2.2} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] bg-kbd px-1 font-sans text-[11px] font-medium text-fg-2">{children}</kbd>;
}

// ---------------------------------------------------------------------------
// Form controls
// ---------------------------------------------------------------------------

export function TextField({ className, mono, ...rest }: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }) {
  return (
    <input
      spellCheck={false}
      autoCorrect="off"
      autoCapitalize="off"
      className={cx(
        'h-[26px] w-full rounded-[6px] border border-input-border bg-input px-2 text-[13px] text-fg placeholder:text-fg-3 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]',
        mono && 'font-mono text-[12px]',
        className,
      )}
      {...rest}
    />
  );
}

export function Checkbox({
  checked,
  onChange,
  disabled,
  label,
  description,
  className,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  description?: ReactNode;
  className?: string;
  /** Accessible name when the checkbox has no `label` (its title is drawn next to it). */
  ariaLabel?: string;
}) {
  return (
    <label className={cx('flex items-start gap-2', disabled && 'opacity-45', className)}>
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx(
          'mt-[1px] inline-flex size-[15px] shrink-0 items-center justify-center rounded-[4px] border transition-colors',
          checked ? 'border-accent bg-accent text-white' : 'border-input-border bg-input',
        )}
      >
        {checked && <Check className="size-[11px]" strokeWidth={3.2} />}
      </button>
      {(label || description) && (
        <span className="min-w-0">
          {label && <span className="block text-[13px] leading-[17px]">{label}</span>}
          {description && <span className="block text-[12px] text-fg-2">{description}</span>}
        </span>
      )}
    </label>
  );
}

export function Switch({ checked, onChange, disabled, tone = 'accent' }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; tone?: 'accent' | 'red' }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-[20px] w-[34px] shrink-0 rounded-full transition-colors disabled:opacity-45',
        checked ? (tone === 'red' ? 'bg-red-dot' : 'bg-accent') : 'bg-fill-strong',
      )}
    >
      <span
        className={cx(
          'absolute top-[2px] size-4 rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.3)] transition-[left] duration-150',
          checked ? 'left-[16px]' : 'left-[2px]',
        )}
      />
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
  className,
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode; icon?: LucideIcon; disabled?: boolean }>;
  onChange: (v: T) => void;
  size?: 'md' | 'lg';
  className?: string;
}) {
  return (
    <div role="radiogroup" className={cx('inline-flex rounded-[7px] bg-fill p-[2px]', className)}>
      {options.map((o) => {
        const active = o.value === value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cx(
              'inline-flex flex-1 items-center justify-center gap-1.5 rounded-[5px] font-medium whitespace-nowrap transition-colors disabled:opacity-40',
              size === 'lg' ? 'h-[26px] px-3.5 text-[13px]' : 'h-[22px] px-2.5 text-[12px]',
              active ? 'bg-raised text-fg shadow-[0_0.5px_2px_rgb(0_0_0/0.18)] dark:bg-fill-strong' : 'text-fg-2 enabled:hover:text-fg',
            )}
          >
            {Icon && <Icon className="size-3.5" strokeWidth={2} />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-2 flex h-6 items-center justify-between px-0.5">
      <h2 className="text-[13px] font-semibold text-fg">{children}</h2>
      {action}
    </div>
  );
}

export function Group({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('overflow-hidden rounded-[10px] border border-card-border bg-card shadow-[var(--card-shadow)]', className)}>{children}</div>
  );
}

export function Row({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cx('flex min-h-[36px] items-center gap-4 border-b border-sep px-3.5 py-1.5 last:border-b-0', className)}>
      <div className="w-[132px] shrink-0 text-fg-2">{label}</div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
  actions,
  footer,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  /** Below the actions (T148: the first-run checklist); the state then grows past the window and scrolls. */
  footer?: ReactNode;
}) {
  return (
    <div className={cx('flex flex-col items-center justify-center px-10 text-center', footer ? 'min-h-full py-10' : 'h-full')}>
      <div className="mb-4 flex size-14 items-center justify-center rounded-[16px] bg-fill">
        <Icon className="size-7 text-fg-3" strokeWidth={1.6} />
      </div>
      <div className="text-[15px] font-semibold">{title}</div>
      {children && <div className="mt-1 max-w-[360px] text-[13px] text-fg-2">{children}</div>}
      {actions && <div className="mt-5 flex gap-2">{actions}</div>}
      {footer && <div className="mt-9 flex w-full justify-center">{footer}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sheet (modal attached to the top of the window, like a macOS sheet)
// ---------------------------------------------------------------------------

/**
 * Open sheets, bottom first (T112: a job log over the environment sheet). Only the top one takes Escape and the
 * focus; the ones below are inert (no focus, no clicks) and keep their state until they are on top again.
 */
const openSheets: string[] = [];
const sheetListeners = new Set<() => void>();

function changeSheets(change: () => void): void {
  change();
  for (const l of sheetListeners) l();
}

function subscribeSheets(l: () => void): () => void {
  sheetListeners.add(l);
  return () => sheetListeners.delete(l);
}

/** The sheet `id` is open with another one over it. */
function useCovered(id: string): boolean {
  return useSyncExternalStore(subscribeSheets, () => {
    const at = openSheets.indexOf(id);
    return at !== -1 && at < openSheets.length - 1;
  });
}

export function Sheet({
  onClose,
  children,
  width = 680,
  className,
  label,
  dismissOnOutsideClick = false,
}: {
  /** Escape on the top sheet and, with `dismissOnOutsideClick`, a click outside it. Its own buttons close it themselves. */
  onClose: () => void;
  children: ReactNode;
  width?: number;
  className?: string;
  label: string;
  /**
   * A click on the dimmed window around the sheet closes it (T124). Off by default: a sheet that holds work (a plan,
   * a running job) or typing closes only through its own buttons, and Escape where it allows; a read-only sheet
   * (notes, a log, About) turns it on. Each sheet takes its value from OUTSIDE_CLICK_CLOSES (lib/sheet-dismiss.ts).
   */
  dismissOnOutsideClick?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const covered = useCovered(id);
  // Callers may pass a new onClose on every render: nothing below depends on its identity.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  /** Opened over another sheet: the control that opened it (its Show Log), focused again when it closes. */
  const opener = useRef<HTMLElement | undefined>(undefined);
  useEffect(() => {
    if (openSheets.length > 0 && !opener.current && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    changeSheets(() => openSheets.push(id));
    const onKey = (e: KeyboardEvent) => {
      // Escape closes the top sheet only: the one below keeps its form and its own question (T112).
      if (e.key === 'Escape' && openSheets.at(-1) === id) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      changeSheets(() => {
        const at = openSheets.indexOf(id);
        if (at !== -1) openSheets.splice(at, 1);
      });
      // Once the sheet below is no longer inert (its next render).
      const back = opener.current;
      if (back) setTimeout(() => back.isConnected && !back.closest('[inert]') && back.focus({ preventScroll: true }), 0);
    };
  }, [id]);
  // Focus the designated control (enabled), else the dialog itself (no stray focus ring on the first
  // button): when the sheet opens, then only while no control in it has the focus (its control was
  // removed or disabled by a phase change). A field being typed in keeps focus and caret through
  // every re-render (T46: the folder name lost them on each keystroke and plan). A sheet under another
  // one leaves the focus to it.
  const opened = useRef(false);
  useEffect(() => {
    const root = ref.current;
    if (!root || covered) return;
    const active = document.activeElement;
    if (opened.current && active && active !== document.body && active !== root) return;
    opened.current = true;
    const target = root.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? root;
    if (target !== active) target.focus({ preventScroll: true });
  });
  return (
    <div
      className="anim-fade fixed inset-0 z-40 flex items-start justify-center bg-[var(--overlay)] pt-[46px]"
      inert={covered}
      onMouseDown={(e) => dismissOnOutsideClick && e.target === e.currentTarget && onClose()}
    >
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        style={{ width }}
        className={cx('anim-sheet flex max-h-[calc(100vh-70px)] flex-col overflow-hidden rounded-[12px] bg-bg shadow-[var(--sheet-shadow)] focus-visible:outline-none', className)}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * `data-sheet-footer` scopes a test to the sheet's own primary/cancel buttons, distinct from any
 * same-named button a result panel shows above the footer (T100: "Add Environment" / "Save" next to
 * "Not saved yet").
 */
export function SheetFooter({ children, left, top }: { children: ReactNode; left?: ReactNode; /** A full-width row above the buttons (a typed confirmation). */ top?: ReactNode }) {
  if (top) {
    return (
      <div className="shrink-0 space-y-2.5 border-t border-sep bg-group/60 px-5 py-3" data-sheet-footer>
        <div className="text-[12px] text-fg-2">{top}</div>
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 text-[12px] text-fg-2">{left}</div>
          {children}
        </div>
      </div>
    );
  }
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-sep bg-group/60 px-5 py-3" data-sheet-footer>
      <div className="min-w-0 flex-1 text-[12px] text-fg-2">{left}</div>
      {children}
    </div>
  );
}

/**
 * A question over the sheet it belongs to, like a macOS alert sheet (T100: "Discard changes?"). Render it
 * inside a `Sheet` with `className="relative"`. The default button (`cancelLabel`, rightmost) has the focus,
 * so Return picks it, and Tab stays between the two buttons. The parent sheet's onClose (Escape, and a click
 * outside where the sheet takes one) should call `onCancel` while it shows. The focus goes back where it was when it goes.
 */
export function SheetAlert({
  title,
  message,
  cancelLabel,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  title: string;
  message: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    card.current?.querySelector<HTMLButtonElement>('[data-alert-default]')?.focus({ preventScroll: true });
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div className="anim-fade absolute inset-0 z-10 flex items-start justify-center bg-[var(--overlay)] pt-[72px]">
      <div
        ref={card}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="anim-sheet w-[320px] rounded-[12px] bg-raised px-5 pt-4 pb-3.5 shadow-[var(--sheet-shadow)]"
        onKeyDown={(e) => {
          if (e.key !== 'Tab') return;
          // Two buttons: Tab and Shift-Tab go from one to the other, never to the form behind.
          const buttons = [...(card.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          e.preventDefault();
          buttons[(at + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
        }}
      >
        <div className="text-[13px] font-semibold">{title}</div>
        <div className="mt-1 text-[12px] leading-snug text-fg-2">{message}</div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onConfirm}>{confirmLabel}</Button>
          <Button variant="primary" onClick={onCancel} data-alert-default>
            {cancelLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** `hint`: the tooltip when closing does more than close (T124: "Close and stop the preview…"); the name stays "Close". */
export function CloseButton({ onClick, hint }: { onClick: () => void; hint?: string | undefined }) {
  return <IconButton icon={X} label="Close" onClick={onClick} {...(hint ? { title: hint } : {})} />;
}
