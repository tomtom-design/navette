import { createHash } from 'node:crypto';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyLocalImportPlan,
  environmentNeedsInstall,
  mapLocalRuntime,
  planLocalImport,
  scanLocalLogs,
  scanWpeDump,
  SiteRegistry,
  SiteSchema,
  slugify,
} from '../src/index.js';
import type { LocalImportPlan, LocalImportPlanItem } from '../src/index.js';
import { createLocalFixture, SECRET_DB_PASSWORD, SECRET_LIVELINK } from './fixtures/local-fixture.js';
import type { LocalFixture } from './fixtures/local-fixture.js';

let fx: LocalFixture;

beforeEach(async () => {
  fx = await createLocalFixture();
});
afterEach(async () => {
  await rm(fx.base, { recursive: true, force: true });
});

const plan = (extra: Parameters<typeof planLocalImport>[0] = {}) =>
  planLocalImport({ localDir: fx.localDir, logsDir: fx.logsDir, home: fx.base, ...extra });

const item = (p: LocalImportPlan, localSiteId: string): LocalImportPlanItem => {
  const found = p.items.find((i) => i.localSiteId === localSiteId);
  if (!found) throw new Error(`no plan item for ${localSiteId}`);
  return found;
};

/** Hash of every file (path + content + mtime) under a directory. */
async function treeFingerprint(dir: string): Promise<string> {
  const h = createHash('sha256');
  const walk = async (d: string): Promise<void> => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        const st = await stat(p);
        h.update(`${p}\0${st.mtimeMs}\0`);
        h.update(await readFile(p));
      }
    }
  };
  await walk(dir);
  return h.digest('hex');
}

describe('slugify', () => {
  it('produces DNS-safe slugs', () => {
    expect(slugify('Beta_Site')).toBe('beta-site');
    expect(slugify('Télé Québec -- Ventes')).toBe('tele-quebec-ventes');
    expect(slugify('___')).toBe('site');
    expect(slugify('a'.repeat(80))).toHaveLength(63);
  });
});

