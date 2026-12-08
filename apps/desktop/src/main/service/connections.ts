/*
 * Settings > Connections: Navette's own SSH identity (CONTRACTS.md "ssh-identity").
 * Main computes everything; the renderer never sends a path: the public key is chosen with a file
 * picker shown here (*.pub only, re-validated), the agent socket can only be reset to its default.
 */
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SSH_IDENTITY, expandHome, NavetteError, resolveSshIdentity, tildify } from '@navette/core';
import type { SshIdentitySettings, SshIdentityStatus } from '@navette/core';
import type { SshIdentityView } from '../../shared/ssh-identity.js';
import type { NavetteService, Settings } from '../../shared/types.js';
import type { SshIdentityBackend } from './backends.js';
import type { SettingsStore } from './settings.js';

/** Native file picker (main: dialog.showOpenDialog). Resolves with the chosen file, or undefined when cancelled. */
export type ChooseFile = (opts: { title: string; message?: string; defaultPath?: string; extensions: string[] }) => Promise<string | undefined>;

/** A public key file is a line of text: anything bigger is not one (checked without reading it). */
const MAX_PUBLIC_KEY_BYTES = 64 * 1024;

export interface ConnectionsDeps {
  settings: Pick<SettingsStore, 'get' | 'setSshIdentity'>;
  /** Absent: the status is reported as unavailable (nothing is checked). */
  backend?: SshIdentityBackend;
  home: string;
  chooseFile?: ChooseFile;
  /** Called with the saved settings after a change (service: settings-changed event). */
  onChange?: (s: Settings) => void;
}

const samePath = (a: string | undefined, b: string, home: string) => !a || path.resolve(expandHome(a, home)) === path.resolve(expandHome(b, home));

/** Core's status → what Settings > Connections shows (display paths). */
export function sshIdentityView(settings: SshIdentitySettings, status: SshIdentityStatus, home: string): SshIdentityView {
  return {
    publicKeyPath: tildify(status.publicKeyPath, home),
    publicKeyFound: status.publicKeyFound,
    publicKeyDefault: samePath(settings.publicKeyPath, DEFAULT_SSH_IDENTITY.publicKeyPath, home),
    ...(status.fingerprint ? { fingerprint: status.fingerprint } : {}),
    ...(status.comment ? { comment: status.comment } : {}),
    agentSocket: tildify(status.agentSocket, home),
    agentSocketFound: status.agentSocketFound,
    agentSocketDefault: samePath(settings.agentSocket, DEFAULT_SSH_IDENTITY.agentSocket, home),
    ...(status.fix ? { fix: status.fix } : {}),
  };
}

/** The view when no status could be computed (bad stored path, no backend). */
function unavailableView(settings: SshIdentitySettings, home: string, problem: string): SshIdentityView {
  const shown = (p: string) => tildify(expandHome(p, home), home);
  return {
    publicKeyPath: shown(settings.publicKeyPath || DEFAULT_SSH_IDENTITY.publicKeyPath),
    publicKeyFound: false,
    publicKeyDefault: samePath(settings.publicKeyPath, DEFAULT_SSH_IDENTITY.publicKeyPath, home),
    agentSocket: shown(settings.agentSocket || DEFAULT_SSH_IDENTITY.agentSocket),
    agentSocketFound: false,
    agentSocketDefault: samePath(settings.agentSocket, DEFAULT_SSH_IDENTITY.agentSocket, home),
    problem,
  };
}

/**
 * A file chosen in the picker, checked again here (the dialog's filter is only a hint): a `.pub`
 * regular file (symlinks followed) that this user can read, small enough to be a key, at a path an
 * ssh config can hold. Only its metadata is looked at: the file is never read. Returns the absolute path.
 */
export async function validatePublicKeyFile(picked: string, home: string): Promise<string> {
  const abs = path.resolve(expandHome(picked, home));
  const shown = tildify(abs, home);
  if (path.extname(abs) !== '.pub') {
    throw new NavetteError('SSH_KEY_NOT_PUB', `${shown} isn’t a public key. Choose the .pub file of Navette’s key.`);
  }
  let st;
  try {
    st = await stat(abs);
  } catch {
    throw new NavetteError('SSH_KEY_UNREADABLE', `${shown} can’t be found.`);
  }
  if (!st.isFile()) throw new NavetteError('SSH_KEY_NOT_FILE', `${shown} isn’t a file.`);
  if (st.size > MAX_PUBLIC_KEY_BYTES) throw new NavetteError('SSH_KEY_NOT_PUB', `${shown} is too big to be a public key.`);
  try {
    await access(abs, constants.R_OK);
  } catch {
    throw new NavetteError('SSH_KEY_UNREADABLE', `${shown} can’t be read.`);
  }
  // Same checks as core before it writes the Navette ssh config (quotes, %, control characters…).
  resolveSshIdentity({ publicKeyPath: abs }, home);
  return abs;
}

export function createConnections(deps: ConnectionsDeps): NavetteService['connections'] {
  const { home } = deps;

  const view = async (): Promise<SshIdentityView> => {
    const settings = (await deps.settings.get()).sshIdentity;
    if (!deps.backend) return unavailableView(settings, home, 'The SSH identity can’t be checked in this context.');
    try {
      return sshIdentityView(settings, await deps.backend.status(settings), home);
    } catch (err) {
      return unavailableView(settings, home, err instanceof Error ? err.message : String(err));
    }
  };

  const save = async (next: SshIdentitySettings): Promise<SshIdentityView> => {
    const saved = await deps.settings.setSshIdentity(next);
    deps.onChange?.(saved);
    return view();
  };

  /** Current settings without one field (= core's default for it). */
  const without = async (field: keyof SshIdentitySettings): Promise<SshIdentitySettings> => {
    const { [field]: _dropped, ...rest } = (await deps.settings.get()).sshIdentity;
    return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  };

  return {
    sshIdentity: view,
    chooseSshPublicKey: async () => {
      if (!deps.chooseFile) throw new NavetteError('DIALOG_UNAVAILABLE', 'No file picker in this context.');
      const current = (await deps.settings.get()).sshIdentity;
      const currentPath = expandHome(current.publicKeyPath || DEFAULT_SSH_IDENTITY.publicKeyPath, home);
      const picked = await deps.chooseFile({
        title: 'Choose Navette’s SSH Public Key',
        message: 'Choose the public half (.pub) of the key Navette uses. The private key stays in 1Password.',
        defaultPath: path.dirname(currentPath),
        extensions: ['pub'],
      });
      if (!picked) return view();
      const abs = await validatePublicKeyFile(picked, home);
      const rest = await without('publicKeyPath');
      // The default is stored as "no setting" (follows core's default); anything else as ~/… when inside home.
      return save(samePath(abs, DEFAULT_SSH_IDENTITY.publicKeyPath, home) ? rest : { ...rest, publicKeyPath: tildify(abs, home) });
    },
    resetSshPublicKey: async () => save(await without('publicKeyPath')),
    resetSshAgentSocket: async () => save(await without('agentSocket')),
  };
}
