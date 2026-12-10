import { ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { certName, ftpProblem, hasPlainFtpWarning, PLAIN_FTP_LABEL, PLAIN_FTP_RISK, shortDate, tlsReasonText } from '../../../shared/ftp';
import type { FtpCertificateDetails, FtpTestView } from '../../../shared/ftp';
import type { SftpSecretMode } from '../../../shared/sftp';
import { ApiError, api, errorMessage } from '../lib/api';
import { DemoNote, FailedTest, Line, RootLine, SecretStatus, TestingLine, TestLogButton } from './SftpParts';
import type { SecretTestOutcome } from './SftpParts';
import { Button, cx } from './ui';

export type FtpCertificateCode = 'FTP_TLS_UNTRUSTED' | 'FTP_TLS_PIN_MISMATCH';

export type FtpTestOutcome =
  | { kind: 'idle' }
  | { kind: 'testing'; source: SftpSecretMode; typed: boolean }
  /** `trusted`: the fingerprint the user just trusted (a different one now is worth saying). */
  | { kind: 'ok'; result: FtpTestView; user: string; host: string; port: number; trusted?: string }
  /** `jobId`: the test's job (T112: Show Log once main saved its log). */
  | { kind: 'certificate'; code: FtpCertificateCode; details: FtpCertificateDetails; jobId?: string | undefined }
  | SecretTestOutcome;

const where = (host: string, port: number) => `${host}:${port}`;

/**
 * FTP_TLS_UNTRUSTED (the certificate no authority this Mac trusts vouches for) or FTP_TLS_PIN_MISMATCH
 * (not the certificate trusted before, in red like a changed SFTP host key): what the server presents and
 * "Trust This Certificate…" / "Trust the New Certificate…" behind an explicit confirmation. Main pins the
 * fingerprint it saw (the renderer sends the id main issued, never a host nor a fingerprint), then
 * `onTrusted` runs (test again / preview again). `logJobId`: the Test Connection that reported it (T112: Show Log).
 */
export function CertificateTrust({
  siteId,
  code,
  details,
  onTrusted,
  logJobId,
  className,
}: {
  siteId: string;
  code: FtpCertificateCode;
  details: FtpCertificateDetails;
  onTrusted?: (fingerprint256: string) => void;
  logJobId?: string | undefined;
  className?: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const changed = code === 'FTP_TLS_PIN_MISMATCH';
  const problem = ftpProblem(code)!;
  const subject = certName(details.subject);
  const issuer = details.issuer === details.subject && details.issuer ? 'Itself (self-signed)' : certName(details.issuer);

  const trust = async () => {
    if (!details.testId) return;
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.environments.trustFtpCertificate(siteId, { testId: details.testId }, { confirmed: true });
      setConfirming(false);
      onTrusted?.(r.fingerprint256);
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'FTP_TEST_EXPIRED' ? 'This result is out of date: test the connection again.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={cx(
        'rounded-[8px] border px-3 py-2.5 text-[12.5px] leading-snug',
        changed ? 'border-red-dot/30 bg-red-soft' : 'border-orange-dot/35 bg-orange-soft/60',
        className,
      )}
      role="alert"
      data-ftp-cert={changed ? 'changed' : 'untrusted'}
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className={cx('mt-px size-4 shrink-0', changed ? 'text-red' : 'text-orange')} strokeWidth={2} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold">
            {problem.title}: <span className="font-mono text-[12px]">{where(details.host, details.port)}</span>
          </div>
          <div className="mt-0.5 text-fg">{changed ? problem.fix : `${tlsReasonText(details)} Trust it only if your host confirms its fingerprint.`}</div>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11.5px]">
            {changed && (
              <>
                <dt className="text-fg-2">Trusted before</dt>
                <dd className="selectable font-mono break-words text-fg" data-fingerprint="expected">
                  {details.expectedFingerprint256 ? <Fingerprint value={details.expectedFingerprint256} /> : 'unknown'}
                </dd>
              </>
            )}
            <dt className="text-fg-2">{changed ? 'Presented now' : 'SHA-256'}</dt>
            <dd className={cx('selectable font-mono break-words', changed ? 'text-red' : 'text-fg')} data-fingerprint="actual">
              <Fingerprint value={details.fingerprint256} />
            </dd>
            {subject && (
              <>
                <dt className="text-fg-2">Issued to</dt>
                <dd className="selectable break-words text-fg" data-cert-subject>
                  {subject}
                </dd>
              </>
            )}
            {issuer && (
              <>
                <dt className="text-fg-2">Issued by</dt>
                <dd className="selectable break-words text-fg" data-cert-issuer>
                  {issuer}
                </dd>
              </>
            )}
            {details.validTo && (
              <>
                <dt className="text-fg-2">Expires</dt>
                <dd className="text-fg" data-cert-expires>
                  {shortDate(details.validTo)}
                </dd>
              </>
            )}
          </dl>
          {!details.testId ? (
            <div className="mt-2 text-[11.5px] text-fg-2">Test the connection in the environment’s settings to review and trust this certificate.</div>
          ) : confirming ? (
            <div className="mt-2.5 rounded-[6px] bg-raised/70 px-2.5 py-2" data-ftp-trust-confirm>
              <div className="text-fg">
                {changed ? 'Trust the new certificate' : 'Trust this certificate'} only if your host confirms that the server presents the SHA-256 fingerprint above. Navette then
                accepts this certificate, and only this one, for <span className="font-mono text-[11.5px]">{where(details.host, details.port)}</span>
                {changed ? ' instead of the one it trusted before' : ''}.
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button size="sm" variant={changed ? 'danger' : 'primary'} loading={busy} onClick={() => void trust()}>
                  {changed ? 'Trust New Certificate' : 'Trust Certificate'}
                </Button>
                <Button size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Button size="sm" icon={ShieldCheck} onClick={() => setConfirming(true)}>
                {changed ? 'Trust the New Certificate…' : 'Trust This Certificate…'}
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
 * What Test Connection found: the TLS state (encrypted and trusted how, or plain), the login and where its
 * password came from, the WordPress root. `onUseRoot`: "Use This Folder" on a suggested root;
 * `onUseAccount`: "Use <account>" when several 1Password accounts are signed in; `footer`: below a good
 * result (the form's "Not saved yet").
 */
export function FtpTestResult({
  outcome,
  onUseRoot,
  onUseAccount,
  footer,
}: {
  outcome: FtpTestOutcome;
  onUseRoot?: (path: string) => void;
  onUseAccount?: (account: string) => void;
  footer?: ReactNode;
}) {
  if (outcome.kind === 'idle' || outcome.kind === 'certificate') return null;
  if (outcome.kind === 'testing') return <TestingLine source={outcome.source} typed={outcome.typed} data-ftp-test="testing" />;
  if (outcome.kind === 'error' || outcome.kind === 'op-account') return <FailedTest outcome={outcome} onUseAccount={onUseAccount} test="data-ftp-test" />;
  const { result: r, trusted } = outcome;
  const tls = r.tls;
  const changedAgain = trusted !== undefined && tls.fingerprint256 !== undefined && tls.fingerprint256 !== trusted;
  const mode = tls.security === 'ftps-implicit' ? 'implicit FTPS' : 'FTPS';
  return (
    <div className="mt-2 rounded-[8px] border border-card-border bg-card px-3 py-2.5 text-[12.5px] leading-snug shadow-[var(--card-shadow)]" data-ftp-test="ok">
      <Line ok>
        Logged in as <span className="font-mono text-[12px]">{outcome.user}</span> on <span className="font-mono text-[12px]">{where(outcome.host, outcome.port)}</span>. Nothing
        was written on the server.
      </Line>
      <SecretStatus secret={r.secret} />
      {tls.trust === 'none' || hasPlainFtpWarning(r) ? (
        <Line warn>
          <span data-ftp-tls="none">Not encrypted (plain FTP): the password and files travel in the clear.</span>
        </Line>
      ) : (
        <Line ok={!changedAgain} warn={changedAgain}>
          <span data-ftp-tls={tls.trust}>
            {changedAgain
              ? 'The server now presents yet another certificate than the one you trusted:'
              : tls.trust === 'ca'
                ? `Encrypted with ${mode}${tls.protocol ? ` (${tls.protocol})` : ''}: the certificate is valid for this host.`
                : `Encrypted with ${mode}${tls.protocol ? ` (${tls.protocol})` : ''}: the certificate matches the one you trusted.`}
          </span>
          {tls.fingerprint256 && (
            <span className="selectable mt-0.5 block font-mono text-[11px] break-words text-fg-2" data-ftp-fingerprint={tls.trust}>
              <Fingerprint value={tls.fingerprint256} />
            </span>
          )}
          {tls.validTo && <span className="mt-0.5 block text-[11.5px] text-fg-2">Expires {shortDate(tls.validTo)}</span>}
        </Line>
      )}
      <RootLine root={r.root} onUseRoot={onUseRoot} />
      {r.demo && <DemoNote />}
      <TestLogButton jobId={r.jobId} className="mt-1.5 ml-6" />
      {footer}
    </div>
  );
}

/** A SHA-256 fingerprint (`AB:CD:…`) that wraps between bytes only (copies as one line). */
function Fingerprint({ value }: { value: string }) {
  const bytes = value.split(':');
  return (
    <>
      {bytes.map((b, i) => (
        <span key={i}>
          {b}
          {i < bytes.length - 1 && (
            <>
              :<wbr />
            </>
          )}
        </span>
      ))}
    </>
  );
}

/**
 * "FTP (not encrypted)" in red (T121): a preview, the typed confirmation of a push to a protected environment, a
 * finished sync in Activity. Shown from core's `securityWarnings` where there are some, else from the environment
 * (plainFtpShown).
 */
export function PlainFtpLine({ className }: { className?: string }) {
  return (
    <div className={cx('flex items-center gap-2 rounded-[8px] bg-red-soft px-3 py-2 text-[12px]', className)} role="note" data-plain-ftp>
      <ShieldOff className="size-3.5 shrink-0 text-red" strokeWidth={2.2} />
      <span className="min-w-0 flex-1 text-fg">
        <span className="font-semibold text-red">{PLAIN_FTP_LABEL}</span> {PLAIN_FTP_RISK}
      </span>
    </div>
  );
}
