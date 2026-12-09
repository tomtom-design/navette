/*
 * T60: "Find on WP Engine…" shared by New Site and Add/Edit Environment. The list's order, what can't be
 * picked, the filter, and what a pick fills in (never a name or URL the user set).
 */
import { describe, expect, it } from 'vitest';
import { SITE_URL_SOURCE_NOTE } from '../src/shared/site-url.js';
import type { Environment, WpeInstallChoice } from '../src/shared/types.js';
import { filterInstallRows, installFill, installRows, pickable } from '../src/shared/wpe-install-list.js';
import type { InstallForm, InstallListContext } from '../src/shared/wpe-install-list.js';

const install = (name: string, environment: WpeInstallChoice['environment'], siteId?: string, extra: Partial<WpeInstallChoice> = {}): WpeInstallChoice => ({
  name,
  environment,
  ...(siteId ? { siteId, siteName: siteId === 'wpe-nord' ? 'Atelier Nord' : 'Boulangerie Soleil' } : {}),
  primaryDomain: `${name}.wpenginepowered.com`,
  ...extra,
});

/** Main's order: by WP Engine site name, then production, staging, development. */
const INSTALLS = [
  install('ateliernord', 'production', 'wpe-nord', { primaryDomain: 'ateliernord.example', usedBy: 'Atelier Nord · production' }),
  install('ateliernordstg', 'staging', 'wpe-nord', { usedBy: 'Atelier Nord · staging' }),
  install('ateliernorddev', 'development', 'wpe-nord'),
  install('boulangeriesol', 'production', 'wpe-soleil', { primaryDomain: 'boulangeriesoleil.example', usedBy: 'Boulangerie Soleil · production' }),
  install('boulangeriestg', 'staging', 'wpe-soleil'),
  install('nositeinstall', null),
];

const wpe = (id: string, name: string, host: { install?: string; wpeSiteId?: string; wpeAccountId?: string } = {}): Environment => ({ id, name, host: { type: 'wpengine', ...host } });

/** Atelier Nord's site: production and staging linked, both on WP Engine site wpe-nord (account known). */
const NORD: Environment[] = [
  wpe('env_p', 'production', { install: 'ateliernord', wpeSiteId: 'wpe-nord', wpeAccountId: 'acct-nord' }),
  wpe('env_s', 'staging', { install: 'ateliernordstg', wpeSiteId: 'wpe-nord' }),
];
const names = (rows: ReturnType<typeof installRows>) => rows.map((r) => r.install.name);

describe('installRows: order and what can be picked', () => {
  it('New Site (no site): main’s order, nothing disabled, other sites’ links as information', () => {
    const rows = installRows(INSTALLS);
    expect(names(rows)).toEqual(INSTALLS.map((i) => i.name));
    expect(rows.every(pickable)).toBe(true);
    expect(rows.some((r) => r.ownSite || r.best)).toBe(false);
    expect(rows[3]!.linkedTo).toBe('Boulangerie Soleil · production');
  });

  it('Add Environment: this site’s WP Engine site first, its environments’ installs already added, the best match for the name', () => {
    const rows = installRows([...INSTALLS].reverse(), { environments: NORD, envName: 'development' });
    expect(names(rows).slice(0, 3)).toEqual(['ateliernorddev', 'ateliernordstg', 'ateliernord']);
    expect(rows.filter((r) => r.ownSite).length).toBe(3);
    expect(rows.find((r) => r.install.name === 'ateliernord')).toMatchObject({ addedAs: 'production', best: false });
    expect(rows.find((r) => r.install.name === 'ateliernordstg')).toMatchObject({ addedAs: 'staging' });
    expect(rows.filter((r) => !pickable(r)).map((r) => r.install.name)).toEqual(['ateliernordstg', 'ateliernord']);
    expect(rows.filter((r) => r.best).map((r) => r.install.name)).toEqual(['ateliernorddev']);
    // This site's own links are "already added", not "linked to"; another site's stay information.
    expect(rows.find((r) => r.install.name === 'ateliernord')?.linkedTo).toBeUndefined();
    expect(rows.find((r) => r.install.name === 'boulangeriesol')).toMatchObject({ linkedTo: 'Boulangerie Soleil · production', ownSite: false });
  });

  it('no best match for an environment name already linked or not a WP Engine one', () => {
    expect(installRows(INSTALLS, { environments: NORD, envName: 'staging' }).some((r) => r.best)).toBe(false);
    expect(installRows(INSTALLS, { environments: NORD, envName: 'preprod' }).some((r) => r.best)).toBe(false);
  });

  it('Edit Environment: the edited environment’s own install is neither already added nor linked', () => {
    const rows = installRows(INSTALLS, { environments: NORD, envId: 'env_s', envName: 'staging' });
    const own = rows.find((r) => r.install.name === 'ateliernordstg')!;
    expect(pickable(own)).toBe(true);
    expect(own.linkedTo).toBeUndefined();
    expect(rows.find((r) => r.install.name === 'ateliernord')?.addedAs).toBe('production');
  });

  it('an environment needing its install: its WP Engine site id puts that site first', () => {
    const galerie = [wpe('env_p', 'production', { wpeSiteId: 'wpe-soleil' })];
    const rows = installRows(INSTALLS, { environments: galerie, envId: 'env_p', envName: 'production' });
    expect(names(rows).slice(0, 2)).toEqual(['boulangeriesol', 'boulangeriestg']);
    expect(rows[0]).toMatchObject({ ownSite: true, best: true });
  });

  it('environments with an install but no WP Engine site id: the site is found through those installs', () => {
    const noIds = [wpe('env_p', 'production', { install: 'boulangeriesol' })];
    const rows = installRows(INSTALLS, { environments: noIds, envName: 'staging' });
    expect(names(rows).slice(0, 2)).toEqual(['boulangeriesol', 'boulangeriestg']);
    expect(rows[1]).toMatchObject({ ownSite: true, best: true });
    expect(rows[0]?.addedAs).toBe('production');
  });
});

