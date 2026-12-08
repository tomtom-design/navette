import { ChevronDown, ChevronRight, GitBranch, Lock, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { candidatesFor, codeDeployOf, codeDeployProblem, codeLabel, draftOf, sameCodeDeploy } from '../../../shared/deploy';
import type { CodeDeployCandidate, CodeDeployDetection, CodeDeployDraft } from '../../../shared/deploy';
import { hostKeyDetailsOf, isInsecurePublicUrl, SFTP_DEFAULT_PORT, sftpHostProblem, sftpProblem, sftpSecretMode, sftpSecretProblem } from '../../../shared/sftp';
import type { SftpDraft, SftpSecretMode } from '../../../shared/sftp';
import { siteUrlPrefill } from '../../../shared/site-url';
import { sshIdentityOf, withSshIdentity } from '../../../shared/ssh-identity';
import type { EnvSshIdentity, SshIdentityMode } from '../../../shared/ssh-identity';
import type { EnvironmentInput, Host } from '../../../shared/types';
import { ApiError, api, errorMessage } from '../lib/api';
import { capitalize } from '../lib/format';
import { setState, toast, useStore } from '../lib/store';
import { HostKeyChanged, SftpTestResult } from './SftpParts';
import type { SftpTestOutcome } from './SftpParts';
import { Banner } from './SyncSheet';
import { Button, Checkbox, CloseButton, Segmented, Sheet, SheetFooter, Switch, TextField } from './ui';

type HostType = Host['type'];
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

export function EnvironmentSheet({ siteId, envId }: { siteId: string; envId?: string }) {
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
  const [type, setType] = useState<HostType>(existing?.host.type ?? 'wpengine');
  const h = existing?.host;
  const [install, setInstall] = useState(h?.type === 'wpengine' ? (h.install ?? '') : '');
  const [host, setHost] = useState(h && h.type !== 'wpengine' ? h.host : '');
  const [port, setPort] = useState(h && h.type !== 'wpengine' && h.port ? String(h.port) : '');
  const [user, setUser] = useState(h && h.type !== 'wpengine' ? h.user : '');
  const [root, setRoot] = useState(h && h.type !== 'wpengine' ? h.root : '');
  const [wpCli, setWpCli] = useState(h?.type === 'ssh' ? (h.wpCliPath ?? '') : '');
  const [publicUrl, setPublicUrl] = useState(h?.type === 'sftp' ? h.publicUrl : '');
  const savedSftp = h?.type === 'sftp' ? h : undefined;
  const [allowInsecure, setAllowInsecure] = useState(savedSftp?.allowInsecureHttp === true);
  /** SFTP password: the user's 1Password reference, or typed once and kept in the login keychain by main. */
  const [secretMode, setSecretMode] = useState<SftpSecretMode>(sftpSecretMode(savedSftp?.secretRef));
  const [opRef, setOpRef] = useState(savedSftp?.secretRef.startsWith('op://') ? savedSftp.secretRef : '');
  /** Keychain mode only: typed, sent to main once (test or save), cleared after saving. */
  const [password, setPassword] = useState('');
  const [testOutcome, setTestOutcome] = useState<SftpTestOutcome>({ kind: 'idle' });
  /** `ssh.identity` as set on the environment (undefined: the host type's default). */
  const [identity, setIdentity] = useState<SshIdentityMode | undefined>(h && h.type !== 'sftp' ? h.ssh?.identity : undefined);
  const [url, setUrl] = useState(prefill.url);
  /** The source note (below the field) disappears the moment the user edits it. */
  const [urlTouched, setUrlTouched] = useState(false);
  const urlSourceNote = urlTouched ? undefined : prefill.note;
  const name = nameChoice === 'custom' ? customName.trim().toLowerCase() : nameChoice;
  const [prot, setProt] = useState<boolean>(existing?.protected ?? name === 'production');
  const portNum = port ? Number(port) : undefined;
  /** The saved Keychain item still names this server (user, host and port unchanged). */
  const keychainSaved =
    !!savedSftp &&
    savedSftp.secretRef.startsWith('keychain:') &&
    savedSftp.user === user &&
    savedSftp.host === host &&
    (savedSftp.port ?? SFTP_DEFAULT_PORT) === (portNum ?? SFTP_DEFAULT_PORT);
  /** Host, user or port changed: the saved Keychain item no longer applies (main removes it once unused). */
  const keychainMoved = !!savedSftp && savedSftp.secretRef.startsWith('keychain:') && !keychainSaved;
  const insecureUrl = isInsecurePublicUrl(publicUrl);
  /** Insecure HTTP only for an unprotected environment whose public URL needs it (main enforces it too). */
  const insecureAllowed = !prot && insecureUrl && allowInsecure;
  const sftpProblems = useMemo(() => {
    if (type !== 'sftp') return [];
    const hostProblem = sftpHostProblem({ host, port: portNum, user, root, publicUrl, allowInsecureHttp: insecureAllowed }, prot);
    const secretProblem = sftpSecretProblem(secretMode, { opRef, password, saved: keychainSaved, user, host });
    return [hostProblem, secretProblem].filter((p): p is string => !!p);
  }, [type, host, portNum, user, root, publicUrl, insecureAllowed, prot, secretMode, opRef, password, keychainSaved]);

  // A result describes the fields it was run with: any change makes it stale.
  useEffect(() => {
    setTestOutcome({ kind: 'idle' });
  }, [type, host, port, user, root, publicUrl, insecureAllowed, prot, secretMode, opRef]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Code deploy (GitHub Actions): on when the environment has settings or one is set up here. */
  const [codeOn, setCodeOn] = useState(!!existing?.codeDeploy);
  const [code, setCode] = useState<CodeDeployDraft>(() => draftOf(existing?.codeDeploy));
  const [detection, setDetection] = useState<CodeDeployDetection>();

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
    p.push(...sftpProblems);
    const codeProblem = codeOn ? codeDeployProblem(code) : undefined;
    if (codeProblem) p.push(codeProblem);
    return p;
  }, [name, taken, site, url, type, install, host, user, root, port, sftpProblems, codeOn, code]);

  if (!site) return null;

  /** The existing host's ssh options when the type is unchanged (identityFile / options of test hosts are kept). */
  const prevSsh = (t: 'wpengine' | 'ssh'): SshOptions | undefined => (h && h.type !== 'sftp' && h.type === t ? h.ssh : undefined);
  /** What the form does not edit survives a save; `identity` comes from the toggle. */
  const sshOptions = (t: 'wpengine' | 'ssh'): { ssh?: SshOptions } => {
    const ssh = withSshIdentity(prevSsh(t), identity);
    return ssh ? { ssh } : {};
  };
  const idInfo = type === 'sftp' ? undefined : sshIdentityOf(type, { ...prevSsh(type), identity });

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
    if (sftpProblems.length) return;
    const typed = secretMode === 'keychain' && !!password;
    setTestOutcome({ kind: 'testing', source: secretMode, typed });
    try {
      const result = await api.environments.testSftp(site.id, sftpDraft(), {
        ...(typed ? { password } : {}),
        ...(existing ? { envId: existing.id } : {}),
      });
      setTestOutcome({ kind: 'ok', result, user, host, port: portNum ?? SFTP_DEFAULT_PORT, ...(approved ? { approved } : {}) });
    } catch (err) {
      const details = err instanceof ApiError ? hostKeyDetailsOf(err) : undefined;
      if (details?.testId) {
        setTestOutcome({ kind: 'hostkey', details });
        return;
      }
      const code = err instanceof ApiError ? err.code : undefined;
      const problem = sftpProblem(code, typed ? undefined : secretMode) ?? { title: 'The connection test failed', fix: 'Check the fields, then test again.' };
      setTestOutcome({ kind: 'error', problem, detail: errorMessage(err) });
    }
  };

  /** `secretRef` of the saved host: the 1Password reference, the password just saved to the Keychain, or the saved item. */
  const sftpSecretRef = async (): Promise<string> => {
    if (secretMode === 'op') return opRef.trim();
    if (password) {
      const saved = await api.environments.saveSftpPassword({ user, host, ...(portNum !== undefined ? { port: portNum } : {}), password });
      setPassword('');
      return saved.secretRef;
    }
    return savedSftp!.secretRef; // keychainSaved (sftpSecretProblem requires a password otherwise)
  };

  const buildHost = (secretRef?: string): Host => {
    const p = port ? { port: Number(port) } : {};
    switch (type) {
      case 'wpengine': {
        const prev = existing?.host.type === 'wpengine' ? existing.host : undefined;
        return {
          type: 'wpengine',
          ...(install ? { install } : {}),
          ...(prev?.wpeSiteId ? { wpeSiteId: prev.wpeSiteId } : {}),
          ...(prev?.wpeAccountId ? { wpeAccountId: prev.wpeAccountId } : {}),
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
    }
  };

  const save = async () => {
    if (problems.length) return;
    setSaving(true);
    setError(undefined);
    const codeDeploy = codeOn ? codeDeployOf(code) : undefined;
    try {
      const env: EnvironmentInput = {
        name,
        host: buildHost(type === 'sftp' ? await sftpSecretRef() : undefined),
        protected: prot,
        ...(url ? { url } : {}),
        ...(codeDeploy ? { codeDeploy } : {}),
      };
      if (existing) {
        // `url: undefined` / `codeDeploy: undefined` clear previous values (the registry merges patches).
        await api.sites.update(site.id, { updateEnvironments: [{ id: existing.id, patch: { ...env, url: url || undefined, codeDeploy } }] });
      } else {
        await api.sites.update(site.id, { addEnvironments: [env] });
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
    if (!existing) return;
    try {
      await api.sites.update(site.id, { removeEnvironments: [existing.id] });
      toast({ kind: 'success', title: `${capitalize(existing.name)} removed` }, 2200);
      close();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <Sheet onClose={close} width={560} label={existing ? 'Edit environment' : 'Add environment'}>
      <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 py-3.5">
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">{existing ? `Edit ${capitalize(existing.name)}` : 'Add Environment'}</div>
          <div className="text-[12px] text-fg-2">{site.name}</div>
        </div>
        <CloseButton onClick={close} />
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
                if (!existing) setProt(v === 'production');
              }}
              options={[...NAMES.map((n) => ({ value: n, label: capitalize(n), disabled: taken.has(n) })), { value: 'custom', label: 'Other' }]}
            />
          </div>
          {nameChoice === 'custom' && <TextField className="mt-2" value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="e.g. preprod" />}
        </FormRow>
        <FormRow label="Host">
          <Segmented<HostType>
            value={type}
            onChange={setType}
            options={[
              { value: 'wpengine', label: 'WP Engine' },
              { value: 'ssh', label: 'SSH + WP-CLI' },
              { value: 'sftp', label: 'SFTP only' },
            ]}
          />
        </FormRow>
        {type === 'wpengine' ? (
          <FormRow label="Install name" hint={install ? `${install}@${install}.ssh.wpengine.net · /sites/${install}` : 'From the WP Engine User Portal. Leave empty to fill in later.'}>
            <TextField mono value={install} onChange={(e) => setInstall(e.target.value.trim().toLowerCase())} placeholder="mysite" />
          </FormRow>
        ) : (
          <>
            <FormRow label="Host">
              <div className="flex gap-2">
                <TextField mono aria-label="Host name" value={host} onChange={(e) => setHost(e.target.value.trim())} placeholder={type === 'sftp' ? 'sftp.example.com' : 'ssh.example.com'} />
                <div className="w-[72px] shrink-0">
                  <TextField mono aria-label="Port" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="22" />
                </div>
              </div>
            </FormRow>
            <FormRow label="User">
              <TextField mono aria-label="User" value={user} onChange={(e) => setUser(e.target.value.trim())} placeholder="deploy" />
            </FormRow>
            <FormRow label="WordPress root" hint="Absolute path of the remote docroot.">
              <TextField mono aria-label="WordPress root" value={root} onChange={(e) => setRoot(e.target.value.trim())} placeholder="/var/www/html" />
            </FormRow>
            {type === 'ssh' && (
              <FormRow label="WP-CLI path" hint="Optional; defaults to wp on the PATH.">
                <TextField mono value={wpCli} onChange={(e) => setWpCli(e.target.value.trim())} placeholder="wp" />
              </FormRow>
            )}
            {type === 'sftp' && (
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
                <FormRow
                  label="Password"
                  hint={
                    secretMode === 'op'
                      ? 'In 1Password, right-click the password field › Copy Secret Reference. 1Password asks for Touch ID when Navette connects.'
                      : keychainSaved
                        ? 'Saved in your login keychain. Type a new one to replace it.'
                        : keychainMoved
                          ? 'The host, user or port changed: type the password again. Navette saves it for the new server and deletes the old Keychain item.'
                          : 'Typed once: Navette saves it in your login keychain and never shows it again.'
                  }
                >
                  <Segmented<SftpSecretMode>
                    value={secretMode}
                    onChange={(m) => {
                      setSecretMode(m);
                      setPassword('');
                    }}
                    options={[
                      { value: 'op', label: '1Password' },
                      { value: 'keychain', label: 'Keychain' },
                    ]}
                  />
                  <div className="mt-2">
                    {secretMode === 'op' ? (
                      <TextField mono aria-label="Password reference" value={opRef} onChange={(e) => setOpRef(e.target.value)} placeholder="op://Private/Example SFTP/password" />
                    ) : (
                      <TextField
                        type="password"
                        aria-label="Password"
                        autoComplete="off"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={keychainSaved ? 'Saved in Keychain' : ''}
                      />
                    )}
                  </div>
                </FormRow>
                <FormRow label="Connection">
                  <Button
                    size="sm"
                    onClick={() => void testSftp()}
                    disabled={sftpProblems.length > 0 || testOutcome.kind === 'testing' || saving}
                    title={sftpProblems[0] ?? 'Connects without writing anything on the server'}
                  >
                    Test Connection
                  </Button>
                  {testOutcome.kind === 'hostkey' ? (
                    <HostKeyChanged
                      className="mt-2"
                      siteId={site.id}
                      target={{ testId: testOutcome.details.testId! }}
                      details={testOutcome.details}
                      onTrusted={(approved) => void testSftp(approved)}
                    />
                  ) : (
                    <SftpTestResult outcome={testOutcome} />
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
        <FormRow label="Site URL" hint="Used for search-replace. Leave empty to read it from the remote at the first sync.">
          <TextField
            mono
            value={url}
            onChange={(e) => {
              setUrl(e.target.value.trim());
              setUrlTouched(true);
            }}
            placeholder="https://www.example.com"
          />
          {urlSourceNote && <div className="mt-1 text-[11.5px] text-fg-3">{urlSourceNote}</div>}
        </FormRow>
        <FormRow label="Protection">
          <div className="flex items-center gap-2.5">
            <Switch checked={prot} onChange={setProt} />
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
                <Button size="sm" variant="danger" onClick={() => void remove()}>
                  Remove
                </Button>
                <Button size="sm" onClick={() => setConfirmDelete(false)}>
                  Keep
                </Button>
              </span>
            ) : (
              <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirmDelete(true)} className="text-red">
                Remove Environment
              </Button>
            )
          ) : null
        }
      >
        <Button size="lg" onClick={close}>
          Cancel
        </Button>
        <Button size="lg" variant="primary" disabled={problems.length > 0} loading={saving} onClick={() => void save()}>
          {existing ? 'Save' : 'Add Environment'}
        </Button>
      </SheetFooter>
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
