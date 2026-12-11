/*
 * Settings > Connections: Navette's own SSH identity (CONTRACTS.md "ssh-identity").
 * Everything shown is computed in main; paths are only ever chosen with main's file picker or reset.
 */
import { Check, Copy, KeyRound, RotateCw, TerminalSquare } from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { SshIdentityProblem, SshIdentityView } from '../../../shared/ssh-identity';
import { api, errorMessage } from '../lib/api';
import { setState, toast } from '../lib/store';
import { Badge, Button, cx, Group, Row, Spinner, StatusDot } from './ui';
import type { Tone } from './ui';

export type IdentityState = 'ready' | 'missing' | 'no-agent' | 'problem';

/** Also the first-run checklist's SSH key item (T148). */
export function identityState(v: SshIdentityView): IdentityState {
  if (v.problem) return 'problem';
  if (!v.publicKeyFound) return 'missing';
  if (!v.agentSocketFound) return 'no-agent';
  return 'ready';
}

export const BADGES: Record<IdentityState, { tone: Tone; label: string }> = {
  ready: { tone: 'green', label: 'Ready' },
  missing: { tone: 'orange', label: 'Public key missing' },
  'no-agent': { tone: 'orange', label: 'SSH agent unavailable' },
  problem: { tone: 'red', label: 'Can’t be checked' },
};

type Action = 'refresh' | 'choose' | 'reset-key' | 'reset-agent';

