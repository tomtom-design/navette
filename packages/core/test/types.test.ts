import { describe, expect, it } from 'vitest';
import { EnvironmentSchema, isEnvironmentProtected, SiteSchema, SyncRequestSchema, WPE_INSTALL_RE } from '../src/index.js';

const site = {
  id: 'site_1',
  slug: 'acme',
  name: 'Acme',
  root: '/Users/me/LocalSites/acme',
  docroot: '/Users/me/LocalSites/acme/app/public',
  localUrl: 'https://acme.ddev.site:8443',
  runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  environments: [],
};

describe('schemas', () => {
  it('validates WP Engine install names', () => {
    for (const ok of ['abc', 'acmestg', 'a1234567890123']) expect(WPE_INSTALL_RE.test(ok)).toBe(true);
    for (const bad of ['ab', '1abc', 'Acme', 'acme-stg', 'a12345678901234']) expect(WPE_INSTALL_RE.test(bad)).toBe(false);
  });

  it('accepts each host variant and requires SFTP public URL + secret ref', () => {
    expect(EnvironmentSchema.safeParse({ id: 'e1', name: 'production', host: { type: 'wpengine', install: 'acme' } }).success).toBe(true);
    expect(
      EnvironmentSchema.safeParse({ id: 'e2', name: 'live', host: { type: 'ssh', host: 'h', user: 'u', root: '/var/www', port: 2222 } })
        .success,
    ).toBe(true);
    expect(
      EnvironmentSchema.safeParse({ id: 'e3', name: 'live', host: { type: 'sftp', host: 'h', user: 'u', root: '/www', secretRef: 'k' } })
        .success,
    ).toBe(false);
    expect(
      EnvironmentSchema.safeParse({
        id: 'e3',
        name: 'live',
        host: { type: 'sftp', host: 'h', user: 'u', root: '/www', secretRef: 'k', publicUrl: 'https://a.test' },
      }).success,
    ).toBe(true);
    expect(EnvironmentSchema.safeParse({ id: 'e4', name: 'x', host: { type: 'ssh', host: 'h', user: 'u', root: 'relative' } }).success).toBe(false);
  });

  it('rejects bad slugs, non major.minor versions and duplicate environment names', () => {
    expect(SiteSchema.safeParse(site).success).toBe(true);
    expect(SiteSchema.safeParse({ ...site, slug: 'Acme_Site' }).success).toBe(false);
    expect(SiteSchema.safeParse({ ...site, runtime: { ...site.runtime, php: '8.3.1' } }).success).toBe(false);
    const env = (id: string) => ({ id, name: 'production', host: { type: 'wpengine' } });
    expect(SiteSchema.safeParse({ ...site, environments: [env('a'), env('b')] }).success).toBe(false);
  });

  it('protects production by default', () => {
    expect(isEnvironmentProtected({ id: 'a', name: 'production', host: { type: 'wpengine' } })).toBe(true);
    expect(isEnvironmentProtected({ id: 'a', name: 'staging', host: { type: 'wpengine' } })).toBe(false);
    expect(isEnvironmentProtected({ id: 'a', name: 'production', host: { type: 'wpengine' }, protected: false })).toBe(false);
  });

  it('validates sync requests', () => {
    const base = { siteId: 's', envId: 'e', direction: 'pull' };
    expect(SyncRequestSchema.safeParse(base).success).toBe(false);
    expect(SyncRequestSchema.safeParse({ ...base, db: { mode: 'full' } }).success).toBe(true);
    expect(SyncRequestSchema.safeParse({ ...base, files: { paths: ['wp-content/uploads'] } }).success).toBe(true);
    expect(SyncRequestSchema.safeParse({ ...base, files: { paths: ['../etc'] } }).success).toBe(false);
    expect(SyncRequestSchema.safeParse({ ...base, files: { paths: ['/abs'] } }).success).toBe(false);
    expect(SyncRequestSchema.safeParse({ ...base, db: { mode: 'tables', include: ['wp_posts'] } }).success).toBe(true);
  });
});
