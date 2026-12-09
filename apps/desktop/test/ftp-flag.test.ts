/*
 * v0.1.4 ships without FTP (T63): NAVETTE_EXPERIMENTAL_FTP=1, read once in main, passed to the renderer
 * as AppInfo.experimentalFtp. Off (the default): every FTP IPC call refused with FTP_DISABLED before the
 * FTP backend is reached, no FTP environment added or edited, no sync, deploy or new site from one; an
 * FTP environment already saved stays listed and can still be removed. On: today's behaviour
 * (test/ftp.test.ts covers it in full).
 */
import { NavetteError } from '@navette/core';
import type { Environment } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { experimentalFtpFromEnv, NAVETTE_EXPERIMENTAL_FTP_ENV } from '../src/main/env.js';
import { dispatch } from '../src/main/ipc.js';
import type { FtpBackend } from '../src/main/service/backends.js';
import { FTP_DISABLED_CODE, FTP_DISABLED_MESSAGE, ftpLocked } from '../src/shared/ftp.js';
import type { FtpDraft, FtpHost } from '../src/shared/ftp.js';
import { FTP_SCENES, SCREENSHOT_SCENES, stagedScenes } from '../src/shared/screenshots.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const HOST = 'ftp.harbourlight.example';
const PASSWORD = 'Tide-and-lantern-42';

function ftpHost(extra: Partial<FtpHost> = {}): FtpHost {
  return { type: 'ftp', host: HOST, user: 'keeper', root: '/public_html', secretRef: 'op://Private/Harbour Light FTP/password', publicUrl: 'https://harbourlight.example', ...extra };
}

const ftpEnv = (extra: Partial<Environment> = {}): Environment => ({ id: 'env_ftp', name: 'staging', url: 'https://harbourlight.example', host: ftpHost(), ...extra });

const draft: FtpDraft = {
  host: HOST,
  user: 'keeper',
  root: '/public_html',
  publicUrl: 'https://harbourlight.example',
  security: 'ftps-explicit',
  protected: false,
  secret: { kind: 'op', ref: 'op://Private/Harbour Light FTP/password' },
};

const theme = 'wp-content/themes/harbour';
const withDeploy = (env: Environment): Environment => ({ ...env, codeDeploy: { method: 'git', repo: 'example-studio/harbour-theme', branch: 'main', paths: [theme], workflow: 'deploy.yml' } });

const sites = (envs: Environment[]) => (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', envs), siteInput(fx, 'beta')];

async function refused(p: Promise<unknown>): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, 'expected FTP_DISABLED').toBeInstanceOf(NavetteError);
  expect((err as NavetteError).code).toBe(FTP_DISABLED_CODE);
  expect((err as NavetteError).message).toBe(FTP_DISABLED_MESSAGE);
}

/** An FTP backend that records any call (flag off: none may reach it). */
function spyBackend(): { backend: FtpBackend; calls: string[] } {
  const calls: string[] = [];
  const no =
    <T>(name: string) =>
    (): Promise<T> => {
      calls.push(name);
      return Promise.reject(new Error(`${name} must not be called`));
    };
  return {
    calls,
    backend: { test: no('test'), pinCertificate: no('pinCertificate'), forgetPin: no('forgetPin'), keychainSetPassword: no('keychainSetPassword'), keychainDeletePassword: no('keychainDeletePassword') },
  };
}

