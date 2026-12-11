/*
 * What Navette needs on this Mac (T148): the main window's banner while the runtime health check reports a problem
 * (DDEV, Docker, mkcert or its local CA), and the first-run checklist in the empty state, which lists each item with
 * its status, Navette's SSH key included (Settings › Connections' data). Health comes from the store, kept fresh by
 * main's `runtime-health` events; Check Again asks main once more. Wording: src/shared/runtime-problem.ts.
 */
import type { RuntimeHealth } from '@navette/core';
import { AlertCircle, CheckCircle2, RotateCw, Wrench } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { runtimePrerequisites } from '../../../shared/prerequisites';
import type { PrerequisiteStatus } from '../../../shared/prerequisites';
import type { HealthProblemView } from '../../../shared/runtime-problem';
import type { SshIdentityView } from '../../../shared/ssh-identity';
import { api, errorMessage } from '../lib/api';
import { setState, useStore } from '../lib/store';
import { BADGES as SSH_BADGES, FixCommand, identityState } from './ConnectionsTab';
import { Button, cx, Group, Spinner } from './ui';

/** A problem's plain sentence and, when there is one, its command (selectable, Copy). */
function ProblemFix({ problem }: { problem: HealthProblemView }) {
  return (
    <>
      {problem.fix && <div className="text-[12px] leading-snug text-fg-2">{problem.fix}</div>}
      {problem.command && <FixCommand command={problem.command} className="mt-2" />}
    </>
  );
}

/** Main window, above the site: shown only while health reports a problem. */
export function PrerequisiteBanner({ health, onCheckAgain, checking, className }: { health: RuntimeHealth | undefined; onCheckAgain?: () => void; checking?: boolean; className?: string }) {
  const { problems } = runtimePrerequisites(health);
  if (problems.length === 0) return null;
  return (
    <section aria-label="Prerequisites" data-prerequisite-banner className={className}>
      <Group className="flex items-start gap-3.5 px-4 py-3.5">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-orange-soft text-orange">
          <Wrench className="size-5" strokeWidth={1.8} />
        </div>
        <div className="min-w-0 flex-1 divide-y divide-sep">
          {problems.map((p, i) => (
            <div key={`${p.code ?? 'other'}-${i}`} data-health-problem={p.code ?? 'other'} data-health-tool={p.tool} className="py-2.5 first:pt-0 last:pb-0">
              <div className="text-[13.5px] font-semibold">{p.title}</div>
              <div className="mt-0.5">
                <ProblemFix problem={p} />
              </div>
            </div>
          ))}
        </div>
        <Button icon={RotateCw} onClick={onCheckAgain} loading={checking}>
          Check Again
        </Button>
      </Group>
    </section>
  );
}

function StatusIcon({ status }: { status: PrerequisiteStatus }) {
  if (status === 'checking') return <Spinner className="size-4" />;
  return status === 'ok' ? (
    <CheckCircle2 className="size-4 shrink-0 text-green" strokeWidth={2} aria-hidden />
  ) : (
    <AlertCircle className="size-4 shrink-0 text-orange" strokeWidth={2} aria-hidden />
  );
}

function ChecklistItem({ id, label, hint, status, state, children }: { id: string; label: string; hint?: string; status: PrerequisiteStatus; state: string; children?: ReactNode }) {
  return (
    <div data-prerequisite={id} data-status={status} className="border-b border-sep px-3.5 py-2.5 last:border-b-0">
      <div className="flex items-center gap-2.5">
        <StatusIcon status={status} />
        <div className="min-w-0 flex-1 truncate text-[13px]">
          {label}
          {hint && <span className="ml-1.5 text-[11.5px] text-fg-3">{hint}</span>}
        </div>
        <div className={cx('shrink-0 text-[12px]', status === 'problem' ? 'font-medium text-orange' : 'text-fg-2')}>{state}</div>
      </div>
      {children && <div className="mt-1.5 pl-[26px]">{children}</div>}
    </div>
  );
}

