/*
 * T55: the Site URL the card and the Edit Environment sheet agree on when `env.url` is empty.
 * Priority order (criterion 4): env.url (labelled "last sync" when a sync stored it, T56/T82) > WP Engine
 * API primary domain > Local's import hint > the <install>.wpenginepowered.com guess.
 */
import { describe, expect, it } from 'vitest';
import { isInferredSiteUrl, siteUrlOf, siteUrlPatch, siteUrlPrefill, siteUrlSourceNote } from '../src/shared/site-url.js';
import type { Environment } from '../src/shared/types.js';

const wpe = (install?: string, url?: string): Environment => ({
  id: 'e1',
  name: 'production',
  host: { type: 'wpengine', ...(install ? { install } : {}) },
  ...(url ? { url } : {}),
});

const sftpEnv = (publicUrl: string, url?: string): Environment => ({
  id: 'e1',
  name: 'production',
  host: { type: 'sftp', host: 'h.example', user: 'u', root: '/var/www', publicUrl, secretRef: 'keychain:nav/u' },
  ...(url ? { url } : {}),
});

const sshEnv = (url?: string): Environment => ({
  id: 'e1',
  name: 'production',
  host: { type: 'ssh', host: 'h.example', user: 'u', root: '/var/www' },
  ...(url ? { url } : {}),
});

describe('siteUrlOf: priority order', () => {
  it("explicit env.url wins over everything, even with other context given", () => {
    const env = wpe('acme', 'https://acme.example');
    expect(siteUrlOf(env, { hints: { candidates: [], urlHint: 'https://local.example' }, wpePrimaryDomain: 'acme.com' })).toEqual({
      url: 'https://acme.example',
      source: 'explicit',
    });
  });

  it("an SFTP host's required public URL counts as explicit, even though env.url is empty", () => {
    expect(siteUrlOf(sftpEnv('https://sftp.example'))).toEqual({ url: 'https://sftp.example', source: 'explicit' });
  });

  it("a URL a sync stored (urlSource 'sync', T56) is env.url with the last-sync source, over everything else", () => {
    const env: Environment = { ...wpe('acme', 'https://synced.example'), urlSource: 'sync' };
    expect(siteUrlOf(env, { hints: { candidates: [], urlHint: 'https://local.example' }, wpePrimaryDomain: 'acme.com' })).toEqual({
      url: 'https://synced.example',
      source: 'last-sync',
    });
    expect(siteUrlSourceNote(siteUrlOf(env).source)).toBe('Read from the server at the last sync');
    expect(isInferredSiteUrl('last-sync')).toBe(true);
  });

  it("the WP Engine API's primary domain outranks Local's hint and the wpenginepowered.com guess", () => {
    const env = wpe('acme');
    expect(siteUrlOf(env, { hints: { candidates: [], urlHint: 'https://local.example' }, wpePrimaryDomain: 'acme.com' })).toEqual({
      url: 'https://acme.com',
      source: 'wpe-primary-domain',
    });
  });

  it('the WP Engine primary domain is ignored on a non-WP Engine host', () => {
    expect(siteUrlOf(sshEnv(), { wpePrimaryDomain: 'acme.com' })).toEqual({ url: '', source: null });
  });

  it("Local's import hint outranks the wpenginepowered.com guess", () => {
    const env = wpe('acme');
    expect(siteUrlOf(env, { hints: { candidates: [], urlHint: 'https://local.example' } })).toEqual({ url: 'https://local.example', source: 'local' });
  });

  it('falls back to the WP Engine install default domain when nothing else is known', () => {
    expect(siteUrlOf(wpe('acme'))).toEqual({ url: 'https://acme.wpenginepowered.com', source: 'wpe-install' });
  });

  it('is null when nothing is known at all (no install, no hint, no SFTP host)', () => {
    expect(siteUrlOf(wpe())).toEqual({ url: '', source: null });
    expect(siteUrlOf(sshEnv())).toEqual({ url: '', source: null });
  });
});

