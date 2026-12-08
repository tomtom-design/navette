/*
 * WP Engine environment suggestions in the desktop (T49): the shared rules (what is preselected, when the
 * site page card shows), main's checks (only offered installs are accepted, environments are built in
 * main), the installs fetched once per flow, the "Not Now" setting, IPC validation and the real WP Engine
 * backend over a fake fetch. Nothing here runs `op` or reaches the network.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WpeApiError } from '@navette/core';
import type { WpeApiClient, WpeInstall } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import type { WpeBackend } from '../src/main/service/backends.js';
import { createRealWpeBackend } from '../src/main/service/real/wpe.js';
import { SettingsPatchSchema, SettingsStore } from '../src/main/service/settings.js';
import type { ServiceEvent, Settings } from '../src/shared/types.js';
import {
  initialImportChoices,
  matchSuggestion,
  preselectedWpeChoice,
  siteCardSuggestion,
  toggleWpeChoice,
  WPE_SUGGEST_HINT,
  wpeSuggestionCard,
} from '../src/shared/wpe-suggest.js';
import type { WpeSiteSuggestion, WpeSiteSuggestionsView } from '../src/shared/wpe-suggest.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const REFS = { user: 'op://Private/WP Engine API/username', password: 'op://Private/WP Engine API/credential' };

const install = (name: string, environment: WpeInstall['environment'], siteId: string | null, extra: Partial<WpeInstall> = {}): WpeInstall => ({
  id: `id-${name}`,
  name,
  environment,
  siteId,
  ...extra,
});

/** Beta (the fixture's Local site without a WP Engine connection): a strong match with staging and development. */
const BETA = [
  install('beta', 'production', 'wpe-beta', { siteName: 'Beta', primaryDomain: 'beta.example' }),
  install('betastg', 'staging', 'wpe-beta', { siteName: 'Beta' }),
  install('betadev', 'development', 'wpe-beta', { siteName: 'Beta' }),
];
/** Delta (a registry site without environments): strong. Lighthouse Books: possible (truncated name). */
const DELTA = [install('delta', 'production', 'wpe-delta', { siteName: 'Delta' }), install('deltastg', 'staging', 'wpe-delta', { siteName: 'Delta' })];
const LIGHTHOUSE = [install('lighthousebo', 'production', 'wpe-lighthouse', { siteName: 'Lighthouse Books' })];
/** Two WP Engine sites match Tie Site just as well (truncated name / same domain name): every entry low. */
const TIE = [
  install('tiesit', 'production', 'wpe-tie-a', { siteName: 'Tie A' }),
  install('othername', 'production', 'wpe-tie-b', { siteName: 'Tie B', primaryDomain: 'tiesite.example' }),
];
const OTHER = [install('unrelated', 'production', 'wpe-unrelated', { siteName: 'Unrelated' })];

/** A WP Engine backend whose client lists `installs` (or fails), counting the calls. */
function stubWpe(installs: WpeInstall[]) {
  const state: { installs: WpeInstall[]; fail?: Error; calls: number } = { installs, calls: 0 };
  const client = {
    notificationEmail: undefined,
    testConnection: () => Promise.resolve({ ok: true as const, accountCount: 1 }),
    listInstalls: (filter: { siteId?: string } = {}) => {
      state.calls++;
      if (state.fail) return Promise.reject(state.fail);
      return Promise.resolve(filter.siteId ? state.installs.filter((i) => i.siteId === filter.siteId) : state.installs);
    },
  } as unknown as WpeApiClient;
  const backend: WpeBackend = {
    createClient: () => client,
    keychainSetPassword: () => Promise.resolve(),
    keychainDeletePassword: () => Promise.resolve(false),
    clearSecretCache: () => undefined,
    redact: (t) => t,
  };
  return { backend, state };
}

async function service(installs: WpeInstall[] = [...BETA, ...DELTA, ...LIGHTHOUSE, ...TIE, ...OTHER], configured = true) {
  const wpe = stubWpe(installs);
  const t = await createTestService({
    sites: (fx) => [siteInput(fx, 'delta'), siteInput(fx, 'lighthouse-books'), siteInput(fx, 'tie-site'), siteInput(fx, 'acme-two', [wpeEnv('env_p', 'production', 'acmetwo')])],
    wpe: () => wpe.backend,
  });
  if (configured) await t.service.wpengine.saveRefs(REFS);
  const events: ServiceEvent[] = [];
  t.service.onEvent((e) => events.push(e));
  return { ...t, wpe: wpe.state, events };
}

