import { ArrowDownToLine, ArrowUpFromLine, ExternalLink, FileWarning, GitBranch, Lock, MoreHorizontal, Rocket, Server, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { deployNoun } from '../../../shared/deploy';
import { ftpDefaultPort, ftpHostOf, ftpSecurityLabel, isPlainFtpEnv, PLAIN_FTP_RISK } from '../../../shared/ftp';
import { isInferredSiteUrl, siteUrlOf, siteUrlSourceNote } from '../../../shared/site-url';
import { bridgeLeftoversLine } from '../../../shared/sync-view';
import type { Environment, EnvironmentHints, Site, SyncHistoryItem } from '../../../shared/types';
import { openDeploy, openSync, siteLinkHandlers } from '../lib/actions';
import { api, errorMessage } from '../lib/api';
import { capitalize, hostOf, relativeTime } from '../lib/format';
import { activeJobForSite, setState, toast, useStore } from '../lib/store';
import { Badge, Button, cx, IconButton, TextField } from './ui';
import type { Tone } from './ui';

const INSTALL_RE = /^[a-z][a-z0-9]{2,13}$/;

export function envTone(name: string): Tone {
  if (name === 'production') return 'red';
  if (name === 'staging') return 'orange';
  if (name === 'development') return 'accent';
  return 'purple';
}

const DOTS: Record<Tone, string> = {
  red: 'bg-red-dot',
  orange: 'bg-orange-dot',
  accent: 'bg-accent',
  purple: 'bg-purple',
  green: 'bg-green-dot',
  teal: 'bg-teal',
  yellow: 'bg-yellow',
  neutral: 'bg-fg-3',
};

export function envDotClass(name: string): string {
  return DOTS[envTone(name)];
}

export function hostTypeLabel(env: Environment): string {
  const ftp = ftpHostOf(env.host);
  if (ftp) return ftpSecurityLabel(ftp.security);
  return env.host.type === 'wpengine' ? 'WP Engine' : env.host.type === 'ssh' ? 'SSH' : 'SFTP';
}

/** Plain FTP: the card's host line in red, "FTP (not encrypted)" (T121; the password and files travel unencrypted). */
export function isPlainFtp(env: Environment): boolean {
  return isPlainFtpEnv(env);
}

export function hostDetail(env: Environment): string | undefined {
  switch (env.host.type) {
    case 'wpengine':
      return env.host.install;
    case 'ssh':
      return `${env.host.user}@${env.host.host}`;
    case 'sftp':
      // "SFTP · <host>" (the port when it is not 22).
      return `${env.host.host}${env.host.port && env.host.port !== 22 ? `:${env.host.port}` : ''}`;
    case 'ftp':
      // "FTPS · <host>" (the port when it is not the security's default).
      return `${env.host.host}${env.host.port && env.host.port !== ftpDefaultPort(env.host.security) ? `:${env.host.port}` : ''}`;
  }
}

export function isProtected(env: Environment): boolean {
  return env.protected ?? env.name === 'production';
}

export function EnvironmentCard({ site, env, last, hints }: { site: Site; env: Environment; last?: SyncHistoryItem; hints?: EnvironmentHints }) {
  const needsInstall = env.host.type === 'wpengine' && !env.host.install;
  const syncJob = useStore((s) => activeJobForSite(s, site.id, 'sync.'));
  const syncingThis = syncJob?.meta?.envId === env.id;
  const deployJob = useStore((s) => activeJobForSite(s, site.id, 'site.deploy'));
  const deployingThis = deployJob?.meta?.envId === env.id;
  const cd = env.codeDeploy;
  const prot = isProtected(env);
  const tone = envTone(env.name);
  const wpePrimaryDomains = useStore((s) => s.wpePrimaryDomains[site.id]);
  const wpePrimaryDomain = env.host.type === 'wpengine' && env.host.install ? wpePrimaryDomains?.[env.host.install] : undefined;
  const url = siteUrlOf(env, { hints, wpePrimaryDomain });
  const urlInferred = isInferredSiteUrl(url.source);
  const detail = hostDetail(env);
  const plainFtp = isPlainFtp(env);
  // T109: DB bridges an earlier run could not confirm as deleted on this server (core removes them at the next connection).
  const leftovers = useStore((s) => s.bridgeLeftovers[site.id]?.[env.id]);

  return (
    <div
      className={cx(
        'flex min-h-[150px] flex-col rounded-[10px] border bg-card shadow-[var(--card-shadow)]',
        needsInstall ? 'border-orange-dot/45' : 'border-card-border',
      )}
      data-env-card={env.id}
    >
      <div className="flex items-center gap-2 px-3.5 pt-3">
        <Badge tone={tone} className="uppercase tracking-[0.04em]">
          {env.name}
        </Badge>
        {prot && (
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-2" title="Pushing requires typing a confirmation phrase">
            <Lock className="size-3" strokeWidth={2.2} />
            Protected
          </span>
        )}
        <div className="flex-1" />
        {syncingThis && <Badge tone="accent">Syncing…</Badge>}
        {deployingThis && <Badge tone="accent">Deploying…</Badge>}
        <IconButton icon={MoreHorizontal} label="Edit environment" className="-mr-1.5 size-6" onClick={() => setState({ sheet: { kind: 'env', siteId: site.id, envId: env.id } })} />
      </div>

      <div className="mt-2 px-3.5">
        <div
          className={cx('flex items-center gap-1.5 text-[12px]', plainFtp ? 'text-red' : 'text-fg-2')}
          title={plainFtp ? PLAIN_FTP_RISK : undefined}
          data-host-label={plainFtp ? 'plain-ftp' : undefined}
        >
          {plainFtp ? <ShieldOff className="size-3.5 shrink-0" strokeWidth={1.8} /> : <Server className="size-3.5 shrink-0" strokeWidth={1.8} />}
          <span className={cx(plainFtp && 'font-medium')}>{hostTypeLabel(env)}</span>
          {detail && (
            <>
              <span className="text-fg-3">·</span>
              <span className="selectable truncate font-mono text-[11.5px] text-fg">{detail}</span>
            </>
          )}
        </div>
        {leftovers && (
          <div
            className="mt-1 flex items-start gap-1.5 text-[12px] leading-snug text-orange"
            title={`Navette couldn’t confirm that these were deleted:\n${leftovers.paths.join('\n')}${leftovers.count > leftovers.paths.length ? '\n…' : ''}`}
            data-bridge-leftovers={leftovers.count}
          >
            <FileWarning className="mt-px size-3.5 shrink-0" strokeWidth={1.8} />
            {/* The whole sentence (it wraps on a narrow card): what is left, and that nothing needs doing. */}
            <span className="min-w-0">{bridgeLeftoversLine(leftovers.count)}</span>
          </div>
        )}
        {url.url && !needsInstall && (
          <button
            {...siteLinkHandlers(() => (url.url ? { kind: 'url', siteId: site.id, url: url.url } : undefined))}
            className={cx('mt-1 flex max-w-full items-center gap-1 text-[13px] hover:underline', urlInferred ? 'text-fg-2' : 'text-accent')}
            title={urlInferred ? `${siteUrlSourceNote(url.source)} (set it in the environment settings)` : url.url}
          >
            <span className="truncate">{hostOf(url.url)}</span>
            <ExternalLink className="size-3 shrink-0 opacity-70" strokeWidth={2} />
          </button>
        )}
        {cd && !needsInstall && (
          <div className="mt-2 mb-1 flex items-center gap-1.5 text-[12px] text-fg-2" data-code-deploy>
            <GitBranch className="size-3.5 shrink-0" strokeWidth={1.8} />
            <span className="selectable min-w-0 truncate text-fg" title={`GitHub Actions deploys ${cd.repo} (${cd.branch}) to ${env.name}`}>
              {cd.repo.slice(cd.repo.indexOf('/') + 1)}
            </span>
            <span className="text-fg-3">·</span>
            <span className="selectable shrink-0 font-mono text-[11.5px]">{cd.branch}</span>
            <span className="flex-1" />
            <Button size="sm" icon={Rocket} disabled={!!deployJob || !!syncJob} onClick={() => openDeploy(site.id, env.id)} className="-mr-0.5">
              Deploy {deployNoun(cd.paths)}
            </Button>
          </div>
        )}
      </div>

      {needsInstall ? (
        <InstallField site={site} env={env} hints={hints} />
      ) : (
        <div className="mt-auto flex items-center gap-1.5 border-t border-sep px-3.5 py-2">
          {/* `last`: the newest pull or push only (lastSyncByEnv): never a git deploy or a restore of local backups (T173). */}
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-2" title={last ? new Date(last.at).toLocaleString() : undefined} data-env-last>
            {last ? `${last.direction === 'pull' ? 'Pulled' : 'Pushed'} ${relativeTime(last.at)}${last.status === 'failed' ? ' (failed)' : ''}` : 'Never synced'}
          </span>
          <Button size="sm" icon={ArrowDownToLine} disabled={!!syncJob} onClick={() => openSync(site.id, 'pull', env.id)}>
            Pull
          </Button>
          <Button size="sm" icon={ArrowUpFromLine} disabled={!!syncJob} onClick={() => openSync(site.id, 'push', env.id)} className={cx(prot && 'text-red')}>
            Push
          </Button>
        </div>
      )}
    </div>
  );
}

function InstallField({ site, env, hints }: { site: Site; env: Environment; hints?: EnvironmentHints }) {
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const valid = INSTALL_RE.test(value);
  const candidates = [...new Map((hints?.candidates ?? []).map((c) => [c.install, c])).values()].slice(0, 4);

  const save = async (install: string) => {
    if (env.host.type !== 'wpengine') return;
    setSaving(true);
    try {
      await api.sites.update(site.id, { updateEnvironments: [{ id: env.id, patch: { host: { ...env.host, install } } }] });
      toast({ kind: 'success', title: `${capitalize(env.name)} linked to ${install}` }, 2600);
    } catch (err) {
      toast({ kind: 'error', title: 'Could not save the install name', message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-auto border-t border-orange-dot/25 bg-orange-soft/40 px-3.5 pt-2.5 pb-3">
      <div className="mb-1.5 text-[12px] font-medium text-orange">Install name needed before syncing</div>
      <form
        className="flex gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void save(value);
        }}
      >
        <TextField mono value={value} placeholder="e.g. mysite" onChange={(e) => setValue(e.target.value.trim().toLowerCase())} className="h-[24px]" />
        <Button size="sm" variant="primary" type="submit" disabled={!valid} loading={saving}>
          Save
        </Button>
      </form>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {candidates.length > 0 && <span className="text-[11px] text-fg-2">From Local:</span>}
        {candidates.map((c) => (
          <button
            key={c.install}
            title={c.detail}
            onClick={() => setValue(c.install)}
            className={cx(
              'h-[20px] rounded-full border px-2 font-mono text-[11px] transition-colors',
              value === c.install ? 'border-accent bg-accent text-white' : 'border-card-border bg-card text-fg hover:bg-fill',
            )}
          >
            {c.install}
          </button>
        ))}
        {/* WP Engine API lookup: the environment's sheet with the install list open (this WP Engine site's installs first). */}
        <button
          type="button"
          data-find-install
          onClick={() => setState({ sheet: { kind: 'env', siteId: site.id, envId: env.id, findInstall: true } })}
          className="ml-auto h-[20px] text-[11.5px] font-medium text-accent hover:underline"
        >
          Find on WP Engine…
        </button>
      </div>
    </div>
  );
}