describe('filterInstallRows: by install name, WP Engine site or domain', () => {
  const rows = installRows(INSTALLS);
  it('matches any of them, case-insensitively, trimmed', () => {
    expect(names(filterInstallRows(rows, 'STG'))).toEqual(['ateliernordstg', 'boulangeriestg']);
    expect(names(filterInstallRows(rows, ' soleil.example '))).toEqual(['boulangeriesol']);
    expect(names(filterInstallRows(rows, 'atelier nord'))).toEqual(['ateliernord', 'ateliernordstg', 'ateliernorddev']);
    expect(filterInstallRows(rows, '')).toHaveLength(INSTALLS.length);
    expect(filterInstallRows(rows, 'nothing-like-it')).toEqual([]);
  });
});

describe('installFill: what picking an install fills in', () => {
  const OPEN: InstallForm = { nameOpen: true, urlOpen: true };
  const ADD: InstallListContext = { environments: NORD };

  it('fills the install, its WP Engine site, the name and the Site URL with T55’s note when they are open', () => {
    const pick = INSTALLS[2]!; // ateliernorddev
    expect(installFill(pick, OPEN, ADD)).toEqual({
      install: 'ateliernorddev',
      wpeSiteId: 'wpe-nord',
      // The API's list has no account: the one known for that WP Engine site on this site.
      wpeAccountId: 'acct-nord',
      name: 'development',
      url: { value: 'https://ateliernorddev.wpenginepowered.com', note: 'Primary domain from the WP Engine API' },
    });
    expect(SITE_URL_SOURCE_NOTE['wpe-primary-domain']).toBe('Primary domain from the WP Engine API');
  });

  it('never overwrites a name or a Site URL the user set', () => {
    const fill = installFill(INSTALLS[2]!, { nameOpen: false, urlOpen: false }, ADD);
    expect(fill.name).toBeUndefined();
    expect(fill.url).toBeUndefined();
    expect(fill.install).toBe('ateliernorddev');
  });

  it('leaves the name when another environment already has it, or the API has no environment for the install', () => {
    expect(installFill(INSTALLS[1]!, OPEN, ADD).name).toBeUndefined(); // staging is taken
    expect(installFill(INSTALLS[5]!, OPEN, ADD).name).toBeUndefined(); // environment: null
    // Editing staging itself: its own name doesn't count as taken.
    expect(installFill(INSTALLS[1]!, OPEN, { environments: NORD, envId: 'env_s' }).name).toBe('staging');
  });

  it('no primary domain: the Site URL is left as it is', () => {
    expect(installFill(install('bare', 'staging', 'wpe-nord', { primaryDomain: undefined }), OPEN, ADD).url).toBeUndefined();
  });

  it('WP Engine site and account: kept for the same site, replaced (account dropped unless known) for another, kept when the API has no site id', () => {
    const form: InstallForm = { ...OPEN, wpeSiteId: 'wpe-nord', wpeAccountId: 'acct-typed' };
    expect(installFill(INSTALLS[2]!, form, ADD)).toMatchObject({ wpeSiteId: 'wpe-nord', wpeAccountId: 'acct-typed' });
    const other = installFill(INSTALLS[4]!, form, ADD);
    expect(other.wpeSiteId).toBe('wpe-soleil');
    expect(other.wpeAccountId).toBeUndefined();
    expect(installFill(INSTALLS[5]!, form, ADD)).toMatchObject({ install: 'nositeinstall', wpeSiteId: 'wpe-nord', wpeAccountId: 'acct-typed' });
  });

  it('New Site (no context): install and WP Engine site only matter', () => {
    expect(installFill(INSTALLS[0]!, { nameOpen: false, urlOpen: false })).toEqual({ install: 'ateliernord', wpeSiteId: 'wpe-nord' });
  });
});
