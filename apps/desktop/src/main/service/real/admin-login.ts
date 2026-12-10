/*
 * WP Admin login on the real engine (T74): core's adminLoginUrl / adminUsers (CONTRACTS.md#admin-login) over the
 * service's DdevRuntime. Core writes one token file in the project's `.ddev` (outside the docroot) and never logs
 * the token; neither does this.
 */
import { adminLoginUrl, adminUsers } from '@navette/core';
import type { AdminLoginUrl, AdminUser, RuntimeProvider, Site } from '@navette/core';
import type { AdminLoginBackend } from '../backends.js';

export class CoreAdminLoginBackend implements AdminLoginBackend {
  constructor(
    private readonly runtime: Pick<RuntimeProvider, 'status' | 'localTarget'>,
    private readonly dataDir: string,
  ) {}

  loginUrl(site: Site, opts: { user?: string }): Promise<AdminLoginUrl> {
    return adminLoginUrl(site, { dataDir: this.dataDir, runtime: this.runtime, ...(opts.user ? { user: opts.user } : {}) });
  }

  users(site: Site, opts: { signal?: AbortSignal }): Promise<AdminUser[]> {
    return adminUsers(site, { runtime: this.runtime, ...(opts.signal ? { signal: opts.signal } : {}) });
  }
}
