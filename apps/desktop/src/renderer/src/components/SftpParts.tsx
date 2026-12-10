import { AlertTriangle, CheckCircle2, CircleAlert, FileText, FolderCheck, Info, KeyRound, ShieldAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { hostWithOpAccount, opAccountProblem, secretSourceText, secretValueWarning } from '../../../shared/op-ref';
import type { ConnectionSecret } from '../../../shared/op-ref';
import { missingWordPressParts, sftpProblem } from '../../../shared/sftp';
import type { SftpHostKeyDetails, SftpProblem, SftpSecretMode, SftpTestView, SftpTrustTarget } from '../../../shared/sftp';
import type { Environment } from '../../../shared/types';
import { ApiError, api, errorMessage } from '../lib/api';
import { hasSavedLog, openLogOverSheet, useStore } from '../lib/store';
import { Button, cx, Segmented, Spinner, TextField } from './ui';

/**
 * A problem in plain words: what happened, how to fix it, and the engine's own message as the detail. A
 * `neutral` one is an outcome rather than an error (a sync with nothing to do): no red, a status, not an alert.
 * `children`: more lines between the fix and the detail (what a connection test used as the password); `after`: below
 * the detail, unwrapped (a test's Show Log, T112).
 */
export function ProblemBox({
  problem,
  detail,
  className,
  children,
  after,
  ...data
}: {
  problem: SftpProblem & { neutral?: boolean };
  detail?: string | undefined;
  className?: string;
  children?: ReactNode;
  after?: ReactNode;
  [data: `data-${string}`]: string;
}) {
  const neutral = problem.neutral === true;
  const Icon = neutral ? Info : AlertTriangle;
  return (
    <div
      className={cx('flex items-start gap-2.5 rounded-[8px] px-3 py-2.5 text-[12.5px] leading-snug', neutral ? 'bg-fill' : 'bg-red-soft', className)}
      role={neutral ? 'status' : 'alert'}
      {...data}
    >
      <Icon className={cx('mt-px size-4 shrink-0', neutral ? 'text-fg-2' : 'text-red')} strokeWidth={2} />
      <div className="min-w-0">
        <div className="font-semibold">{problem.title}</div>
        <div className="mt-0.5 text-fg">{problem.fix}</div>
        {children && <div className="mt-1.5">{children}</div>}
        {detail && <div className="selectable mt-1 text-[11.5px] break-words text-fg-2">{detail}</div>}
        {after}
      </div>
    </div>
  );
}

/**
 * SECRET_OP_ACCOUNT_REQUIRED: several 1Password accounts are signed in and the reference names none. One
 * "Use <account>" per account core listed (`onChoose`: the caller writes ?account= into the reference);
 * without the list (or without `onChoose`), how to add it by hand, with core's message. `note`: what the choice did.
 */
export function OpAccountChoice({
  accounts,
  onChoose,
  busy,
  note,
  detail,
  className,
  ...data
}: {
  accounts?: string[] | undefined;
  onChoose?: ((account: string) => void) | undefined;
  /** The account being saved (its button spins, the others wait). */
  busy?: string | undefined;
  note?: string | undefined;
  detail?: string | undefined;
  className?: string;
  [data: `data-${string}`]: string;
}) {
  const choices = onChoose && accounts?.length ? accounts : undefined;
  const problem = opAccountProblem(choices);
  return (
    <div
      className={cx('rounded-[8px] border border-orange-dot/35 bg-orange-soft/60 px-3 py-2.5 text-[12.5px] leading-snug', className)}
      role="alert"
      data-op-account-choice={choices ? 'accounts' : 'unlisted'}
      {...data}
    >
      <div className="flex items-start gap-2.5">
        <KeyRound className="mt-px size-4 shrink-0 text-orange" strokeWidth={2} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold">{problem.title}</div>
          <div className="mt-0.5 text-fg">{problem.fix}</div>
          {choices && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {choices.map((a) => (
                <Button key={a} size="sm" loading={busy === a} disabled={busy !== undefined && busy !== a} onClick={() => onChoose!(a)} data-op-account={a}>
                  Use {a}
                </Button>
              ))}
            </div>
          )}
          {note && (
            <div className="mt-1.5 text-[11.5px] text-fg" data-op-account-note>
              {note}
            </div>
          )}
          {/* Core's message repeats the fix; it is worth showing only when there is nothing to choose from. */}
          {detail && !choices && <div className="selectable mt-1 text-[11.5px] break-words text-fg-2">{detail}</div>}
        </div>
      </div>
    </div>
  );
}