const codeOf = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (err: unknown) => (err as { code?: string }).code,
  );

const wpeJobs = (t: Awaited<ReturnType<typeof service>>) => t.service.hub.list().filter((j) => j.kind.startsWith('wpe.'));

// ---------------------------------------------------------------------------

const env = (installName: string, environment: 'production' | 'staging' | 'development', confidence: 'high' | 'medium' | 'low') => ({
  install: installName,
  installId: `id-${installName}`,
  environment,
  confidence,
  match: 'name' as const,
  reason: 'Install name matches the site slug',
});
const suggestion = (wpeSiteId: string | null, confidence: 'high' | 'medium' | 'low', envs: ReturnType<typeof env>[]): WpeSiteSuggestion => ({
  wpeSiteId,
  confidence,
  reason: 'Install name matches the site slug',
  environments: envs,
});
const HIGH = suggestion('s1', 'high', [env('acme', 'production', 'high'), env('acmestg', 'staging', 'high'), env('acmedev', 'development', 'low')]);
const MEDIUM = suggestion('s2', 'medium', [env('acmeco', 'production', 'medium')]);
const LOW_A = suggestion('s3', 'low', [env('acmeold', 'production', 'low')]);
const LOW_B = suggestion('s4', 'low', [env('acmenew', 'production', 'low')]);

describe('suggestions: shared rules', () => {
  it('preselects only a high-confidence top match, and only its high-confidence installs', () => {
    expect(preselectedWpeChoice([HIGH, MEDIUM])).toEqual({ wpeSiteId: 's1', installs: ['acme', 'acmestg'] });
    expect(preselectedWpeChoice([MEDIUM])).toBeUndefined();
    // A tie makes every entry low: nothing is preselected.
    expect(preselectedWpeChoice([LOW_A, LOW_B])).toBeUndefined();
    expect(preselectedWpeChoice([])).toBeUndefined();
    expect(preselectedWpeChoice(undefined)).toBeUndefined();
  });

  it('toggles installs within one WP Engine site; checking another site replaces the choice', () => {
    let c = toggleWpeChoice(undefined, HIGH, 'acmestg', true);
    expect(c).toEqual({ wpeSiteId: 's1', installs: ['acmestg'] });
    c = toggleWpeChoice(c, HIGH, 'acme', true);
    expect(c).toEqual({ wpeSiteId: 's1', installs: ['acme', 'acmestg'] }); // suggestion order, not click order
    c = toggleWpeChoice(c, MEDIUM, 'acmeco', true);
    expect(c).toEqual({ wpeSiteId: 's2', installs: ['acmeco'] });
    // Unchecking an install of a site that is not chosen changes nothing; unknown installs neither.
    expect(toggleWpeChoice(c, HIGH, 'acme', false)).toBe(c);
    expect(toggleWpeChoice(c, MEDIUM, 'nope', true)).toBe(c);
    expect(toggleWpeChoice(c, MEDIUM, 'acmeco', false)).toBeUndefined();
  });

  it('matches a choice only to what was offered', () => {
    expect(matchSuggestion([HIGH], { wpeSiteId: 's1', installs: ['acmestg', 'acme'] })?.environments.map((e) => e.install)).toEqual(['acme', 'acmestg']);
    expect(matchSuggestion([HIGH], { wpeSiteId: 's1', installs: ['acme', 'acme'] })).toBeUndefined();
    expect(matchSuggestion([HIGH], { wpeSiteId: 's1', installs: [] })).toBeUndefined();
    expect(matchSuggestion([HIGH], { wpeSiteId: 's1', installs: ['acme', 'other'] })).toBeUndefined();
    expect(matchSuggestion([HIGH], { wpeSiteId: 's2', installs: ['acme'] })).toBeUndefined();
    expect(matchSuggestion([HIGH, MEDIUM], { wpeSiteId: 's1', installs: ['acmeco'] })).toBeUndefined();
    expect(matchSuggestion(undefined, { wpeSiteId: 's1', installs: ['acme'] })).toBeUndefined();
  });

  it('shows the site page card for a high or medium top match only, never for a tie; low installs left out', () => {
    expect(siteCardSuggestion([HIGH])?.environments.map((e) => e.install)).toEqual(['acme', 'acmestg']);
    expect(siteCardSuggestion([MEDIUM, LOW_A])?.suggestion.wpeSiteId).toBe('s2');
    expect(siteCardSuggestion([LOW_A, LOW_B])).toBeUndefined();
    expect(siteCardSuggestion([])).toBeUndefined();

    const site = { id: 'site_a', environments: [] };
    const view = (suggestions: WpeSiteSuggestion[], status: WpeSiteSuggestionsView['status'] = { state: 'ok' }): WpeSiteSuggestionsView => ({ siteId: 'site_a', status, suggestions });
    expect(wpeSuggestionCard(site, view([HIGH]), []).kind).toBe('card');
    expect(wpeSuggestionCard(site, view([MEDIUM]), []).kind).toBe('card');
    expect(wpeSuggestionCard(site, view([LOW_A, LOW_B]), []).kind).toBe('none');
    expect(wpeSuggestionCard(site, view([]), []).kind).toBe('none');
    // Loading, another site's answer, a site with environments, a dismissed site: nothing.
    expect(wpeSuggestionCard(site, undefined, []).kind).toBe('none');
    expect(wpeSuggestionCard({ id: 'site_b', environments: [] }, view([HIGH]), []).kind).toBe('none');
    expect(wpeSuggestionCard({ id: 'site_a', environments: [{}] }, view([HIGH]), []).kind).toBe('none');
    expect(wpeSuggestionCard(site, view([HIGH]), ['site_a']).kind).toBe('none');
    // Not connected: the Settings hint; failed: a quiet line.
    expect(wpeSuggestionCard(site, view([], { state: 'not-configured' }), []).kind).toBe('hint');
    expect(wpeSuggestionCard(site, view([], { state: 'failed', code: 'WPE_API_NETWORK', message: 'offline' }), [])).toEqual({
      kind: 'failed',
      code: 'WPE_API_NETWORK',
      message: 'offline',
    });
    expect(wpeSuggestionCard(site, view([], { state: 'not-configured' }), ['site_a']).kind).toBe('none');
    expect(WPE_SUGGEST_HINT).toBe('Connect the WP Engine API in Settings › Hosting to get suggestions.');
  });
});

