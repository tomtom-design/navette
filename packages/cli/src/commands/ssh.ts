import { homedir } from 'node:os';
import type { Command } from 'commander';
import { navetteSshConfigPath, sshIdentityStatus, tildify } from '@navette/core';
import type { SshIdentitySettings, SshIdentityStatusOptions, TransportOptions } from '@navette/core';
import type { CliDataDir } from '../context.js';
import type { CliIO } from '../io.js';

/** Overridable dependencies (tests: a temp home, a fake ssh-keygen). */
export const sshCliDeps: { home?: string; status?: SshIdentityStatusOptions } = {};

/**
 * Navette's ssh identity settings from the environment: `NAVETTE_SSH_PUBKEY` (public key path) and
 * `NAVETTE_SSH_AGENT_SOCK` (agent socket). Unset/empty variables fall back to `DEFAULT_SSH_IDENTITY`.
 */
export function sshIdentityFromEnv(env: NodeJS.ProcessEnv): SshIdentitySettings {
  const out: SshIdentitySettings = {};
  if (env.NAVETTE_SSH_PUBKEY) out.publicKeyPath = env.NAVETTE_SSH_PUBKEY;
  if (env.NAVETTE_SSH_AGENT_SOCK) out.agentSocket = env.NAVETTE_SSH_AGENT_SOCK;
  return out;
}

/**
 * Transport options for CLI syncs: injected options (tests) + the identity settings from the environment +
 * Navette's data dir for the SFTP/FTP transport files (migrated from ~/.navette only when it is the default
 * data dir: neither `--data-dir` nor `$NAVETTE_DATA_DIR`).
 */
export function cliTransportOptions(io: CliIO, base: TransportOptions = {}, data?: CliDataDir): TransportOptions {
  return {
    ...(data ? { dataDir: data.dataDir, migrateFromHome: data.isDefault } : {}),
    ...base,
    ssh: {
      ...base.ssh,
      identity: { ...sshIdentityFromEnv(io.env), ...base.ssh?.identity },
      ...(sshCliDeps.home !== undefined && base.ssh?.home === undefined ? { home: sshCliDeps.home } : {}),
    },
  };
}

export function registerSshCommands(program: Command, io: CliIO): void {
  const ssh = program.command('ssh').description("Navette's SSH identity (WP Engine hosts use Navette's own key)");
  ssh
    .command('identity')
    .description(
      "Show Navette's SSH identity: public key (NAVETTE_SSH_PUBKEY), fingerprint, agent socket (NAVETTE_SSH_AGENT_SOCK)",
    )
    .option('--json', 'print JSON')
    .action(async (opts: { json?: boolean }) => {
      const home = sshCliDeps.home ?? homedir();
      const status = await sshIdentityStatus(sshIdentityFromEnv(io.env), { ...sshCliDeps.status, home });
      const ok = status.publicKeyFound && status.agentSocketFound;
      if (opts.json) {
        io.out(JSON.stringify(status, null, 2));
      } else {
        const key = status.fingerprint
          ? `${status.fingerprint}${status.comment ? ` (${status.comment})` : ''}`
          : status.publicKeyFound
            ? 'unreadable (not a valid public key?)'
            : 'MISSING';
        io.out(`Public key:   ${tildify(status.publicKeyPath, home)}`);
        io.out(`Fingerprint:  ${key}`);
        io.out(`Agent socket: ${tildify(status.agentSocket, home)}  ${status.agentSocketFound ? '(found)' : '(NOT FOUND)'}`);
        io.out(`ssh config:   ${tildify(navetteSshConfigPath(home), home)}  (written on connect)`);
        if (status.fix) io.out(`\n! Navette's public key is missing. Create it from 1Password:\n  ${status.fix}`);
        if (!status.agentSocketFound) {
          io.out('\n! The SSH agent socket was not found: open 1Password and turn on Settings > Developer > "Use the SSH agent" (or set NAVETTE_SSH_AGENT_SOCK).');
        }
        io.out(ok ? '\nReady.' : '\nNot ready.');
      }
      if (!ok) throw new Error('ssh identity not ready');
    });
}
