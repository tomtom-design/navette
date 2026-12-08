/*
 * Demo SSH identity: simulated status and preflight for Settings > Connections and demo syncs.
 * Pure path arithmetic (core's resolveSshIdentity / sshIdentityFixCommand): never stats, reads or
 * writes a file, never runs ssh-keygen.
 */
import { homedir } from 'node:os';
import { NAVETTE_SSH_KEY_ITEM, NavetteError, resolveSshIdentity, sshIdentityFixCommand, tildify } from '@navette/core';
import type { Environment, SshIdentitySettings, SshIdentityStatus } from '@navette/core';
import { envSshIdentity } from '../../../shared/ssh-identity.js';
import type { SshIdentityBackend } from '../backends.js';

/** `found`: key exported, agent up. `missing`: no .pub (fix command). `no-agent`: key there, agent socket missing. */
export type DemoSshIdentityVariant = 'found' | 'missing' | 'no-agent';

/** Dev switch for the simulated state (screenshot scenes set it around their capture). Default `found`. */
export const DEMO_SSH_IDENTITY_ENV = 'NAVETTE_DEMO_SSH_IDENTITY';

export function demoSshIdentityVariant(env: NodeJS.ProcessEnv = process.env): DemoSshIdentityVariant {
  const v = env[DEMO_SSH_IDENTITY_ENV]?.trim().toLowerCase();
  return v === 'missing' || v === 'no-agent' ? v : 'found';
}

export const DEMO_SSH_FINGERPRINT = 'SHA256:q8Vn3mK0cXr2Ld7sPz4TfYb9WuJh1EoGa6NiRk5Ct0M';
export const DEMO_SSH_COMMENT = 'Navette (WP Engine)';

export interface DemoSshIdentityOptions {
  /** Home folder for `~` (default os.homedir(); only used for path arithmetic). */
  home?: string;
  /** Simulated state, read on every call (default: NAVETTE_DEMO_SSH_IDENTITY). */
  variant?: () => DemoSshIdentityVariant;
}

export class DemoSshIdentity implements SshIdentityBackend {
  private readonly home: string;
  private readonly variant: () => DemoSshIdentityVariant;

  constructor(opts: DemoSshIdentityOptions = {}) {
    this.home = opts.home ?? homedir();
    this.variant = opts.variant ?? (() => demoSshIdentityVariant());
  }

  status(settings: SshIdentitySettings = {}): Promise<SshIdentityStatus> {
    const id = resolveSshIdentity(settings, this.home);
    const variant = this.variant();
    if (variant === 'missing') {
      return Promise.resolve({
        publicKeyPath: id.publicKeyPath,
        publicKeyFound: false,
        agentSocket: id.agentSocket,
        agentSocketFound: true,
        fix: sshIdentityFixCommand(id.publicKeyPath, this.home),
      });
    }
    return Promise.resolve({
      publicKeyPath: id.publicKeyPath,
      publicKeyFound: true,
      fingerprint: DEMO_SSH_FINGERPRINT,
      comment: DEMO_SSH_COMMENT,
      agentSocket: id.agentSocket,
      agentSocketFound: variant !== 'no-agent',
    });
  }

  /** Core's preflight for `navette` identity mode, simulated: same codes, messages and details. */
  async preflight(env: Environment, settings: SshIdentitySettings = {}): Promise<void> {
    if (envSshIdentity(env.host)?.mode !== 'navette') return;
    const status = await this.status(settings);
    if (!status.publicKeyFound) {
      const fix = status.fix ?? sshIdentityFixCommand(status.publicKeyPath, this.home);
      throw new NavetteError(
        'SSH_IDENTITY_MISSING',
        `Navette's SSH public key was not found at ${tildify(status.publicKeyPath, this.home)}. ` +
          `Export it from the 1Password item "${NAVETTE_SSH_KEY_ITEM}" with: ${fix}`,
        { details: { publicKeyPath: status.publicKeyPath, fix } },
      );
    }
    if (!status.agentSocketFound) {
      const hint = 'Open 1Password and turn on Settings > Developer > "Use the SSH agent", or set the agent socket path in the SSH identity settings.';
      throw new NavetteError(
        'SSH_AGENT_UNAVAILABLE',
        `The SSH agent holding Navette's key is not available (no socket at ${tildify(status.agentSocket, this.home)}). ${hint}`,
        { details: { agentSocket: status.agentSocket, hint } },
      );
    }
  }
}
