import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SiteRegistry, WpeApiError } from '@navette/core';
import type { WpeInstall } from '@navette/core';
import { runCli } from '../src/program.js';
import { syncCliDeps } from '../src/commands/sync.js';
import { wpeCliDeps, wpeSettingsFromEnv } from '../src/commands/wpe.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal, FakeTransport } from '../../core/test/helpers/fake-sync.js';
import { FakeWpeApi } from '../../core/test/helpers/fake-wpe.js';
import { createLocalFixture } from '../../core/test/fixtures/local-fixture.js';
import type { LocalFixture } from '../../core/test/fixtures/local-fixture.js';

const PASSWORD = 'pw-secret-123';
const WPE_ENV = {
  NAVETTE_WPE_API_USER: 'user-1',
  NAVETTE_WPE_API_PASSWORD: 'op://Private/WP Engine API/credential',
  NAVETTE_WPE_NOTIFY_EMAIL: 'ops@example.com',
};

let dir: string;
let dataDir: string;

function memoryIO(extraEnv: Record<string, string> = {}): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir, ...extraEnv },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

function apiInstall(name: string, environment: string, siteId: string): Record<string, unknown> {
  return { id: `id-${name}`, name, account: { id: 'a' }, php_version: '8.2', status: 'active', site: { id: siteId }, environment, primary_domain: `${name}.example.com` };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-wpe-cli-'));
  dataDir = path.join(dir, 'data');
  const docroot = path.join(dir, 'acme', 'app', 'public');
  await mkdir(path.join(docroot, 'wp-content/themes/acme'), { recursive: true });
  await writeFile(path.join(docroot, 'wp-content/themes/acme/style.css'), 'x');
  await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'production', host: { type: 'wpengine', install: 'acmeprod', wpeSiteId: 'site-acme' } },
      { name: 'staging', host: { type: 'wpengine', install: 'acmestg', wpeSiteId: 'site-acme' } },
    ],
  });
  wpeCliDeps.resolveSecret = (ref) => {
    expect(ref).toBe(WPE_ENV.NAVETTE_WPE_API_PASSWORD);
    return Promise.resolve(PASSWORD);
  };
  wpeCliDeps.fetch = vi.fn((input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === '/v1/accounts') return Promise.resolve(Response.json({ next: null, count: 3, results: [{ id: 'a' }] }));
    if (url.pathname === '/v1/installs') {
      return Promise.resolve(
        Response.json({
          next: null,
          results: [apiInstall('acmeprod', 'production', 'site-acme'), apiInstall('acmestg', 'staging', 'site-acme'), apiInstall('zeta', 'production', 'site-z')],
        }),
      );
    }
    return Promise.resolve(Response.json({ message: 'nope' }, { status: 404 }));
  });
});

afterEach(async () => {
  delete wpeCliDeps.resolveSecret;
  delete wpeCliDeps.fetch;
  delete wpeCliDeps.client;
  delete syncCliDeps.localTarget;
  delete syncCliDeps.transport;
  delete syncCliDeps.prompt;
  await rm(dir, { recursive: true, force: true });
});

