import { AlertTriangle, CheckCircle2, KeyRound, LockKeyhole } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { WpeCredentialStatus } from '../../../shared/types';
import { emailProblem, isKeychainAccount, passwordRefProblem, userRefProblem, wpeProblem } from '../../../shared/wpe';
import { clearWpeSuggestions } from '../lib/actions';
import { ApiError, api, errorMessage } from '../lib/api';
import { toast } from '../lib/store';
import { Badge, Button, cx, Spinner, TextField } from './ui';

type Mode = 'op' | 'keychain';

type Outcome =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'ok'; accountCount: number }
  | { kind: 'error'; title: string; fix?: string; detail?: string };

/** Code + message of a failed call as a title, a fix and the detail (validation messages cleaned up). */
function outcomeOf(err: unknown, source?: Mode): Extract<Outcome, { kind: 'error' }> {
  const code = err instanceof ApiError ? err.code : undefined;
  const message = errorMessage(err);
  if (code === 'INVALID_INPUT') {
    // "wpengine.saveRefs: ✖ <message>\n  → at [0].password"
    const detail = message.replace(/^wpengine\.\w+:\s*/, '').replace(/^✖\s*/, '').split('\n')[0];
    return { kind: 'error', title: 'Check the fields', ...(detail ? { detail } : {}) };
  }
  const p = wpeProblem(code, source);
  return { kind: 'error', title: p.title, fix: p.fix, detail: message };
}

/** Settings › Hosting › WP Engine API: 1Password references (default) or a password kept in the login keychain. */
export function WpeApiSection() {
  const [status, setStatus] = useState<WpeCredentialStatus>();
  const [mode, setMode] = useState<Mode>('op');
  const [user, setUser] = useState('');
  const [passwordRef, setPasswordRef] = useState('');
  /** Keychain mode only: typed once, sent to main, cleared right after. */
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState<'save' | 'remove' | undefined>();
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });

  const adopt = (s: WpeCredentialStatus) => {
    setStatus(s);
    setMode(s.source === 'keychain' ? 'keychain' : 'op');
    setUser(s.user ?? '');
    setPasswordRef(s.passwordRef ?? '');
    setPassword('');
    setEmail(s.configured ? (s.email ?? '') : '');
  };

  useEffect(() => {
    api.wpengine.status().then(adopt, () => undefined);
  }, []);

  const savedUser = status && status.source === mode ? (status.user ?? '') : '';
  const savedEmail = status?.configured ? (status.email ?? '') : '';
  const emailDirty = email.trim() !== savedEmail;
  const keychainSaved = status?.source === 'keychain' && user.trim() === savedUser;
  const refsDirty = mode === 'op' ? user.trim() !== savedUser || passwordRef.trim() !== (status?.passwordRef ?? '') : user.trim() !== savedUser || password !== '';
  const dirty = refsDirty || (status?.configured === true && emailDirty) || (status?.source !== mode && status?.configured === true);

  const userProblem = mode === 'op' ? userRefProblem(user) : user.trim() && !isKeychainAccount(user.trim()) ? 'Letters, digits and . _ @ + - only.' : undefined;
  const pwProblem = mode === 'op' ? passwordRefProblem(passwordRef) : undefined;
  const mailProblem = emailProblem(email);
  const complete = mode === 'op' ? !!user.trim() && !!passwordRef.trim() : !!user.trim() && (!!password || keychainSaved);
  const valid = complete && !userProblem && !pwProblem && !mailProblem;

  const save = async (): Promise<WpeCredentialStatus | undefined> => {
    setBusy('save');
    setOutcome({ kind: 'idle' });
    try {
      const notificationEmail = email.trim();
      let next: WpeCredentialStatus;
      if (!refsDirty && status?.source === mode && status.configured) next = await api.wpengine.setEmail(notificationEmail);
      else if (mode === 'op') next = await api.wpengine.saveRefs({ user: user.trim(), password: passwordRef.trim(), notificationEmail });
      else next = await api.wpengine.saveKeychain({ user: user.trim(), password, notificationEmail });
      adopt(next);
      // Other credentials, other installs: site pages ask for their WP Engine suggestions again.
      clearWpeSuggestions();
      return next;
    } catch (err) {
      setPassword('');
      setOutcome(outcomeOf(err));
      return undefined;
    } finally {
      setBusy(undefined);
    }
  };

  const test = async () => {
    if (dirty) {
      if (!valid || !(await save())) return;
    }
    setOutcome({ kind: 'testing' });
    try {
      const res = await api.wpengine.test();
      setOutcome({ kind: 'ok', accountCount: res.accountCount });
    } catch (err) {
      setOutcome(outcomeOf(err, mode));
    }
  };

  const remove = async () => {
    setBusy('remove');
    setOutcome({ kind: 'idle' });
    try {
      const wasKeychain = status?.source === 'keychain';
      adopt(await api.wpengine.remove());
      clearWpeSuggestions();
      toast({ kind: 'success', title: wasKeychain ? 'Removed from the Keychain' : 'WP Engine API credentials removed' }, 2600);
    } catch (err) {
      setOutcome(outcomeOf(err));
    } finally {
      setBusy(undefined);
    }
  };

  const switchMode = (next: Mode) => {
    setMode(next);
    setOutcome({ kind: 'idle' });
    setPassword('');
    setUser(status?.source === next ? (status.user ?? '') : next === 'keychain' && status?.user && isKeychainAccount(status.user) ? status.user : '');
    setPasswordRef(status?.passwordRef ?? '');
  };

  const badge =
    outcome.kind === 'ok' ? (
      <Badge tone="green">Connected</Badge>
    ) : status?.source === 'op' ? (
      <Badge tone="accent">1Password</Badge>
    ) : status?.source === 'keychain' ? (
      <Badge tone="accent">Keychain</Badge>
    ) : (
      <Badge>Not set</Badge>
    );

  return (
    <div className="space-y-4" data-wpe-api={status?.source ?? 'loading'}>
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
          <KeyRound className="size-[18px]" strokeWidth={1.8} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 font-semibold">
            WP Engine API
            {badge}
          </div>
          <div className="mt-0.5 text-[12px] leading-snug text-fg-2">
            Optional. Finds install names, creates a WP Engine backup point before each push and purges the cache after it. Navette keeps only references:
            the password stays in 1Password{mode === 'keychain' || status?.source === 'keychain' ? ' or your login keychain' : ''}. Create API credentials in the WP
            Engine User Portal › API Access.
          </div>
        </div>
      </div>

      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && dirty) void save();
        }}
      >
        {mode === 'op' ? (
          <>
            <Field label="API user" hint="The API user ID, or its 1Password reference." problem={userProblem}>
              <TextField mono aria-label="API user" value={user} onChange={(e) => setUser(e.target.value)} placeholder="op://Private/WP Engine API/username" />
            </Field>
            <Field label="API password" hint="In 1Password, right-click a field › Copy Secret Reference." problem={pwProblem}>
              <TextField
                mono
                aria-label="API password reference"
                value={passwordRef}
                onChange={(e) => setPasswordRef(e.target.value)}
                placeholder="op://Private/WP Engine API/credential"
              />
            </Field>
          </>
        ) : (
          <>
            <Field label="API user ID" problem={userProblem}>
              <TextField mono aria-label="API user ID" value={user} onChange={(e) => setUser(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
            </Field>
            <Field
              label="API password"
              hint={
                keychainSaved
                  ? 'Saved in your login keychain. Type a new one to replace it.'
                  : 'Typed once: Navette saves it in your login keychain and never shows it again.'
              }
            >
              <div className="relative">
                <TextField
                  type="password"
                  aria-label="API password"
                  autoComplete="off"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={keychainSaved ? 'Saved in Keychain' : ''}
                  className={cx(keychainSaved && !password && 'pl-7')}
                />
                {keychainSaved && !password && <LockKeyhole className="pointer-events-none absolute top-[6px] left-2 size-3.5 text-fg-3" strokeWidth={2} />}
              </div>
            </Field>
          </>
        )}
        <Field
          label="Notification email"
          hint="WP Engine emails it when a backup point is ready. Without one, pushes skip the backup point."
          problem={mailProblem}
        >
          <TextField aria-label="Notification email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
        </Field>

        <Field label="">
          <div className="flex items-center gap-2">
            <Button type="submit" variant="primary" disabled={!valid || !dirty} loading={busy === 'save'}>
              {mode === 'keychain' && password ? 'Save to Keychain' : 'Save'}
            </Button>
            <Button onClick={() => void test()} disabled={!(status?.configured || valid) || outcome.kind === 'testing' || !!busy}>
              Test Connection
            </Button>
            <div className="flex-1" />
            {status?.configured && (
              <Button variant="ghost" onClick={() => void remove()} loading={busy === 'remove'} disabled={outcome.kind === 'testing'}>
                {status.source === 'keychain' ? 'Remove from Keychain' : 'Remove'}
              </Button>
            )}
          </div>
          <TestOutcome outcome={outcome} mode={mode} />
          <button
            type="button"
            className="mt-3 text-[12px] text-accent hover:underline"
            onClick={() => switchMode(mode === 'op' ? 'keychain' : 'op')}
            data-wpe-mode-toggle
          >
            {mode === 'op' ? 'Store the password in the Keychain instead…' : 'Use 1Password references instead…'}
          </button>
        </Field>
      </form>
    </div>
  );
}

