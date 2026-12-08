import { appendFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyLocalImportPlan,
  environmentNeedsInstall,
  EnvironmentSchema,
  isEnvironmentProtected,
  planLocalImport,
  plannedEnvironmentFromSuggestion,
  SiteRegistry,
  SiteSchema,
  suggestWpeEnvironments,
  wpeEnvironmentFromSuggestion,
  wpeSuggestSiteFromSite,
} from '../src/index.js';
import type { LocalImportPlan, LocalImportPlanItem, Site, WpeInstall, WpeSuggestSite } from '../src/index.js';
import { createLocalFixture } from './fixtures/local-fixture.js';
import type { LocalFixture } from './fixtures/local-fixture.js';

function inst(
  name: string,
  environment: WpeInstall['environment'],
  siteId: string | null,
  extra: Partial<WpeInstall> = {},
): WpeInstall {
  return { id: `id-${name}`, name, environment, siteId, ...extra };
}

const acmeSite = (over: Partial<WpeSuggestSite> = {}): WpeSuggestSite => ({
  slug: 'acme',
  name: 'Acme',
  localDomain: 'acme.local',
  ...over,
});

/** `[environment, install, confidence, match]` per entry of a suggestion. */
const rows = (s: { environments: Array<{ environment: string; install: string; confidence: string; match: string }> }) =>
  s.environments.map((e) => [e.environment, e.install, e.confidence, e.match]);