describe('mapLocalRuntime', () => {
  it('prefers service versions over stale top-level fields', () => {
    const r = mapLocalRuntime({
      id: 'x',
      name: 'x',
      path: '/x',
      phpVersion: '8.1.0',
      services: {
        php: { name: 'php', version: '8.4.27', role: 'php' },
        mysql: { name: 'mysql', version: '8.0.35', role: 'db' },
        nginx: { name: 'nginx', version: '1.26.1', role: 'http' },
      },
    } as never);
    expect(r.runtime).toEqual({ provider: 'ddev', php: '8.4', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' });
    expect(r.notes.join()).toMatch(/phpVersion field says 8\.1\.0/);
    expect(r.warnings).toEqual([]);
  });

  it('falls back to top-level fields, then defaults with warnings', () => {
    const r = mapLocalRuntime({ id: 'x', name: 'x', path: '/x', phpVersion: '7.4.33', database: 'mariadb-10.4.32', webServer: 'apache-2.4.43' } as never);
    expect(r.runtime).toEqual({ provider: 'ddev', php: '7.4', database: { type: 'mariadb', version: '10.4' }, webserver: 'apache-fpm' });
    const d = mapLocalRuntime({ id: 'x', name: 'x', path: '/x' } as never);
    expect(d.runtime.php).toBe('8.2');
    expect(d.warnings).toHaveLength(3);
  });
});

describe('scanLocalLogs', () => {
  it('attributes WP Engine installs to sites via local paths and ignores unrelated files', async () => {
    const res = await scanLocalLogs(fx.logsDir, [
      { localSiteId: fx.ids.acme, root: path.join(fx.sitesDir, 'acme-corp'), domain: 'acme-corp.local' },
    ]);
    expect(res.files.map((f) => path.basename(f))).toEqual(['local-lightning.log']);
    const installs = res.observations.filter((o) => o.kind === 'ssh-install').map((o) => o.install);
    expect(new Set(installs)).toEqual(new Set(['acmeprod', 'acmestg']));
    expect(res.unattributedInstalls).toEqual(['zetaprod']);
    const domains = res.observations.filter((o) => o.kind === 'remote-domain').map((o) => o.domain);
    expect(new Set(domains)).toEqual(new Set(['www.acme.example', 'acmestg.wpenginepowered.com']));
  });

  it('returns nothing when the logs dir is missing', async () => {
    const res = await scanLocalLogs(path.join(fx.base, 'nope'), []);
    expect(res.files).toEqual([]);
    expect(res.observations).toEqual([]);
  });
});

describe('scanWpeDump', () => {
  it('counts install hints and skips WP Engine service hosts', async () => {
    const res = await scanWpeDump(path.join(fx.sitesDir, 'gamma', 'app', 'public'));
    expect(res?.hints).toEqual([
      { install: 'gammadev1', count: 2, kind: 'nas-path' },
      { install: 'gammadev1', count: 1, kind: 'domain' },
    ]);
    expect(await scanWpeDump(path.join(fx.sitesDir, 'acme-corp', 'app', 'public'))).toBeUndefined();
  });
});

describe('planLocalImport', () => {
  it('maps every readable Local site and reports unreadable ones', async () => {
    const p = await plan();
    expect(p.items).toHaveLength(4);
    expect(p.summary).toMatchObject({ sites: 4, create: 4, skip: 0, conflict: 0, error: 0 });
    expect(p.warnings.some((w) => w.includes('"broken"'))).toBe(true);
    expect(p.warnings.some((w) => w.includes('connect-events-unknown.json'))).toBe(true);
    expect(p.warnings.some((w) => w.includes('zetaprod'))).toBe(true);
    for (const i of p.items) expect(SiteSchema.safeParse(i.site).success).toBe(true);
  });

  it('resolves installs from Local logs, correlated to environments by time', async () => {
    const p = await plan();
    const acme = item(p, fx.ids.acme);
    expect(acme.site).toMatchObject({
      slug: 'acme-corp',
      name: 'Acme Corp',
      root: path.join(fx.sitesDir, 'acme-corp'),
      docroot: path.join(fx.sitesDir, 'acme-corp', 'app', 'public'),
      localUrl: 'https://acme-corp.ddev.site:8443',
      runtime: { php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      importedFrom: { tool: 'local', localSiteId: fx.ids.acme, localDomain: 'acme-corp.local' },
    });
    const [prod, stg] = acme.environments;
    expect(prod).toMatchObject({
      name: 'production',
      origin: 'host-connection',
      install: 'acmeprod',
      installSource: 'local-logs',
      needsInstall: false,
      wpeSiteId: 'wpe-site-acme',
      urlHint: 'https://www.acme.example',
      lastEvent: { direction: 'push' },
    });
    expect(stg).toMatchObject({
      name: 'staging',
      origin: 'connect-events',
      install: 'acmestg',
      needsInstall: false,
      wpeSiteId: 'wpe-site-acme', // same WPE site name in history as the connected env
      urlHint: 'https://acmestg.wpenginepowered.com',
    });
    const envs = acme.site.environments;
    expect(envs.map((e) => [e.name, e.host, e.protected])).toEqual([
      ['production', { type: 'wpengine', install: 'acmeprod', wpeSiteId: 'wpe-site-acme', wpeAccountId: 'acct-1' }, true],
      ['staging', { type: 'wpengine', install: 'acmestg', wpeSiteId: 'wpe-site-acme', wpeAccountId: 'acct-1' }, false],
    ]);
    expect(acme.warnings).toEqual([]);
    expect(acme.notes.join()).toMatch(/phpVersion field says 8\.1\.0/);
  });

  it('flags needsInstall with weak candidates when the logs do not cover an environment', async () => {
    const p = await plan({ scanDumps: true });
    const gamma = item(p, fx.ids.gamma);
    expect(gamma.environments).toHaveLength(1);
    const [dev] = gamma.environments;
    expect(dev!.needsInstall).toBe(true);
    expect(dev!.install).toBeUndefined();
    expect(dev!.candidates.map((c) => [c.install, c.source])).toEqual([
      ['gammastudio', 'connect-events'],
      ['gammastudiodev', 'connect-events'],
      ['gammadev1', 'db-dump'],
    ]);
    expect(environmentNeedsInstall(gamma.site.environments[0]!)).toBe(true);
    expect(gamma.warnings.some((w) => w.includes('"flywheel"'))).toBe(true);
    expect(gamma.warnings.some((w) => w.includes('needsInstall'))).toBe(true);
    expect(p.source.dumpsScanned).toBe(1);
  });

  it('handles fallback runtimes, null hostConnections, multisite and missing folders', async () => {
    const p = await plan();
    const beta = item(p, fx.ids.beta);
    expect(beta.site.slug).toBe('beta-site');
    expect(beta.site.runtime).toEqual({ provider: 'ddev', php: '7.4', database: { type: 'mariadb', version: '10.4' }, webserver: 'apache-fpm' });
    expect(beta.environments).toEqual([]);
    expect(beta.warnings.some((w) => w.includes('Multisite'))).toBe(true);
    expect(beta.notes.some((n) => n.includes('normalized from folder name "Beta_Site"'))).toBe(true);

    const delta = item(p, fx.ids.delta);
    expect(delta.warnings.some((w) => w.startsWith('Site folder does not exist'))).toBe(true);
    expect(delta.site.runtime.database).toEqual({ type: 'mysql', version: '8.0' });
  });

  it('never carries Local secrets into the plan', async () => {
    const json = JSON.stringify(await plan());
    expect(json).not.toContain(SECRET_DB_PASSWORD);
    expect(json).not.toContain(SECRET_LIVELINK);
  });

  it('can skip log scanning', async () => {
    const p = await plan({ logsDir: false });
    expect(p.source.logFiles).toBe(0);
    expect(p.source.logsDir).toBeUndefined();
    expect(item(p, fx.ids.acme).environments.every((e) => e.needsInstall)).toBe(true);
  });

  it('marks already-imported sites as skip and slug/root collisions as conflict', async () => {
    const first = await plan();
    const acme = item(first, fx.ids.acme).site;
    const other = { ...item(first, fx.ids.beta).site, importedFrom: undefined };
    const p = await plan({ existingSites: [acme, other] });
    expect(item(p, fx.ids.acme)).toMatchObject({ action: 'skip', reason: 'already imported as "acme-corp"' });
    expect(item(p, fx.ids.beta).action).toBe('conflict');
    expect(item(p, fx.ids.gamma).action).toBe('create');
  });

  it('is read-only: Local data, logs and site folders are untouched by plan + apply', async () => {
    const before = await treeFingerprint(fx.base);
    const p = await plan({ scanDumps: true });
    const dataDir = path.join(fx.base, '..', `navette-data-${path.basename(fx.base)}`);
    try {
      await applyLocalImportPlan(p, new SiteRegistry({ dataDir }));
      expect(await treeFingerprint(fx.base)).toBe(before);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('applyLocalImportPlan', () => {
  it('creates sites in the registry, then skips them on re-import', async () => {
    const dataDir = path.join(fx.base, 'navette-data');
    const registry = new SiteRegistry({ dataDir });
    const res = await applyLocalImportPlan(await plan(), registry);
    expect(res.created.map((s) => s.slug).sort()).toEqual(['acme-corp', 'beta-site', 'delta-missing', 'gamma']);
    expect(res.skipped).toEqual([]);
    const stored = await registry.listSites();
    expect(stored).toHaveLength(4);
    expect(stored.every((s) => s.createdAt && s.updatedAt)).toBe(true);

    const again = await plan({ existingSites: stored });
    expect(again.summary.skip).toBe(4);
    const res2 = await applyLocalImportPlan(again, registry);
    expect(res2.created).toEqual([]);
    expect(res2.skipped).toHaveLength(4);
  });

  it("refuses to write the registry inside Local's data dir or a site folder", async () => {
    const p = await plan();
    for (const dataDir of [fx.localDir, path.join(fx.sitesDir, 'gamma', 'navette')]) {
      await expect(applyLocalImportPlan(p, new SiteRegistry({ dataDir }))).rejects.toMatchObject({
        code: 'IMPORT_UNSAFE_TARGET',
      });
    }
    expect(await readdir(fx.localDir)).not.toContain('sites.json.tmp');
    await expect(stat(path.join(fx.sitesDir, 'gamma', 'navette'))).rejects.toThrow();
  });

  it('re-checks the registry at apply time (imported meanwhile)', async () => {
    const registry = new SiteRegistry({ dataDir: path.join(fx.base, 'navette-data') });
    const p1 = await plan();
    const p2 = await plan();
    await applyLocalImportPlan(p1, registry);
    const res = await applyLocalImportPlan(p2, registry);
    expect(res.created).toEqual([]);
    expect(res.skipped.every((s) => s.reason.startsWith('imported meanwhile'))).toBe(true);
  });
});