describe('isInferredSiteUrl / siteUrlSourceNote', () => {
  it('explicit and null are not inferred and have no note', () => {
    expect(isInferredSiteUrl('explicit')).toBe(false);
    expect(isInferredSiteUrl(null)).toBe(false);
    expect(siteUrlSourceNote('explicit')).toBeUndefined();
    expect(siteUrlSourceNote(null)).toBeUndefined();
  });

  it('every other source is inferred and names itself', () => {
    expect(isInferredSiteUrl('last-sync')).toBe(true);
    expect(isInferredSiteUrl('wpe-primary-domain')).toBe(true);
    expect(isInferredSiteUrl('local')).toBe(true);
    expect(isInferredSiteUrl('wpe-install')).toBe(true);
    expect(siteUrlSourceNote('last-sync')).toBe('Read from the server at the last sync');
    expect(siteUrlSourceNote('wpe-primary-domain')).toBe('Primary domain from the WP Engine API');
    expect(siteUrlSourceNote('local')).toBe('From Local');
    expect(siteUrlSourceNote('wpe-install')).toBe('From the WP Engine install name');
  });
});

describe('siteUrlPrefill: the Edit Environment sheet’s Site URL field', () => {
  it('prefills the field with the inferred URL and its note, when env.url is empty', () => {
    expect(siteUrlPrefill(wpe('acme'), { hints: { candidates: [], urlHint: 'https://local.example' } })).toEqual({
      url: 'https://local.example',
      note: 'From Local',
    });
    expect(siteUrlPrefill(wpe('acme'))).toEqual({ url: 'https://acme.wpenginepowered.com', note: 'From the WP Engine install name' });
  });

  it('carries env.url through with no note when it is already set', () => {
    expect(siteUrlPrefill(wpe('acme', 'https://acme.example'), { hints: { candidates: [], urlHint: 'https://local.example' } })).toEqual({
      url: 'https://acme.example',
      note: undefined,
    });
  });

  it("an SFTP host's required public URL has no note either (it's as real as env.url)", () => {
    expect(siteUrlPrefill(sftpEnv('https://sftp.example'))).toEqual({ url: 'https://sftp.example', note: undefined });
  });

  it('is empty with no note when nothing is known', () => {
    expect(siteUrlPrefill(sshEnv())).toEqual({ url: '', note: undefined });
  });

  it("shows a URL a sync stored with the note 'Read from the server at the last sync'", () => {
    const env: Environment = { ...sshEnv('https://h.example'), urlSource: 'sync' };
    expect(siteUrlPrefill(env)).toEqual({ url: 'https://h.example', note: 'Read from the server at the last sync' });
  });
});

describe('siteUrlPatch: Edit Environment’s Save sends the URL only when it changed (T82)', () => {
  it('omits an unchanged URL (a URL a sync stored keeps its source)', () => {
    expect(siteUrlPatch('https://synced.example', 'https://synced.example')).toEqual({});
    expect('url' in siteUrlPatch('https://synced.example', 'https://synced.example')).toBe(false);
    // Nothing stored, nothing typed: nothing to send either.
    expect(siteUrlPatch(undefined, '')).toEqual({});
  });

  it('includes a changed URL, and a prefilled guess saved as is (nothing stored yet, T55)', () => {
    expect(siteUrlPatch('https://synced.example', 'https://www.synced.example')).toEqual({ url: 'https://www.synced.example' });
    expect(siteUrlPatch(undefined, 'https://acme.wpenginepowered.com')).toEqual({ url: 'https://acme.wpenginepowered.com' });
  });

  it('clears the stored URL when the field was emptied', () => {
    const patch = siteUrlPatch('https://synced.example', '');
    expect('url' in patch).toBe(true);
    expect(patch.url).toBeUndefined();
    expect('url' in siteUrlPatch('https://synced.example', '', 'https://synced.example')).toBe(true);
  });

  it('keeps a URL a sync stored while the sheet was open when the prefilled guess was left as is', () => {
    const guess = 'https://acme.wpenginepowered.com';
    expect(siteUrlPatch('https://acme.example', guess, guess)).toEqual({});
    // Nothing stored meanwhile: the guess is saved (T55); typed over: the typed value goes.
    expect(siteUrlPatch(undefined, guess, guess)).toEqual({ url: guess });
    expect(siteUrlPatch('https://acme.example', 'https://www.acme.example', guess)).toEqual({ url: 'https://www.acme.example' });
  });
});
