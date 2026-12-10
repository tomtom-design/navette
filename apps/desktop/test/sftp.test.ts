/*
 * SFTP-only environments (T40): form rules (https, insecure http only unprotected, port range, Keychain
 * accounts with ':'), the password never leaving main, Keychain items not orphaned, Test Connection on
 * the demo backend, "Trust the New Key" behind its confirmation flag, previews over SFTP (host key,
 * DB bridge note, home-host blocker), error mapping, and the real adapter over fakes (no connection,
 * no `security`).
 */
import path from 'node:path';
import * as core from '@navette/core';
import { NavetteError, sftpHomeHostBlocker } from '@navette/core';
import type { Environment, JobContext, SftpConnectionTestOptions, SftpHost, SftpTestHost, SyncDeps, SyncRequest } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import type { SftpBackend } from '../src/main/service/backends.js';
import type { DemoSftp } from '../src/main/service/demo/sftp.js';
import { createRealSftpBackend } from '../src/main/service/real/sftp.js';
import { CoreSyncBackend, transportOptions } from '../src/main/service/real/sync.js';
import { SFTP_KNOWN_HOSTS_FILE, sftpKnownHostsFile } from '../src/main/service/sftp.js';
import {
  hostKeyDetailsOf,
  homeHostBlockerText,
  isKeychainName,
  isLoopbackHost,
  isOpRef,
  missingWordPressParts,
  sftpHostProblem,
  sftpKeychainRef,
  sftpProblem,
  sftpSecretProblem,
} from '../src/shared/sftp.js';
import type { SftpDraft } from '../src/shared/sftp.js';
import { blockerText, bridgeLine, syncProblem } from '../src/shared/sync-view.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const PASSWORD = 'Tr0ub4dor-&-3-harbor';
const HOST = 'files.harbor.example';

function sftpHost(extra: Partial<SftpHost> = {}): SftpHost {
  return { type: 'sftp', host: HOST, user: 'harbor', root: '/var/www/harbor', secretRef: 'op://Private/Harbor SFTP/password', publicUrl: 'https://harbor.example', ...extra };
}

function sftpEnv(extra: Partial<Environment> = {}, host: Partial<SftpHost> = {}): Environment {
  return { id: 'env_sftp', name: 'staging', url: 'https://harbor.example', host: sftpHost(host), ...extra };
}

function draft(extra: Partial<SftpDraft> = {}): SftpDraft {
  return {
    host: HOST,
    user: 'harbor',
    root: '/var/www/harbor',
    publicUrl: 'https://harbor.example',
    protected: false,
    secret: { kind: 'op', ref: 'op://Private/Harbor SFTP/password' },
    ...extra,
  };
}

const sites = (envs: Environment[] = [sftpEnv()]) => (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', envs), siteInput(fx, 'beta')];

const invalid = (r: { ok: boolean; error?: { code?: string } }) => {
  expect(r.ok).toBe(false);
  expect(r.error?.code).toBe('INVALID_INPUT');
};

async function rejectsWith(p: Promise<unknown>, code: string): Promise<NavetteError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, `expected ${code}`).toBeInstanceOf(Error);
  expect((err as NavetteError).code).toBe(code);
  return err as NavetteError;
}

describe('shared SFTP rules agree with core', () => {
  it('Keychain references (accounts with ":"), loopback hosts and 1Password references', () => {
    for (const [u, h, p] of [
      ['harbor', HOST, 22],
      ['deploy', '10.0.0.5', 2222],
    ] as const) {
      expect(sftpKeychainRef(u, h, p)).toBe(core.sftpKeychainRef(u, h, p));
      expect(core.isSecretRef(sftpKeychainRef(u, h, p))).toBe(true);
    }
    expect(isKeychainName(`harbor@${HOST}:2222`)).toBe(true);
    expect(isKeychainName('harbor files')).toBe(false);
    for (const h of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'example.com', '10.0.0.1', '128.0.0.1']) {
      expect(isLoopbackHost(h), h).toBe(core.isLoopbackHost(h));
    }
    for (const r of ['op://Private/Harbor/password', 'op://P/I/S/F', 'op://a/b', 'op://a//c', 'keychain:navette.sftp/a@b:22', 'op://a/b/c?attr=otp']) {
      expect(isOpRef(r), r).toBe(r.startsWith('op://') && core.isSecretRef(r));
    }
    expect(SFTP_KNOWN_HOSTS_FILE).toBe('sftp_known_hosts.json');
    expect(sftpKnownHostsFile('/data/Navette')).toBe('/data/Navette/sftp_known_hosts.json');
  });
});

