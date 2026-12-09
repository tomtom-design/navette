import { Lock } from 'lucide-react';
import { cx, TextField } from './ui';

/** The typed-confirmation rule of pushes and deploys to protected environments (main checks it again). */
export function phraseConfirmed(phrase: string | undefined, typed: string): boolean {
  return !!phrase && typed.trim() === phrase;
}

/** "Type <phrase> to confirm" field, in a sheet footer (pushes and deploys to protected environments). */
export function ConfirmPhrase({
  phrase,
  value,
  onChange,
  onSubmit,
  wide = false,
}: {
  phrase: string;
  value: string;
  onChange: (v: string) => void;
  /** Enter with the right phrase typed. */
  onSubmit?: () => void;
  /** On a row of its own: the field takes the rest of it (a site's name, Delete Site). */
  wide?: boolean;
}) {
  const confirmed = phraseConfirmed(phrase, value);
  return (
    <label className={cx('flex items-center gap-2.5', wide && 'w-full')}>
      <Lock className="size-3.5 shrink-0 text-red" strokeWidth={2.4} />
      <span className="whitespace-nowrap text-fg">
        Type <span className="selectable rounded-[4px] bg-red-soft px-1 py-px font-mono text-red">{phrase}</span> to confirm
      </span>
      <TextField
        mono
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && confirmed) onSubmit?.();
        }}
        placeholder={phrase}
        className={cx(wide ? 'min-w-[200px] flex-1' : 'w-[170px]', confirmed && 'border-green-dot focus:border-green-dot')}
        aria-label="Confirmation phrase"
        data-autofocus
      />
    </label>
  );
}
