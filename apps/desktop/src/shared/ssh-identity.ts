/*
 * Navette's own SSH identity, as the UI sees it: Settings > Connections, the per-environment
 * "Use my ~/.ssh/config instead" toggle and the sync sheet's identity errors.
 * Pure and renderer-safe (type-only imports). Contract: CONTRACTS.md "ssh-identity".
 */
import type { Host } from '@navette/core';

export type SshIdentityMode = 'navette' | 'system';

/** Settings > Connections. Computed in main: paths are display forms (`~/…`), never sent back. */
export interface SshIdentityView {
  publicKeyPath: string;
  publicKeyFound: boolean;
  /** The public key path is Navette's default (`~/.navette/ssh/wpengine.pub`). */
  publicKeyDefault: boolean;
  /** `SHA256:…` (Navette-owned .pub only). */
  fingerprint?: string;
  comment?: string;
  agentSocket: string;
  agentSocketFound: boolean;
  /** The agent socket is Navette's default (1Password's agent). */
  agentSocketDefault: boolean;
  /** When the .pub is missing: the command that exports it from 1Password. */
  fix?: string;
  /** The stored settings could not be used (shown instead of the found/missing checks). */
  problem?: string;
}

/** Identity of one SSH-capable environment (WP Engine or SSH host). */
export interface EnvSshIdentity {
  /** What the next connection uses. */
  mode: SshIdentityMode;
  /** Mode of the host type when the environment sets none: WP Engine `navette`, SSH `system`. */
  defaultMode: SshIdentityMode;
  /** The environment sets `ssh.identity` itself. */
  explicit: boolean;
  /** The environment names its own key (`ssh.identityFile`): the mode does not apply. */
  identityFile?: string;
}

/** Same rule as core's `sshIdentityMode` (kept in step by test/connections.test.ts). */
export function envSshIdentity(host: Host): EnvSshIdentity | undefined {
  return host.type === 'sftp' || host.type === 'ftp' ? undefined : sshIdentityOf(host.type, host.ssh);
}

/** `envSshIdentity` for a host being edited (type + its ssh options). */
export function sshIdentityOf(type: 'wpengine' | 'ssh', ssh: { identity?: SshIdentityMode; identityFile?: string } | undefined): EnvSshIdentity {
  const defaultMode: SshIdentityMode = type === 'wpengine' ? 'navette' : 'system';
  const identityFile = ssh?.identityFile;
  if (identityFile) return { mode: 'system', defaultMode, explicit: false, identityFile };
  const explicit = ssh?.identity;
  return { mode: explicit ?? defaultMode, defaultMode, explicit: explicit !== undefined };
}

/** An environment's ssh options with `identity` set (or removed: the host type's default); the rest is kept. */
export function withSshIdentity<T extends { identity?: SshIdentityMode }>(ssh: T | undefined, identity: SshIdentityMode | undefined): Omit<T, 'identity'> & { identity?: SshIdentityMode } | undefined {
  const { identity: _previous, ...kept } = ssh ?? ({} as T);
  const next = { ...kept, ...(identity ? { identity } : {}) };
  return Object.keys(next).length ? next : undefined;
}

export type SshIdentityErrorCode = 'SSH_IDENTITY_MISSING' | 'SSH_AGENT_UNAVAILABLE';

/** A sync error caused by Navette's SSH identity, worded for the sync sheet. */
export interface SshIdentityProblem {
  code: SshIdentityErrorCode;
  title: string;
  message: string;
  /** Command that exports the public key (missing key only; from the error, else from the current status). */
  fix?: string;
}

/** Map core's preflight errors (`navette` identity mode) to a clear message; undefined for any other error. */
export function sshIdentityProblem(err: { code?: string; details?: Record<string, unknown> } | undefined): SshIdentityProblem | undefined {
  if (err?.code === 'SSH_IDENTITY_MISSING') {
    const fix = typeof err.details?.fix === 'string' ? err.details.fix : undefined;
    return {
      code: 'SSH_IDENTITY_MISSING',
      title: 'Navette’s SSH key isn’t set up on this Mac',
      message:
        'Navette connects with its own key from 1Password. Export its public key once with the command below, then preview again. The private key stays in 1Password.',
      ...(fix ? { fix } : {}),
    };
  }
  if (err?.code === 'SSH_AGENT_UNAVAILABLE') {
    return {
      code: 'SSH_AGENT_UNAVAILABLE',
      title: 'The SSH agent holding Navette’s key isn’t available',
      message: 'Open 1Password and turn on Settings › Developer › “Use the SSH agent”, then preview again.',
    };
  }
  return undefined;
}