describe('SFTP form validation', () => {
  const base = { host: HOST, user: 'harbor', root: '/var/www/harbor', publicUrl: 'https://harbor.example' };

  it('https public URL; insecure http only when allowed and unprotected; port range; safe root', () => {
    expect(sftpHostProblem(base, true)).toBeUndefined();
    expect(sftpHostProblem({ ...base, publicUrl: 'http://harbor.example' }, false)).toMatch(/https:\/\/ public URL, or allow insecure HTTP/);
    expect(sftpHostProblem({ ...base, publicUrl: 'http://harbor.example', allowInsecureHttp: true }, false)).toBeUndefined();
    expect(sftpHostProblem({ ...base, publicUrl: 'http://harbor.example', allowInsecureHttp: true }, true)).toMatch(/never allowed for a protected/);
    expect(sftpHostProblem({ ...base, publicUrl: 'http://harbor.example' }, true)).toMatch(/protected environment needs an https/);
    expect(sftpHostProblem({ ...base, publicUrl: 'http://localhost:8083' }, true)).toBeUndefined(); // loopback test remotes
    expect(sftpHostProblem({ ...base, publicUrl: 'ftp://harbor.example' }, false)).toMatch(/must start with https/);
    expect(sftpHostProblem({ ...base, port: 0 }, false)).toMatch(/port/);
    expect(sftpHostProblem({ ...base, port: 65536 }, false)).toMatch(/port/);
    expect(sftpHostProblem({ ...base, port: 2222 }, false)).toBeUndefined();
    expect(sftpHostProblem({ ...base, root: 'var/www' }, false)).toMatch(/absolute/);
    expect(sftpHostProblem({ ...base, root: '/var/../etc' }, false)).toMatch(/“\.\.”/);
    expect(sftpHostProblem({ ...base, host: 'harbor@files' }, false)).toMatch(/host/);
  });

  it('the password choice: a real 1Password reference, or a Keychain password for a Keychain-safe user and host', () => {
    const v = { opRef: '', password: '', saved: false, user: 'harbor', host: HOST };
    expect(sftpSecretProblem('op', v)).toMatch(/1Password reference/);
    expect(sftpSecretProblem('op', { ...v, opRef: PASSWORD })).toMatch(/not the password/);
    expect(sftpSecretProblem('op', { ...v, opRef: 'op://Private/Harbor SFTP/password' })).toBeUndefined();
    expect(sftpSecretProblem('keychain', v)).toMatch(/Type the password/);
    expect(sftpSecretProblem('keychain', { ...v, saved: true })).toBeUndefined();
    expect(sftpSecretProblem('keychain', { ...v, password: PASSWORD })).toBeUndefined();
    expect(sftpSecretProblem('keychain', { ...v, password: PASSWORD, user: 'har bor' })).toMatch(/letters, digits/);
  });

  it('IPC refuses malformed drafts, passwords and references before the service', async () => {
    const t = await createTestService({ sites: sites() });
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', draft({ port: 0 })]));
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', draft({ port: 70000 })]));
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', draft({ root: 'relative/path' })]));
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', draft({ host: 'a b' })]));
    // The renderer never sends a keychain: reference, and never a password inside the draft.
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', draft({ secret: { kind: 'op', ref: 'keychain:navette.wpengine.api/someone' } })]));
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', { ...draft(), password: PASSWORD }]));
    invalid(await dispatch(t.service, 'environments.testSftp', ['site_acme', draft({ secret: { kind: 'keychain' }, user: 'har:bor' })]));
    invalid(await dispatch(t.service, 'environments.saveSftpPassword', [{ user: 'harbor', host: HOST, port: 0, password: PASSWORD }]));
    invalid(await dispatch(t.service, 'environments.saveSftpPassword', [{ user: 'har bor', host: HOST, password: PASSWORD }]));
    const ok = await dispatch(t.service, 'environments.saveSftpPassword', [{ user: 'harbor', host: HOST, port: 2222, password: PASSWORD }]);
    expect(ok).toEqual({ ok: true, value: { secretRef: `keychain:navette.sftp/harbor@${HOST}:2222` } });
  });

  it('main reports the https and root rules with core’s codes (test and save)', async () => {
    const t = await createTestService({ sites: sites() });
    const test = (d: SftpDraft) => t.service.environments.testSftp('site_acme', d);
    await rejectsWith(test(draft({ publicUrl: 'http://harbor.example' })), 'SFTP_INSECURE_HTTP');
    await rejectsWith(test(draft({ publicUrl: 'http://harbor.example', allowInsecureHttp: true, protected: true })), 'SFTP_INSECURE_HTTP');
    await rejectsWith(test(draft({ root: '/var/www/../../etc' })), 'SFTP_UNSAFE_ROOT');
    expect((await test(draft({ publicUrl: 'http://harbor.example', allowInsecureHttp: true }))).root.looksLikeWordPress).toBe(true);

    const add = (env: Environment) => t.service.sites.update('site_acme', { addEnvironments: [{ ...env, id: undefined }] });
    const before = JSON.stringify(await t.registry.listSites());
    await rejectsWith(add(sftpEnv({ name: 'development' }, { publicUrl: 'http://harbor.example' })), 'SFTP_INSECURE_HTTP');
    await rejectsWith(add(sftpEnv({ name: 'production' }, { publicUrl: 'http://harbor.example', allowInsecureHttp: true })), 'SFTP_INSECURE_HTTP');
    // A Keychain item that is not Navette's for this exact user, host and port: refused.
    await rejectsWith(add(sftpEnv({ name: 'development' }, { secretRef: 'keychain:navette.wpengine.api/someone' })), 'SFTP_ENV_INVALID');
    await rejectsWith(add(sftpEnv({ name: 'development' }, { secretRef: `keychain:navette.sftp/harbor@${HOST}:2222` })), 'SFTP_ENV_INVALID');
    await rejectsWith(add(sftpEnv({ name: 'development' }, { secretRef: 'navette.sftp.acme.development' })), 'SFTP_ENV_INVALID');
    expect(JSON.stringify(await t.registry.listSites())).toBe(before); // nothing written

    await add(sftpEnv({ name: 'development' }, { publicUrl: 'http://harbor.example', allowInsecureHttp: true }));
    await add(sftpEnv({ name: 'preprod' }, { port: 2222, secretRef: `keychain:navette.sftp/harbor@${HOST}:2222` }));
    expect((await t.registry.getSite('site_acme'))!.environments.map((e) => e.name)).toEqual(['staging', 'development', 'preprod']);
  });

  it('protection turned on refuses insecure http; an unchanged reference set elsewhere (CLI) is kept with an unchanged host', async () => {
    const custom = sftpEnv({}, { secretRef: 'keychain:harbor-sftp/harbor', publicUrl: 'http://harbor.example', allowInsecureHttp: true });
    const t = await createTestService({ sites: sites([custom]) });
    await rejectsWith(t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_sftp', patch: { protected: true } }] }), 'SFTP_INSECURE_HTTP');
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_sftp', patch: { url: 'https://www.harbor.example' } }] });
    const moved = { ...custom.host, host: 'files2.harbor.example' } as SftpHost;
    const err = await rejectsWith(t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_sftp', patch: { host: moved } }] }), 'SFTP_ENV_INVALID');
    expect(err.message).toMatch(/type the password again/);
  });
});

describe('SFTP password: Keychain only, never leaks', () => {
  it('is not in results, jobs, events, the registry, nor in errors and IPC rejections', async () => {
    const t = await createTestService({ sites: sites() });
    const saved = await t.service.environments.saveSftpPassword({ user: 'harbor', host: HOST, port: 2222, password: PASSWORD });
    expect(saved).toEqual({ secretRef: `keychain:navette.sftp/harbor@${HOST}:2222` });
    expect(t.sftp.keychainItems).toEqual([`navette.sftp/harbor@${HOST}:2222`]);
    const result = await t.service.environments.testSftp('site_acme', draft({ port: 2222, secret: { kind: 'keychain' } }), { password: PASSWORD });
    expect(result.hostKey.pinned).toBe('new');
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_sftp', patch: { host: sftpHost({ port: 2222, secretRef: saved.secretRef }) } }] });
    // Failing test with the typed password.
    await rejectsWith(t.service.environments.testSftp('site_acme', draft({ user: 'invalid-harbor', secret: { kind: 'keychain' } }), { password: PASSWORD }), 'SFTP_AUTH_FAILED');

    const jobs = t.service.hub.list();
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    const all = JSON.stringify([saved, result, jobs, jobs.map((j) => t.service.hub.events(j.id)), await t.registry.listSites(), await t.service.sites.list()]);
    expect(all).not.toContain(PASSWORD);

    // IPC: a rejected password is not quoted back.
    const bad = await dispatch(t.service, 'environments.saveSftpPassword', [{ user: 'harbor', host: HOST, password: `${PASSWORD}\n` }]);
    invalid(bad);
    expect(JSON.stringify(bad)).not.toContain(PASSWORD);
    const bad2 = await dispatch(t.service, 'environments.testSftp', ['site_acme', draft(), { password: `${PASSWORD}\r` }]);
    invalid(bad2);
    expect(JSON.stringify(bad2)).not.toContain(PASSWORD);
  });

  it('a backend that echoes it (log line, error, Keychain failure) is masked', async () => {
    const echo: SftpBackend = {
      test: (_host: SftpTestHost, o: SftpConnectionTestOptions) => Promise.reject(new NavetteError('SFTP_AUTH_FAILED', `password ${o.password ?? ''} refused`)),
      forgetHostKey: () => Promise.resolve(false),
      keychainSetPassword: (_s, _a, p) => Promise.reject(new NavetteError('SECRET_KEYCHAIN_DENIED', `security: could not add ${p}`)),
      keychainDeletePassword: () => Promise.resolve(false),
    };
    const t = await createTestService({ sites: sites(), sftp: () => echo });
    const err = await rejectsWith(t.service.environments.testSftp('site_acme', draft({ secret: { kind: 'keychain' } }), { password: PASSWORD }), 'SFTP_AUTH_FAILED');
    expect(err.message).not.toContain(PASSWORD);
    const job = t.service.hub.list().find((j) => j.kind === 'sftp.test')!;
    expect(JSON.stringify([job, t.service.hub.events(job.id)])).not.toContain(PASSWORD);
    const kc = await rejectsWith(t.service.environments.saveSftpPassword({ user: 'harbor', host: HOST, password: PASSWORD }), 'SECRET_KEYCHAIN_DENIED');
    expect(kc.message).not.toContain(PASSWORD);
    expect(kc.message).toContain('***');
  });

  it('Keychain items are not orphaned: a moved server, a switch to 1Password or a removal deletes the unused item', async () => {
    const t = await createTestService({ sites: sites([]) });
    const save = (port: number) => t.service.environments.saveSftpPassword({ user: 'harbor', host: HOST, port, password: PASSWORD });
    const a = await save(22);
    await t.service.sites.update('site_acme', { addEnvironments: [{ name: 'staging', host: sftpHost({ secretRef: a.secretRef }) }] });
    await t.service.sites.update('site_beta', { addEnvironments: [{ name: 'staging', host: sftpHost({ secretRef: a.secretRef }) }] });
    const [acmeEnv] = (await t.registry.getSite('site_acme'))!.environments;
    const [betaEnv] = (await t.registry.getSite('site_beta'))!.environments;
    expect(t.sftp.keychainItems).toEqual([`navette.sftp/harbor@${HOST}:22`]);

    // acme moves to port 2222 (password typed again): the :22 item stays, beta still uses it.
    const b = await save(2222);
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: acmeEnv!.id, patch: { host: sftpHost({ port: 2222, secretRef: b.secretRef }) } }] });
    expect(t.sftp.keychainItems.sort()).toEqual([`navette.sftp/harbor@${HOST}:22`, `navette.sftp/harbor@${HOST}:2222`]);
    // beta switches to 1Password: the :22 item is no longer used anywhere.
    await t.service.sites.update('site_beta', { updateEnvironments: [{ id: betaEnv!.id, patch: { host: sftpHost() } }] });
    expect(t.sftp.keychainItems).toEqual([`navette.sftp/harbor@${HOST}:2222`]);
    // acme's environment is removed: its item goes too.
    await t.service.sites.update('site_acme', { removeEnvironments: [acmeEnv!.id] });
    expect(t.sftp.keychainItems).toEqual([]);
  });
});