describe('WP Engine API settings from the environment', () => {
  it('is optional, but must be complete and valid', () => {
    expect(wpeSettingsFromEnv({})).toBeUndefined();
    expect(wpeSettingsFromEnv(WPE_ENV)).toEqual({ user: 'user-1', password: WPE_ENV.NAVETTE_WPE_API_PASSWORD, notificationEmail: 'ops@example.com' });
    expect(() => wpeSettingsFromEnv({ NAVETTE_WPE_API_USER: 'u' })).toThrow(/incomplete/);
    let message = '';
    try {
      wpeSettingsFromEnv({ NAVETTE_WPE_API_USER: 'u', NAVETTE_WPE_API_PASSWORD: 'raw-password-typed-by-mistake' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/invalid WP Engine API settings \(password: must be a secret reference/);
    expect(message).not.toContain('raw-password-typed-by-mistake');
  });
});

describe('navette wpe', () => {
  it('wpe test: explains how to configure credentials', async () => {
    const io = memoryIO();
    expect(await runCli(['wpe', 'test'], io)).toBe(1);
    expect(io.stderr()).toMatch(/NAVETTE_WPE_API_USER .* NAVETTE_WPE_API_PASSWORD/);
  });

  it('wpe test: checks the credentials and never prints them', async () => {
    const io = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'test'], io)).toBe(0);
    expect(io.stdout()).toContain('WP Engine API: OK (3 account(s))');
    expect(io.stdout()).toContain('Backup points: enabled (WP Engine notifies ops@example.com)');
    expect(io.stdout() + io.stderr()).not.toContain(PASSWORD);
  });

  it('wpe test: reports API errors', async () => {
    wpeCliDeps.fetch = () => Promise.resolve(Response.json({ message: 'Bad Credentials' }, { status: 401 }));
    const io = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'test'], io)).toBe(1);
    expect(io.stderr()).toMatch(/rejected the credentials \(HTTP 401: Bad Credentials\)/);
  });

  it('wpe installs [--site]: all installs, or those of the site with the Navette env using each', async () => {
    const all = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'installs'], all)).toBe(0);
    expect(all.stdout()).toMatch(/NAME\s+ENVIRONMENT\s+SITE ID\s+DOMAIN\s+PHP\s+STATUS/);
    expect(all.stdout()).toContain('zeta');
    expect(all.stdout()).toContain('3 install(s)');

    const forSite = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'installs', '--site', 'acme'], forSite)).toBe(0);
    expect(forSite.stdout()).not.toContain('zeta');
    expect(forSite.stdout()).toMatch(/acmestg\s+staging\s+site-acme\s+acmestg\.example\.com\s+8\.2\s+active\s+staging/);

    const json = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'installs', '--site', 'acme', '--json'], json)).toBe(0);
    expect((JSON.parse(json.stdout()) as { name: string }[]).map((i) => i.name)).toEqual(['acmeprod', 'acmestg']);
  });
});