export function ConnectionsTab() {
  const [view, setView] = useState<SshIdentityView>();
  const [busy, setBusy] = useState<Action>();

  const run = useCallback(async (action: Action, fn: () => Promise<SshIdentityView>, failTitle: string) => {
    setBusy(action);
    try {
      setView(await fn());
    } catch (err) {
      toast({ kind: 'error', title: failTitle, message: errorMessage(err) });
    } finally {
      setBusy(undefined);
    }
  }, []);

  useEffect(() => {
    void run('refresh', () => api.connections.sshIdentity(), 'Could not check Navette’s SSH key');
    // Back from Terminal (fix command) or 1Password (agent): check again, quietly.
    const onFocus = () => void api.connections.sshIdentity().then(setView, () => undefined);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [run]);

  if (!view) {
    return (
      <div className="flex h-[200px] items-center justify-center" data-ssh-identity="loading">
        <Spinner />
      </div>
    );
  }

  const state = identityState(view);
  const badge = BADGES[state];

  return (
    <div className="space-y-4" data-ssh-identity={state}>
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
          <KeyRound className="size-[18px]" strokeWidth={1.8} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 font-semibold">
            Navette SSH Key
            <Badge tone={badge.tone}>{badge.label}</Badge>
          </div>
          <div className="mt-0.5 text-[12px] leading-snug text-fg-2">
            Navette connects to WP Engine with its own key, kept in 1Password and offered by its SSH agent. Your ~/.ssh/config isn’t read for these
            connections.
          </div>
        </div>
      </div>

      <Group>
        <Row label="Public key">
          <PathValue path={view.publicKeyPath} found={view.publicKeyFound} />
        </Row>
        {view.fingerprint && (
          <Row label="Fingerprint">
            <div className="selectable font-mono text-[11.5px] leading-[16px] [overflow-wrap:anywhere]">{view.fingerprint}</div>
            {view.comment && <div className="selectable mt-0.5 text-[12px] text-fg-2">{view.comment}</div>}
          </Row>
        )}
        <Row label="Agent socket">
          <PathValue path={view.agentSocket} found={view.agentSocketFound} />
        </Row>
      </Group>

      <div className="flex items-center gap-2">
        <Button onClick={() => void run('choose', () => api.connections.chooseSshPublicKey(), 'Could not use this public key')} loading={busy === 'choose'} disabled={!!busy}>
          Choose Public Key…
        </Button>
        {!view.publicKeyDefault && (
          <Button onClick={() => void run('reset-key', () => api.connections.resetSshPublicKey(), 'Could not reset the public key')} disabled={!!busy}>
            Reset to Default
          </Button>
        )}
        {!view.agentSocketDefault && (
          <Button onClick={() => void run('reset-agent', () => api.connections.resetSshAgentSocket(), 'Could not reset the agent socket')} disabled={!!busy}>
            Reset Agent Socket
          </Button>
        )}
        <div className="flex-1" />
        <Button icon={RotateCw} onClick={() => void run('refresh', () => api.connections.sshIdentity(), 'Could not check Navette’s SSH key')} loading={busy === 'refresh'} disabled={!!busy}>
          Refresh
        </Button>
      </div>

      {view.problem && (
        <Callout tone="red" title="Navette’s SSH settings can’t be used">
          {view.problem}
        </Callout>
      )}
      {!view.problem && view.fix && (
        <Callout tone="orange" icon={TerminalSquare} title="Export the public key from 1Password">
          Run this once in Terminal (1Password CLI). It writes only the public half: the private key never leaves 1Password. Then click Refresh.
          <FixCommand command={view.fix} className="mt-2.5" />
        </Callout>
      )}
      {!view.problem && view.publicKeyFound && !view.agentSocketFound && (
        <Callout tone="orange" title={view.agentSocketDefault ? '1Password’s SSH agent isn’t running' : 'No SSH agent at this socket'}>
          {view.agentSocketDefault
            ? 'Open 1Password and turn on Settings › Developer › “Use the SSH agent”, then click Refresh.'
            : 'Start the agent that creates this socket, or reset it to 1Password’s agent.'}
        </Callout>
      )}

      <div className="rounded-[8px] bg-fill px-3 py-2.5 text-[12px] leading-snug text-fg-2">
        SSH hosts use your own ~/.ssh/config and agent by default. Any WP Engine or SSH environment can switch in its settings (Edit Environment › SSH
        identity).
      </div>
    </div>
  );
}

function PathValue({ path, found }: { path: string; found: boolean }) {
  return (
    <div className="flex items-start gap-3">
      <div className="selectable min-w-0 flex-1 font-mono text-[11.5px] leading-[16px] [overflow-wrap:anywhere]">{path}</div>
      <span className={cx('inline-flex shrink-0 items-center gap-1.5 text-[12px] leading-[16px]', found ? 'text-fg-2' : 'text-red')}>
        <StatusDot state={found ? 'running' : 'error'} className="size-[7px]" />
        {found ? 'Found' : 'Missing'}
      </span>
    </div>
  );
}

function Callout({ tone, icon: Icon, title, children }: { tone: 'orange' | 'red'; icon?: typeof KeyRound; title: string; children: React.ReactNode }) {
  return (
    <div className={cx('rounded-[10px] border px-3.5 py-3', tone === 'orange' ? 'border-orange-dot/30 bg-orange-soft/60' : 'border-red-dot/30 bg-red-soft/70')}>
      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
        {Icon && <Icon className={cx('size-3.5', tone === 'orange' ? 'text-orange' : 'text-red')} strokeWidth={2} />}
        {title}
      </div>
      <div className="mt-0.5 text-[12px] leading-snug text-fg-2">{children}</div>
    </div>
  );
}

/** A command to run in Terminal: selectable, with a Copy button. */
export function FixCommand({ command, className }: { command: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () =>
    navigator.clipboard.writeText(command).then(
      () => setCopied(true),
      () => toast({ kind: 'error', title: 'Could not copy the command' }),
    );
  return (
    <div className={cx('flex items-start gap-2', className)}>
      <code
        className="selectable min-w-0 flex-1 rounded-[6px] border border-input-border bg-input px-2.5 py-[7px] font-mono text-[11.5px] leading-[17px] text-fg [overflow-wrap:anywhere]"
        data-ssh-fix
      >
        {/* Wrap at spaces only (not inside `--fields`); selecting still copies the exact command. */}
        {command.split(' ').map((token, i) => (
          <Fragment key={i}>
            {i > 0 && ' '}
            <span className={token.length <= 48 ? 'whitespace-nowrap' : undefined}>{token}</span>
          </Fragment>
        ))}
      </code>
      <Button icon={copied ? Check : Copy} onClick={() => void copy()} className="mt-[3px] w-[78px]">
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

/** Sync sheet: a preview stopped by Navette's SSH identity (core's preflight), with the way out. */
export function SshIdentityErrorBanner({ problem, className }: { problem: SshIdentityProblem; className?: string }) {
  const [fix, setFix] = useState(problem.fix);
  const ref = useRef<HTMLDivElement>(null);
  // It appears under the options: bring it (and its action) into view.
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [fix]);
  useEffect(() => {
    // Core's message carries the command; when it did not cross the bridge, ask main again (same settings).
    if (problem.code !== 'SSH_IDENTITY_MISSING' || problem.fix) return;
    let live = true;
    api.connections.sshIdentity().then(
      (v) => live && setFix(v.fix),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [problem]);

  return (
    <div ref={ref} className={cx('flex items-start gap-2.5 rounded-[8px] bg-red-soft px-3 py-2.5 text-[12.5px] leading-snug', className)} data-ssh-identity-error={problem.code}>
      <KeyRound className="mt-px size-4 shrink-0 text-red" strokeWidth={2} />
      <div className="min-w-0 flex-1">
        <div className="font-semibold">{problem.title}</div>
        <div className="mt-0.5 text-fg-2">{problem.message}</div>
        {fix && <FixCommand command={fix} className="mt-2" />}
        <Button size="sm" className="mt-2.5" onClick={() => setState({ sheet: { kind: 'settings', tab: 'connections' } })}>
          Open Connections Settings
        </Button>
      </div>
    </div>
  );
}