describe('Test Connection on the demo backend', () => {
  it('first connection pins the key, later ones find it; root checks; auth, connection and secret failures', async () => {
    const t = await createTestService({ sites: sites() });
    const test = (d: Partial<SftpDraft> = {}, o = {}) => t.service.environments.testSftp('site_acme', draft(d), o);
    const first = await test();
    expect(first).toMatchObject({ hostKey: { pinned: 'new' }, root: { path: '/var/www/harbor', exists: true, looksLikeWordPress: true }, demo: true });
    expect(first.hostKey.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(await test()).toMatchObject({ hostKey: { pinned: 'known', fingerprint: first.hostKey.fingerprint } });
    expect((await test({ root: '/srv/empty' })).root).toEqual({ path: '/srv/empty', exists: true, looksLikeWordPress: false, found: ['wp-content'] });
    expect((await test({ root: '/srv/missing' })).root).toMatchObject({ exists: false, looksLikeWordPress: false });
    await rejectsWith(test({ user: 'invalid-user' }), 'SFTP_AUTH_FAILED');
    await rejectsWith(test({ secret: { kind: 'keychain' } }, { password: 'wrong-password' }), 'SFTP_AUTH_FAILED');
    await rejectsWith(test({ host: 'unreachable.harbor.example' }), 'SFTP_CONNECT_FAILED');
    await rejectsWith(test({ secret: { kind: 'op', ref: 'op://Private/Harbor SFTP/pasword' } }), 'SECRET_NOT_FOUND');
    // Keychain mode without a typed password: Navette's item for this server, which was never saved.
    await rejectsWith(test({ secret: { kind: 'keychain' } }), 'SECRET_NOT_FOUND');
    // Hidden from the Activity list like other inline checks.
    expect(t.service.hub.list().every((j) => j.kind === 'sftp.test')).toBe(true);
  });

  it('an edited environment tests with its own saved Keychain item while user, host and port are unchanged', async () => {
    const custom = sftpEnv({}, { secretRef: 'keychain:harbor-sftp/harbor' });
    const seen: Array<string | undefined> = [];
    const t = await createTestService({
      sites: sites([custom]),
      sftp: (demo) => ({ ...bind(demo), test: (h) => (seen.push(h.secretRef), Promise.resolve({ hostKey: { fingerprint: 'SHA256:x', pinned: 'known' as const }, root: { path: h.root, exists: true, looksLikeWordPress: true, found: [] } })) }),
    });
    await t.service.environments.testSftp('site_acme', draft({ secret: { kind: 'keychain' } }), { envId: 'env_sftp' });
    await t.service.environments.testSftp('site_acme', draft({ secret: { kind: 'keychain' }, port: 2222 }), { envId: 'env_sftp' });
    await t.service.environments.testSftp('site_acme', draft({ secret: { kind: 'keychain' } }), { password: PASSWORD, envId: 'env_sftp' });
    expect(seen).toEqual(['keychain:harbor-sftp/harbor', `keychain:navette.sftp/harbor@${HOST}:2222`, undefined]);
  });
});

/** The demo backend's methods bound (spread into a partial fake). */
function bind(demo: DemoSftp): SftpBackend {
  return {
    test: (h, o) => demo.test(h, o),
    forgetHostKey: (f, h, p) => demo.forgetHostKey(f, h, p),
    keychainSetPassword: (s, a, p) => demo.keychainSetPassword(s, a, p),
    keychainDeletePassword: (s, a) => demo.keychainDeletePassword(s, a),
  };
}

describe('Trust the New Key', () => {
  it('IPC requires the explicit confirmation flag and ids only', async () => {
    const t = await createTestService({ sites: sites() });
    invalid(await dispatch(t.service, 'environments.trustSftpHostKey', ['site_acme', { envId: 'env_sftp' }]));
    invalid(await dispatch(t.service, 'environments.trustSftpHostKey', ['site_acme', { envId: 'env_sftp' }, {}]));
    invalid(await dispatch(t.service, 'environments.trustSftpHostKey', ['site_acme', { envId: 'env_sftp' }, { confirmed: false }]));
    invalid(await dispatch(t.service, 'environments.trustSftpHostKey', ['site_acme', { envId: 'env_sftp', host: 'evil.example' }, { confirmed: true }]));
    invalid(await dispatch(t.service, 'environments.trustSftpHostKey', ['site_acme', { host: HOST, port: 22 }, { confirmed: true }]));
    await rejectsWith(t.service.environments.trustSftpHostKey('site_acme', { envId: 'env_sftp' }, { confirmed: false } as never), 'CONFIRMATION_REQUIRED');
    const ok = await dispatch(t.service, 'environments.trustSftpHostKey', ['site_acme', { envId: 'env_sftp' }, { confirmed: true }]);
    expect(ok).toEqual({ ok: true, value: { forgotten: false } }); // nothing pinned yet
  });

  it('a changed key shows both fingerprints; trusting forgets the pin once, and the next test pins the new key', async () => {
    const sftpEnvVars: NodeJS.ProcessEnv = {};
    const t = await createTestService({ sites: sites(), sftpEnv: sftpEnvVars });
    const test = () => t.service.environments.testSftp('site_acme', draft());
    const before = await test();
    sftpEnvVars.NAVETTE_DEMO_SFTP = 'hostkey-changed';
    const err = await rejectsWith(test(), 'SFTP_HOSTKEY_MISMATCH');
    const d = hostKeyDetailsOf(err)!;
    expect(d).toMatchObject({ host: HOST, port: 22, expectedFingerprint: before.hostKey.fingerprint });
    expect(d.actualFingerprint).toMatch(/^SHA256:/);
    expect(d.actualFingerprint).not.toBe(d.expectedFingerprint);
    expect(d.testId).toMatch(/^sftptest_/);
    // Still refused until trusted.
    await rejectsWith(test(), 'SFTP_HOSTKEY_MISMATCH');
    // Another site cannot use this test's id; the id is single use.
    await rejectsWith(t.service.environments.trustSftpHostKey('site_beta', { testId: d.testId! }, { confirmed: true }), 'SFTP_TEST_EXPIRED');
    expect(await t.service.environments.trustSftpHostKey('site_acme', { testId: d.testId! }, { confirmed: true })).toEqual({ forgotten: true });
    await rejectsWith(t.service.environments.trustSftpHostKey('site_acme', { testId: d.testId! }, { confirmed: true }), 'SFTP_TEST_EXPIRED');
    const after = await test();
    expect(after.hostKey).toEqual({ fingerprint: d.actualFingerprint, pinned: 'new' });
    expect((await test()).hostKey.pinned).toBe('known');
  });

  it('by environment: only SFTP environments; expired test ids are refused', async () => {
    const t = await createTestService({ sites: sites([sftpEnv(), wpeEnv('env_prod', 'production', 'acmeprod')]) });
    await rejectsWith(t.service.environments.trustSftpHostKey('site_acme', { envId: 'env_prod' }, { confirmed: true }), 'ENV_NOT_SFTP');
    await rejectsWith(t.service.environments.trustSftpHostKey('site_acme', { envId: 'env_nope' }, { confirmed: true }), 'ENV_NOT_FOUND');
    await rejectsWith(t.service.environments.trustSftpHostKey('site_acme', { testId: 'sftptest_unknown' }, { confirmed: true }), 'SFTP_TEST_EXPIRED');
  });
});

describe('previews over SFTP', () => {
  const req = (direction: 'pull' | 'push' = 'pull'): SyncRequest => ({ siteId: 'site_acme', envId: 'env_sftp', direction, files: { paths: ['wp-content'] }, db: { mode: 'full' } });

  it('a changed host key fails the preview with its fingerprints; trusting the environment lets the next preview run', async () => {
    const sftpEnvVars: NodeJS.ProcessEnv = { NAVETTE_DEMO_SFTP: 'hostkey-changed' };
    const t = await createTestService({ sites: sites(), running: ['site_acme'], sftpEnv: sftpEnvVars });
    const err = await rejectsWith(t.service.sync.plan(req()), 'SFTP_HOSTKEY_MISMATCH');
    const d = hostKeyDetailsOf(err)!;
    expect(d).toMatchObject({ host: HOST, port: 22 });
    expect(d.expectedFingerprint).toMatch(/^SHA256:/);
    expect(d.testId).toBeUndefined();
    // The tables list fails the same way.
    await rejectsWith(t.service.sync.tables({ siteId: 'site_acme', envId: 'env_sftp', direction: 'pull' }), 'SFTP_HOSTKEY_MISMATCH');
    expect(await t.service.environments.trustSftpHostKey('site_acme', { envId: 'env_sftp' }, { confirmed: true })).toEqual({ forgotten: true });
    const plan = await t.service.sync.plan(req());
    expect(plan.transport.kind).toBe('sftp');
    expect(plan.blockers).toEqual([]);
    expect(bridgeLine(plan)).toMatch(/temporary PHP file .* always deletes/);
    const { db: _db, ...withoutDb } = plan;
    expect(bridgeLine(withoutDb)).toBeUndefined();
  });

  it('the home-host blocker (core’s wording) reads as a plain sentence', async () => {
    const t = await createTestService({ sites: sites([sftpEnv({ url: 'https://other-site.example' })]), running: ['site_acme'] });
    const plan = await t.service.sync.plan(req('push'));
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toBe(sftpHomeHostBlocker(sftpHost(), 'https://other-site.example'));
    const text = blockerText(plan.blockers[0]!);
    expect(text).toMatch(/^The WordPress in this root belongs to other-site\.example, not to harbor\.example \(the public URL\)\./);
    expect(text).not.toMatch(/DB bridge|sftp:\/\//);
    await rejectsWith(t.service.sync.execute(plan.id), 'SYNC_BLOCKED');
    expect(blockerText('Some other blocker')).toBe('Some other blocker');
  });
});

describe('error mapping', () => {
  const codes = [
    'SFTP_AUTH_FAILED',
    'SFTP_CONNECT_FAILED',
    'SFTP_UNSAFE_ROOT',
    'SFTP_INSECURE_HTTP',
    'SFTP_KNOWN_HOSTS_INVALID',
    'SFTP_HOSTKEY_MISMATCH',
    'SFTP_HOSTKEY_UNKNOWN',
    'SFTP_SUBSYSTEM_FAILED',
    'SFTP_DISCONNECTED',
    'SECRET_NOT_FOUND',
    'SECRET_REF_INVALID',
    'SECRET_OP_UNAVAILABLE',
    'SECRET_OP_NOT_SIGNED_IN',
    'SECRET_OP_CANCELLED',
    'SECRET_OP_ACCOUNT_REQUIRED',
    'SECRET_KEYCHAIN_DENIED',
    'BRIDGE_CONFIG_UNSUPPORTED',
    'BRIDGE_CLOCK_MISMATCH',
    'BRIDGE_CLOSED',
    'BRIDGE_NOT_DELETED',
    'BRIDGE_UNREACHABLE',
    'BRIDGE_PHP_NOT_EXECUTED',
    'BRIDGE_REDIRECTED',
    'BRIDGE_BODY_TOO_LARGE',
    'BRIDGE_UNEXPECTED_RESPONSE',
  ];

  it('every SFTP, DB bridge and secret code has a plain title and fix (never the raw code)', () => {
    const titles = new Set<string>();
    for (const code of codes) {
      const p = sftpProblem(code);
      expect(p, code).toBeDefined();
      expect(p!.title).not.toMatch(/[A-Z]{3,}_/);
      expect(p!.fix).not.toMatch(/[A-Z]{3,}_[A-Z]/);
      expect(p!.fix.endsWith('.'), code).toBe(true);
      titles.add(p!.title);
      expect(syncProblem(code)).toEqual(p);
    }
    expect(titles.size).toBe(codes.length);
    expect(sftpProblem('SECRET_NOT_FOUND', 'op')!.title).toMatch(/1Password/);
    expect(sftpProblem('SECRET_NOT_FOUND', 'keychain')!.title).toMatch(/Keychain/);
    expect(sftpProblem('SYNC_LOCAL_UNAVAILABLE')).toBeUndefined();
    expect(sftpProblem(undefined)).toBeUndefined();
  });

  it('host key details, the home-host blocker and what a root lacks', () => {
    const details = { host: HOST, port: 22, expectedFingerprint: 'SHA256:old', actualFingerprint: 'SHA256:new' };
    expect(hostKeyDetailsOf({ code: 'SFTP_HOSTKEY_MISMATCH', details })).toEqual(details);
    expect(hostKeyDetailsOf({ code: 'SFTP_HOSTKEY_UNKNOWN', details: { host: HOST, port: 22, actualFingerprint: 'SHA256:new' } })).toEqual({ host: HOST, port: 22, actualFingerprint: 'SHA256:new' });
    expect(hostKeyDetailsOf({ code: 'SFTP_AUTH_FAILED', details })).toBeUndefined();
    expect(hostKeyDetailsOf({ code: 'SFTP_HOSTKEY_MISMATCH' })).toBeUndefined();
    const core8083 = sftpHomeHostBlocker(sftpHost({ port: 2223, publicUrl: 'http://localhost:8083' }), 'http://localhost:8082');
    expect(homeHostBlockerText(core8083!)).toMatch(/belongs to localhost:8082, not to localhost:8083/);
    expect(homeHostBlockerText('Install name missing')).toBeUndefined();
    expect(missingWordPressParts(['wp-config.php', 'wp-includes', 'wp-content'])).toEqual([]);
    expect(missingWordPressParts(['../wp-config.php', 'wp-includes', 'wp-content'])).toEqual([]);
    expect(missingWordPressParts(['wp-content'])).toEqual(['wp-includes', 'wp-config.php']);
  });
});

describe('real adapter (fakes: no connection, no `security`)', () => {
  it('calls core’s test with Navette’s known-hosts file, the Protection flag and the typed password; Keychain and pins through core', async () => {
    const calls: Array<[string, ...unknown[]]> = [];
    const backend = createRealSftpBackend({
      testSftpConnection: (host, o) => {
        calls.push(['test', host, { ...o, signal: !!o.signal }]);
        return Promise.resolve({ hostKey: { fingerprint: 'SHA256:abc', pinned: 'new' }, root: { path: host.root, exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] } });
      },
      forgetSftpHostKey: (file, host, port) => (calls.push(['forget', file, host, port]), Promise.resolve(true)),
      keychainSetPassword: (s, a) => (calls.push(['set', s, a]), Promise.resolve()),
      keychainDeletePassword: (s, a) => (calls.push(['delete', s, a]), Promise.resolve(true)),
    });
    const t = await createTestService({ sites: sites([sftpEnv({ protected: true })]), sftp: () => backend });
    const known = path.join(t.fx.dataDir, 'sftp_known_hosts.json');
    const res = await t.service.environments.testSftp('site_acme', draft({ protected: true, secret: { kind: 'keychain' } }), { password: PASSWORD });
    expect(res).toMatchObject({ hostKey: { fingerprint: 'SHA256:abc', pinned: 'new' }, root: { path: '/var/www/harbor', exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] } });
    const [, host, o] = calls[0] as [string, SftpTestHost, Record<string, unknown>];
    expect(host).toEqual({ type: 'sftp', host: HOST, user: 'harbor', root: '/var/www/harbor', publicUrl: 'https://harbor.example' }); // no secretRef: the typed password is used
    expect(o).toEqual({ knownHostsFile: known, protected: true, password: PASSWORD, signal: true });
    expect(known.startsWith(t.fx.dataDir)).toBe(true);
    await t.service.environments.trustSftpHostKey('site_acme', { envId: 'env_sftp' }, { confirmed: true });
    expect(calls[1]).toEqual(['forget', known, HOST, 22]);
    await t.service.environments.saveSftpPassword({ user: 'harbor', host: HOST, port: 2222, password: PASSWORD });
    expect(calls[2]).toEqual(['set', 'navette.sftp', `harbor@${HOST}:2222`]);
  });

  it('defaults to core’s testSftpConnection (rules checked before any connection: nothing is contacted here)', async () => {
    const real = createRealSftpBackend();
    const t = await createTestService({ sites: sites() });
    const opts = { knownHostsFile: path.join(t.fx.dataDir, 'sftp_known_hosts.json'), protected: false };
    const host: SftpTestHost = { type: 'sftp', host: 'files.harbor.invalid', user: 'harbor', root: '/var/www/harbor', publicUrl: 'https://harbor.example' };
    await rejectsWith(real.test({ ...host, root: '/var/../etc' }, opts), 'SFTP_UNSAFE_ROOT');
    await rejectsWith(real.test({ ...host, publicUrl: 'http://harbor.example' }, opts), 'SFTP_INSECURE_HTTP');
    await rejectsWith(real.test({ ...host, publicUrl: 'http://harbor.example', allowInsecureHttp: true }, { ...opts, protected: true }), 'SFTP_INSECURE_HTTP');
    // No password and no reference: core's SECRET_REF_INVALID, worded for the form.
    await rejectsWith(real.test(host, opts), 'SECRET_REF_INVALID');
    expect(sftpProblem('SECRET_REF_INVALID')!.fix).toBe('Enter the password or a 1Password reference.');
  });

  it('sync sessions get the known-hosts file under the data dir (and the SSH identity alongside)', async () => {
    expect(transportOptions(undefined, undefined)).toEqual({});
    expect(transportOptions(undefined, '/d/sftp_known_hosts.json')).toEqual({ transportOptions: { sftp: { knownHostsFile: '/d/sftp_known_hosts.json' } } });
    const identity = { publicKeyPath: '~/.navette/ssh/wpengine.pub' };
    expect(transportOptions(identity, '/d/k.json')).toEqual({ transportOptions: { ssh: { identity }, sftp: { knownHostsFile: '/d/k.json' } } });

    const created: SyncDeps[] = [];
    const backend = new CoreSyncBackend({
      dataDir: '/d',
      localTarget: () => ({}) as never,
      sftpKnownHostsFile: sftpKnownHostsFile('/d'),
      createSession: (deps) => {
        created.push(deps);
        return {
          plan: () => Promise.reject(new NavetteError('SFTP_HOSTKEY_MISMATCH', 'changed', { details: { host: HOST, port: 22, actualFingerprint: 'SHA256:n' } })),
          execute: () => Promise.reject(new Error('unused')),
          sourceTables: () => Promise.resolve([]),
          close: () => Promise.resolve(),
        };
      },
    });
    const t = await createTestService({ sites: sites() });
    const site = (await t.registry.getSite('site_acme'))!;
    // A job's context always has its signal (T125: a failed plan is told apart from a cancelled one).
    const ctx = { signal: new AbortController().signal } as JobContext;
    await expect(backend.plan({ request: req(), site, env: site.environments[0]! }, ctx)).rejects.toMatchObject({ code: 'SFTP_HOSTKEY_MISMATCH' });
    // T109: the data dir (bridge records, FTP mtimes) too; the ~/.navette migration only when the launch allows it.
    expect(created[0]!.transportOptions).toEqual({ sftp: { knownHostsFile: '/d/sftp_known_hosts.json' }, dataDir: '/d', migrateFromHome: false });
  });
});

function req(): SyncRequest {
  return { siteId: 'site_acme', envId: 'env_sftp', direction: 'pull', db: { mode: 'full' } };
}