describe('navette push with WP Engine API credentials', () => {
  it('passes deps.wpeApi: plan shows the API steps, the push makes a backup point and purges caches', async () => {
    const transport = new FakeTransport();
    const wpe = new FakeWpeApi(transport.calls);
    wpeCliDeps.client = (settings) => {
      expect(settings.notificationEmail).toBe('ops@example.com');
      return wpe;
    };
    syncCliDeps.localTarget = (s) => new FakeLocal(s, s.docroot);
    syncCliDeps.transport = () => transport;
    const io = memoryIO(WPE_ENV);
    expect(await runCli(['push', 'acme', 'staging', '--files', '--yes'], io)).toBe(0);
    expect(io.stdout()).toContain('WP Engine API: backup point first, cache purge after');
    expect(io.stdout()).toMatch(/backup: bk-1 {2}\(WP Engine backup point of acmestg before the push\)/);
    expect(io.stderr()).toContain('==> WP Engine backup point');
    expect(transport.calls.filter((c) => c.startsWith('wpe:purgeCache'))).toHaveLength(2);
  });

  it('without credentials the plan says why the API is not used', async () => {
    const transport = new FakeTransport();
    syncCliDeps.localTarget = (s) => new FakeLocal(s, s.docroot);
    syncCliDeps.transport = () => transport;
    const io = memoryIO();
    expect(await runCli(['push', 'acme', 'staging', '--files', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('WP Engine API: not used (no API credentials)');
  });
});

function wpeInstall(name: string, environment: WpeInstall['environment'], siteId: string | null, extra: Partial<WpeInstall> = {}): WpeInstall {
  return { id: `id-${name}`, name, environment, siteId, ...extra };
}

function fakeWpe(installs: WpeInstall[]): FakeWpeApi {
  const fake = new FakeWpeApi();
  fake.installs = installs;
  wpeCliDeps.client = () => fake;
  return fake;
}

describe('navette wpe suggest', () => {
  beforeEach(async () => {
    const root = path.join(dir, 'harbor-bakery');
    await new SiteRegistry({ dataDir }).addSite({
      slug: 'harbor-bakery',
      name: 'Harbor Bakery',
      root,
      docroot: path.join(root, 'app', 'public'),
      localUrl: 'https://harbor-bakery.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [],
      importedFrom: { tool: 'local', localSiteId: 'local-hb', localDomain: 'harbor-bakery.local' },
    });
  });

  const installs = [
    wpeInstall('harborbakery', 'production', 'site-hb', { siteName: 'Harbor Bakery', primaryDomain: 'harborbakery.example', cname: 'harborbakery.wpengine.com' }),
    wpeInstall('harborbakestg', 'staging', 'site-hb', { siteName: 'Harbor Bakery' }),
    wpeInstall('zetaprod', 'production', 'site-z'),
  ];

  it('--json: the ranked WpeSiteSuggestion[] (one API call, nothing written)', async () => {
    const fake = fakeWpe(installs);
    const io = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'suggest', 'harbor-bakery', '--json'], io)).toBe(0);
    expect(JSON.parse(io.stdout())).toEqual([
      {
        wpeSiteId: 'site-hb',
        siteName: 'Harbor Bakery',
        confidence: 'high',
        reason: 'Install name matches the site slug (install harborbakery)',
        environments: [
          {
            install: 'harborbakery',
            installId: 'id-harborbakery',
            environment: 'production',
            domain: 'harborbakery.example',
            confidence: 'high',
            match: 'name',
            reason: 'Install name matches the site slug; primary domain harborbakery.example has the same name as the local domain harbor-bakery.local',
          },
          {
            install: 'harborbakestg',
            installId: 'id-harborbakestg',
            environment: 'staging',
            confidence: 'high',
            match: 'sibling',
            reason: 'Same WP Engine site as harborbakery; install name is the start of the site slug, as WP Engine cuts install names at 14 characters',
          },
        ],
      },
    ]);
    expect(fake.calls).toEqual(['wpe:listInstalls:']);
    expect((await new SiteRegistry({ dataDir }).requireSite('harbor-bakery')).environments).toEqual([]);
  });

  it('human output: one block per WP Engine site, marked read-only', async () => {
    fakeWpe(installs);
    const io = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'suggest', 'harbor-bakery'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain('1. WP Engine "Harbor Bakery" (site-hb): high confidence. Install name matches the site slug (install harborbakery)');
    expect(out).toMatch(/ENVIRONMENT\s+INSTALL\s+DOMAIN\s+CONFIDENCE\s+MATCH\s+WHY/);
    expect(out).toMatch(/production\s+harborbakery\s+harborbakery\.example\s+high\s+name\s+Install name matches the site slug/);
    expect(out).toMatch(/staging\s+harborbakestg\s+-\s+high\s+sibling\s+Same WP Engine site as harborbakery/);
    expect(out).not.toContain('zetaprod');
    expect(out).toContain('Read-only: nothing was added.');

    fakeWpe([wpeInstall('zetaprod', 'production', 'site-z')]);
    const none = memoryIO(WPE_ENV);
    expect(await runCli(['wpe', 'suggest', 'harbor-bakery'], none)).toBe(0);
    expect(none.stdout()).toBe('No WP Engine install matches "harbor-bakery".');
  });

  it('without credentials: the same error as wpe installs', async () => {
    const fake = fakeWpe(installs);
    const suggest = memoryIO();
    expect(await runCli(['wpe', 'suggest', 'harbor-bakery'], suggest)).toBe(1);
    const list = memoryIO();
    expect(await runCli(['wpe', 'installs'], list)).toBe(1);
    expect(suggest.stderr()).toMatch(/WP Engine API credentials are not configured/);
    expect(suggest.stderr()).toBe(list.stderr());
    expect(fake.calls).toEqual([]);
  });
});