describe('NAVETTE_EXPERIMENTAL_FTP', () => {
  it('is on only for 1 / true / yes / on', () => {
    const on = (v?: string) => experimentalFtpFromEnv(v === undefined ? {} : { [NAVETTE_EXPERIMENTAL_FTP_ENV]: v });
    expect(NAVETTE_EXPERIMENTAL_FTP_ENV).toBe('NAVETTE_EXPERIMENTAL_FTP');
    expect([on(), on(''), on('0'), on('false'), on('off'), on('2'), on('enabled')]).toEqual([false, false, false, false, false, false, false]);
    expect([on('1'), on(' 1 '), on('true'), on('YES'), on('on')]).toEqual([true, true, true, true, true]);
  });

  it('reaches the renderer through app.info (off unless main says so)', async () => {
    expect((await (await createTestService()).service.app.info()).experimentalFtp).toBe(false);
    expect((await (await createTestService({ experimentalFtp: true })).service.app.info()).experimentalFtp).toBe(true);
  });

  it('ftpLocked: an FTP environment while the flag is off, nothing else', () => {
    expect(ftpLocked(ftpEnv(), false)).toBe(true);
    expect(ftpLocked(ftpEnv(), true)).toBe(false);
    expect(ftpLocked(wpeEnv('env_p', 'production', 'acmeprod'), false)).toBe(false);
    expect(ftpLocked(undefined, false)).toBe(false);
  });

  it('screenshot mode stages the FTP scenes only with the flag (file numbers unchanged)', () => {
    const names = (on: boolean, only?: string[]) => stagedScenes({ experimentalFtp: on, only }).map(([, s]) => s);
    expect(FTP_SCENES.size).toBe(3);
    for (const s of FTP_SCENES) expect(SCREENSHOT_SCENES).toContain(s);
    expect(names(true)).toEqual([...SCREENSHOT_SCENES]);
    expect(names(false)).toEqual(SCREENSHOT_SCENES.filter((s) => !FTP_SCENES.has(s)));
    expect(names(false, ['env-'])).not.toContain('env-ftp');
    expect(names(true, ['env-ftp'])).toEqual(['env-ftp', 'env-ftp-plain', 'env-ftp-untrusted']);
    const index = SCREENSHOT_SCENES.indexOf('env-add-find-install');
    expect(stagedScenes({ experimentalFtp: false, only: ['env-add-find-install'] })).toEqual([[index, 'env-add-find-install']]);
  });
});