/**
 * SECRET_OP_ACCOUNT_REQUIRED of a sync (preview or run) of a saved environment: "Use <account>" writes
 * ?account= into the environment's 1Password reference through sites.update (main checks it like any
 * save), then the user tries again (`retry`: "Preview again."). An environment without a 1Password
 * reference only gets the explanation.
 */
export function EnvOpAccountChoice({
  siteId,
  env,
  accounts,
  detail,
  retry,
  className,
  ...data
}: {
  siteId: string;
  env: Environment | undefined;
  accounts?: string[] | undefined;
  detail?: string | undefined;
  retry: string;
  className?: string;
  [data: `data-${string}`]: string;
}) {
  const [busy, setBusy] = useState<string>();
  const [note, setNote] = useState<string>();
  const canChoose = !!env && !!hostWithOpAccount(env.host, 'my');
  const choose = async (account: string) => {
    const host = env ? hostWithOpAccount(env.host, account) : undefined;
    if (!env || !host) return;
    setBusy(account);
    setNote(undefined);
    try {
      await api.sites.update(siteId, { updateEnvironments: [{ id: env.id, patch: { host } }] });
      setNote(`Saved: ${env.name}’s password reference now names the account ${account}. ${retry}`);
    } catch (err) {
      setNote(`The reference wasn’t saved: ${errorMessage(err)}`);
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <OpAccountChoice
      className={className}
      accounts={accounts}
      onChoose={canChoose ? (a) => void choose(a) : undefined}
      busy={busy}
      note={note}
      detail={detail}
      {...data}
    />
  );
}

/** Where a connection test's password came from, and a warning when the value looks wrong (T97). Never the value. */
export function SecretStatus({ secret, tone = 'ok' }: { secret: ConnectionSecret | undefined; tone?: 'ok' | 'neutral' }) {
  if (!secret) return null;
  const warning = secretValueWarning(secret);
  return (
    <>
      <Line ok={tone === 'ok'} icon={tone === 'ok' ? undefined : KeyRound}>
        <span data-secret-source={secret.provider}>{secretSourceText(secret)}.</span>
      </Line>
      {warning && (
        <Line warn>
          <span data-secret-warning={secret.value}>{warning}.</span>
        </Line>
      )}
    </>
  );
}

/**
 * SFTP_HOSTKEY_MISMATCH: the key trusted before vs the one the server presents now, and "Trust the New
 * Key…" behind an explicit confirmation. Main forgets the pin (the renderer sends ids only); the next
 * connection trusts and pins the server's key, then `onTrusted` runs (test again / preview again).
 * `logJobId`: the Test Connection that reported it (T112: Show Log).
 */
export function HostKeyChanged({
  siteId,
  target,
  details,
  onTrusted,
  logJobId,
  className,
}: {
  siteId: string;
  target: SftpTrustTarget;
  details: SftpHostKeyDetails;
  onTrusted?: (approved: string) => void;
  logJobId?: string | undefined;
  className?: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const problem = sftpProblem('SFTP_HOSTKEY_MISMATCH')!;
  const where = `${details.host}${details.port === 22 ? '' : `:${details.port}`}`;

  const trust = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.environments.trustSftpHostKey(siteId, target, { confirmed: true });
      setConfirming(false);
      onTrusted?.(details.actualFingerprint);
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'SFTP_TEST_EXPIRED' ? 'This result is out of date: test the connection again.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cx('rounded-[8px] border border-red-dot/30 bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)} role="alert" data-sftp-hostkey="changed">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-px size-4 shrink-0 text-red" strokeWidth={2} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold">
            {problem.title}: <span className="font-mono text-[12px]">{where}</span>
          </div>
          <div className="mt-0.5 text-fg">{problem.fix}</div>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11.5px]">
            <dt className="text-fg-2">Trusted before</dt>
            <dd className="selectable font-mono break-all text-fg" data-fingerprint="expected">
              {details.expectedFingerprint ?? 'unknown'}
            </dd>
            <dt className="text-fg-2">Presented now</dt>
            <dd className="selectable font-mono break-all text-red" data-fingerprint="actual">
              {details.actualFingerprint}
            </dd>
          </dl>
          {confirming ? (
            <div className="mt-2.5 rounded-[6px] bg-raised/70 px-2.5 py-2" data-sftp-trust-confirm>
              <div className="text-fg">
                Trust the new key only if your host confirms that the server presents <span className="font-mono text-[11.5px]">{details.actualFingerprint}</span>.
                Navette forgets the old key and trusts the server’s key on the next connection.
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button size="sm" variant="danger" loading={busy} onClick={() => void trust()}>
                  Trust New Key
                </Button>
                <Button size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Button size="sm" icon={KeyRound} onClick={() => setConfirming(true)}>
                Trust the New Key…
              </Button>
              <TestLogButton jobId={logJobId} />
            </div>
          )}
          {error && <div className="mt-1.5 text-[11.5px] text-red">{error}</div>}
        </div>
      </div>
    </div>
  );
}