/** The empty state's checklist: every prerequisite with its status (Check Again asks main once more). */
export function PrerequisiteChecklist({
  health,
  ssh,
  onCheckAgain,
  checking,
  onOpenConnections,
}: {
  health: RuntimeHealth | undefined;
  ssh: SshIdentityView | undefined;
  onCheckAgain?: () => void;
  checking?: boolean;
  onOpenConnections?: () => void;
}) {
  const { items, others } = runtimePrerequisites(health);
  const sshState = ssh ? identityState(ssh) : undefined;
  return (
    <section aria-label="Before you start" data-prerequisites className="w-full max-w-[480px] text-left">
      <div className="mb-1.5 flex h-6 items-center justify-between px-0.5">
        <h2 className="text-[13px] font-semibold">Before you start</h2>
        <Button size="sm" variant="ghost" icon={RotateCw} onClick={onCheckAgain} loading={checking}>
          Check Again
        </Button>
      </div>
      <Group>
        {items.map((item) => (
          <ChecklistItem key={item.id} id={item.id} label={item.label} status={item.status} state={item.state}>
            {item.problem && <ProblemFix problem={item.problem} />}
          </ChecklistItem>
        ))}
        {others.map((p, i) => (
          <ChecklistItem key={`other-${i}`} id="other" label={p.title} status="problem" state="">
            {p.fix && <ProblemFix problem={p} />}
          </ChecklistItem>
        ))}
        <ChecklistItem
          id="ssh"
          label="Navette SSH Key"
          hint="for WP Engine"
          status={!sshState ? 'checking' : sshState === 'ready' ? 'ok' : 'problem'}
          state={sshState ? SSH_BADGES[sshState].label : 'Checking…'}
        >
          {sshState && sshState !== 'ready' && (
            <Button size="sm" onClick={onOpenConnections}>
              Open Connections Settings
            </Button>
          )}
        </ChecklistItem>
      </Group>
    </section>
  );
}

/** Check Again: health from main once more (its answer also reaches every window as a `runtime-health` event). */
function useHealthCheck(extra?: () => Promise<unknown>): { checking: boolean; check: () => void } {
  const [checking, setChecking] = useState(false);
  const check = useCallback(() => {
    setChecking(true);
    void Promise.all([api.runtime.health().then((health) => setState({ health }), () => undefined), extra?.()]).finally(() => setChecking(false));
  }, [extra]);
  return { checking, check };
}

/** The banner on the store's health (App: above the site page). */
export function MainPrerequisiteBanner({ className }: { className?: string }) {
  const health = useStore((s) => s.health);
  const { checking, check } = useHealthCheck();
  return <PrerequisiteBanner health={health} onCheckAgain={check} checking={checking} className={className} />;
}

const sshUnavailable = (err: unknown): SshIdentityView => ({
  publicKeyPath: '',
  publicKeyFound: false,
  publicKeyDefault: true,
  agentSocket: '',
  agentSocketFound: false,
  agentSocketDefault: true,
  problem: errorMessage(err),
});

/** The checklist on the store's health and Settings › Connections' SSH key status (asked again on focus and after a sheet). */
export function FirstRunChecklist() {
  const health = useStore((s) => s.health);
  const sheetOpen = useStore((s) => !!s.sheet);
  const [ssh, setSsh] = useState<SshIdentityView>();
  const loadSsh = useCallback(() => api.connections.sshIdentity().then(setSsh, (err: unknown) => setSsh(sshUnavailable(err))), []);
  const { checking, check } = useHealthCheck(loadSsh);

  // First shown, and back from a sheet (Settings › Connections).
  useEffect(() => {
    if (!sheetOpen) void loadSsh();
  }, [sheetOpen, loadSsh]);
  // Back from Terminal or 1Password, as Settings › Connections does.
  useEffect(() => {
    const onFocus = () => void loadSsh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadSsh]);

  return (
    <PrerequisiteChecklist
      health={health}
      ssh={ssh}
      onCheckAgain={check}
      checking={checking}
      onOpenConnections={() => setState({ sheet: { kind: 'settings', tab: 'connections' } })}
    />
  );
}