function TestOutcome({ outcome, mode }: { outcome: Outcome; mode: Mode }) {
  if (outcome.kind === 'idle') return null;
  if (outcome.kind === 'testing') {
    return (
      <div className="mt-2.5 flex items-center gap-2 text-[12px] text-fg-2" data-wpe-test="testing">
        <Spinner />
        {mode === 'op' ? 'Testing… 1Password may ask you to approve with Touch ID.' : 'Testing… macOS may ask to allow Keychain access.'}
      </div>
    );
  }
  if (outcome.kind === 'ok') {
    return (
      <div className="mt-2.5 flex items-center gap-1.5 text-[12.5px] font-medium text-green" data-wpe-test="ok">
        <CheckCircle2 className="size-4" strokeWidth={2.2} />
        Connected · {outcome.accountCount} account{outcome.accountCount === 1 ? '' : 's'}
      </div>
    );
  }
  return (
    <div className="mt-2.5 flex items-start gap-2.5 rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug" data-wpe-test="error" role="alert">
      <AlertTriangle className="mt-px size-4 shrink-0 text-red" strokeWidth={2} />
      <div className="min-w-0">
        <div className="font-semibold">{outcome.title}</div>
        {outcome.fix && <div className="mt-0.5 text-fg">{outcome.fix}</div>}
        {outcome.detail && <div className="selectable mt-1 text-[11.5px] break-words text-fg-2">{outcome.detail}</div>}
      </div>
    </div>
  );
}

function Field({ label, hint, problem, children }: { label: string; hint?: string; problem?: string | undefined; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[150px_1fr] items-start gap-4">
      <div className="pt-1 text-right text-[13px] text-fg-2">{label}</div>
      <div className="min-w-0">
        {children}
        {(problem ?? hint) && <div className={cx('mt-1.5 text-[11.5px] leading-snug', problem ? 'text-red' : 'text-fg-3')}>{problem ?? hint}</div>}
      </div>
    </div>
  );
}