/**
 * A connection test that failed on the 1Password account (SECRET_OP_ACCOUNT_REQUIRED, `accounts`: core's
 * list) or after reading the password (`secret`: what it used), shared by the SFTP and FTP results.
 * `jobId`: the test's job (T112: Show Log once main saved its log).
 */
export type SecretTestOutcome =
  | { kind: 'op-account'; accounts?: string[] | undefined; detail?: string; jobId?: string | undefined }
  | { kind: 'error'; problem: SftpProblem; detail?: string; secret?: ConnectionSecret | undefined; jobId?: string | undefined };

export type SftpTestOutcome =
  | { kind: 'idle' }
  | { kind: 'testing'; source: SftpSecretMode; typed: boolean }
  | { kind: 'ok'; result: SftpTestView; user: string; host: string; port: number; approved?: string }
  /** `jobId`: the test's job (T112: Show Log once main saved its log). */
  | { kind: 'hostkey'; details: SftpHostKeyDetails; jobId?: string | undefined }
  | SecretTestOutcome;

/**
 * A failed test: the account choice (`onUseAccount`: the form writes ?account= and tests again), or the
 * problem with what the test used as the password. `test`: the `data-*-test` attribute's name.
 */
export function FailedTest({
  outcome,
  onUseAccount,
  test,
}: {
  outcome: SecretTestOutcome;
  onUseAccount?: ((account: string) => void) | undefined;
  test: 'data-sftp-test' | 'data-ftp-test';
}) {
  if (outcome.kind === 'op-account') {
    return (
      <>
        <OpAccountChoice className="mt-2" accounts={outcome.accounts} onChoose={onUseAccount} detail={outcome.detail} {...{ [test]: 'op-account' }} />
        <TestLogButton jobId={outcome.jobId} className="mt-1.5" />
      </>
    );
  }
  return (
    <ProblemBox className="mt-2" problem={outcome.problem} detail={outcome.detail} after={<TestLogButton jobId={outcome.jobId} className="mt-2" />} {...{ [test]: 'error' }}>
      {outcome.secret && <SecretStatus secret={outcome.secret} tone="neutral" />}
    </ProblemBox>
  );
}

/**
 * Show Log in a Test Connection result (T112), once main saved that test's log (core logs each step of an FTP test, T99,
 * and of an SFTP one, T114). The log opens over the sheet: closing it returns to the form as it was.
 */
