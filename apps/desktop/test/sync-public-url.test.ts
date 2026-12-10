/*
 * The site the DB bridge found (T107, CONTRACTS.md#sync-public-url-alias): which box a preview shows per
 * relation (www alias: "Use <url>"; another site: both URLs and Edit Environment, a blocker only with a database
 * step), the environment update "Use" sends (Public URL from the alias, Site URL from the remote home: never the
 * public URL's path, T117), and the demo backend's plans for both relations (NAVETTE_DEMO_SYNC_HOME), with core's
 * wording.
 */
import { bridgeSiteCheck, sftpEndpointLabel } from '@navette/core';
import type { Environment, FtpHost, SftpHost, SyncPlan, SyncRequest } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { DEMO_SYNC_HOME_ENV, demoServerHome } from '../src/main/service/demo/sync.js';
import { aliasPublicUrl, answeringSiteUrl, planBlockers, planWarnings, publicUrlView, useAnsweringUrlPatch } from '../src/shared/sync-view.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const BARE = 'https://harbor.example';
const WWW = 'https://www.harbor.example';
const STAGING = 'https://staging.harbor.example';

function sftpHost(extra: Partial<SftpHost> = {}): SftpHost {
  return { type: 'sftp', host: 'files.harbor.example', user: 'harbor', root: '/var/www/harbor', secretRef: 'op://Private/Harbor SFTP/password', publicUrl: BARE, ...extra };
}
function sftpEnv(extra: Partial<Environment> = {}, host: Partial<SftpHost> = {}): Environment {
  return { id: 'env_sftp', name: 'production', url: BARE, host: sftpHost(host), ...extra };
}
const ftpHost: FtpHost = { type: 'ftp', host: 'ftp.harbor.example', user: 'harbor', root: '/www', secretRef: 'op://Private/Harbor FTP/password', publicUrl: BARE };
const sites = (envs: Environment[] = [sftpEnv()]) => (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', envs)];
const req = (db = true): SyncRequest => ({ siteId: 'site_acme', envId: 'env_sftp', direction: 'pull', files: { paths: ['wp-content'] }, ...(db ? { db: { mode: 'full' } } : {}) });

/**
 * Core's message of a site check (the INFO line of a www alias, the blocker or warning of another site); `files`:
 * another site's files-only text (engine v2: a push's or a pull's).
 */
function checkMessage(publicUrl: string, home: string, files?: 'push' | 'pull'): string {
  const check = bridgeSiteCheck(sftpEndpointLabel(sftpHost()), publicUrl, home);
  if (check.relation === 'same') throw new Error('expected a message');
  if (!files) return check.message;
  if (check.relation !== 'mismatch') throw new Error('expected another site');
  return files === 'push' ? check.filesPushMessage : check.filesPullMessage;
}

/** A demo preview of the SFTP environment with the server's WordPress home as `mode` says (DEMO_SYNC_HOME_ENV). */
async function demoPlan(mode: 'www' | 'other-site' | undefined, db = true, envs?: Environment[]) {
  const t = await createTestService({ sites: sites(envs), running: ['site_acme'], syncEnv: mode ? { [DEMO_SYNC_HOME_ENV]: mode } : {} });
  return { t, plan: await t.service.sync.plan(req(db)) };
}

describe('the address "Use" saves', () => {
  it('the public URL on the host the site answers at: scheme and port of the detected origin, path kept, either way', () => {
    expect(aliasPublicUrl(BARE, WWW)).toBe(WWW);
    expect(aliasPublicUrl(`${WWW}/`, BARE)).toBe(BARE);
    expect(aliasPublicUrl('https://harbor.example/blog/', WWW)).toBe('https://www.harbor.example/blog');
    expect(aliasPublicUrl('http://harbor.example', WWW)).toBe(WWW); // core's origin is https when either URL is
    expect(aliasPublicUrl('https://Harbor.example:8443', 'https://www.harbor.example:8443')).toBe('https://www.harbor.example:8443');
    // Not the same site with and without www (any more): no address to use.
    expect(aliasPublicUrl(BARE, STAGING)).toBeUndefined();
    expect(aliasPublicUrl(WWW, WWW)).toBeUndefined();
    expect(aliasPublicUrl('https://harbor.example:8443', WWW)).toBeUndefined();
    expect(aliasPublicUrl('https://www.www.harbor.example', BARE)).toBeUndefined();
    expect(aliasPublicUrl('not a url', WWW)).toBeUndefined();
  });

  it('the update: the host’s public URL and the Site URL (explicit: no urlSource), every other host field kept; SFTP and FTP only', () => {
    expect(useAnsweringUrlPatch(sftpEnv({ urlSource: 'sync' }), WWW, WWW)).toEqual({ host: sftpHost({ publicUrl: WWW }), url: WWW });
    expect(useAnsweringUrlPatch(sftpEnv({}, { allowInsecureHttp: true, port: 2222 }), WWW, WWW)).toEqual({ host: sftpHost({ publicUrl: WWW, allowInsecureHttp: true, port: 2222 }), url: WWW });
    expect(useAnsweringUrlPatch({ id: 'env_ftp', name: 'staging', host: ftpHost }, WWW, WWW)).toEqual({ host: { ...ftpHost, publicUrl: WWW }, url: WWW });
    expect(useAnsweringUrlPatch(wpeEnv('env_prod', 'production', 'harbor'), WWW, WWW)).toBeUndefined();
    // Each from its own source: the Public URL keeps its path (the WordPress root), the Site URL is the remote home.
    expect(useAnsweringUrlPatch(sftpEnv(), `${WWW}/wp`, WWW)).toEqual({ host: sftpHost({ publicUrl: `${WWW}/wp` }), url: WWW });
    // No Site URL to set: the Public URL only, the Site URL (and its source) left as they are.
    expect(useAnsweringUrlPatch(sftpEnv({ urlSource: 'sync' }), WWW)).toEqual({ host: sftpHost({ publicUrl: WWW }) });
  });

  it('the Site URL: the remote home as the server reports it (its own path, never the public URL’s); none when it is not on the alias’s host', () => {
    expect(answeringSiteUrl(WWW, WWW)).toBe(WWW);
    expect(answeringSiteUrl(`${WWW}/`, WWW)).toBe(WWW);
    // WordPress in its own directory: the public URL (the WordPress root) has a path, the home has none.
    expect(answeringSiteUrl(WWW, `${WWW}/wp`)).toBe(WWW);
    // The whole site in a subfolder: the home's own path.
    expect(answeringSiteUrl(`${WWW}/blog/`, `${WWW}/blog`)).toBe(`${WWW}/blog`);
    // Core compares the Site URL with the home as WordPress reports it ("Configured URL … differs …"): its scheme too.
    expect(answeringSiteUrl('http://www.harbor.example', WWW)).toBe('http://www.harbor.example');
    expect(answeringSiteUrl('https://WWW.Harbor.example', WWW)).toBe('https://WWW.Harbor.example');
    // Not the host the site answers at, or not a web address: no Site URL from it.
    expect(answeringSiteUrl(STAGING, WWW)).toBeUndefined();
    expect(answeringSiteUrl(BARE, WWW)).toBeUndefined();
    expect(answeringSiteUrl('ftp://www.harbor.example', WWW)).toBeUndefined();
    expect(answeringSiteUrl('', WWW)).toBeUndefined();
    expect(answeringSiteUrl(WWW, 'not a url')).toBeUndefined();
  });
});

describe('what the preview shows per relation', () => {
  it('www alias: a neutral row with "Use <url>", no blocker; gone once the environment uses that address', async () => {
    const { plan } = await demoPlan('www');
    const env = sftpEnv();
    const view = publicUrlView(plan, env);
    expect(view).toEqual({
      relation: 'www-alias',
      url: WWW,
      publicUrl: BARE,
      title: `This site answers at ${WWW}`,
      detail: `Same site as its Public URL ${BARE} (without www). Using it updates the environment’s Public URL and Site URL and builds the preview again.`,
      action: `Use ${WWW}`,
      patch: { host: sftpHost({ publicUrl: WWW }), url: WWW },
    });
    expect(planBlockers(plan, view)).toEqual([]);
    // Core's "Configured URL … differs from the remote home URL …" is the row's to say (Use sets the Site URL too).
    expect(plan.warnings.some((w) => w.startsWith(`Configured URL ${BARE} differs from the remote home URL ${WWW}`))).toBe(true);
    expect(planWarnings(plan, view).map((w) => w.message)).toEqual([]);
    expect(planWarnings(plan).map((w) => w.message)).toEqual([`Configured URL ${BARE} differs from the remote home URL ${WWW}; using ${WWW}`]);
    // The other way round: the public URL has www, the site answers without.
    const reverse: SyncPlan = { ...plan, detectedPublicUrl: { url: BARE, relation: 'www-alias' } };
    expect(publicUrlView(reverse, sftpEnv({}, { publicUrl: WWW }))).toMatchObject({ url: BARE, detail: expect.stringContaining(`${WWW} (with www)`) as string });
    // Saved meanwhile (the environment now answers at the alias), another environment, a host without a bridge, no detection.
    expect(publicUrlView(plan, sftpEnv({ url: WWW }, { publicUrl: WWW }))).toBeUndefined();
    expect(publicUrlView(plan, sftpEnv({ id: 'env_other' }))).toBeUndefined();
    expect(publicUrlView(plan, { ...wpeEnv('env_sftp', 'production', 'harbor') })).toBeUndefined();
    expect(publicUrlView(plan, undefined)).toBeUndefined();
    const { detectedPublicUrl: _d, ...plain } = plan;
    expect(publicUrlView(plain, env)).toBeUndefined();
  });

  it('a public URL with a path (WordPress in its own directory): Public URL on the alias, path kept; Site URL the remote home', async () => {
    const { plan } = await demoPlan('www');
    // The server's WordPress root answers at https://harbor.example/wp, its home is https://www.harbor.example (core's plan).
    const ownDir: SyncPlan = { ...plan, remote: { ...plan.remote, url: WWW, siteUrl: `${WWW}/wp` }, detectedPublicUrl: { url: WWW, relation: 'www-alias' } };
    const env = sftpEnv({ url: BARE }, { publicUrl: `${BARE}/wp` });
    expect(publicUrlView(ownDir, env)).toEqual({
      relation: 'www-alias',
      url: `${WWW}/wp`,
      publicUrl: `${BARE}/wp`,
      title: `This site answers at ${WWW}/wp`,
      detail: `Same site as its Public URL ${BARE}/wp (without www). Using it updates the environment’s Public URL and Site URL and builds the preview again.`,
      action: `Use ${WWW}/wp`,
      patch: { host: sftpHost({ publicUrl: `${WWW}/wp` }), url: WWW },
    });
    // A home core reports on another host (no telling which Site URL is right): the Public URL only, and the row says so.
    const elsewhere: SyncPlan = { ...ownDir, remote: { ...ownDir.remote, url: STAGING } };
    const view = publicUrlView(elsewhere, env);
    expect(view).toMatchObject({
      relation: 'www-alias',
      url: `${WWW}/wp`,
      detail: `Same site as its Public URL ${BARE}/wp (without www). Using it updates the environment’s Public URL and builds the preview again.`,
    });
    expect(view?.relation === 'www-alias' ? view.patch : undefined).toEqual({ host: sftpHost({ publicUrl: `${WWW}/wp` }) });
  });

  it('another site with a database step: the blocker shows both URLs and Edit Environment (never a one-click fix)', async () => {
    const { plan } = await demoPlan('other-site');
    const view = publicUrlView(plan, sftpEnv());
    expect(view).toEqual({
      relation: 'mismatch',
      blocks: true,
      publicUrl: BARE,
      detectedUrl: STAGING,
      title: 'Cannot run: the WordPress in this folder answers at another address',
      detail: 'Navette won’t touch a database that may be another site’s. Check the server folder, then edit the environment so both point at the same site.',
      action: 'Edit Environment',
    });
    expect(view).not.toHaveProperty('patch');
    // The box says it: not listed again (Pull stays disabled on plan.blockers).
    expect(plan.blockers).toHaveLength(1);
    expect(planBlockers(plan, view)).toEqual([]);
    expect(planBlockers(plan)).toEqual([expect.stringMatching(/^The WordPress in this root belongs to staging\.harbor\.example, not to harbor\.example \(the public URL\)\./)]);
    expect(planWarnings(plan, view).map((w) => w.message)).toEqual([]);
    // Other blockers stay listed.
    const prefix: SyncPlan = { ...plan, blockers: [...plan.blockers, 'Table prefix mismatch: remote "wp_" vs local "xy_"'] };
    expect(planBlockers(prefix, view)).toEqual(['Table prefix mismatch: remote "wp_" vs local "xy_"']);
  });

  it('another site, files only: a warning (yellow), same URLs and Edit Environment; without the box, in plain words', async () => {
    const { plan } = await demoPlan('other-site', false);
    expect(plan.blockers).toEqual([]);
    const view = publicUrlView(plan, sftpEnv());
    expect(view).toMatchObject({
      relation: 'mismatch',
      blocks: false,
      title: 'The WordPress in this folder answers at another address',
      detail: 'These files may be another site’s. Check the server folder, then edit the environment so both point at the same site.',
      action: 'Edit Environment',
    });
    expect(planWarnings(plan, view)).toEqual([]);
    expect(planWarnings(plan).map((w) => w.level)).toEqual(['warn', 'info']);
    expect(planWarnings(plan)[0]!.message).toBe(
      'The WordPress in this root belongs to staging.harbor.example, not to harbor.example (the public URL). These files may be another site’s: fix the WordPress root or the public URL in the environment’s settings so both point at the same site.',
    );
  });

  it('engine v2: another site, files-only push: blocked on a protected environment (files-worded), a warning elsewhere', async () => {
    const pushReq = (envId: string): SyncRequest => ({ siteId: 'site_acme', envId, direction: 'push', files: { paths: ['wp-content'] } });
    const staging = sftpEnv({ id: 'env_stg', name: 'staging' });
    const t = await createTestService({ sites: sites([sftpEnv(), staging]), running: ['site_acme'], syncEnv: { [DEMO_SYNC_HOME_ENV]: 'other-site' } });
    const prod = await t.service.sync.plan(pushReq('env_sftp'));
    expect(prod.blockers).toEqual([checkMessage(BARE, STAGING, 'push')]);
    const view = publicUrlView(prod, sftpEnv());
    expect(view).toMatchObject({
      relation: 'mismatch',
      blocks: true,
      title: 'Cannot run: the WordPress in this folder answers at another address',
      detail: 'Navette won’t write files to a protected environment whose folder may be another site’s. Check the server folder, then edit the environment so both point at the same site.',
    });
    expect(planBlockers(prod, view)).toEqual([]);
    expect(planBlockers(prod)).toEqual([
      'The WordPress in this root belongs to staging.harbor.example, not to harbor.example (the public URL). The files would be written (and deleted, if the plan deletes) in another site’s folder: fix the WordPress root or the public URL in the environment’s settings so both point at the same site.',
    ]);
    await expect(t.service.sync.execute(prod.id, { confirmation: 'x' })).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    const stg = await t.service.sync.plan(pushReq('env_stg'));
    expect(stg.blockers).toEqual([]);
    expect(stg.warnings).toContain(checkMessage(BARE, STAGING, 'push'));
    expect(publicUrlView(stg, staging)).toMatchObject({ relation: 'mismatch', blocks: false, detail: expect.stringMatching(/^These files may be another site’s\./) });
  });
});

describe('demo previews (NAVETTE_DEMO_SYNC_HOME)', () => {
  it('the server’s home per mode, from the public URL', () => {
    expect(demoServerHome(sftpEnv(), 'www')).toBe(WWW);
    expect(demoServerHome(sftpEnv({}, { publicUrl: WWW }), 'www')).toBe(WWW);
    expect(demoServerHome(sftpEnv({}, { publicUrl: 'https://harbor.example/blog/' }), 'www')).toBe('https://www.harbor.example/blog');
    expect(demoServerHome(sftpEnv(), 'other-site')).toBe(STAGING);
    expect(demoServerHome(sftpEnv({}, { publicUrl: STAGING }), 'other-site')).toBe(BARE);
    expect(demoServerHome(sftpEnv(), undefined)).toBeUndefined();
    expect(demoServerHome(wpeEnv('env_prod', 'production', 'harbor'), 'www')).toBeUndefined();
  });

  it('www alias: Use saves the Public URL and Site URL through sites.update, and the next preview finds the same site', async () => {
    const { t, plan } = await demoPlan('www', true, [sftpEnv({ urlSource: 'sync' })]);
    expect(plan.detectedPublicUrl).toEqual({ url: WWW, relation: 'www-alias' });
    expect(plan.blockers).toEqual([]);
    // Core's INFO line in the preview's job log, same wording.
    const planJob = t.service.hub.list().find((j) => j.kind === 'sync.plan');
    const logged = t.service.hub.events(planJob!.id).flatMap((e) => (e.type === 'log' ? [e.message] : []));
    expect(logged).toContain(checkMessage(BARE, WWW));
    const env = (await t.service.sites.get('site_acme')).environments[0]!;
    const view = publicUrlView(plan, env);
    if (view?.relation !== 'www-alias') throw new Error('expected the www-alias row');
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: env.id, patch: view.patch }] });
    const saved = (await t.service.sites.get('site_acme')).environments[0]!;
    expect(saved).toMatchObject({ url: WWW, host: { type: 'sftp', publicUrl: WWW, host: 'files.harbor.example', secretRef: 'op://Private/Harbor SFTP/password' } });
    expect(saved.urlSource).toBeUndefined(); // the user's explicit choice now
    const again = await t.service.sync.plan(req());
    expect(again.detectedPublicUrl).toBeUndefined();
    expect(again.blockers).toEqual([]);
    expect(again.warnings.filter((w) => w.startsWith('Configured URL'))).toEqual([]);
    expect(publicUrlView(again, saved)).toBeUndefined();
  });

  it('www alias, the whole site in a subfolder: Use saves the home as the Site URL, and the next preview has no "Configured URL" warning', async () => {
    const blog = sftpEnv({ url: `${BARE}/blog` }, { publicUrl: `${BARE}/blog` });
    const { t, plan } = await demoPlan('www', true, [blog]);
    expect(plan.remote.url).toBe(`${WWW}/blog`);
    const view = publicUrlView(plan, blog);
    if (view?.relation !== 'www-alias') throw new Error('expected the www-alias row');
    expect(view.patch).toEqual({ host: sftpHost({ publicUrl: `${WWW}/blog` }), url: `${WWW}/blog` });
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: blog.id, patch: view.patch }] });
    const saved = (await t.service.sites.get('site_acme')).environments[0]!;
    expect(saved).toMatchObject({ url: `${WWW}/blog`, host: { publicUrl: `${WWW}/blog` } });
    const again = await t.service.sync.plan(req());
    expect(again.detectedPublicUrl).toBeUndefined();
    expect(again.warnings.filter((w) => w.startsWith('Configured URL'))).toEqual([]);
  });

  it('another site: the database plan is blocked and cannot run, the files-only plan warns; unset: as before', async () => {
    const { t, plan } = await demoPlan('other-site');
    expect(plan.detectedPublicUrl).toEqual({ url: STAGING, relation: 'mismatch' });
    expect(plan.blockers).toEqual([checkMessage(BARE, STAGING)]);
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    const files = await t.service.sync.plan(req(false));
    expect(files.blockers).toEqual([]);
    expect(files.warnings).toContain(checkMessage(BARE, STAGING, 'pull'));
    const { plan: unset } = await demoPlan(undefined);
    expect(unset.detectedPublicUrl).toBeUndefined();
    expect(unset.blockers).toEqual([]);
    expect(unset.warnings.filter((w) => w.startsWith('Configured URL'))).toEqual([]);
  });
});