describe('suggestWpeEnvironments', () => {
  it('exact name: install name = slug → high, ordered production, staging, development', () => {
    const res = suggestWpeEnvironments(acmeSite(), [
      inst('acmedev', 'development', 'site-acme', { siteName: 'Acme' }),
      inst('acme', 'production', 'site-acme', { siteName: 'Acme', primaryDomain: 'acme.example' }),
      inst('acmestg', 'staging', 'site-acme', { siteName: 'Acme' }),
      inst('zetaprod', 'production', 'site-zeta'),
    ]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ wpeSiteId: 'site-acme', siteName: 'Acme', confidence: 'high' });
    expect(res[0]!.reason).toBe('Install name matches the site slug (install acme)');
    expect(rows(res[0]!)).toEqual([
      ['production', 'acme', 'high', 'name'],
      ['staging', 'acmestg', 'high', 'name'],
      ['development', 'acmedev', 'high', 'name'],
    ]);
    expect(res[0]!.environments[0]).toEqual({
      install: 'acme',
      installId: 'id-acme',
      environment: 'production',
      domain: 'acme.example',
      confidence: 'high',
      match: 'name',
      reason: 'Install name matches the site slug; primary domain acme.example has the same name as the local domain acme.local',
    });
  });

  it('exact name: stg / staging / dev suffixes, on the slug or the site name (normalised)', () => {
    const res = suggestWpeEnvironments({ slug: 'site-2', name: 'Harbor Bakery!' }, [
      inst('harborbakery', 'production', 'site-hb'),
      inst('harborbakerstg', 'staging', 'site-hb'), // only a prefix (medium): shown as a sibling of the exact match
      inst('harborbakerydev', 'development', 'site-hb'), // 15 chars: not a valid install name, ignored
    ]);
    expect(rows(res[0]!)).toEqual([
      ['production', 'harborbakery', 'high', 'name'],
      ['staging', 'harborbakerstg', 'high', 'sibling'],
    ]);
    expect(res[0]!.environments[0]!.reason).toBe('Install name matches the site name');

    const suffixes = suggestWpeEnvironments(acmeSite({ slug: 'acme-co', name: 'Acme Co' }), [
      inst('acmecostaging', 'staging', 'site-1'),
      inst('acmecodev', 'development', 'site-1'),
    ]);
    expect(rows(suffixes[0]!)).toEqual([
      ['staging', 'acmecostaging', 'high', 'name'],
      ['development', 'acmecodev', 'high', 'name'],
    ]);
    expect(suffixes[0]!.environments.map((e) => e.reason)).toEqual([
      'Install name matches the site slug with the "staging" suffix',
      'Install name matches the site slug with the "dev" suffix',
    ]);
  });

  it('sibling: the other installs of the matched WP Engine site come along with its confidence', () => {
    const res = suggestWpeEnvironments(acmeSite(), [
      inst('acme', 'production', 'site-acme'),
      inst('qa7381', 'staging', 'site-acme'),
      inst('brandnew', 'development', 'site-acme'),
      inst('orphan', 'staging', 'site-other'),
    ]);
    expect(res).toHaveLength(1);
    expect(rows(res[0]!)).toEqual([
      ['production', 'acme', 'high', 'name'],
      ['staging', 'qa7381', 'high', 'sibling'],
      ['development', 'brandnew', 'high', 'sibling'],
    ]);
    expect(res[0]!.environments[1]!.reason).toBe('Same WP Engine site as acme');
  });

  it('prefix: a name truncated to 14 chars (at least 6) → medium; shorter prefixes never match', () => {
    const site = { slug: 'harbor-bakery-and-cafe', name: 'Harbor Bakery and Café' };
    const res = suggestWpeEnvironments(site, [
      inst('harborbakeryan', 'production', 'site-hb'), // 14 chars
      inst('harborbakestg', 'staging', 'site-hb'), // "harborbake" + stg
      inst('harbo', 'production', 'site-short'), // 5 chars: too short
    ]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ wpeSiteId: 'site-hb', confidence: 'medium' });
    expect(rows(res[0]!)).toEqual([
      ['production', 'harborbakeryan', 'medium', 'name-prefix'],
      ['staging', 'harborbakestg', 'medium', 'name-prefix'],
    ]);
    expect(res[0]!.environments[0]!.reason).toMatch(/start of the site slug, as WP Engine cuts install names at 14 characters/);
  });

  it('domain: primaryDomain equal to a known domain or URL (www. ignored) → high', () => {
    const res = suggestWpeEnvironments(
      { slug: 'studio-north', name: 'Studio North', localDomain: 'studio-north.local', domains: ['https://www.northstudio.example/blog'] },
      [
        inst('nstudio2019', 'production', 'site-ns', { primaryDomain: 'northstudio.example', cname: 'nstudio2019.wpengine.com' }),
        inst('nstudio2019stg', 'staging', 'site-ns', { primaryDomain: 'nstudio2019stg.wpengine.com' }),
      ],
    );
    expect(res).toHaveLength(1);
    expect(res[0]!.confidence).toBe('high');
    expect(rows(res[0]!)).toEqual([
      ['production', 'nstudio2019', 'high', 'domain'],
      ['staging', 'nstudio2019stg', 'high', 'sibling'],
    ]);
    expect(res[0]!.environments[0]!.reason).toBe("Primary domain northstudio.example matches the site's domain");
  });

  it('domain: same first label as the Local domain → medium; cname and WP Engine default hosts are not evidence', () => {
    const res = suggestWpeEnvironments({ slug: 'website-2024', name: 'Website 2024', localDomain: 'lumen-studio.local' }, [
      inst('lsprod', 'production', 'site-l', { primaryDomain: 'www.lumenstudio.example' }),
      inst('lsstg', 'staging', 'site-l'),
      inst('zz9prod', 'production', 'site-default', { primaryDomain: 'lumenstudio.wpengine.com' }),
      inst('zz8prod', 'production', 'site-cname', { cname: 'website2024.wpengine.com' }),
    ]);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ wpeSiteId: 'site-l', confidence: 'medium' });
    expect(rows(res[0]!)).toEqual([
      ['production', 'lsprod', 'medium', 'domain'],
      ['staging', 'lsstg', 'medium', 'sibling'],
    ]);
    expect(res[0]!.environments[0]!.reason).toBe('Primary domain lumenstudio.example has the same name as the local domain lumen-studio.local');
  });

  it('ambiguous: two WP Engine sites with the same top confidence and evidence → everything low', () => {
    const res = suggestWpeEnvironments(acmeSite(), [inst('acme', 'production', 'site-1'), inst('acmestg', 'staging', 'site-2')]);
    expect(res).toHaveLength(2);
    expect(res.map((s) => s.confidence)).toEqual(['low', 'low']);
    expect(res.flatMap((s) => s.environments.map((e) => e.confidence))).toEqual(['low', 'low']);
    expect(res.every((s) => s.reason.endsWith('another WP Engine site matches just as well'))).toBe(true);
  });

  it('never mixes two WP Engine sites; stronger evidence ranks first and breaks the tie', () => {
    const res = suggestWpeEnvironments(acmeSite(), [
      inst('acmedev', 'development', 'site-2'),
      inst('acme', 'production', 'site-1'),
      inst('acmestg', 'staging', 'site-1'),
    ]);
    expect(res.map((s) => s.wpeSiteId)).toEqual(['site-1', 'site-2']);
    expect(rows(res[0]!)).toEqual([
      ['production', 'acme', 'high', 'name'],
      ['staging', 'acmestg', 'high', 'name'],
    ]);
    expect(rows(res[1]!)).toEqual([['development', 'acmedev', 'high', 'name']]);

    // Installs without a WP Engine site id are groups of one: never merged.
    const loose = suggestWpeEnvironments(acmeSite(), [inst('acme', 'production', null), inst('acmestg', 'staging', null)]);
    expect(loose.map((s) => [s.wpeSiteId, s.environments.map((e) => e.install)])).toEqual([
      [null, ['acme']],
      [null, ['acmestg']],
    ]);
    expect(loose.every((s) => s.confidence === 'low')).toBe(true);
  });

  it('keeps one install per environment: best evidence, then alphabetical, lowered to low', () => {
    const res = suggestWpeEnvironments(acmeSite(), [
      inst('acmeold', 'production', 'site-1'),
      inst('acme', 'production', 'site-1'),
      inst('beta1', 'staging', 'site-1'),
      inst('alpha1', 'staging', 'site-1'),
    ]);
    expect(res[0]!.confidence).toBe('high');
    expect(rows(res[0]!)).toEqual([
      ['production', 'acme', 'low', 'name'],
      ['staging', 'alpha1', 'low', 'sibling'],
    ]);
    expect(res[0]!.environments[0]!.reason).toMatch(/other production installs \(acmeold\)/);
  });

  it('prod suffix: "acmeprod" matches the slug "acme" as production (also when the API environment is null)', () => {
    const res = suggestWpeEnvironments(acmeSite(), [inst('acmeprod', null, 'site-1'), inst('acmestg', 'staging', 'site-1')]);
    expect(res).toHaveLength(1);
    expect(rows(res[0]!)).toEqual([
      ['production', 'acmeprod', 'high', 'name'],
      ['staging', 'acmestg', 'high', 'name'],
    ]);
  });

  it('null environment: taken from the name suffix, else the install is left out', () => {
    const res = suggestWpeEnvironments(acmeSite(), [
      inst('acme', null, 'site-1'),
      inst('acmestg', null, 'site-1'),
      inst('acmedev', null, 'site-1'),
      inst('acmeqa', null, 'site-1'),
    ]);
    expect(rows(res[0]!)).toEqual([
      ['staging', 'acmestg', 'high', 'name'],
      ['development', 'acmedev', 'high', 'name'],
    ]);
  });

  it('no match → []', () => {
    expect(suggestWpeEnvironments(acmeSite(), [])).toEqual([]);
    expect(
      suggestWpeEnvironments(acmeSite(), [
        inst('zetaprod', 'production', 'site-z', { primaryDomain: 'zeta.example' }),
        inst('acm', 'production', 'site-y'),
      ]),
    ).toEqual([]);
  });
});