export function TestLogButton({ jobId, className }: { jobId: string | undefined; className?: string }) {
  const saved = useStore((s) => hasSavedLog(s, jobId));
  if (!saved || !jobId) return null;
  return (
    <Button size="sm" icon={FileText} className={className} onClick={() => openLogOverSheet(jobId)} data-test-log={jobId}>
      Show Log
    </Button>
  );
}

/**
 * What Test Connection found: the host key (pinned now, or known), the login and where its password came
 * from, the WordPress root. `onUseRoot`: "Use This Folder" on a suggested root; `onUseAccount`: "Use
 * <account>" when several 1Password accounts are signed in; `footer`: below a good result (the form's "Not saved yet").
 */
export function SftpTestResult({
  outcome,
  onUseRoot,
  onUseAccount,
  footer,
}: {
  outcome: SftpTestOutcome;
  onUseRoot?: (path: string) => void;
  onUseAccount?: (account: string) => void;
  footer?: ReactNode;
}) {
  if (outcome.kind === 'idle' || outcome.kind === 'hostkey') return null;
  if (outcome.kind === 'testing') return <TestingLine source={outcome.source} typed={outcome.typed} data-sftp-test="testing" />;
  if (outcome.kind === 'error' || outcome.kind === 'op-account') return <FailedTest outcome={outcome} onUseAccount={onUseAccount} test="data-sftp-test" />;
  const { result: r, approved } = outcome;
  const keyChangedAgain = approved !== undefined && approved !== r.hostKey.fingerprint;
  return (
    <div className="mt-2 rounded-[8px] border border-card-border bg-card px-3 py-2.5 text-[12.5px] leading-snug shadow-[var(--card-shadow)]" data-sftp-test="ok">
      <Line ok>
        Connected as <span className="font-mono text-[12px]">{outcome.user}</span> to{' '}
        <span className="font-mono text-[12px]">
          {outcome.host}
          {outcome.port === 22 ? '' : `:${outcome.port}`}
        </span>
        . Nothing was written on the server.
      </Line>
      <SecretStatus secret={r.secret} />
      <Line ok={!keyChangedAgain} warn={keyChangedAgain}>
        {keyChangedAgain
          ? 'The server now presents yet another key than the one you trusted:'
          : r.hostKey.pinned === 'new'
            ? 'Host key trusted on this first connection:'
            : 'Host key matches the trusted one:'}
        <span className="selectable mt-0.5 block font-mono text-[11.5px] break-all text-fg-2" data-sftp-fingerprint={r.hostKey.pinned}>
          {r.hostKey.fingerprint}
        </span>
      </Line>
      <RootLine root={r.root} onUseRoot={onUseRoot} />
      {r.demo && <DemoNote />}
      <TestLogButton jobId={r.jobId} className="mt-1.5 ml-6" />
      {footer}
    </div>
  );
}

/** "Connecting…" with what may ask the user something (Touch ID for 1Password, a Keychain prompt). */
export function TestingLine({ source, typed, ...data }: { source: SftpSecretMode; typed: boolean; [data: `data-${string}`]: string }) {
  return (
    <div className="mt-2 flex items-center gap-2 text-[12px] text-fg-2" {...data}>
      <Spinner />
      {typed || source === 'keychain'
        ? typed
          ? 'Connecting… nothing is written on the server.'
          : 'Connecting… macOS may ask to allow Keychain access.'
        : 'Connecting… 1Password may ask you to approve with Touch ID.'}
    </div>
  );
}

/**
 * What a connection test found at the WordPress root; when it isn't WordPress, the folders below it that
 * are (core's `suggestedRoots`), each with "Use This Folder" (`onUseRoot`: the form sets its root).
 */
