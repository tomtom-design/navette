/*
 * Real SSH identity status: core's `sshIdentityStatus` (stats the .pub and the agent socket; runs
 * `ssh-keygen -lf` only on a Navette-owned .pub outside ~/.ssh). Reads no key material itself.
 */
import { sshIdentityStatus } from '@navette/core';
import type { SshIdentitySettings, SshIdentityStatus, SshIdentityStatusOptions } from '@navette/core';
import type { SshIdentityBackend } from '../backends.js';

export class CoreSshIdentity implements SshIdentityBackend {
  /** `home` / `exec` / `sshKeygenPath`: tests only (temp folders, no real ssh-keygen). */
  constructor(private readonly opts: SshIdentityStatusOptions = {}) {}

  status(settings: SshIdentitySettings): Promise<SshIdentityStatus> {
    return sshIdentityStatus(settings, this.opts);
  }
}
