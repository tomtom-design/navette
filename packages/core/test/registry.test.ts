import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicWriteFile, defaultDataDir, REGISTRY_SCHEMA_VERSION, RegistryError, resolveSshEndpoint, SiteRegistry, testSshConnection } from '../src/index.js';
import type { SiteInput, SitePatch, SshHost } from '../src/index.js';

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

    // T167: the slug is immutable (it names the backups folder and the DDEV project): not in SitePatch,
    // refused from untyped callers; the same slug is accepted (no change)
    // @ts-expect-error slug is not part of SitePatch
    await expect(reg.updateSite('alpha', { slug: 'alpha-old' })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    await expect(reg.updateSite(a.id, { name: 'X', slug: undefined } as unknown as SitePatch)).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    expect(await reg.getSite('alpha')).toEqual(updated);
    expect(await reg.getSite('alpha-old')).toBeUndefined();
    const same = await reg.updateSite('alpha', { name: 'Alpha', slug: 'alpha' } as unknown as SitePatch);
    expect(same).toMatchObject({ id: a.id, slug: 'alpha', name: 'Alpha' });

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

  it('setEnvironmentUrlIfUnset stores the URL with urlSource "sync" only when the environment has none, and never overwrites', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await reg.addSite(siteInput('kappa'));
    expect(await reg.setEnvironmentUrlIfUnset('kappa', 'production', 'https://kappa.com')).toBe(true);
    const raw = JSON.parse(await readFile(reg.filePath, 'utf8')) as { sites: Array<{ environments: Array<Record<string, unknown>> }> };
    expect(raw.sites[0]!.environments[0]).toMatchObject({ url: 'https://kappa.com', urlSource: 'sync' });

    // already set: false, and the file is not rewritten
    const before = await readFile(reg.filePath, 'utf8');
    expect(await reg.setEnvironmentUrlIfUnset('kappa', 'production', 'https://other.kappa.com')).toBe(false);
    expect(await readFile(reg.filePath, 'utf8')).toBe(before);
    await reg.updateEnvironment('kappa', 'production', { url: 'https://www.kappa.com' });
    expect(await reg.setEnvironmentUrlIfUnset('kappa', 'production', 'https://other.kappa.com')).toBe(false);
    expect((await reg.requireSite('kappa')).environments[0]!.url).toBe('https://www.kappa.com');

    await expect(reg.setEnvironmentUrlIfUnset('kappa', 'nope', 'https://kappa.com')).rejects.toMatchObject({ code: 'REGISTRY_NOT_FOUND' });
    await reg.addEnvironment('kappa', { name: 'staging', host: { type: 'wpengine', install: 'kappastg' } });
    await expect(reg.setEnvironmentUrlIfUnset('kappa', 'staging', 'ftp://kappa.com')).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    expect((await reg.requireSite('kappa')).environments[1]!.url).toBeUndefined();
  });

  it('updateEnvironment clears urlSource when the patch contains url (unless it sets urlSource), keeps it otherwise', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await reg.addSite(siteInput('lambda'));
    await reg.setEnvironmentUrlIfUnset('lambda', 'production', 'https://lambda.com');

    const kept = await reg.updateEnvironment('lambda', 'production', { protected: false });
    expect(kept).toMatchObject({ url: 'https://lambda.com', urlSource: 'sync', protected: false });

    const both = await reg.updateEnvironment('lambda', 'production', { url: 'https://lambda.com', urlSource: 'sync' });
    expect(both.urlSource).toBe('sync');

    const typed = await reg.updateEnvironment('lambda', 'production', { url: 'https://www.lambda.com' });
    expect(typed.url).toBe('https://www.lambda.com');
    expect(typed).not.toHaveProperty('urlSource');
    const raw = JSON.parse(await readFile(reg.filePath, 'utf8')) as { sites: Array<{ environments: Array<Record<string, unknown>> }> };
    expect(raw.sites[0]!.environments[0]).not.toHaveProperty('urlSource');

    // clearing the URL clears its source too
    await reg.updateEnvironment('lambda', 'production', { url: 'https://lambda.com', urlSource: 'sync' });
    const cleared = await reg.updateEnvironment('lambda', 'production', { url: undefined });
    expect(cleared.url).toBeUndefined();
    expect(cleared).not.toHaveProperty('urlSource');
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

  it('an ssh user or host starting with "-" saved by an earlier build: the registry still loads, connecting refuses it; new or edited ones are refused (T176)', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await reg.addSite(siteInput('omega'));
    const raw = JSON.parse(await readFile(reg.filePath, 'utf8')) as { sites: Array<{ environments: Array<Record<string, unknown>> }> };
    raw.sites[0]!.environments.push(
      { id: 'env-dash-host', name: 'staging', host: { type: 'ssh', host: '-oProxyCommand=x', user: 'u', root: '/srv/www' } },
      { id: 'env-dash-gw', name: 'dev', host: { type: 'wpengine', install: 'omegadev', gateway: { host: 'h', user: '-F/x' } } },
    );
    await writeFile(reg.filePath, JSON.stringify(raw));

    // Reading never applies the edit-time rule: every site and environment is still there.
    const site = await reg.requireSite('omega');
    expect(site.environments.map((e) => e.name)).toEqual(['production', 'staging', 'dev']);
    for (const env of site.environments.slice(1)) {
      expect(() => resolveSshEndpoint(env), env.name).toThrow(expect.objectContaining({ code: 'SSH_UNSAFE_REMOTE_ARG' }) as Error);
    }
    const ssh = path.join(dir, 'ssh-never-runs');
    await expect(testSshConnection(site.environments[1]!.host as SshHost, { sshPath: ssh, home: dir })).rejects.toMatchObject({ code: 'SSH_UNSAFE_REMOTE_ARG' });

    // Other edits of the site and of that environment (no host in the patch) still work.
    await reg.updateEnvironment('omega', 'production', { url: 'https://omega.com' });
    expect((await reg.updateEnvironment('omega', 'staging', { protected: true })).protected).toBe(true);
    // A host that is created or edited with such a name is refused, and nothing is written.
    const before = await readFile(reg.filePath, 'utf8');
    for (const p of [
      reg.updateEnvironment('omega', 'staging', { host: { type: 'ssh', host: 'h', user: '-lroot', root: '/srv/www' } }),
      reg.addEnvironment('omega', { name: 'qa', host: { type: 'ssh', host: '-oProxyCommand=y', user: 'u', root: '/srv/www' } }),
      reg.addEnvironment('omega', { name: 'qa', host: { type: 'wpengine', install: 'omegaqa', gateway: { host: '-F/x' } } }),
      reg.addSite(siteInput('psi', { environments: [{ name: 'p', host: { type: 'ssh', host: 'h', user: '-F/x', root: '/srv/www' } }] })),
    ]) {
      const err = (await p.then(
        () => undefined,
        (e: unknown) => e,
      )) as { code?: string; message?: string } | undefined;
      expect(err?.code).toBe('REGISTRY_INVALID');
      expect(err?.message).toMatch(/must not start with "-"/);
    }
    expect(await readFile(reg.filePath, 'utf8')).toBe(before);
    // Fixing the host is an edit like any other.
    const fixed = await reg.updateEnvironment('omega', 'staging', { host: { type: 'ssh', host: 'vps.example.test', user: 'u', root: '/srv/www' } });
    expect(resolveSshEndpoint(fixed).host).toBe('vps.example.test');
  });

  it('an ambiguous known_hosts list (a path with spaces mixed with other files, unquoted) saved by an earlier build: loads, connecting refuses it, edits refuse it (T180)', async () => {
    const reg = new SiteRegistry({ dataDir: dir });
    await reg.addSite(siteInput('omega'));
    const kh = '~/Library/Application Support/x/kh ~/.ssh/known_hosts';
    const sshOpts = { options: { UserKnownHostsFile: kh } };
    const raw = JSON.parse(await readFile(reg.filePath, 'utf8')) as { sites: Array<{ environments: Array<Record<string, unknown>> }> };
    raw.sites[0]!.environments.push({ id: 'env-kh', name: 'staging', host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/www', ssh: sshOpts } });
    await writeFile(reg.filePath, JSON.stringify(raw));

    const site = await reg.requireSite('omega');
    expect(site.environments.map((e) => e.name)).toEqual(['production', 'staging']);
    expect(() => resolveSshEndpoint(site.environments[1]!)).toThrow(expect.objectContaining({ code: 'SSH_UNSAFE_REMOTE_ARG' }) as Error);
    await expect(testSshConnection(site.environments[1]!.host as SshHost, { sshPath: path.join(dir, 'ssh-never-runs'), home: dir })).rejects.toMatchObject({
      code: 'SSH_UNSAFE_REMOTE_ARG',
    });
    // A patch without host still works; a host written with that value is refused, nothing is written.
    expect((await reg.updateEnvironment('omega', 'staging', { protected: true })).protected).toBe(true);
    const before = await readFile(reg.filePath, 'utf8');
    for (const p of [
      reg.updateEnvironment('omega', 'staging', { host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/www', ssh: sshOpts } }),
      reg.addEnvironment('omega', { name: 'qa', host: { type: 'wpengine', install: 'omegaqa', ssh: sshOpts } }),
      reg.addSite(siteInput('psi', { environments: [{ name: 'p', host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/www', ssh: sshOpts } }] })),
    ]) {
      const err = (await p.then(
        () => undefined,
        (e: unknown) => e,
      )) as { code?: string; message?: string } | undefined;
      expect(err?.code).toBe('REGISTRY_INVALID');
      expect(err?.message).toContain('"~/Library/Application Support/x/kh" ~/.ssh/known_hosts');
    }
    expect(await readFile(reg.filePath, 'utf8')).toBe(before);
    // Quoting the member with spaces is the fix.
    const fixed = await reg.updateEnvironment('omega', 'staging', {
      host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/www', ssh: { options: { UserKnownHostsFile: '"~/Library/Application Support/x/kh" ~/.ssh/known_hosts' } } },
    });
    expect(resolveSshEndpoint(fixed).host).toBe('h');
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
