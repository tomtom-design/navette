import { ChevronDown, ChevronRight, GitBranch, Lock, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { candidatesFor, codeDeployOf, codeDeployProblem, codeLabel, draftOf, sameCodeDeploy } from '../../../shared/deploy';
import type { CodeDeployCandidate, CodeDeployDetection, CodeDeployDraft } from '../../../shared/deploy';
import { envCloseAction, envFormDirty, ftpPlaceKey, PLAIN_FTP_ANY_PLACE, plainFtpChange, plainFtpConfirmation, savedPlainFtpPlace, testRuns } from '../../../shared/env-form';
import type { EnvFormDraft, PlainFtpChange, PlainFtpFields } from '../../../shared/env-form';
import { certificateDetailsOf, ftpDefaultPort, ftpHostOf, ftpHostProblem, ftpPort, ftpProblem, PLAIN_FTP_CONFIRM } from '../../../shared/ftp';
import type { FtpDraft, FtpSecurity } from '../../../shared/ftp';
import { testJobIdOf } from '../../../shared/job-logs';
import { connectionSecretOf, OP_ACCOUNT_REQUIRED, opAccountsOf, withOpAccount } from '../../../shared/op-ref';
import { hostKeyDetailsOf, isInsecurePublicUrl, SFTP_DEFAULT_PORT, sftpHostProblem, sftpProblem, sftpSecretMode, sftpSecretProblem } from '../../../shared/sftp';
import type { SftpDraft, SftpProblem, SftpSecretMode } from '../../../shared/sftp';
import { siteUrlPatch, siteUrlPrefill } from '../../../shared/site-url';
import { sshIdentityOf, withSshIdentity } from '../../../shared/ssh-identity';
import type { EnvSshIdentity, SshIdentityMode } from '../../../shared/ssh-identity';
import type { EnvironmentInput, Host } from '../../../shared/types';
import { installFill } from '../../../shared/wpe-install-list';
import type { InstallListContext } from '../../../shared/wpe-install-list';
import { ApiError, api, errorMessage } from '../lib/api';
import { capitalize } from '../lib/format';
import { setState, toast, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { CertificateTrust, FtpTestResult } from './FtpParts';
import type { FtpTestOutcome } from './FtpParts';
import { HostKeyChanged, PasswordField, SftpTestResult } from './SftpParts';
import type { SecretTestOutcome, SftpTestOutcome } from './SftpParts';
import { Banner } from './SyncSheet';
import { Button, Checkbox, CloseButton, Segmented, Sheet, SheetAlert, SheetFooter, Switch, TextField } from './ui';
import { WpeInstallFinder } from './WpeInstallFinder';

type HostType = Host['type'];
/** T127: what Save or Test Connection does once "Use plain FTP…?" is confirmed for another server. */
type PlainThen = { action: 'save' } | { action: 'test'; trusted?: string | undefined };
type SshOptions = NonNullable<Extract<Host, { type: 'ssh' }>['ssh']>;
const NAMES = ['production', 'staging', 'development'] as const;
const INSTALL_RE = /^[a-z][a-z0-9]{2,13}$/;

function isUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** `findInstall`: open with the WP Engine install list shown (the card's "Find on WP Engine…"). */
export function EnvironmentSheet({ siteId, envId, findInstall }: { siteId: string; envId?: string; findInstall?: boolean }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const existing = site?.environments.find((e) => e.id === envId);
  const hints = useStore((s) => s.hints[siteId]);
  const wpePrimaryDomains = useStore((s) => s.wpePrimaryDomains[siteId]);
  const close = () => setState({ sheet: undefined });

  /** The Site URL field's initial value and note: `env.url`, or the same URL the card shows while it's empty. */
  const prefill = useMemo(() => {
    if (!existing) return { url: '', note: undefined };
    const wpePrimaryDomain = existing.host.type === 'wpengine' && existing.host.install ? wpePrimaryDomains?.[existing.host.install] : undefined;
    return siteUrlPrefill(existing, { hints: hints?.[existing.id], wpePrimaryDomain });
  }, [existing, hints, wpePrimaryDomains]);

  const taken = useMemo(() => new Set(site?.environments.filter((e) => e.id !== envId).map((e) => e.name)), [site, envId]);
  const firstFree = NAMES.find((n) => !taken.has(n)) ?? 'custom';
  const [nameChoice, setNameChoice] = useState<string>(existing ? (NAMES.includes(existing.name as never) ? existing.name : 'custom') : firstFree);
  const [customName, setCustomName] = useState(existing && !NAMES.includes(existing.name as never) ? existing.name : '');
  /** The user picked or typed a name (Add Environment preselects the first free one: picking an install may still change it). */
  const [nameTouched, setNameTouched] = useState(false);
  const [type, setType] = useState<HostType>(existing?.host.type ?? 'wpengine');
  const h = existing?.host;
  const [install, setInstall] = useState(h?.type === 'wpengine' ? (h.install ?? '') : '');
  /** WP Engine site and account of the install: the saved host's, or the install picked with "Find on WP Engine…". */
  const [wpeRefs, setWpeRefs] = useState<{ wpeSiteId?: string; wpeAccountId?: string }>(() =>
    h?.type === 'wpengine' ? { ...(h.wpeSiteId ? { wpeSiteId: h.wpeSiteId } : {}), ...(h.wpeAccountId ? { wpeAccountId: h.wpeAccountId } : {}) } : {},
  );
  const [host, setHost] = useState(h && h.type !== 'wpengine' ? h.host : '');
  const [port, setPort] = useState(h && h.type !== 'wpengine' && h.port ? String(h.port) : '');
  const [user, setUser] = useState(h && h.type !== 'wpengine' ? h.user : '');
  const [root, setRoot] = useState(h && h.type !== 'wpengine' ? h.root : '');
  const [wpCli, setWpCli] = useState(h?.type === 'ssh' ? (h.wpCliPath ?? '') : '');
  const savedSftp = h?.type === 'sftp' ? h : undefined;
  const savedFtp = ftpHostOf(h);
  /** The saved host that has a password and a public URL (SFTP or FTP). */
  const savedRemote = savedSftp ?? savedFtp;
  const [publicUrl, setPublicUrl] = useState(savedRemote?.publicUrl ?? '');
  const [allowInsecure, setAllowInsecure] = useState(savedRemote?.allowInsecureHttp === true);
  /** SFTP / FTP password: the user's 1Password reference, or typed once and kept in the login keychain by main. */
  const [secretMode, setSecretMode] = useState<SftpSecretMode>(sftpSecretMode(savedRemote?.secretRef));
  const [opRef, setOpRef] = useState(savedRemote?.secretRef.startsWith('op://') ? savedRemote.secretRef : '');
  /** Keychain mode only: typed, sent to main once (test or save), cleared after saving. */
  const [password, setPassword] = useState('');
  const [testOutcome, setTestOutcome] = useState<SftpTestOutcome>({ kind: 'idle' });
  /** FTP: FTPS (explicit) unless the environment says otherwise; plain FTP only with its explicit opt-in. */
  const [security, setSecurity] = useState<FtpSecurity>(savedFtp?.security ?? 'ftps-explicit');
  const [allowPlain, setAllowPlain] = useState(savedFtp?.security === 'plain' && savedFtp.allowInsecureFtp === true);
  /** T121: "Use plain FTP for this protected environment?" is open; the fields its Cancel puts back. */
  const [plainAsk, setPlainAsk] = useState<PlainFtpFields>();
  /**
   * T127: the server (host, user, port) "Use Plain FTP" confirmed in this sheet; PLAIN_FTP_ANY_PLACE when host or user
   * was still empty (it then holds for the server the first Save or Test Connection names, only when no opted-in server
   * is saved: T129, plainFtpConfirmation).
   */
  const [confirmedPlace, setConfirmedPlace] = useState<string>();
  /** T127: the Save or Test Connection that asked "Use plain FTP…?" again (another server): run once confirmed. */
  const [plainThen, setPlainThen] = useState<PlainThen>();
  const [plainResume, setPlainResume] = useState<{ then: PlainThen }>();
  const [ftpOutcome, setFtpOutcome] = useState<FtpTestOutcome>({ kind: 'idle' });
  /** `ssh.identity` as set on the environment (undefined: the host type's default). */
  const [identity, setIdentity] = useState<SshIdentityMode | undefined>(h?.type === 'wpengine' || h?.type === 'ssh' ? h.ssh?.identity : undefined);
  const [url, setUrl] = useState(prefill.url);
  /** The field as the sheet opened (`prefill` follows the store: a URL a sync stored meanwhile; T82). */
  const [initialUrl] = useState(prefill.url);
  /** Where an inferred URL came from (prefill, or the install picked); gone the moment the user edits the field. */
  const [urlSourceNote, setUrlSourceNote] = useState(prefill.note);
  const name = nameChoice === 'custom' ? customName.trim().toLowerCase() : nameChoice;
  /** "Find on WP Engine…": this site's WP Engine site first, its other environments' installs not offered. */
  const installContext = useMemo<InstallListContext | undefined>(
    () => (site ? { environments: site.environments, ...(envId ? { envId } : {}), envName: name } : undefined),
    [site, envId, name],
  );
  const [prot, setProt] = useState<boolean>(existing?.protected ?? name === 'production');
  const portNum = port ? Number(port) : undefined;
  /** SFTP and FTP hosts: a password, a public URL and Test Connection. */
  const remote = type === 'sftp' || type === 'ftp';
  /** The port connected to (the field, else the host type's default: 22, or 21 / 990 for FTP). */
  const effectivePort = portNum ?? (type === 'ftp' ? ftpDefaultPort(security) : SFTP_DEFAULT_PORT);
  const savedPort = savedSftp ? (savedSftp.port ?? SFTP_DEFAULT_PORT) : savedFtp ? ftpPort(savedFtp) : undefined;
  /** The saved Keychain item still names this server (same host type, user, host and port). */
  const keychainSaved =
    !!savedRemote &&
    savedRemote.type === type &&
    savedRemote.secretRef.startsWith('keychain:') &&
    savedRemote.user === user &&
    savedRemote.host === host &&
    savedPort === effectivePort;
  /** Host, user or port changed: the saved Keychain item no longer applies (main removes it once unused). */
  const keychainMoved = !!savedRemote && savedRemote.secretRef.startsWith('keychain:') && !keychainSaved;
  const insecureUrl = isInsecurePublicUrl(publicUrl);
  /** Insecure HTTP only for an unprotected environment whose public URL needs it (main enforces it too). */
  const insecureAllowed = !prot && insecureUrl && allowInsecure;
  /** Plain FTP only opted in, protected or not (T121: a protected one confirms it first; main and core refuse it otherwise: FTP_INSECURE). */
  const plainAllowed = security === 'plain' && allowPlain;
  /** T127: the server the form names, and whether its protected plain-FTP opt-in is confirmed for it (else Save and Test ask again). */
  const place = ftpPlaceKey({ user, host, port: effectivePort });
  const plainConfirmation = plainFtpConfirmation(
    { type, security, port, allowPlain, protected: prot },
    place,
    { saved: savedPlainFtpPlace(existing), confirmed: confirmedPlace },
  );
  const remoteProblems = useMemo(() => {
    if (type !== 'sftp' && type !== 'ftp') return [];
    const fields = { host, port: portNum, user, root, publicUrl, allowInsecureHttp: insecureAllowed };
    const hostProblem = type === 'ftp' ? ftpHostProblem({ ...fields, security, allowInsecureFtp: allowPlain }, prot) : sftpHostProblem(fields, prot);
    const secretProblem = sftpSecretProblem(secretMode, { opRef, password, saved: keychainSaved, user, host });
    return [hostProblem, secretProblem].filter((p): p is string => !!p);
  }, [type, host, portNum, user, root, publicUrl, insecureAllowed, security, allowPlain, prot, secretMode, opRef, password, keychainSaved]);

  /** Test Connection runs: a result lands only while its run is the latest (T117). */
  const [runs] = useState(testRuns);
  // A result describes the fields it was run with: any change of a field the test sends (the typed password
  // included) clears it, and a run still in flight is superseded: its result is dropped (T117).
  useEffect(() => {
    runs.supersede();
    setTestOutcome({ kind: 'idle' });
    setFtpOutcome({ kind: 'idle' });
  }, [runs, type, host, port, user, root, publicUrl, insecureAllowed, security, plainAllowed, prot, secretMode, opRef, password]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Code deploy (GitHub Actions): on when the environment has settings or one is set up here. */
  const [codeOn, setCodeOn] = useState(!!existing?.codeDeploy);
  const [code, setCode] = useState<CodeDeployDraft>(() => draftOf(existing?.codeDeploy));
  const [detection, setDetection] = useState<CodeDeployDetection>();

  /** Every value the form edits; `initialDraft`: as the sheet opened. Closing a draft that differs asks first (T100). */
  const formDraft: EnvFormDraft = {
    name,
    type,
    install,
    wpeSiteId: wpeRefs.wpeSiteId,
    wpeAccountId: wpeRefs.wpeAccountId,
    host,
    port,
    user,
    root,
    wpCli,
    publicUrl,
    allowInsecure,
    security,
    allowPlain,
    secretMode,
    opRef,
    password,
    identity,
    url,
    protected: prot,
    codeOn,
    code,
  };
  const [initialDraft] = useState(formDraft);
  const dirty = envFormDirty(initialDraft, formDraft);
  /** "Discard changes?" over the sheet (Escape, a click outside, Cancel or the close button on a dirty form). */
  const [discardPrompt, setDiscardPrompt] = useState(false);
  /**
   * Security, Protection, host type or the plain-FTP opt-in (T121): plain FTP on a protected environment opens
   * "Use plain FTP…?" first (plainFtpChange); Use Plain FTP turns the opt-in on, Cancel puts the fields back.
   */
  const setPlainFields = (f: PlainFtpFields) => {
    setType(f.type);
    setSecurity(f.security);
    setPort(f.port);
    setAllowPlain(f.allowPlain);
    setProt(f.protected);
  };
  const applyPlain = (change: PlainFtpChange) => {
    const { next, ask } = plainFtpChange({ type, security, port, allowPlain, protected: prot }, change);
    setPlainFields(next);
    if (ask) setPlainAsk(ask);
  };
  const confirmPlain = () => {
    setAllowPlain(true);
    setPlainAsk(undefined);
    // T127: the confirmation holds for this server only (for the one host and user will name, while either is empty;
    // never another than the saved one, T129).
    setConfirmedPlace(host && user ? place : PLAIN_FTP_ANY_PLACE);
    if (plainThen) setPlainResume({ then: plainThen });
    setPlainThen(undefined);
  };
  const cancelPlain = () => {
    if (plainAsk) setPlainFields(plainAsk);
    setPlainAsk(undefined);
    setPlainThen(undefined);
  };
  /**
   * T127, before Save and Test Connection: plain FTP opted in on a protected environment for a server other than the one
   * it was confirmed for asks "Use plain FTP…?" again (true: asked, `then` runs once confirmed; Cancel changes nothing).
   * Otherwise a confirmation made before host and user were filled in now holds for this server.
   */
  const askPlainAgain = (then: PlainThen): boolean => {
    if (plainConfirmation === 'ask') {
      setPlainAsk({ type, security, port, allowPlain, protected: prot });
      setPlainThen(then);
      return true;
    }
    if (confirmedPlace === PLAIN_FTP_ANY_PLACE) setConfirmedPlace(place);
    return false;
  };
  /** Sent with Save and Test Connection when this sheet confirmed plain FTP for this server (main refuses it otherwise, T127). */
  const plainFtpConfirmed = plainConfirmation === 'confirmed' ? { plainFtpConfirmed: true as const } : {};

  /** Nothing while a save is in flight (T117): it closes the sheet itself, or shows its error. */
  const requestClose = () => {
    // "Use plain FTP…?" open: Escape answers Cancel (SheetAlert's rule; a click outside never closes this sheet, T124).
    if (plainAsk) {
      cancelPlain();
      return;
    }
    const action = envCloseAction({ saving, discardPrompt, dirty });
    if (action === 'keep-editing') setDiscardPrompt(false);
    else if (action === 'ask') setDiscardPrompt(true);
    else if (action === 'close') close();
  };
  // Menu and tray commands that replace sheets leave a form with unsaved edits, or a save in flight, open.
  useEffect(() => {
    setState({ sheetUnsaved: dirty || saving });
    return () => setState({ sheetUnsaved: false });
  }, [dirty, saving]);

  /** "Use This Folder" (a suggested WordPress root) or "Use <account>": test again once the field it set is on screen. */
  const [retest, setRetest] = useState(0);
  useEffect(() => {
    if (retest > 0) void (type === 'ftp' ? testFtp() : testSftp());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per "Use This Folder", after the stale-result reset above
  }, [retest]);
  // T127: "Use Plain FTP" answered for another server: the Save or Test Connection that asked runs, with the confirmation.
  useEffect(() => {
    if (!plainResume) return;
    if (plainResume.then.action === 'save') void save();
    else void testFtp(plainResume.then.trusted);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per confirmation, with the state it set
  }, [plainResume]);

  // Read-only scan of the site's git checkouts (main): offers a detected GitHub Action deploy.
  useEffect(() => {
    let live = true;
    api.deploy.detect(siteId).then(
      (d) => live && setDetection(d),
      () => undefined, // best effort: the fields stay editable by hand
    );
    return () => {
      live = false;
    };
  }, [siteId]);

  const problems = useMemo(() => {
    const p: string[] = [];
    if (!name) p.push('Name the environment.');
    else if (taken.has(name)) p.push(`${site?.name} already has a ${name} environment.`);
    if (url && !isUrl(url)) p.push('The site URL must start with https:// or http://.');
    if (type === 'wpengine' && install && !INSTALL_RE.test(install)) p.push('Install names are 3-14 lowercase letters/digits, starting with a letter.');
    if (type === 'ssh') {
      if (!host) p.push('Enter the host.');
      if (!user) p.push('Enter the user.');
      if (!root.startsWith('/')) p.push('The WordPress root must be an absolute path.');
      if (port && !(Number(port) >= 1 && Number(port) <= 65535)) p.push('Invalid port.');
    }
    p.push(...remoteProblems);
    const codeProblem = codeOn ? codeDeployProblem(code) : undefined;
    if (codeProblem) p.push(codeProblem);
    return p;
  }, [name, taken, site, url, type, install, host, user, root, port, remoteProblems, codeOn, code]);

  if (!site) return null;

  /** The existing host's ssh options when the type is unchanged (identityFile / options of test hosts are kept). */
  const prevSsh = (t: 'wpengine' | 'ssh'): SshOptions | undefined => ((h?.type === 'wpengine' || h?.type === 'ssh') && h.type === t ? h.ssh : undefined);
  /** What the form does not edit survives a save; `identity` comes from the toggle. */
  const sshOptions = (t: 'wpengine' | 'ssh'): { ssh?: SshOptions } => {
    const ssh = withSshIdentity(prevSsh(t), identity);
    return ssh ? { ssh } : {};
  };
  const idInfo = type === 'sftp' || type === 'ftp' ? undefined : sshIdentityOf(type, { ...prevSsh(type), identity });

  /** The SFTP form as Test Connection sends it (no password, no `keychain:` reference: main derives it). */
  const sftpDraft = (): SftpDraft => ({
    host,
    ...(portNum !== undefined ? { port: portNum } : {}),
    user,
    root,
    publicUrl,
    ...(insecureAllowed ? { allowInsecureHttp: true } : {}),
    protected: prot,
    secret: secretMode === 'op' ? { kind: 'op', ref: opRef.trim() } : { kind: 'keychain' },
  });

  const testSftp = async (approved?: string) => {
    if (remoteProblems.length) return;
    const typed = secretMode === 'keychain' && !!password;
    const run = runs.start();
    setTestOutcome({ kind: 'testing', source: secretMode, typed });
    try {
      const result = await api.environments.testSftp(site.id, sftpDraft(), {
        ...(typed ? { password } : {}),
        ...(existing ? { envId: existing.id } : {}),
      });
      if (!runs.isLatest(run)) return; // the fields changed meanwhile: this result is not theirs
      setTestOutcome({ kind: 'ok', result, user, host, port: portNum ?? SFTP_DEFAULT_PORT, ...(approved ? { approved } : {}) });
    } catch (err) {
      if (!runs.isLatest(run)) return;
      const details = err instanceof ApiError ? hostKeyDetailsOf(err) : undefined;
      if (details?.testId) {
        setTestOutcome({ kind: 'hostkey', details, jobId: testJobIdOf(err instanceof ApiError ? err : undefined) });
        return;
      }
      const code = err instanceof ApiError ? err.code : undefined;
      setTestOutcome(failedTest(err, sftpProblem(code, typed ? undefined : secretMode)));
    }
  };

  /** The FTP form as Test Connection sends it (no password, no `keychain:` reference: main derives it). */
  const ftpDraft = (): FtpDraft => ({
    host,
    ...(portNum !== undefined ? { port: portNum } : {}),
    user,
    root,
    publicUrl,
    security,
    ...(plainAllowed ? { allowInsecureFtp: true } : {}),
    ...(insecureAllowed ? { allowInsecureHttp: true } : {}),
    protected: prot,
    secret: secretMode === 'op' ? { kind: 'op', ref: opRef.trim() } : { kind: 'keychain' },
  });

  /** `trusted`: the fingerprint just pinned ("Trust This Certificate…"), to notice yet another certificate. */
  const testFtp = async (trusted?: string) => {
    if (remoteProblems.length) return;
    if (askPlainAgain({ action: 'test', trusted })) return;
    const typed = secretMode === 'keychain' && !!password;
    const run = runs.start();
    setFtpOutcome({ kind: 'testing', source: secretMode, typed });
    try {
      const result = await api.environments.testFtp(site.id, ftpDraft(), {
        ...(typed ? { password } : {}),
        ...(existing ? { envId: existing.id } : {}),
        ...plainFtpConfirmed,
      });
      if (!runs.isLatest(run)) return; // the fields changed meanwhile: this result is not theirs
      setFtpOutcome({ kind: 'ok', result, user, host, port: effectivePort, ...(trusted ? { trusted } : {}) });
    } catch (err) {
      if (!runs.isLatest(run)) return;
      const code = err instanceof ApiError ? err.code : undefined;
      const details = err instanceof ApiError ? certificateDetailsOf(err) : undefined;
      if (details?.testId && (code === 'FTP_TLS_UNTRUSTED' || code === 'FTP_TLS_PIN_MISMATCH')) {
        setFtpOutcome({ kind: 'certificate', code, details, jobId: testJobIdOf(err instanceof ApiError ? err : undefined) });
        return;
      }
      // FTP_DATA_UNREACHABLE (T109): its details name the security; the form's choice otherwise.
      setFtpOutcome(failedTest(err, ftpProblem(code, typed ? undefined : secretMode, { details: err instanceof ApiError ? err.details : undefined, security })));
    }
  };

  /** FTPS choice; a port left at the previous choice's default follows the new one (21 ↔ 990). Plain FTP: see applyPlain. */
  const changeSecurity = (next: FtpSecurity) => applyPlain({ security: next });

  /** Host type; an empty port or one at the previous type's default follows the new type (a custom port stays). */
  const changeType = (next: HostType) => applyPlain({ type: next });

  const chooseRoot = (path: string) => {
    setRoot(path);
    setRetest((n) => n + 1);
  };

  /** "Use <account>" (several 1Password accounts signed in): ?account= written into the reference, then tested again. */
  const chooseAccount = (account: string) => {
    const next = withOpAccount(opRef, account);
    if (!next) return;
    setOpRef(next);
    setRetest((n) => n + 1);
  };

  /** After a good test of edits not saved yet: the result says so, with Save at hand. */
  const unsavedNote = dirty ? (
    <div className="mt-2 flex items-center justify-end gap-2.5 border-t border-sep pt-2" data-env-unsaved>
      <span className="text-[12px] text-fg-2">Not saved yet</span>
      <Button size="sm" variant="primary" disabled={problems.length > 0} loading={saving} onClick={() => void save()}>
        {existing ? 'Save' : 'Add Environment'}
      </Button>
    </div>
  ) : undefined;

  /** `secretRef` of the saved host: the 1Password reference, the password just saved to the Keychain, or the saved item. */
  const remoteSecretRef = async (): Promise<string> => {
    if (secretMode === 'op') return opRef.trim();
    if (password) {
      const saved =
        type === 'ftp'
          ? await api.environments.saveFtpPassword({ user, host, port: effectivePort, password })
          : await api.environments.saveSftpPassword({ user, host, ...(portNum !== undefined ? { port: portNum } : {}), password });
      setPassword('');
      return saved.secretRef;
    }
    return savedRemote!.secretRef; // keychainSaved (sftpSecretProblem requires a password otherwise)
  };

  const buildHost = (secretRef?: string): Host => {
    const p = port ? { port: Number(port) } : {};
    switch (type) {
      case 'wpengine': {
        const prev = existing?.host.type === 'wpengine' ? existing.host : undefined;
        return {
          type: 'wpengine',
          ...(install ? { install } : {}),
          ...(wpeRefs.wpeSiteId ? { wpeSiteId: wpeRefs.wpeSiteId } : {}),
          ...(wpeRefs.wpeAccountId ? { wpeAccountId: wpeRefs.wpeAccountId } : {}),
          ...(prev?.gateway ? { gateway: prev.gateway } : {}),
          ...sshOptions('wpengine'),
        };
      }
      case 'ssh':
        return { type: 'ssh', host, user, root, ...p, ...(wpCli ? { wpCliPath: wpCli } : {}), ...sshOptions('ssh') };
      case 'sftp':
        return {
          type: 'sftp',
          host,
          user,
          root,
          ...p,
          publicUrl,
          ...(insecureAllowed ? { allowInsecureHttp: true } : {}),
          // A reference only (1Password or Keychain): the password itself is never in the registry.
          secretRef: secretRef ?? '',
        };
      case 'ftp':
        return {
          type: 'ftp',
          host,
          user,
          root,
          ...p,
          publicUrl,
          security,
          // Plain FTP only with its opt-in, confirmed on a protected environment (main and core refuse it otherwise: FTP_INSECURE).
          ...(plainAllowed ? { allowInsecureFtp: true } : {}),
          ...(insecureAllowed ? { allowInsecureHttp: true } : {}),
          secretRef: secretRef ?? '',
        };
    }
  };

  const save = async () => {
    // Not while "Discard changes?" or "Use plain FTP…?" asks (a Discard would close the sheet while the save completes), nor twice.
    if (problems.length || saving || discardPrompt || plainAsk) return;
    if (askPlainAgain({ action: 'save' })) return;
    setSaving(true);
    setError(undefined);
    const codeDeploy = codeOn ? codeDeployOf(code) : undefined;
    try {
      const env: EnvironmentInput = {
        name,
        host: buildHost(remote ? await remoteSecretRef() : undefined),
        protected: prot,
        ...(url ? { url } : {}),
        ...(codeDeploy ? { codeDeploy } : {}),
      };
      if (existing) {
        // `codeDeploy: undefined` clears a previous value (the registry merges patches). The URL is sent only
        // when it changed (`url: undefined` clears it): resent as is, a URL a sync stored would lose its source.
        const { url: _url, ...rest } = env;
        await api.sites.update(site.id, {
          updateEnvironments: [{ id: existing.id, patch: { ...rest, ...siteUrlPatch(existing.url, url, initialUrl), codeDeploy } }],
          ...plainFtpConfirmed,
        });
      } else {
        await api.sites.update(site.id, { addEnvironments: [env], ...plainFtpConfirmed });
      }
      toast({ kind: 'success', title: existing ? `${capitalize(name)} updated` : `${capitalize(name)} added` }, 2200);
      close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!existing || saving) return;
    try {
      await api.sites.update(site.id, { removeEnvironments: [existing.id] });
      toast({ kind: 'success', title: `${capitalize(existing.name)} removed` }, 2200);
      close();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <Sheet onClose={requestClose} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES.env} width={560} label={existing ? 'Edit environment' : 'Add environment'} className="relative">
      <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 py-3.5">
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">{existing ? `Edit ${capitalize(existing.name)}` : 'Add Environment'}</div>
          <div className="text-[12px] text-fg-2">{site.name}</div>
        </div>
        <CloseButton onClick={requestClose} />
      </div>
      <form
        className="scroll-thin min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <FormRow label="Environment">
          <div className="flex items-center gap-2">
            <Segmented
              value={nameChoice}
              onChange={(v) => {
                setNameChoice(v);
                setNameTouched(true);
                if (!existing) applyPlain({ protected: v === 'production' });
              }}
              options={[...NAMES.map((n) => ({ value: n, label: capitalize(n), disabled: taken.has(n) })), { value: 'custom', label: 'Other' }]}
            />
          </div>
          {nameChoice === 'custom' && (
            <TextField
              className="mt-2"
              value={customName}
              onChange={(e) => {
                setCustomName(e.target.value);
                setNameTouched(true);
              }}
              placeholder="e.g. preprod"
            />
          )}
        </FormRow>
        <FormRow label="Host">
          <Segmented<HostType>
            value={type}
            onChange={changeType}
            options={[
              { value: 'wpengine', label: 'WP Engine' },
              { value: 'ssh', label: 'SSH + WP-CLI' },
              { value: 'sftp', label: 'SFTP only' },
              { value: 'ftp', label: 'FTP' },
            ]}
          />
        </FormRow>
        {type === 'wpengine' ? (
          <FormRow label="Install name" hint={install ? `${install}@${install}.ssh.wpengine.net · /sites/${install}` : 'From the WP Engine User Portal. Leave empty to fill in later.'}>
            <WpeInstallFinder
              field={<TextField mono aria-label="Install name" value={install} onChange={(e) => setInstall(e.target.value.trim().toLowerCase())} placeholder="mysite" />}
              selected={install}
              context={installContext}
              initiallyOpen={findInstall}
              onChoose={(pick) => {
                const nameOpen = (!existing && !nameTouched) || (nameChoice === 'custom' && !customName.trim());
                const fill = installFill(pick, { ...wpeRefs, nameOpen, urlOpen: !url || !!urlSourceNote }, installContext);
                setInstall(fill.install);
                setWpeRefs({ ...(fill.wpeSiteId ? { wpeSiteId: fill.wpeSiteId } : {}), ...(fill.wpeAccountId ? { wpeAccountId: fill.wpeAccountId } : {}) });
                if (fill.name) {
                  setNameChoice(fill.name);
                  if (!existing) applyPlain({ protected: fill.name === 'production' });
                }
                if (fill.url) {
                  setUrl(fill.url.value);
                  setUrlSourceNote(fill.url.note);
                }
              }}
            />
          </FormRow>
        ) : (
          <>
            <FormRow label="Host">
              <div className="flex gap-2">
                <TextField
                  mono
                  aria-label="Host name"
                  value={host}
                  onChange={(e) => setHost(e.target.value.trim())}
                  placeholder={type === 'sftp' ? 'sftp.example.com' : type === 'ftp' ? 'ftp.example.com' : 'ssh.example.com'}
                />
                <div className="w-[72px] shrink-0">
                  <TextField
                    mono
                    aria-label="Port"
                    value={port}
                    onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
                    placeholder={type === 'ftp' ? String(ftpDefaultPort(security)) : '22'}
                  />
                </div>
              </div>
            </FormRow>
            {type === 'ftp' && (
              <FormRow label="Security" hint={securityHint(security)}>
                <Segmented<FtpSecurity>
                  value={security}
                  onChange={changeSecurity}
                  options={[
                    { value: 'ftps-explicit', label: 'FTPS (TLS)' },
                    { value: 'ftps-implicit', label: 'FTPS implicit' },
                    // T121: a protected environment too, once confirmed ("Use plain FTP…?").
                    { value: 'plain', label: 'Plain FTP — not encrypted' },
                  ]}
                />
                {security === 'plain' && (
                  <div className="mt-2 rounded-[8px] bg-red-soft px-2.5 py-2" data-ftp-plain="opt-in" data-ftp-plain-protected={prot ? '' : undefined}>
                    <Checkbox
                      checked={allowPlain}
                      onChange={(on) => applyPlain({ allowPlain: on })}
                      label="Allow plain FTP for this environment"
                      description={`The password and every file travel unencrypted between this Mac and the server: anyone on the network path can read or change them. ${
                        prot ? 'Only when the host offers neither FTPS nor SFTP.' : 'Only for a test server or a trusted network.'
                      }`}
                    />
                  </div>
                )}
              </FormRow>
            )}
            <FormRow label="User">
              <TextField mono aria-label="User" value={user} onChange={(e) => setUser(e.target.value.trim())} placeholder="deploy" />
            </FormRow>
            <FormRow label="WordPress root" hint={type === 'ftp' ? 'Absolute path of the WordPress folder as the FTP user sees it.' : 'Absolute path of the remote docroot.'}>
              <TextField mono aria-label="WordPress root" value={root} onChange={(e) => setRoot(e.target.value.trim())} placeholder={type === 'ftp' ? '/public_html' : '/var/www/html'} />
            </FormRow>
            {type === 'ssh' && (
              <FormRow label="WP-CLI path" hint="Optional; defaults to wp on the PATH.">
                <TextField mono value={wpCli} onChange={(e) => setWpCli(e.target.value.trim())} placeholder="wp" />
              </FormRow>
            )}
            {remote && (
              <>
                <FormRow label="Public URL" hint="The https:// address of the WordPress root: the database goes through a temporary file Navette reaches there.">
                  <TextField mono aria-label="Public URL" value={publicUrl} onChange={(e) => setPublicUrl(e.target.value.trim())} placeholder="https://www.example.com" />
                  {insecureUrl && !prot && (
                    <div className="mt-2 rounded-[8px] bg-yellow-soft px-2.5 py-2" data-sftp-insecure>
                      <Checkbox
                        checked={allowInsecure}
                        onChange={setAllowInsecure}
                        label="Allow insecure HTTP"
                        description="The database then travels unencrypted between this Mac and the server. Only for a test server or a trusted network; never for a protected environment."
                      />
                    </div>
                  )}
                </FormRow>
                <FormRow label="Password">
                  <PasswordField
                    mode={secretMode}
                    onMode={setSecretMode}
                    opRef={opRef}
                    onOpRef={setOpRef}
                    password={password}
                    onPassword={setPassword}
                    keychainSaved={keychainSaved}
                    keychainMoved={keychainMoved}
                    opPlaceholder={type === 'ftp' ? 'op://Private/Example FTP/password' : 'op://Private/Example SFTP/password'}
                  />
                </FormRow>
                <FormRow label="Connection">
                  <Button
                    size="sm"
                    onClick={() => void (type === 'ftp' ? testFtp() : testSftp())}
                    disabled={remoteProblems.length > 0 || testOutcome.kind === 'testing' || ftpOutcome.kind === 'testing' || saving}
                    title={remoteProblems[0] ?? 'Connects without writing anything on the server'}
                  >
                    Test Connection
                  </Button>
                  {type === 'ftp' ? (
                    ftpOutcome.kind === 'certificate' ? (
                      <CertificateTrust
                        className="mt-2"
                        siteId={site.id}
                        code={ftpOutcome.code}
                        details={ftpOutcome.details}
                        onTrusted={(fp) => void testFtp(fp)}
                        logJobId={ftpOutcome.jobId}
                      />
                    ) : (
                      <FtpTestResult outcome={ftpOutcome} onUseRoot={chooseRoot} onUseAccount={chooseAccount} footer={unsavedNote} />
                    )
                  ) : testOutcome.kind === 'hostkey' ? (
                    <HostKeyChanged
                      className="mt-2"
                      siteId={site.id}
                      target={{ testId: testOutcome.details.testId! }}
                      details={testOutcome.details}
                      onTrusted={(approved) => void testSftp(approved)}
                      logJobId={testOutcome.jobId}
                    />
                  ) : (
                    <SftpTestResult outcome={testOutcome} onUseRoot={chooseRoot} onUseAccount={chooseAccount} footer={unsavedNote} />
                  )}
                </FormRow>
              </>
            )}
          </>
        )}
        {idInfo && (
          <FormRow label="SSH identity" hint={identityHint(idInfo)}>
            {idInfo.identityFile ? (
              <div className="pt-[5px] text-[12.5px] text-fg-2" data-ssh-identity-file>
                Uses its own key: <span className="selectable font-mono text-[11.5px] text-fg">{idInfo.identityFile}</span>
              </div>
            ) : (
              <label className="flex w-fit items-center gap-2.5 pt-[3px]">
                <Switch checked={idInfo.mode === 'system'} onChange={(on) => setIdentity(on ? 'system' : 'navette')} />
                <span className="text-[12.5px]">Use my ~/.ssh/config instead</span>
              </label>
            )}
          </FormRow>
        )}
        {/* Showing the URL the last sync read from the server (T82): "leave empty to read it…" would only repeat what happened. */}
        <FormRow
          label="Site URL"
          hint={existing?.urlSource === 'sync' && url === existing.url ? 'Used for search-replace.' : 'Used for search-replace. Leave empty to read it from the remote at the first sync.'}
        >
          <TextField
            mono
            aria-label="Site URL"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value.trim());
              setUrlSourceNote(undefined);
            }}
            placeholder="https://www.example.com"
          />
          {urlSourceNote && <div className="mt-1 text-[11.5px] text-fg-3">{urlSourceNote}</div>}
        </FormRow>
        <FormRow label="Protection">
          <div className="flex items-center gap-2.5">
            <Switch checked={prot} onChange={(on) => applyPlain({ protected: on })} />
            <span className="inline-flex items-center gap-1 text-[12.5px]">
              <Lock className="size-3 text-fg-2" strokeWidth={2.2} /> Ask for a typed confirmation before every push
            </span>
          </div>
        </FormRow>
        <CodeDeploySection
          envName={name || 'this environment'}
          candidates={candidatesFor(detection, { ...(existing ? { id: existing.id } : {}), ...(type === 'wpengine' && install ? { install } : {}) })}
          scanWarnings={detection?.warnings ?? []}
          on={codeOn}
          draft={code}
          onDraft={setCode}
          onUse={(c) => {
            setCode(draftOf(c));
            setCodeOn(true);
          }}
          onToggle={setCodeOn}
        />
        {problems.length > 0 && (name || host || install || codeOn) && (
          <div className="pl-[136px] text-[12px] text-orange" data-env-problem>
            {problems[0]}
          </div>
        )}
        {error && <Banner level="danger" message={error} />}
        <button type="submit" hidden />
      </form>
      <SheetFooter
        left={
          existing ? (
            confirmDelete ? (
              <span className="inline-flex items-center gap-2">
                Remove {existing.name}?
                <Button size="sm" variant="danger" disabled={saving} onClick={() => void remove()}>
                  Remove
                </Button>
                <Button size="sm" onClick={() => setConfirmDelete(false)}>
                  Keep
                </Button>
              </span>
            ) : (
              <Button size="sm" variant="ghost" icon={Trash2} disabled={saving} onClick={() => setConfirmDelete(true)} className="text-red">
                Remove Environment
              </Button>
            )
          ) : null
        }
      >
        <Button size="lg" disabled={saving} onClick={requestClose}>
          Cancel
        </Button>
        <Button size="lg" variant="primary" disabled={problems.length > 0} loading={saving} onClick={() => void save()}>
          {existing ? 'Save' : 'Add Environment'}
        </Button>
      </SheetFooter>
      {plainAsk && !discardPrompt && (
        <SheetAlert
          title={PLAIN_FTP_CONFIRM.title}
          message={PLAIN_FTP_CONFIRM.message}
          cancelLabel={PLAIN_FTP_CONFIRM.cancel}
          confirmLabel={PLAIN_FTP_CONFIRM.confirm}
          onCancel={cancelPlain}
          onConfirm={confirmPlain}
        />
      )}
      {discardPrompt && !saving && (
        <SheetAlert
          title="Discard changes?"
          message={existing ? `Your changes to ${capitalize(existing.name)} aren’t saved.` : 'This environment isn’t added yet.'}
          cancelLabel="Keep Editing"
          confirmLabel="Discard"
          onCancel={() => setDiscardPrompt(false)}
          onConfirm={close}
        />
      )}
    </Sheet>
  );
}

/**
 * GitHub Actions deploys of this environment's code: a detected deploy offered with "Use It", the
 * editable settings (repository, branch, code paths, workflow), Remove. Scan-level problems stay discreet.
 */
/** Last segment of a workflow path (`.github/workflows/deploy.yml` → `deploy.yml`). */
const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

function CodeDeploySection({
  envName,
  candidates,
  scanWarnings,
  on,
  draft,
  onDraft,
  onUse,
  onToggle,
}: {
  envName: string;
  candidates: CodeDeployCandidate[];
  scanWarnings: string[];
  on: boolean;
  draft: CodeDeployDraft;
  onDraft: (d: CodeDeployDraft) => void;
  onUse: (cd: NonNullable<CodeDeployCandidate['codeDeploy']>) => void;
  onToggle: (on: boolean) => void;
}) {
  const [showScan, setShowScan] = useState(false);
  const current = on && !codeDeployProblem(draft) ? codeDeployOf(draft) : undefined;
  // The first saveable candidate not already in the fields; the others only explain why they can't be used.
  const offer = candidates.find((c) => c.codeDeploy && !sameCodeDeploy(c.codeDeploy, current));
  const unusable = candidates.filter((c) => !c.codeDeploy && c.warnings.length > 0);
  const set = (patch: Partial<CodeDeployDraft>) => onDraft({ ...draft, ...patch });
  return (
    <div className="space-y-3 border-t border-sep pt-3.5" data-code-deploy-section={on ? 'on' : 'off'}>
      <FormRow label="Code deploy" hint={on ? undefined : 'When GitHub Actions deploys the theme, Navette pushes it with git and leaves it out of file pushes.'}>
        {offer?.codeDeploy && (
          <div className="mb-2 rounded-[8px] border border-accent/30 bg-accent-soft/50 px-3 py-2" data-code-deploy-candidate>
            <div className="flex items-start gap-2">
              <GitBranch className="mt-px size-3.5 shrink-0 text-accent" strokeWidth={2.2} />
              <div className="min-w-0 flex-1 text-[12.5px] leading-snug">
                <span className="font-medium">{codeLabel(offer.paths)}</span> deploys with GitHub Actions: <span className="font-mono text-[11.5px]">{offer.branch}</span> → this
                environment. Use it?
                <div className="selectable mt-0.5 font-mono text-[11px] break-words text-fg-2" title={`${offer.repo ?? ''} · ${offer.workflow}`}>
                  {offer.repo} · {fileName(offer.workflow)}
                </div>
              </div>
              <Button size="sm" variant="primary" onClick={() => onUse(offer.codeDeploy!)}>
                Use It
              </Button>
            </div>
          </div>
        )}
        {unusable.map((c) => (
          <div key={`${c.checkout}:${c.workflow}:${c.branch}`} className="mb-2 text-[11.5px] leading-snug text-orange" data-code-deploy-unusable>
            {codeLabel(c.paths)} ({fileName(c.workflow)}, {c.branch}): {c.warnings.join('; ')}
          </div>
        ))}
        {!on && (
          <Button size="sm" icon={Plus} onClick={() => onToggle(true)} className="mt-[2px]">
            {offer ? 'Set Up Manually' : 'Set Up Code Deploy'}
          </Button>
        )}
        {on && (
          <div className="text-[12px] text-fg-2">
            Pushes to <span className="font-medium text-fg">{envName}</span> leave this code out; Deploy pushes it to GitHub, whose Action deploys it.
          </div>
        )}
      </FormRow>
      {on && (
        <>
          <FormRow label="Repository" hint="On GitHub, as owner/name.">
            <TextField mono value={draft.repo} onChange={(e) => set({ repo: e.target.value.trim() })} placeholder="example-studio/atelier-nord-theme" aria-label="Repository" />
          </FormRow>
          <FormRow label="Branch" hint="The branch whose pushes the workflow deploys here.">
            <TextField mono value={draft.branch} onChange={(e) => set({ branch: e.target.value.trim() })} placeholder="main" aria-label="Branch" />
          </FormRow>
          <FormRow label="Code paths" hint="Relative to the docroot, one per line. Empty: the git checkouts of this repository.">
            <textarea
              value={draft.paths}
              onChange={(e) => set({ paths: e.target.value })}
              placeholder="wp-content/themes/my-theme"
              spellCheck={false}
              rows={2}
              aria-label="Code paths"
              className="w-full resize-none rounded-[6px] border border-input-border bg-input px-2 py-1.5 font-mono text-[11.5px] text-fg placeholder:text-fg-3 focus:border-accent"
            />
          </FormRow>
          <FormRow label="Workflow" hint="Optional: the workflow file that deploys (found in the checkout when empty).">
            <div className="flex items-center gap-2">
              <TextField mono value={draft.workflow} onChange={(e) => set({ workflow: e.target.value })} placeholder="deploy.yml" aria-label="Workflow" />
              <Button size="sm" variant="ghost" icon={Trash2} onClick={() => onToggle(false)} className="text-red">
                Remove
              </Button>
            </div>
          </FormRow>
        </>
      )}
      {scanWarnings.length > 0 && (
        <div className="pl-[136px] text-[11.5px] text-fg-3" data-code-deploy-scan>
          <button type="button" className="flex items-center gap-1 hover:text-fg-2" onClick={() => setShowScan(!showScan)}>
            {showScan ? <ChevronDown className="size-3" strokeWidth={2.2} /> : <ChevronRight className="size-3" strokeWidth={2.2} />}
            Scan notes ({scanWarnings.length})
          </button>
          {showScan && (
            <ul className="selectable mt-1 space-y-0.5 pl-4 leading-snug">
              {scanWarnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A failed SFTP or FTP test: several 1Password accounts signed in (the accounts to choose from, when core
 * listed them), or the problem in plain words with what the test used as the password; `jobId`: the test's
 * job when main names it (T112: an FTP or SFTP test's saved log is its Show Log).
 */
function failedTest(err: unknown, problem: SftpProblem | undefined): SecretTestOutcome {
  const e = err instanceof ApiError ? err : undefined;
  const jobId = testJobIdOf(e);
  if (e?.code === OP_ACCOUNT_REQUIRED) return { kind: 'op-account', accounts: opAccountsOf(e), detail: errorMessage(err), ...(jobId ? { jobId } : {}) };
  const secret = connectionSecretOf(e?.details?.secret);
  return {
    kind: 'error',
    problem: problem ?? { title: 'The connection test failed', fix: 'Check the fields, then test again.' },
    // FTP_DATA_UNREACHABLE (T109): its plain words already say what core's message says.
    ...(problem?.replacesMessage ? {} : { detail: errorMessage(err) }),
    ...(secret ? { secret } : {}),
    ...(jobId ? { jobId } : {}),
  };
}

/** What the FTPS choice means (plain FTP has its own opt-in box). */
function securityHint(security: FtpSecurity): string | undefined {
  if (security === 'plain') return undefined;
  const how = security === 'ftps-implicit' ? 'Encrypted from the first byte, usually on port 990.' : 'Encrypted with TLS, usually on port 21.';
  return `${how} Its certificate must come from a trusted authority, or be one you trust after testing.`;
}

/** Which key the next connection uses, and whether that is the host type's default. */
function identityHint(id: EnvSshIdentity): string {
  if (id.identityFile) return 'This environment names its own key file, so Navette’s key and your ~/.ssh/config settings don’t apply.';
  const byDefault = id.mode === id.defaultMode ? ` Default for ${id.defaultMode === 'navette' ? 'WP Engine' : 'SSH hosts'}.` : '';
  return id.mode === 'navette'
    ? `Connects with Navette’s own key from 1Password (Settings › Connections).${byDefault}`
    : `Connects like ssh in Terminal: your ~/.ssh/config, keys and agent.${byDefault}`;
}

function FormRow({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_1fr] items-start gap-4">
      <div className="pt-[5px] text-right text-[13px] text-fg-2">{label}</div>
      <div className="min-w-0">
        {children}
        {hint && <div className="mt-1 text-[11.5px] text-fg-3">{hint}</div>}
      </div>
    </div>
  );
}
