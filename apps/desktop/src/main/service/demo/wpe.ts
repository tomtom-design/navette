/*
 * Demo WP Engine backend: fake accounts and installs derived from the registry's WP Engine
 * environments, an in-memory "keychain" that keeps no password. Never runs `op` or `security`,
 * never makes an HTTP request.
 *
 * Failure paths (deterministic, so screenshots and tests can show them):
 *  - a 1Password reference whose field is not a usual credential field name (e.g. a typo such as
 *    `credentail`) fails like `op read` does: SECRET_NOT_FOUND;
 *  - an API user id containing "invalid" is rejected like a 401: WPE_API_AUTH.
 */
import { isSecretRef, parseSecretRef, SecretError, WPE_INSTALL_RE, WpeApiError, wpeEnvironmentFor } from '@navette/core';
import type {
  Environment,
  Site,
  WaitForBackupOptions,
  WpeApiClient,
  WpeApiSettings,
  WpeBackup,
  WpeCacheType,
  WpeCallOptions,
  WpeEnvironmentName,
  WpeInstall,
} from '@navette/core';
import type { WpeBackend } from '../backends.js';
import { sleep } from './sleep.js';

export interface DemoWpeOptions {
  listSites: () => Promise<Site[]>;
  /** Delay multiplier (0 = instant). */
  speed?: number;
}

/** 1Password field names the demo treats as existing. */
const KNOWN_FIELDS = new Set(['username', 'user', 'userid', 'user-id', 'api-user', 'credential', 'password', 'api-password', 'identifiant', 'secret', 'token']);

export class DemoWpe implements WpeBackend {
  /** `service/account` of the items "written" (the password itself is dropped at once). */
  private readonly keychain = new Set<string>();

  constructor(private readonly opts: DemoWpeOptions) {}

  createClient(settings: WpeApiSettings): WpeApiClient {
    return new DemoWpeApiClient(settings, this.opts);
  }

  keychainSetPassword(service: string, account: string, _password: string): Promise<void> {
    this.keychain.add(`${service}/${account}`);
    return Promise.resolve();
  }

  keychainDeletePassword(service: string, account: string): Promise<boolean> {
    return Promise.resolve(this.keychain.delete(`${service}/${account}`));
  }

  /** Demo items written in this session (tests). */
  get keychainItems(): string[] {
    return [...this.keychain];
  }

  clearSecretCache(): void {}

  redact(text: string): string {
    return text;
  }
}

class DemoWpeApiClient implements WpeApiClient {
  readonly notificationEmail: string | undefined;
  private backups = 0;

  constructor(
    private readonly settings: WpeApiSettings,
    private readonly opts: DemoWpeOptions,
  ) {
    this.notificationEmail = settings.notificationEmail;
  }

  async testConnection(opts: WpeCallOptions = {}): Promise<{ ok: true; accountCount: number }> {
    await this.authenticate(opts, 700);
    return { ok: true, accountCount: 2 };
  }

  async listInstalls(filter: { siteId?: string } = {}, opts: WpeCallOptions = {}): Promise<WpeInstall[]> {
    await this.authenticate(opts, 900);
    const installs = demoApiInstalls(await this.opts.listSites());
    return filter.siteId ? installs.filter((i) => i.siteId === filter.siteId) : installs;
  }

  async createBackup(installName: string, _description: string, opts: WpeCallOptions = {}): Promise<{ id: string }> {
    await this.authenticate(opts, 400);
    if (!this.notificationEmail) throw new WpeApiError('WPE_BACKUP_FAILED', 'WP Engine needs a notification email to create a backup point: set one in the WP Engine API settings');
    this.backups++;
    return { id: `demo-${installName}-${this.backups}` };
  }

  async waitForBackup(_installName: string, backupId: string, opts: WaitForBackupOptions): Promise<WpeBackup> {
    await this.delay(opts, 1200);
    return { id: backupId, status: 'completed' };
  }

