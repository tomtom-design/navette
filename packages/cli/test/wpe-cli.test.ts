import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { syncCliDeps } from '../src/commands/sync.js';
import { wpeCliDeps, wpeSettingsFromEnv } from '../src/commands/wpe.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal, FakeTransport } from '../../core/test/helpers/fake-sync.js';
import { FakeWpeApi } from '../../core/test/helpers/fake-wpe.js';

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