describe('wpeSuggestSiteFromSite / wpeEnvironmentFromSuggestion', () => {
  const base: Site = {
    id: 'site_1',
    slug: 'harbor-bakery',
    name: 'Harbor Bakery',
    root: '/tmp/harbor-bakery',
    docroot: '/tmp/harbor-bakery/app/public',
    localUrl: 'https://harbor-bakery.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [],
  };

  it('uses the Local domain (else the DDEV host) and the URLs/hostnames the environments know', () => {
    expect(wpeSuggestSiteFromSite(base)).toEqual({ slug: 'harbor-bakery', name: 'Harbor Bakery', localDomain: 'harbor-bakery.ddev.site' });
    const site: Site = {
      ...base,
      importedFrom: { tool: 'local', localSiteId: 'x', localDomain: 'harbor-bakery.local' },
      environments: [
        { id: 'env_a', name: 'old-host', url: 'https://www.harborbakery.example', host: { type: 'ssh', host: 'ssh.harbor-host.example', user: 'u', root: '/srv/www' } },
        {
          id: 'env_b',
          name: 'shared',
          host: { type: 'sftp', host: 'ftp.harbor-host.example', user: 'u', root: '/www', secretRef: 'keychain:x/y', publicUrl: 'https://harborbakery.example' },
        },
      ],
    };
    expect(wpeSuggestSiteFromSite(site)).toEqual({
      slug: 'harbor-bakery',
      name: 'Harbor Bakery',
      localDomain: 'harbor-bakery.local',
      domains: ['https://www.harborbakery.example', 'ssh.harbor-host.example', 'https://harborbakery.example', 'ftp.harbor-host.example'],
    });
  });

  it('builds a valid wpengine environment, protected when production', () => {
    const [s] = suggestWpeEnvironments(wpeSuggestSiteFromSite(base), [
      inst('harborbakery', 'production', 'site-hb'),
      inst('harborbakestg', 'staging', 'site-hb'),
    ]);
    const prod = wpeEnvironmentFromSuggestion(s!.environments[0]!, s!.wpeSiteId);
    const stg = wpeEnvironmentFromSuggestion(s!.environments[1]!, null);
    for (const env of [prod, stg]) expect(EnvironmentSchema.safeParse(env).success).toBe(true);
    expect(prod).toMatchObject({ name: 'production', host: { type: 'wpengine', install: 'harborbakery', wpeSiteId: 'site-hb' }, protected: true });
    expect(prod.id).toMatch(/^env_/);
    expect(isEnvironmentProtected(prod)).toBe(true);
    expect(stg).toMatchObject({ name: 'staging', host: { type: 'wpengine', install: 'harborbakestg' }, protected: false });
    expect(stg.host).not.toHaveProperty('wpeSiteId');
    expect(SiteSchema.safeParse({ ...base, environments: [prod, stg] }).success).toBe(true);
  });
});