export function RootLine({ root, onUseRoot }: { root: SftpTestView['root'] & { suggestedRoots?: string[] | undefined }; onUseRoot?: ((path: string) => void) | undefined }) {
  const missing = missingWordPressParts(root.found);
  const suggested = root.exists && !root.looksLikeWordPress ? (root.suggestedRoots ?? []) : [];
  const line = !root.exists ? (
    <Line warn>
      <span className="font-mono text-[12px]">{root.path}</span> doesn’t exist on the server: check the WordPress root.
    </Line>
  ) : root.looksLikeWordPress ? (
    <Line ok>
      <span className="font-mono text-[12px]">{root.path}</span> looks like WordPress
      {root.found.includes('../wp-config.php') ? ' (wp-config.php one level up)' : ''}.
    </Line>
  ) : (
    <Line warn>
      <span className="font-mono text-[12px]">{root.path}</span> doesn’t look like WordPress: no {missing.join(', ')}.
    </Line>
  );
  if (suggested.length === 0) return line;
  return (
    <>
      {line}
      {suggested.map((p) => (
        <div key={p} className="flex items-center gap-2 py-[2px]" data-suggested-root={p}>
          <FolderCheck className="size-4 shrink-0 text-green" strokeWidth={2.2} />
          <div className="min-w-0 flex-1">
            WordPress found in <span className="selectable font-mono text-[12px] break-all">{p}</span>
          </div>
          {onUseRoot && (
            <Button size="sm" onClick={() => onUseRoot(p)}>
              Use This Folder
            </Button>
          )}
        </div>
      ))}
    </>
  );
}

export function DemoNote() {
  return <div className="mt-1 pl-6 text-[11px] text-fg-3">Demo backend: no server was contacted.</div>;
}

/** One line of a connection test result: a green check, an orange warning, or neutral (`icon`: another neutral icon). */
export function Line({ ok, warn, icon, children }: { ok?: boolean; warn?: boolean; icon?: LucideIcon | undefined; children: React.ReactNode }) {
  const Icon = warn ? CircleAlert : (icon ?? CheckCircle2);
  return (
    <div className="flex items-start gap-2 py-[2px]">
      <Icon className={cx('mt-px size-4 shrink-0', warn ? 'text-orange' : ok ? 'text-green' : 'text-fg-3')} strokeWidth={2.2} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/**
 * Where an SFTP or FTP password lives: the user's 1Password reference, or typed once (sent to main once,
 * kept in the login keychain by main, never shown again).
 */
export function PasswordField({
  mode,
  onMode,
  opRef,
  onOpRef,
  password,
  onPassword,
  keychainSaved,
  keychainMoved,
  opPlaceholder,
}: {
  mode: SftpSecretMode;
  onMode: (m: SftpSecretMode) => void;
  opRef: string;
  onOpRef: (v: string) => void;
  password: string;
  onPassword: (v: string) => void;
  /** A Keychain item already holds this server's password. */
  keychainSaved: boolean;
  /** The host, user or port changed since the item was saved. */
  keychainMoved: boolean;
  opPlaceholder: string;
}) {
  const hint =
    mode === 'op'
      ? 'In 1Password, right-click the password field › Copy Secret Reference. 1Password asks for Touch ID when Navette connects.'
      : keychainSaved
        ? 'Saved in your login keychain. Type a new one to replace it.'
        : keychainMoved
          ? 'The host, user or port changed: type the password again. Navette saves it for the new server and deletes the old Keychain item.'
          : 'Typed once: Navette saves it in your login keychain and never shows it again.';
  return (
    <>
      <Segmented<SftpSecretMode>
        value={mode}
        onChange={(m) => {
          onMode(m);
          onPassword('');
        }}
        options={[
          { value: 'op', label: '1Password' },
          { value: 'keychain', label: 'Keychain' },
        ]}
      />
      <div className="mt-2">
        {mode === 'op' ? (
          <TextField mono aria-label="Password reference" value={opRef} onChange={(e) => onOpRef(e.target.value)} placeholder={opPlaceholder} />
        ) : (
          <TextField
            type="password"
            aria-label="Password"
            autoComplete="off"
            value={password}
            onChange={(e) => onPassword(e.target.value)}
            placeholder={keychainSaved ? 'Saved in Keychain' : ''}
          />
        )}
      </div>
      <div className="mt-1 text-[11.5px] text-fg-3">{hint}</div>
    </>
  );
}