// ---------------------------------------------------------------------------

describe('import from Local: WP Engine suggestions (main)', () => {
  it('not connected: the plan is unchanged and the status says so (no API job)', async () => {
    const t = await service(BETA, false);
    const plan = await t.service.import.planLocal();
    expect(plan.items.every((i) => i.wpeSuggestions === undefined)).toBe(true);
    expect(await t.service.import.wpeSuggestions()).toEqual({ status: { state: 'not-configured' } });
    expect(wpeJobs(t)).toEqual([]);
    expect(t.wpe.calls).toBe(0);
    const result = await t.service.import.applyLocal([t.fx.local.beta]);
    expect(result.created.map((s) => [s.slug, s.environments.length])).toEqual([['beta', 0]]);
  });

  it('suggests installs for sites Local gave no environment; high is preselected; chosen ones are created, production protected', async () => {
    const t = await service();
    await t.service.import.planLocal();
    const { status, plan } = await t.service.import.wpeSuggestions();
    expect(status).toEqual({ state: 'ok' });
    const beta = plan!.items.find((i) => i.localSiteId === t.fx.local.beta)!;
    const acme = plan!.items.find((i) => i.localSiteId === t.fx.local.acme)!;
    expect(acme.environments.length).toBeGreaterThan(0);
    expect(acme.wpeSuggestions).toBeUndefined();
    expect(beta.environments).toEqual([]); // never added by the planner
    expect(beta.wpeSuggestions?.[0]).toMatchObject({ wpeSiteId: 'wpe-beta', confidence: 'high' });
    expect(initialImportChoices(plan!)).toEqual({ [t.fx.local.beta]: { wpeSiteId: 'wpe-beta', installs: ['beta', 'betastg', 'betadev'] } });

    const result = await t.service.import.applyLocal([t.fx.local.beta], [{ localSiteId: t.fx.local.beta, wpeSiteId: 'wpe-beta', installs: ['beta', 'betastg'] }]);
    const [site] = result.created;
    expect(site!.environments.map((e) => [e.name, e.host.type === 'wpengine' ? e.host.install : '', e.host.type === 'wpengine' ? e.host.wpeSiteId : '', e.protected])).toEqual([
      ['production', 'beta', 'wpe-beta', true],
      ['staging', 'betastg', 'wpe-beta', false],
    ]);
    expect((await t.registry.getSite('beta'))!.environments).toHaveLength(2);
    expect(t.wpe.calls).toBe(1);
  });

  it('accepts only installs this plan offered for a selected site without environments; nothing is written otherwise', async () => {
    const t = await service();
    await t.service.import.planLocal();
    await t.service.import.wpeSuggestions();
    const beta = t.fx.local.beta;
    const acme = t.fx.local.acme;
    const bad: Array<[string[], Parameters<typeof t.service.import.applyLocal>[1]]> = [
      // An install WP Engine lists but did not suggest for Beta.
      [[beta], [{ localSiteId: beta, wpeSiteId: 'wpe-beta', installs: ['beta', 'unrelated'] }]],
      [[beta], [{ localSiteId: beta, wpeSiteId: 'wpe-unrelated', installs: ['unrelated'] }]],
      // The right installs under another WP Engine site id.
      [[beta], [{ localSiteId: beta, wpeSiteId: 'wpe-other', installs: ['beta'] }]],
      // A site that is not selected, a site with environments from Local, one not in the plan.
      [[acme], [{ localSiteId: beta, wpeSiteId: 'wpe-beta', installs: ['beta'] }]],
      [[acme, beta], [{ localSiteId: acme, wpeSiteId: 'wpe-beta', installs: ['beta'] }]],
      [[beta], [{ localSiteId: 'zzzZZZ999', wpeSiteId: 'wpe-beta', installs: ['beta'] }]],
      // Two choices for one site, a repeated install.
      [
        [beta],
        [
          { localSiteId: beta, wpeSiteId: 'wpe-beta', installs: ['beta'] },
          { localSiteId: beta, wpeSiteId: 'wpe-beta', installs: ['betastg'] },
        ],
      ],
      [[beta], [{ localSiteId: beta, wpeSiteId: 'wpe-beta', installs: ['beta', 'beta'] }]],
    ];
    for (const [ids, choices] of bad) {
      expect(await codeOf(t.service.import.applyLocal(ids, choices)), JSON.stringify(choices)).toBe('IMPORT_SUGGESTION_UNKNOWN');
    }
    expect((await t.registry.listSites()).map((s) => s.slug)).not.toContain('beta');
  });

  it('refuses choices when the plan main kept has no suggestions (planLocal only)', async () => {
    const t = await service();
    await t.service.import.planLocal();
    expect(await codeOf(t.service.import.applyLocal([t.fx.local.beta], [{ localSiteId: t.fx.local.beta, wpeSiteId: 'wpe-beta', installs: ['beta'] }]))).toBe(
      'IMPORT_SUGGESTION_UNKNOWN',
    );
  });

  it('a tie preselects nothing, but an install the user checks is accepted', async () => {
    // Beta matched by two WP Engine sites just as well.
    const t = await service([
      install('betaold', 'production', 'wpe-a', { siteName: 'A', primaryDomain: 'beta.example' }),
      install('betacom', 'production', 'wpe-b', { siteName: 'B', primaryDomain: 'beta.example' }),
    ]);
    // Both match the Local domain's name only: medium each, same strength.
    await t.service.import.planLocal();
    const { plan } = await t.service.import.wpeSuggestions();
    const beta = plan!.items.find((i) => i.localSiteId === t.fx.local.beta)!;
    expect(beta.wpeSuggestions?.map((s) => s.confidence)).toEqual(['low', 'low']);
    expect(initialImportChoices(plan!)).toEqual({});
    const pick = beta.wpeSuggestions![1]!;
    const result = await t.service.import.applyLocal([t.fx.local.beta], [{ localSiteId: t.fx.local.beta, wpeSiteId: pick.wpeSiteId, installs: [pick.environments[0]!.install] }]);
    expect(result.created[0]!.environments).toHaveLength(1);
  });

  it('an API failure is a status (sanitized code + message), never an error; the import works without suggestions', async () => {
    const t = await service();
    t.wpe.fail = new WpeApiError('WPE_API_NETWORK', 'Could not reach the WP Engine API');
    await t.service.import.planLocal();
    expect(await t.service.import.wpeSuggestions()).toEqual({ status: { state: 'failed', code: 'WPE_API_NETWORK', message: 'Could not reach the WP Engine API' } });
    expect((await t.service.import.applyLocal([t.fx.local.acme])).created).toHaveLength(1);
    // A failed list is not kept: the next flow asks again (Beta still has no environment).
    t.wpe.fail = undefined;
    await t.service.import.planLocal();
    expect((await t.service.import.wpeSuggestions()).status).toEqual({ state: 'ok' });
    expect(t.wpe.calls).toBe(2);
  });

  it('does not call the API when every new site has environments from Local', async () => {
    const t = await service();
    await t.service.import.planLocal();
    await t.service.import.applyLocal([t.fx.local.beta]);
    await t.service.import.planLocal(); // only Acme is left, with its WP Engine connection
    expect(await t.service.import.wpeSuggestions()).toEqual({ status: { state: 'ok' } });
    expect(t.wpe.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe('site page: "Found on WP Engine" (main)', () => {
  it('suggests for sites without environments only, and lists the installs once for a few minutes', async () => {
    const t = await service();
    const delta = await t.service.wpengine.suggest('delta');
    expect(delta.status).toEqual({ state: 'ok' });
    expect(delta.suggestions[0]).toMatchObject({ wpeSiteId: 'wpe-delta', confidence: 'high' });
    expect((await t.service.wpengine.suggest('lighthouse-books')).suggestions[0]).toMatchObject({ confidence: 'medium' });
    expect((await t.service.wpengine.suggest('tie-site')).suggestions.map((s) => s.confidence)).toEqual(['low', 'low']);
    // A site with environments: nothing, and no API call.
    expect(await t.service.wpengine.suggest('acme-two')).toEqual({ siteId: 'site_acme-two', status: { state: 'ok' }, suggestions: [] });
    expect(t.wpe.calls).toBe(1);
    // Asked again after five minutes, or when the credentials change.
    t.clock.now += 5 * 60_000 + 1;
    await t.service.wpengine.suggest('delta');
    expect(t.wpe.calls).toBe(2);
    await t.service.wpengine.saveRefs({ ...REFS, user: 'op://Private/Other WP Engine API/username' });
    await t.service.wpengine.suggest('delta');
    expect(t.wpe.calls).toBe(3);
    // Concurrent site pages share one list.
    t.clock.now += 6 * 60_000;
    await Promise.all([t.service.wpengine.suggest('delta'), t.service.wpengine.suggest('lighthouse-books')]);
    expect(t.wpe.calls).toBe(4);
  });

  it('not connected or failing: a status, never an error', async () => {
    const t = await service(DELTA, false);
    expect(await t.service.wpengine.suggest('delta')).toEqual({ siteId: 'site_delta', status: { state: 'not-configured' }, suggestions: [] });
    await t.service.wpengine.saveRefs(REFS);
    t.wpe.fail = new WpeApiError('WPE_API_AUTH', 'The WP Engine API rejected the credentials (HTTP 401)', { status: 401 });
    expect((await t.service.wpengine.suggest('delta')).status).toEqual({ state: 'failed', code: 'WPE_API_AUTH', message: 'The WP Engine API rejected the credentials (HTTP 401)' });
    expect(await codeOf(t.service.wpengine.suggest('site_nope'))).toBe('SITE_NOT_FOUND');
  });

  it('Add creates the offered installs as WP Engine environments, production protected', async () => {
    const t = await service();
    const site = await t.service.sites.addSuggestedEnvironments('delta', { wpeSiteId: 'wpe-delta', installs: ['delta', 'deltastg'] });
    expect(site.environments.map((e) => [e.name, e.host, e.protected])).toEqual([
      ['production', { type: 'wpengine', install: 'delta', wpeSiteId: 'wpe-delta' }, true],
      ['staging', { type: 'wpengine', install: 'deltastg', wpeSiteId: 'wpe-delta' }, false],
    ]);
    expect(t.events.some((e) => e.type === 'sites-changed')).toBe(true);
    // A possible (medium) match too, even one install of it.
    expect((await t.service.sites.addSuggestedEnvironments('lighthouse-books', { wpeSiteId: 'wpe-lighthouse', installs: ['lighthousebo'] })).environments).toHaveLength(1);
    // Once it has environments, nothing more through this path.
    expect(await codeOf(t.service.sites.addSuggestedEnvironments('delta', { wpeSiteId: 'wpe-delta', installs: ['delta'] }))).toBe('WPE_SUGGEST_HAS_ENVIRONMENTS');
  });

  it('Add refuses a tie, installs not offered, another WP Engine site, and a missing API', async () => {
    const t = await service();
    const refused = [
      ['tie-site', { wpeSiteId: 'wpe-tie-a', installs: ['tiesit'] }],
      ['delta', { wpeSiteId: 'wpe-delta', installs: ['delta', 'unrelated'] }],
      ['delta', { wpeSiteId: 'wpe-unrelated', installs: ['unrelated'] }],
      ['delta', { wpeSiteId: null, installs: ['delta'] }],
    ] as const;
    for (const [site, choice] of refused) {
      expect(await codeOf(t.service.sites.addSuggestedEnvironments(site, { ...choice, installs: [...choice.installs] }))).toBe('WPE_SUGGESTION_UNAVAILABLE');
    }
    expect((await t.registry.getSite('delta'))!.environments).toEqual([]);
    await t.service.wpengine.remove();
    expect(await codeOf(t.service.sites.addSuggestedEnvironments('delta', { wpeSiteId: 'wpe-delta', installs: ['delta'] }))).toBe('WPE_API_NOT_CONFIGURED');
  });
});

// ---------------------------------------------------------------------------

describe('"Not Now": dismissed per site in the desktop settings', () => {
  it('is stored by site id, only for registered sites, and shown again on request', async () => {
    const t = await service();
    const file = path.join(t.fx.dataDir, 'desktop-settings.json');
    expect((await t.service.settings.get()).dismissedWpeSuggestions).toEqual([]);
    expect((await t.service.settings.setWpeSuggestionsDismissed('delta', true)).dismissedWpeSuggestions).toEqual(['site_delta']);
    expect((JSON.parse(await readFile(file, 'utf8')) as Settings).dismissedWpeSuggestions).toEqual(['site_delta']);
    expect(t.events.filter((e) => e.type === 'settings-changed').at(-1)).toMatchObject({ settings: { dismissedWpeSuggestions: ['site_delta'] } });
    expect(await codeOf(t.service.settings.setWpeSuggestionsDismissed('site_nope', true))).toBe('SITE_NOT_FOUND');
    expect((await t.service.settings.setWpeSuggestionsDismissed('site_nope', false)).dismissedWpeSuggestions).toEqual(['site_delta']);
    expect((await t.service.settings.setWpeSuggestionsDismissed('site_delta', false)).dismissedWpeSuggestions).toEqual([]);
    // Never through a renderer patch.
    expect(SettingsPatchSchema.safeParse({ dismissedWpeSuggestions: ['site_delta'] }).success).toBe(false);
  });

  it('keeps only valid ids on read, and prunes removed sites (first read, then when the site list changes)', async () => {
    const t = await service();
    const file = path.join(t.fx.dataDir, 'desktop-settings.json');
    await writeFile(file, JSON.stringify({ dismissedWpeSuggestions: ['site_gone', 'site_delta', 42, '../x', 'site_delta'] }));
    expect((await new SettingsStore(t.fx.dataDir).get()).dismissedWpeSuggestions).toEqual(['site_gone', 'site_delta']);
    expect((await t.service.settings.get()).dismissedWpeSuggestions).toEqual(['site_delta']);
    await t.service.settings.setWpeSuggestionsDismissed('tie-site', true);
    await t.registry.removeSite('tie-site');
    // Removed behind the service's back: the next site list change prunes it.
    await t.service.sites.update('site_delta', { name: 'Delta Renamed' });
    await vi.waitFor(async () => expect((JSON.parse(await readFile(file, 'utf8')) as Settings).dismissedWpeSuggestions).toEqual(['site_delta']));
  });
});

// ---------------------------------------------------------------------------

describe('IPC: suggestion payloads are install names only', () => {
  it('validates the new methods and the import choices', async () => {
    const { service: svc } = await service();
    const invalid = async (method: Parameters<typeof dispatch>[1], args: unknown[]) => {
      const r = await dispatch(svc, method, args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    };
    const choice = { localSiteId: 'bbbBBB222', wpeSiteId: 'wpe-beta', installs: ['beta'] };
    await invalid('import.applyLocal', [['bbbBBB222'], [{ ...choice, installs: ['Not An Install'] }]]);
    await invalid('import.applyLocal', [['bbbBBB222'], [{ ...choice, installs: [] }]]);
    await invalid('import.applyLocal', [['bbbBBB222'], [{ ...choice, installs: ['aaa', 'bbb', 'ccc', 'ddd'] }]]);
    await invalid('import.applyLocal', [['bbbBBB222'], [{ ...choice, environment: { name: 'production' } }]]);
    await invalid('import.applyLocal', [['bbbBBB222'], [{ wpeSiteId: 'wpe-beta', installs: ['beta'] }]]);
    await invalid('sites.addSuggestedEnvironments', ['site_delta', { wpeSiteId: 'wpe-delta', installs: ['delta'], host: { type: 'ssh' } }]);
    await invalid('sites.addSuggestedEnvironments', ['site_delta', { installs: ['delta'] }]);
    await invalid('sites.addSuggestedEnvironments', ['../x', { wpeSiteId: 'wpe-delta', installs: ['delta'] }]);
    await invalid('wpengine.suggest', []);
    await invalid('settings.setWpeSuggestionsDismissed', ['site_delta', 'yes']);
    await invalid('import.wpeSuggestions', ['x']);

    expect((await dispatch(svc, 'import.planLocal', [])).ok).toBe(true);
    expect(await dispatch(svc, 'import.wpeSuggestions', [])).toMatchObject({ ok: true, value: { status: { state: 'ok' } } });
    expect(await dispatch(svc, 'import.applyLocal', [['bbbBBB222'], [choice]])).toMatchObject({ ok: true });
    expect(await dispatch(svc, 'sites.addSuggestedEnvironments', ['site_delta', { wpeSiteId: 'wpe-delta', installs: ['delta'] }])).toMatchObject({ ok: true });
    expect(await dispatch(svc, 'wpengine.suggest', ['site_lighthouse-books'])).toMatchObject({ ok: true, value: { status: { state: 'ok' } } });
    expect(await dispatch(svc, 'settings.setWpeSuggestionsDismissed', ['site_tie-site', true])).toMatchObject({ ok: true });
  });
});

// ---------------------------------------------------------------------------

describe('real WP Engine backend (core client over a fake fetch)', () => {
  it('suggests from the API list and adds the environments; the password never reaches a result', async () => {
    const PASSWORD = 'Sup3r-Secret-Pa55word-xyz';
    const raw = [
      { id: 'i1', name: 'delta', environment: 'production', site: { id: 'wpe-delta', name: 'Delta' }, primary_domain: 'delta.example' },
      { id: 'i2', name: 'deltastg', environment: 'staging', site: { id: 'wpe-delta', name: 'Delta' }, cname: 'deltastg.wpengine.com' },
      { id: 'i3', name: 'unrelated', environment: 'production', site: { id: 'wpe-x', name: 'X' } },
    ];
    const fetch = vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = url.includes('/installs') ? { results: raw, count: raw.length, next: null } : { message: 'not found' };
      return Promise.resolve(new Response(JSON.stringify(body), { status: url.includes('/installs') ? 200 : 404, headers: { 'content-type': 'application/json' } }));
    });
    const t = await createTestService({
      sites: (fx) => [siteInput(fx, 'delta')],
      wpe: () =>
        createRealWpeBackend({
          fetch: fetch as unknown as typeof globalThis.fetch,
          baseUrl: 'https://wpe-api.invalid/v1',
          resolveSecret: (ref) => Promise.resolve(ref.endsWith('/credential') ? PASSWORD : 'api-user-0f6e2a'),
          keychainSetPassword: () => Promise.resolve(),
          keychainDeletePassword: () => Promise.resolve(true),
          clearSecretCache: () => undefined,
        }),
    });
    await t.service.wpengine.saveRefs(REFS);
    const view = await t.service.wpengine.suggest('delta');
    expect(view.suggestions).toHaveLength(1);
    expect(view.suggestions[0]!.environments.map((e) => [e.install, e.environment, e.confidence])).toEqual([
      ['delta', 'production', 'high'],
      ['deltastg', 'staging', 'high'],
    ]);
    const site = await t.service.sites.addSuggestedEnvironments('delta', { wpeSiteId: 'wpe-delta', installs: ['delta', 'deltastg'] });
    expect(site.environments.map((e) => [e.name, e.protected])).toEqual([
      ['production', true],
      ['staging', false],
    ]);
    // One list for both (reused within a few minutes).
    expect(fetch.mock.calls.filter(([u]) => String(u instanceof Request ? u.url : u).includes('/installs'))).toHaveLength(1);
    const everything = JSON.stringify([view, site, t.service.hub.list(), t.service.hub.replay()]);
    expect(everything).not.toContain(PASSWORD);
  });
});