  async purgeCache(_installName: string, _type: WpeCacheType, opts: WpeCallOptions = {}): Promise<void> {
    await this.delay(opts, 300);
  }

  private delay(opts: WpeCallOptions, ms: number): Promise<void> {
    return sleep(ms * (this.opts.speed ?? 1), opts.signal ?? opts.ctx?.signal);
  }

  /** "Resolve" the references and "log in", failing the documented ways. */
  private async authenticate(opts: WpeCallOptions, ms: number): Promise<void> {
    await this.delay(opts, ms);
    for (const ref of [this.settings.user, this.settings.password]) {
      if (!isSecretRef(ref)) continue;
      const parsed = parseSecretRef(ref);
      if (parsed.kind !== 'op') continue;
      const field = (parsed.ref.split('?')[0] ?? '').split('/').at(-1)?.trim().toLowerCase() ?? '';
      if (!KNOWN_FIELDS.has(field)) {
        throw new SecretError(
          'SECRET_NOT_FOUND',
          `1Password item or field not found for ${parsed.ref}: check the vault, item and field names (op: "${field}" isn't a field in this item)`,
        );
      }
    }
    const user = isSecretRef(this.settings.user) ? '' : this.settings.user;
    const account = this.settings.password.startsWith('keychain:') ? this.settings.password : '';
    if (/invalid/i.test(user) || /invalid/i.test(account)) {
      throw new WpeApiError(
        'WPE_API_AUTH',
        'The WP Engine API rejected the credentials (HTTP 401: Bad Credentials): check the API user id and password (my.wpengine.com/api_access)',
        { status: 401 },
      );
    }
  }
}

const SUFFIX: Record<WpeEnvironmentName, string> = { production: '', staging: 'stg', development: 'dev' };

/** Production install name for a site: a known one, else from the slug (lowercase letters/digits). */
function baseName(site: Site, envs: Environment[]): string {
  const installs = envs.flatMap((e) => (e.host.type === 'wpengine' && e.host.install ? [{ env: e, install: e.host.install }] : []));
  const prod = installs.find((i) => wpeEnvironmentFor(i.env.name) === 'production');
  if (prod) return prod.install;
  const any = installs[0]?.install.replace(/(stg|staging|dev)$/, '');
  if (any && any.length >= 3) return any;
  let slug = site.slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!/^[a-z]/.test(slug)) slug = `site${slug}`;
  return slug.padEnd(3, '0').slice(0, 14);
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/**
 * Vanity primary domains for a couple of installs whose WP Engine primary domain isn't the guessed
 * `<install>.wpenginepowered.com` (T55 showcase: Café du Port's staging environment has no `url`, so
 * with the demo WP Engine API connected its card and sheet read "Primary domain from the WP Engine
 * API" instead of guessing).
 */
const VANITY_PRIMARY_DOMAINS: Record<string, string> = {
  cafeduportstg: 'staging.cafeduport.com',
};

/** Three installs (production, staging, development) per WP Engine site id found in the registry. */
export function demoInstalls(sites: Site[]): WpeInstall[] {
  const out = new Map<string, WpeInstall>();
  for (const site of sites) {
    const bySiteId = new Map<string, Environment[]>();
    for (const env of site.environments) {
      if (env.host.type !== 'wpengine' || !env.host.wpeSiteId) continue;
      bySiteId.set(env.host.wpeSiteId, [...(bySiteId.get(env.host.wpeSiteId) ?? []), env]);
    }
    for (const [siteId, envs] of bySiteId) {
      const base = baseName(site, envs);
      for (const environment of ['production', 'staging', 'development'] as const) {
        const linked = envs.find((e) => wpeEnvironmentFor(e.name) === environment && e.host.type === 'wpengine' && e.host.install);
        const name = linked && linked.host.type === 'wpengine' && linked.host.install ? linked.host.install : (SUFFIX[environment] ? base.slice(0, 11) : base) + SUFFIX[environment];
        if (!WPE_INSTALL_RE.test(name) || out.has(name)) continue;
        const custom = environment === 'production' ? hostOf(envs.find((e) => wpeEnvironmentFor(e.name) === 'production')?.url) : undefined;
        out.set(name, {
          id: `demo-${name}`,
          name,
          environment,
          siteId,
          siteName: site.name,
          primaryDomain: custom ?? VANITY_PRIMARY_DOMAINS[name] ?? `${name}.wpenginepowered.com`,
          cname: `${name}.wpengine.com`,
          phpVersion: '8.2',
          status: 'active',
        });
      }
    }
  }
  return [...out.values()];
}