describe('Local import with WP Engine installs', () => {
  let fx: LocalFixture;
  beforeEach(async () => {
    fx = await createLocalFixture();
    // Local's logs tie a remote domain to Beta (no WP Engine connection in sites.json).
    await appendFile(
      path.join(fx.logsDir, 'local-lightning.log'),
      JSON.stringify({ message: `Pulling database for site ${fx.ids.beta} from www.beta-shop.example`, timestamp: new Date().toISOString() }) + '\n',
    );
  });
  afterEach(async () => {
    await rm(fx.base, { recursive: true, force: true });
  });

  const installs: WpeInstall[] = [
    inst('betasite', 'production', 'site-beta', { siteName: 'Beta', primaryDomain: 'beta-shop.example' }),
    inst('betasitestg', 'staging', 'site-beta', { siteName: 'Beta' }),
    inst('acmeprod', 'production', 'wpe-site-acme'),
    inst('acmestg', 'staging', 'wpe-site-acme'),
  ];
  const plan = (extra: Parameters<typeof planLocalImport>[0] = {}) =>
    planLocalImport({ localDir: fx.localDir, logsDir: fx.logsDir, home: fx.base, ...extra });
  const item = (p: LocalImportPlan, id: string): LocalImportPlanItem => p.items.find((i) => i.localSiteId === id)!;

  it('suggests environments only for items without any, and never adds them', async () => {
    const p = await plan({ wpeInstalls: installs });
    const beta = item(p, fx.ids.beta);
    expect(beta.environments).toEqual([]);
    expect(beta.site.environments).toEqual([]);
    expect(beta.wpeSuggestions).toHaveLength(1);
    expect(beta.wpeSuggestions![0]).toMatchObject({ wpeSiteId: 'site-beta', siteName: 'Beta', confidence: 'high' });
    expect(rows(beta.wpeSuggestions![0]!)).toEqual([
      ['production', 'betasite', 'high', 'name'],
      ['staging', 'betasitestg', 'high', 'name'],
    ]);
    // Domain evidence from Local's logs (www.beta-shop.example) adds to the name match.
    expect(beta.wpeSuggestions![0]!.environments[0]!.reason).toBe(
      "Install name matches the site slug; primary domain beta-shop.example matches the site's domain",
    );

    expect(item(p, fx.ids.acme).wpeSuggestions).toBeUndefined(); // Local host connection
    expect(item(p, fx.ids.gamma).wpeSuggestions).toBeUndefined();
    expect(item(p, fx.ids.delta).wpeSuggestions).toEqual([]); // no environment, nothing matches
    expect(p.summary.environments).toBe(3);

    expect(item(await plan(), fx.ids.beta).wpeSuggestions).toBeUndefined(); // no installs given
    const skipped = await plan({ wpeInstalls: installs, existingSites: [beta.site] });
    expect(item(skipped, fx.ids.beta)).toMatchObject({ action: 'skip' });
    expect(item(skipped, fx.ids.beta).wpeSuggestions).toBeUndefined();
  });

  it('plannedEnvironmentFromSuggestion → applyLocalImportPlan creates valid wpengine environments', async () => {
    const p = await plan({ wpeInstalls: installs });
    const beta = item(p, fx.ids.beta);
    const [s] = beta.wpeSuggestions!;
    const planned = s!.environments.map((e) => plannedEnvironmentFromSuggestion(e, s!.wpeSiteId));
    expect(planned[0]).toEqual({
      envId: expect.stringMatching(/^env_/) as unknown,
      name: 'production',
      origin: 'wpe-api',
      install: 'betasite',
      installSource: 'wpe-api',
      needsInstall: false,
      candidates: [],
      wpeSiteId: 'site-beta',
    });
    beta.environments.push(...planned);

    const registry = new SiteRegistry({ dataDir: path.join(fx.base, 'navette-data') });
    const res = await applyLocalImportPlan({ ...p, items: [beta] }, registry);
    expect(res.skipped).toEqual([]);
    const stored = await registry.requireSite('beta-site');
    expect(SiteSchema.safeParse(stored).success).toBe(true);
    expect(stored.environments.map((e) => [e.id, e.name, e.host, e.protected])).toEqual([
      [planned[0]!.envId, 'production', { type: 'wpengine', install: 'betasite', wpeSiteId: 'site-beta' }, true],
      [planned[1]!.envId, 'staging', { type: 'wpengine', install: 'betasitestg', wpeSiteId: 'site-beta' }, false],
    ]);
    expect(stored.environments.some(environmentNeedsInstall)).toBe(false);
  });

  it('skips an item whose appended environments no longer validate (duplicate name)', async () => {
    const p = await plan({ wpeInstalls: installs });
    const beta = item(p, fx.ids.beta);
    const prod = beta.wpeSuggestions![0]!.environments[0]!;
    beta.environments.push(plannedEnvironmentFromSuggestion(prod, 'site-beta'), plannedEnvironmentFromSuggestion(prod, 'site-beta'));
    const registry = new SiteRegistry({ dataDir: path.join(fx.base, 'navette-data') });
    const res = await applyLocalImportPlan({ ...p, items: [beta, item(p, fx.ids.gamma)] }, registry);
    expect(res.created.map((s) => s.slug)).toEqual(['gamma']);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]!.reason).toMatch(/^invalid site: .*duplicate environment name "production"/s);
  });
});
