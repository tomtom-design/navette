import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicWriteFile, defaultDataDir, REGISTRY_SCHEMA_VERSION, RegistryError, SiteRegistry } from '../src/index.js';
import type { SiteInput } from '../src/index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-registry-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const siteInput = (slug: string, extra: Partial<SiteInput> = {}): SiteInput => ({
  slug,
  name: slug.toUpperCase(),
  root: `/sites/${slug}`,
  docroot: `/sites/${slug}/app/public`,
  localUrl: `https://${slug}.ddev.site:8443`,
  runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  environments: [{ name: 'production', host: { type: 'wpengine', install: `${slug.replace(/-/g, '')}prd` } }],
  ...extra,
});

describe('defaultDataDir', () => {
  it('uses NAVETTE_DATA_DIR when set, else Application Support', () => {
    expect(defaultDataDir({ NAVETTE_DATA_DIR: '/tmp/x' }, '/Users/me')).toBe('/tmp/x');
    expect(defaultDataDir({ NAVETTE_DATA_DIR: '~/nav' }, '/Users/me')).toBe('/Users/me/nav');
    expect(defaultDataDir({}, '/Users/me')).toBe('/Users/me/Library/Application Support/Navette');
  });

  it('is picked up by SiteRegistry when no dataDir is given', () => {
    const prev = process.env.NAVETTE_DATA_DIR;
    process.env.NAVETTE_DATA_DIR = dir;
    try {
      expect(new SiteRegistry().filePath).toBe(path.join(dir, 'sites.json'));
    } finally {
      if (prev === undefined) delete process.env.NAVETTE_DATA_DIR;
      else process.env.NAVETTE_DATA_DIR = prev;
    }
  });
});

describe('SiteRegistry', () => {
  it('starts empty without creating any file', async () => {
    const reg = new SiteRegistry({ dataDir: path.join(dir, 'data') });
    expect(await reg.listSites()).toEqual([]);
    await expect(stat(path.join(dir, 'data'))).rejects.toThrow();
  });

  it('adds, reads, updates and removes sites with a versioned file', async () => {
    const reg = new SiteRegistry({ dataDir: dir, now: () => new Date('2026-12-01T00:00:00Z') });
    const a = await reg.addSite(siteInput('alpha'));
    expect(a.id).toMatch(/^site_[a-z0-9]{12}$/);
    expect(a.environments[0]!.id).toMatch(/^env_/);
    expect(a.createdAt).toBe('2026-12-01T00:00:00.000Z');

    const raw = JSON.parse(await readFile(reg.filePath, 'utf8'));
    expect(raw.schemaVersion).toBe(REGISTRY_SCHEMA_VERSION);
    expect(raw.sites).toHaveLength(1);
    expect((await stat(reg.filePath)).mode & 0o777).toBe(0o600);

    expect((await reg.getSite('alpha'))?.id).toBe(a.id);
    expect((await reg.getSite(a.id))?.slug).toBe('alpha');

    const updated = await reg.updateSite('alpha', { name: 'Alpha Renamed' });
    expect(updated.name).toBe('Alpha Renamed');
    expect(updated.id).toBe(a.id);

    await reg.removeSite(a.id);
    expect(await reg.listSites()).toEqual([]);
    await expect(reg.removeSite('alpha')).rejects.toMatchObject({ code: 'REGISTRY_NOT_FOUND' });
  });

  it('manages environments', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await reg.addSite(siteInput('beta'));
    const stg = await reg.addEnvironment('beta', { name: 'staging', host: { type: 'wpengine' } });
    expect(stg.host).toEqual({ type: 'wpengine' });
    const filled = await reg.updateEnvironment('beta', 'staging', { host: { type: 'wpengine', install: 'betastg' } });
    expect(filled.host).toEqual({ type: 'wpengine', install: 'betastg' });
    await expect(reg.addEnvironment('beta', { name: 'staging', host: { type: 'wpengine' } })).rejects.toMatchObject({
      code: 'REGISTRY_INVALID',
    });
    await reg.removeEnvironment('beta', stg.id);
    expect((await reg.requireSite('beta')).environments.map((e) => e.name)).toEqual(['production']);
  });

  it('rejects invalid data and conflicts without writing', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await reg.addSite(siteInput('gamma'));
    const before = await readFile(reg.filePath, 'utf8');
    await expect(reg.addSite(siteInput('gamma'))).rejects.toMatchObject({ code: 'REGISTRY_CONFLICT' });
    await expect(reg.addSite(siteInput('Bad Slug'))).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    await expect(
      reg.addSite(siteInput('delta', { environments: [{ name: 'p', host: { type: 'wpengine', install: 'UPPER' } }] })),
    ).rejects.toThrow(RegistryError);
    // all-or-nothing batch
    await expect(reg.addSites([siteInput('eps'), siteInput('gamma')])).rejects.toMatchObject({ code: 'REGISTRY_CONFLICT' });
    expect(await readFile(reg.filePath, 'utf8')).toBe(before);
  });

  it('serializes concurrent mutations from one instance', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await Promise.all(Array.from({ length: 15 }, (_, i) => reg.addSite(siteInput(`s${i}`))));
    expect((await reg.listSites()).map((s) => s.slug).sort()).toHaveLength(15);
    const leftovers = (await readdir(dir)).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('refuses corrupt files and newer schema versions', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await writeFile(reg.filePath, '{oops');
    await expect(reg.listSites()).rejects.toMatchObject({ code: 'REGISTRY_CORRUPT' });
    await writeFile(reg.filePath, JSON.stringify({ sites: [] }));
    await expect(reg.listSites()).rejects.toMatchObject({ code: 'REGISTRY_CORRUPT' });
    await writeFile(reg.filePath, JSON.stringify({ schemaVersion: REGISTRY_SCHEMA_VERSION + 1, sites: [] }));
    await expect(reg.listSites()).rejects.toMatchObject({ code: 'REGISTRY_UNSUPPORTED_VERSION' });
    await expect(reg.addSite(siteInput('zeta'))).rejects.toMatchObject({ code: 'REGISTRY_UNSUPPORTED_VERSION' });
    // the newer file is left untouched
    expect(JSON.parse(await readFile(reg.filePath, 'utf8')).schemaVersion).toBe(REGISTRY_SCHEMA_VERSION + 1);
  });
});

describe('atomicWriteFile', () => {
  it('replaces the file and leaves no temp files', async () => {
    const f = path.join(dir, 'nested', 'file.json');
    await atomicWriteFile(f, 'one');
    await atomicWriteFile(f, 'two');
    expect(await readFile(f, 'utf8')).toBe('two');
    expect(await readdir(path.dirname(f))).toEqual(['file.json']);
  });
});