/**
 * Fictional WP Engine sites no registry environment points to, so environment suggestions (T49) have
 * something to find: screenshot mode's synthetic Local install and sites (a strong match with staging and
 * development siblings, a possible match, a tie between two WP Engine sites, a site page card) and the e2e
 * seed's Studio Lumen.
 */
const SUGGESTION_SITES: ReadonlyArray<{ siteId: string; siteName: string; installs: ReadonlyArray<readonly [string, WpeEnvironmentName, string?]> }> = [
  // Strong: the install name is the site's; staging and development come along as its siblings.
  {
    siteId: 'demo-wpe-theatre-odyssee',
    siteName: 'Théâtre Odyssée',
    installs: [
      ['theatreodyssee', 'production', 'theatreodyssee.example'],
      ['theatreodysstg', 'staging'],
      ['theatreodysdev', 'development'],
    ],
  },
  // Possible: the install name is the start of the slug (WP Engine's 14 characters), the domain shares its name.
  {
    siteId: 'demo-wpe-boulangerie-soleil',
    siteName: 'Boulangerie Soleil',
    installs: [
      ['boulangeriesol', 'production', 'boulangeriesoleil.example'],
      ['boulangeriestg', 'staging'],
    ],
  },
  // A tie: two WP Engine sites match Librairie Phare just as well (nothing preselected).
  { siteId: 'demo-wpe-librairie-phare', siteName: 'Librairie Phare', installs: [['librairiephar', 'production']] },
  {
    siteId: 'demo-wpe-phare-editions',
    siteName: 'Phare Éditions',
    installs: [
      ['phareeditions', 'production', 'librairiephare.example'],
      ['phareeditistg', 'staging'],
    ],
  },
  // Site page card (screenshot mode's Ferme Lavoie, a site with no environment).
  {
    siteId: 'demo-wpe-ferme-lavoie',
    siteName: 'Ferme Lavoie',
    installs: [
      ['fermelavoie', 'production', 'fermelavoie.example'],
      ['fermelavoiestg', 'staging'],
      ['fermelavoiedev', 'development'],
    ],
  },
  // The e2e seed's Local install: Studio Lumen has no WP Engine connection in Local.
  {
    siteId: 'demo-wpe-studio-lumen',
    siteName: 'Studio Lumen',
    installs: [
      ['studiolumen', 'production', 'studiolumen.example'],
      ['studiolumenstg', 'staging'],
    ],
  },
];

/** The demo API's install list: the registry's WP Engine sites (demoInstalls), then the fictional ones above. */
export function demoApiInstalls(sites: Site[]): WpeInstall[] {
  const installs = demoInstalls(sites);
  const names = new Set(installs.map((i) => i.name));
  for (const site of SUGGESTION_SITES) {
    for (const [name, environment, domain] of site.installs) {
      if (names.has(name)) continue;
      names.add(name);
      installs.push({
        id: `demo-${name}`,
        name,
        environment,
        siteId: site.siteId,
        siteName: site.siteName,
        primaryDomain: domain ?? `${name}.wpenginepowered.com`,
        cname: `${name}.wpengine.com`,
        phpVersion: '8.2',
        status: 'active',
      });
    }
  }
  return installs;
}