describe('navette import local with WP Engine API credentials', () => {
  let fx: LocalFixture;
  beforeEach(async () => {
    fx = await createLocalFixture();
  });
  afterEach(async () => {
    await rm(fx.base, { recursive: true, force: true });
  });
  const env = (creds: Record<string, string> = WPE_ENV) => ({ ...creds, NAVETTE_LOCAL_DIR: fx.localDir, NAVETTE_LOCAL_LOGS_DIR: fx.logsDir });

  it('fetches the installs once and shows suggestions for sites without environments (not added)', async () => {
    const fake = fakeWpe([
      wpeInstall('betasite', 'production', 'site-beta', { siteName: 'Beta' }),
      wpeInstall('betasitestg', 'staging', 'site-beta', { siteName: 'Beta' }),
    ]);
    const io = memoryIO(env());
    expect(await runCli(['import', 'local', '--dry-run'], io)).toBe(0);
    expect(fake.calls).toEqual(['wpe:listInstalls:']);
    const out = io.stdout();
    expect(out).toMatch(/beta-site \(.*\)\n(?: {4}.*\n)*? {4}Suggested environments, from WP Engine API \(not added\):/);
    expect(out).toContain('      1. WP Engine "Beta" (site-beta): high confidence. Install name matches the site slug (install betasite)');
    expect(out).toMatch(/production\s+betasite\s+-\s+high\s+name/);
    expect(out).toMatch(/staging\s+betasitestg\s+-\s+high\s+name/);

    const json = memoryIO(env());
    expect(await runCli(['import', 'local', '--dry-run', '--json'], json)).toBe(0);
    const plan = JSON.parse(json.stdout()) as { items: Array<{ site: { slug: string }; environments: unknown[]; wpeSuggestions?: Array<{ wpeSiteId: string }> }> };
    const beta = plan.items.find((i) => i.site.slug === 'beta-site')!;
    expect(beta.environments).toEqual([]);
    expect(beta.wpeSuggestions?.map((s) => s.wpeSiteId)).toEqual(['site-beta']);
    expect(plan.items.find((i) => i.site.slug === 'acme-corp')!.wpeSuggestions).toBeUndefined();

    const imp = memoryIO(env());
    expect(await runCli(['import', 'local'], imp)).toBe(0);
    expect(imp.stdout()).toContain('Suggested environments, from WP Engine API (not added):');
    expect((await new SiteRegistry({ dataDir }).requireSite('beta-site')).environments).toEqual([]);
  });

  it('an API error is a plan warning: the import still works', async () => {
    const fake = fakeWpe([]);
    fake.listInstalls = () => Promise.reject(new WpeApiError('WPE_API_AUTH', 'WP Engine API rejected the credentials (HTTP 401)', { status: 401 }));
    const io = memoryIO(env());
    expect(await runCli(['import', 'local', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toContain('Global warnings:');
    expect(io.stdout()).toContain(
      '  - WP Engine API: could not list installs, no environment suggestions (WP Engine API rejected the credentials (HTTP 401))',
    );
    expect(io.stdout()).not.toContain('Suggested environments');

    const imp = memoryIO(env());
    expect(await runCli(['import', 'local'], imp)).toBe(0);
    expect(imp.stdout()).toContain('Imported 4 site(s)');

    const bad = memoryIO(env({ NAVETTE_WPE_API_USER: 'user-1' }));
    expect(await runCli(['import', 'local', '--dry-run'], bad)).toBe(0);
    expect(bad.stdout()).toMatch(/WP Engine API not used, no environment suggestions: incomplete WP Engine API settings/);
  });

  it('without credentials the API is not called', async () => {
    const fake = fakeWpe([wpeInstall('betasite', 'production', 'site-beta')]);
    const io = memoryIO(env({}));
    expect(await runCli(['import', 'local', '--dry-run'], io)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(io.stdout()).not.toMatch(/WP Engine API(?::| not used)|Suggested environments/);
  });
});
