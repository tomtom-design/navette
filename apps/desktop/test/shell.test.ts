import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import type { RuntimeSiteStatus } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { ShellService } from '../src/main/service/shell.js';
import type { ShellContext } from '../src/main/service/shell.js';
import { createFixture, FakeShell, siteInput, wpeEnv } from './helpers.js';
import type { Site } from '@navette/core';

async function setup() {
  const fx = await createFixture();
  const site: Site = {
    ...siteInput(fx, 'acme'),
    environments: [wpeEnv('env_prod', 'production', 'acmeprod', { url: 'https://www.acme.example' }), wpeEnv('env_dev', 'development')],
  };
  const adapter = new FakeShell();
  const home = path.join(fx.base, 'home');
  const shell = new ShellService(adapter, home);
  const running: RuntimeSiteStatus = {
    state: 'running',
    url: site.localUrl,
    urls: [site.localUrl, 'http://acme.ddev.site:8080'],
    mailpitUrl: 'https://acme.ddev.site:8026',
    dbHostPort: 32123,
  };
  const ctx = (extra: Partial<ShellContext> = {}): ShellContext => ({ site, editorPreference: 'auto', dataDir: fx.dataDir, ...extra });
  return { fx, site, adapter, shell, running, ctx, home };
}

describe('ShellService allowlist', () => {
  it('opens only http(s) URLs on the site’s own hosts', async () => {
    const { shell, adapter, ctx, running } = await setup();
    await shell.open({ kind: 'url', siteId: 'site_acme', url: 'https://acme.ddev.site:8443/wp-admin/' }, ctx());
    await shell.open({ kind: 'url', siteId: 'site_acme', url: 'https://www.acme.example/' }, ctx());
    await shell.open({ kind: 'url', siteId: 'site_acme', url: 'https://acmeprod.wpenginepowered.com/' }, ctx());
    await shell.open({ kind: 'url', siteId: 'site_acme', url: 'https://acme.ddev.site:8026/' }, ctx({ status: running }));
    await shell.open({ kind: 'url', siteId: 'site_acme', url: 'https://acme.org/' }, ctx({ extraUrls: ['https://acme.org'] }));
    expect(adapter.calls.filter((c) => c[0] === 'openExternal')).toHaveLength(5);

    for (const url of [
      'https://evil.example/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pw@acme.ddev.site:8443/',
      'https://acme.ddev.site.evil.example/',
      'not a url',
    ]) {
      await expect(shell.open({ kind: 'url', siteId: 'site_acme', url }, ctx())).rejects.toMatchObject({ code: 'SHELL_URL_DENIED' });
    }
    expect(adapter.calls).toHaveLength(5);
  });

  it('opens folders only inside the site root', async () => {
    const { shell, adapter, ctx, site, fx } = await setup();
    await shell.open({ kind: 'folder', siteId: 'site_acme' }, ctx());
    await shell.open({ kind: 'reveal', siteId: 'site_acme' }, ctx());
    expect(adapter.calls).toEqual([
      ['openFolder', site.root],
      ['reveal', site.docroot],
    ]);
    await expect(shell.open({ kind: 'folder', siteId: 'site_acme', path: fx.dataDir }, ctx())).rejects.toMatchObject({ code: 'SHELL_PATH_DENIED' });
    await expect(shell.open({ kind: 'folder', siteId: 'site_acme', path: `${site.root}/../beta` }, ctx())).rejects.toMatchObject({
      code: 'SHELL_PATH_DENIED',
    });
    await expect(shell.open({ kind: 'reveal', siteId: 'site_acme', path: '/etc' }, ctx())).rejects.toMatchObject({ code: 'SHELL_PATH_DENIED' });
  });

  it('refuses symlinks that escape the site root', async () => {
    const { shell, ctx, site, fx } = await setup();
    const outside = path.join(fx.base, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(site.root, 'escape'));
    await expect(shell.open({ kind: 'folder', siteId: 'site_acme', path: path.join(site.root, 'escape') }, ctx())).rejects.toMatchObject({
      code: 'SHELL_PATH_DENIED',
    });
  });

  it('needs a site for site targets', async () => {
    const { shell, ctx } = await setup();
    await expect(shell.open({ kind: 'folder', siteId: 'site_acme' }, ctx({ site: undefined }))).rejects.toMatchObject({ code: 'SHELL_NO_SITE' });
  });

  it('opens editors and DB clients only when installed', async () => {
    const { shell, adapter, ctx, site, running } = await setup();
    await expect(shell.open({ kind: 'editor', siteId: 'site_acme' }, ctx())).rejects.toMatchObject({ code: 'SHELL_NO_EDITOR' });
    adapter.existing.add('/Applications/Cursor.app');
    expect(shell.editors()).toEqual([
      { id: 'vscode', name: 'Visual Studio Code', installed: false },
      { id: 'cursor', name: 'Cursor', installed: true },
    ]);
    await shell.open({ kind: 'editor', siteId: 'site_acme' }, ctx());
    expect(adapter.calls.at(-1)).toEqual(['openWithApp', '/Applications/Cursor.app', site.root]);
    await expect(shell.open({ kind: 'editor', siteId: 'site_acme', editor: 'vscode' }, ctx())).rejects.toMatchObject({ code: 'SHELL_NO_EDITOR' });

    await expect(shell.open({ kind: 'dbClient', siteId: 'site_acme' }, ctx())).rejects.toMatchObject({ code: 'SHELL_SITE_STOPPED' });
    await expect(shell.open({ kind: 'dbClient', siteId: 'site_acme' }, ctx({ status: running }))).rejects.toMatchObject({ code: 'SHELL_NO_DB_CLIENT' });
    adapter.existing.add('/Applications/TablePlus.app');
    await shell.open({ kind: 'dbClient', siteId: 'site_acme' }, ctx({ status: running }));
    expect(adapter.calls.at(-1)).toEqual(['openWithApp', '/Applications/TablePlus.app', 'mysql://root:root@127.0.0.1:32123/local']);
  });
});