describe('flag off (as shipped)', () => {
  it('environments.testFtp / trustFtpCertificate / saveFtpPassword refuse with FTP_DISABLED, over IPC too, before the backend', async () => {
    const spy = spyBackend();
    const t = await createTestService({ sites: sites([]), ftp: () => spy.backend });
    await refused(t.service.environments.testFtp('site_acme', draft, { password: PASSWORD }));
    await refused(t.service.environments.trustFtpCertificate('site_acme', { testId: 'ftptest_x' }, { confirmed: true }));
    await refused(t.service.environments.saveFtpPassword({ user: 'keeper', host: HOST, port: 21, password: PASSWORD }));
    for (const [method, args] of [
      ['environments.testFtp', ['site_acme', draft]],
      ['environments.trustFtpCertificate', ['site_acme', { testId: 'ftptest_x' }, { confirmed: true }]],
      ['environments.saveFtpPassword', [{ user: 'keeper', host: HOST, port: 21, password: PASSWORD }]],
    ] as const) {
      const r = await dispatch(t.service, method, [...args]);
      expect(r).toMatchObject({ ok: false, error: { code: FTP_DISABLED_CODE, message: FTP_DISABLED_MESSAGE } });
      expect(JSON.stringify(r)).not.toContain(PASSWORD);
    }
    expect(spy.calls).toEqual([]);
    // No job was started for them either.
    expect(t.service.hub.list().filter((j) => j.kind.startsWith('ftp.'))).toEqual([]);
  });

  it('no FTP environment added, edited or made from another one; nothing written', async () => {
    const t = await createTestService({ sites: sites([ftpEnv(), wpeEnv('env_prod', 'production', 'acmeprod')]) });
    const before = JSON.stringify(await t.registry.listSites());
    await refused(t.service.sites.update('site_beta', { addEnvironments: [{ name: 'staging', host: ftpHost() }] }));
    await refused(t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_ftp', patch: { url: 'https://new.harbourlight.example' } }] }));
    await refused(t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_ftp', patch: { protected: true } }] }));
    await refused(
      t.service.sites.update('site_acme', {
        updateEnvironments: [{ id: 'env_ftp', patch: { host: { type: 'sftp', host: HOST, user: 'keeper', root: '/public_html', publicUrl: 'https://harbourlight.example', secretRef: 'op://Private/Harbour Light FTP/password' } } }],
      }),
    );
    await refused(t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_prod', patch: { host: ftpHost() } }] }));
    // A batch with a refused part writes nothing (the rename included).
    await refused(t.service.sites.update('site_acme', { name: 'Renamed', addEnvironments: [{ name: 'development', host: ftpHost() }] }));
    expect(JSON.stringify(await t.registry.listSites())).toBe(before);
  });

  it('an FTP environment already saved is still listed, and can be removed; other edits of the site still work', async () => {
    const t = await createTestService({ sites: sites([ftpEnv(), wpeEnv('env_prod', 'production', 'acmeprod')]) });
    expect((await t.service.sites.get('site_acme')).environments.map((e) => e.host.type)).toEqual(['ftp', 'wpengine']);
    expect((await t.service.sites.list()).find((s) => s.id === 'site_acme')!.environments).toHaveLength(2);
    await t.service.sites.update('site_acme', { name: 'Harbour Light', updateEnvironments: [{ id: 'env_prod', patch: { url: 'https://harbourlight.example' } }] });
    expect((await t.registry.getSite('site_acme'))!.environments.find((e) => e.id === 'env_ftp')).toEqual(ftpEnv());
    const after = await t.service.sites.update('site_acme', { removeEnvironments: ['env_ftp'] });
    expect(after.name).toBe('Harbour Light');
    expect(after.environments.map((e) => e.id)).toEqual(['env_prod']);
  });

  it('no preview, table list, deploy or new site on an FTP environment (no job started); other environments unaffected', async () => {
    const t = await createTestService({
      sites: sites([withDeploy(ftpEnv()), wpeEnv('env_prod', 'production', 'acmeprod', { codeDeploy: withDeploy(ftpEnv()).codeDeploy! })]),
      running: ['site_acme'],
    });
    const req = { siteId: 'site_acme', envId: 'env_ftp', direction: 'pull' as const, files: { paths: ['wp-content'] }, db: { mode: 'full' as const } };
    await refused(t.service.sync.plan(req));
    await refused(t.service.sync.plan({ ...req, direction: 'push' }));
    await refused(t.service.sync.tables({ siteId: 'site_acme', envId: 'env_ftp', direction: 'pull' }));
    await refused(t.service.deploy.plan('site_acme', 'env_ftp'));
    const r = await dispatch(t.service, 'sync.plan', [req]);
    expect(r).toMatchObject({ ok: false, error: { code: FTP_DISABLED_CODE, message: FTP_DISABLED_MESSAGE } });
    await refused(
      t.service.sites.planNew({
        name: 'Harbour Copy',
        source: { kind: 'environment', environment: { name: 'staging', host: ftpHost() } },
      } as never),
    );
    expect(t.service.hub.list().filter((j) => j.meta?.envId === 'env_ftp')).toEqual([]);
    // The WP Engine environment of the same site still previews.
    const plan = await t.service.sync.plan({ ...req, envId: 'env_prod' });
    expect(plan.env.id).toBe('env_prod');
  });
});

describe('flag on (NAVETTE_EXPERIMENTAL_FTP=1): today’s behaviour', () => {
  it('tests, saves, adds, edits and previews FTP environments', async () => {
    const t = await createTestService({ sites: sites([]), running: ['site_acme'], experimentalFtp: true });
    expect((await t.service.environments.testFtp('site_acme', draft)).tls).toMatchObject({ security: 'ftps-explicit' });
    const saved = await t.service.environments.saveFtpPassword({ user: 'keeper', host: HOST, port: 21, password: PASSWORD });
    const site = await t.service.sites.update('site_acme', { addEnvironments: [{ name: 'staging', host: ftpHost({ secretRef: saved.secretRef }) }] });
    const env = site.environments[0]!;
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: env.id, patch: { url: 'https://harbourlight.example' } }] });
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: env.id, direction: 'pull', files: { paths: ['wp-content'] }, db: { mode: 'full' } });
    expect(plan.transport.kind).toBe('ftp');
  });
});
