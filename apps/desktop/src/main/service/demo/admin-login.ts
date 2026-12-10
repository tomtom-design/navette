/*
 * Demo WP Admin login (T74): the checks core's adminLoginUrl / adminUsers make (a running site set up in Navette, on
 * DDEV), a random one-time token in a URL like core's, and fictional administrators. Never touches a site folder,
 * DDEV or WP-CLI; nothing is written anywhere.
 *
 * Scenario (NAVETTE_DEMO_ADMIN_LOGIN, read on each call; screenshot scenes and the e2e suite set it):
 *  - unset / `ok`: both work;
 *  - `fail`: the login URL fails as core's does for a project whose prepend is not Navette's (ADMIN_LOGIN_UNAVAILABLE);
 *  - `no-users`: WordPress lists no administrator; `users-fail`: WP-CLI gives no user list (ADMIN_LOGIN_UNAVAILABLE).
 */
import { randomBytes } from 'node:crypto';
import { ADMIN_LOGIN_PARAM, ADMIN_LOGIN_TTL_MS, NavetteError } from '@navette/core';
import type { AdminLoginUrl, AdminUser, Site } from '@navette/core';
import type { SiteSetupState } from '../../../shared/adopt.js';
import type { AdminLoginBackend, RuntimeBackend } from '../backends.js';
import { sleep } from './sleep.js';

export const DEMO_ADMIN_LOGIN_ENV = 'NAVETTE_DEMO_ADMIN_LOGIN';

/** Every demo site's administrators (fictional), lowest ID first. */
export const DEMO_ADMIN_USERS: readonly AdminUser[] = [
  { login: 'admin', displayName: 'Site Admin', email: 'admin@example.com' },
  { login: 'camille', displayName: 'Camille Bérubé', email: 'camille@example.com' },
  { login: 'studio-support', displayName: 'Studio Support', email: 'support@example.com' },
];

export interface DemoAdminLoginOptions {
  runtime: Pick<RuntimeBackend, 'status'>;
  setupState: (site: Site) => Promise<SiteSetupState>;
  /** Delay multiplier (0 = instant, for tests). */
  speed?: number;
  /** Default: process.env (NAVETTE_DEMO_ADMIN_LOGIN). */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export class DemoAdminLogin implements AdminLoginBackend {
  private readonly speed: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: DemoAdminLoginOptions) {
    this.speed = opts.speed ?? 1;
    this.env = opts.env ?? process.env;
  }

  async loginUrl(site: Site, _opts: { user?: string }): Promise<AdminLoginUrl> {
    await sleep(150 * this.speed);
    const base = await this.runningUrl(site);
    if (this.scenario() === 'fail') {
      throw new NavetteError(
        'ADMIN_LOGIN_UNAVAILABLE',
        `WP Admin login is not available for ${site.slug}: its .ddev/navette-prepend.php is missing or was not written by Navette (set the site up again)`,
      );
    }
    const url = new URL('/', base);
    url.searchParams.set(ADMIN_LOGIN_PARAM, randomBytes(32).toString('base64url'));
    const now = this.opts.now?.() ?? Date.now();
    const expiresAt = new Date(Math.floor((now + ADMIN_LOGIN_TTL_MS) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return { url: url.toString(), expiresAt };
  }

  async users(site: Site, opts: { signal?: AbortSignal }): Promise<AdminUser[]> {
    await sleep(400 * this.speed, opts.signal);
    await this.runningUrl(site);
    const scenario = this.scenario();
    if (scenario === 'users-fail') throw new NavetteError('ADMIN_LOGIN_UNAVAILABLE', `Could not list ${site.slug}'s administrators: WP-CLI gave no user list`);
    if (scenario === 'no-users') return [];
    return DEMO_ADMIN_USERS.map((u) => ({ ...u }));
  }

  private scenario(): string {
    return this.env[DEMO_ADMIN_LOGIN_ENV]?.trim().toLowerCase() ?? '';
  }

  /** Core's checks (runningSiteUrl): a Navette DDEV site that runs, served over https. */
  private async runningUrl(site: Site): Promise<URL> {
    const unavailable = (why: string) => new NavetteError('ADMIN_LOGIN_UNAVAILABLE', `WP Admin login is not available for ${site.slug}: ${why}`);
    if (site.runtime.provider !== 'ddev' || (await this.opts.setupState(site)) !== 'set-up') throw unavailable('it is not set up to run in DDEV with Navette');
    const status = await this.opts.runtime.status(site).catch(() => undefined);
    if (status?.state !== 'running') throw unavailable('it is not running (start it first)');
    const url = new URL(status.url ?? site.localUrl);
    if (url.protocol !== 'https:') throw unavailable('its local URL is not https');
    return url;
  }
}
