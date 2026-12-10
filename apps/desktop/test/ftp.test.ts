/*
 * FTP environments (T54): form rules (FTPS by default, plain FTP only opted in, on a protected environment too
 * since T121, https public URL, ports 21 / 990), the password never leaving main, Keychain items not orphaned, Test
 * Connection on the demo backend (TLS state, login, root), "Trust This Certificate…" behind its
 * confirmation flag with the fingerprint main saw (never one from the renderer), previews over FTP, error
 * mapping, and the real adapter over fakes (no connection, no `security`).
 */
import path from 'node:path';
import * as core from '@navette/core';
import { NavetteError } from '@navette/core';
import type { Environment, Site } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import type { FtpBackend } from '../src/main/service/backends.js';
import type { DemoFtp } from '../src/main/service/demo/ftp.js';
import { assertFtpEnvironment, FTP_TLS_PINS_FILE, ftpTlsPinsFile, navetteFtpAccounts } from '../src/main/service/ftp.js';
import type { FtpConnectionTestOptions, FtpTestHost } from '../src/main/service/ftp-core.js';
import { navetteSftpAccounts } from '../src/main/service/sftp.js';
import { createRealFtpBackend } from '../src/main/service/real/ftp.js';
import { transportOptions } from '../src/main/service/real/sync.js';
import {
  certName,
  certificateDetailsOf,
  FTP_KEYCHAIN_SERVICE,
  FTP_SECURITIES,
  ftpDefaultPort,
  ftpHostOf,
  ftpHostProblem,
  ftpKeychainRef,
  ftpPort,
  ftpProblem,
  ftpSecurityLabel,
  plainFtpShown,
  shortDate,
  tlsReasonText,
} from '../src/shared/ftp.js';
import type { FtpDraft, FtpHost } from '../src/shared/ftp.js';
import { isKeychainName } from '../src/shared/sftp.js';
import { siteUrlOf, siteUrlPrefill } from '../src/shared/site-url.js';
import { blockerText, bridgeLine, planWarnings, syncProblem } from '../src/shared/sync-view.js';
import { createTestService, siteInput } from './helpers.js';

const PASSWORD = 'C0rrect-horse-lighthouse-9';
const HOST = 'ftp.lighthouse.example';

function ftpHost(extra: Partial<FtpHost> = {}): FtpHost {
  return { type: 'ftp', host: HOST, user: 'keeper', root: '/public_html', secretRef: 'op://Private/Lighthouse FTP/password', publicUrl: 'https://lighthouse.example', ...extra };
}

function ftpEnv(extra: Partial<Environment> = {}, host: Partial<FtpHost> = {}): Environment {
  return { id: 'env_ftp', name: 'staging', url: 'https://lighthouse.example', host: ftpHost(host), ...extra };
}

function draft(extra: Partial<FtpDraft> = {}): FtpDraft {
  return {
    host: HOST,
    user: 'keeper',
    root: '/public_html',
    publicUrl: 'https://lighthouse.example',
    security: 'ftps-explicit',
    protected: false,
    secret: { kind: 'op', ref: 'op://Private/Lighthouse FTP/password' },
    ...extra,
  };
}

const sites = (envs: Environment[] = []) => (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', envs), siteInput(fx, 'beta')];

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

describe('shared FTP rules', () => {
  it('ports, Keychain references, labels and the pins file under the data dir', () => {
    expect(ftpDefaultPort(undefined)).toBe(21);
    expect(ftpDefaultPort('ftps-explicit')).toBe(21);
    expect(ftpDefaultPort('plain')).toBe(21);
    expect(ftpDefaultPort('ftps-implicit')).toBe(990);
    expect(ftpPort({ security: 'ftps-implicit' })).toBe(990);
    expect(ftpPort({ port: 2121, security: 'ftps-implicit' })).toBe(2121);
    expect(ftpKeychainRef('keeper', HOST, 990)).toBe(`keychain:navette.ftp/keeper@${HOST}:990`);
    expect(core.isSecretRef(ftpKeychainRef('keeper', HOST, 21))).toBe(true);
    expect(isKeychainName(`keeper@${HOST}:21`)).toBe(true);
    expect(ftpSecurityLabel(undefined)).toBe('FTPS');
    expect(ftpSecurityLabel('ftps-implicit')).toBe('FTPS');
    expect(ftpSecurityLabel('plain')).toBe('FTP (not encrypted)');
    expect(FTP_TLS_PINS_FILE).toBe('ftp_tls_pins.json');
    expect(ftpTlsPinsFile('/data/Navette')).toBe('/data/Navette/ftp_tls_pins.json');
    expect(ftpHostOf(ftpHost())).toMatchObject({ type: 'ftp', host: HOST });
    expect(ftpHostOf({ type: 'sftp', host: HOST, user: 'keeper', root: '/www', secretRef: 'op://v/i/f', publicUrl: 'https://lighthouse.example' })).toBeUndefined();
    // The renderer's pure copies stay in step with core.
    for (const security of [undefined, ...FTP_SECURITIES]) expect(ftpDefaultPort(security)).toBe(core.ftpDefaultPort(security));
    expect(ftpKeychainRef('keeper', HOST, 990)).toBe(core.ftpKeychainRef('keeper', HOST, 990));
    expect(FTP_KEYCHAIN_SERVICE).toBe(core.FTP_KEYCHAIN_SERVICE);
    // Card, sync sheet and Edit Environment (T55's shared helper): an FTP host's public URL when env.url is empty.
    expect(siteUrlOf(ftpEnv({ url: undefined }))).toEqual({ url: 'https://lighthouse.example', source: 'explicit' });
    expect(siteUrlPrefill(ftpEnv({ url: 'https://www.lighthouse.example' }))).toEqual({ url: 'https://www.lighthouse.example', note: undefined });
    expect(ftpHostOf(undefined)).toBeUndefined();
  });

  it('plain FTP only opted in, protected or not (T121); the SFTP rules for the rest', () => {
    const base = { host: HOST, user: 'keeper', root: '/public_html', publicUrl: 'https://lighthouse.example' };
    expect(ftpHostProblem(base, true)).toBeUndefined();
    expect(ftpHostProblem({ ...base, security: 'ftps-implicit' }, true)).toBeUndefined();
    expect(ftpHostProblem({ ...base, security: 'plain' }, false)).toMatch(/unencrypted: confirm it below, or choose FTPS/);
    expect(ftpHostProblem({ ...base, security: 'plain', allowInsecureFtp: true }, false)).toBeUndefined();
    expect(ftpHostProblem({ ...base, security: 'plain', allowInsecureFtp: true }, true)).toBeUndefined();
    expect(ftpHostProblem({ ...base, security: 'plain' }, true)).toMatch(/unencrypted: confirm it below, or choose FTPS/);
    expect(ftpHostProblem({ ...base, publicUrl: 'http://lighthouse.example' }, false)).toMatch(/https:\/\/ public URL, or allow insecure HTTP/);
    expect(ftpHostProblem({ ...base, publicUrl: 'http://lighthouse.example', allowInsecureHttp: true }, true)).toMatch(/never allowed for a protected/);
    expect(ftpHostProblem({ ...base, root: '/srv/../etc' }, false)).toMatch(/“\.\.”/);
    expect(ftpHostProblem({ ...base, port: 0 }, false)).toMatch(/port/);
  });

  it('certificate details, reason sentences, names and dates', () => {
    const untrusted = {
      host: HOST,
      port: 21,
      fingerprint256: 'AB:CD',
      subject: 'CN=ftp.lighthouse.example',
      issuer: 'CN=ftp.lighthouse.example',
      validFrom: '2026-09-01T00:00:00.000Z',
      validTo: '2027-09-01T00:00:00.000Z',
      reason: 'self-signed',
    };
    expect(certificateDetailsOf({ code: 'FTP_TLS_UNTRUSTED', details: untrusted })).toEqual(untrusted);
    expect(certificateDetailsOf({ code: 'FTP_TLS_UNTRUSTED', details: { ...untrusted, reason: 'made-up' } })).not.toHaveProperty('reason');
    expect(certificateDetailsOf({ code: 'FTP_TLS_PIN_MISMATCH', details: { host: HOST, port: 990, expectedFingerprint256: 'AA', fingerprint256: 'BB' } })).toEqual({
      host: HOST,
      port: 990,
      expectedFingerprint256: 'AA',
      fingerprint256: 'BB',
    });
    expect(certificateDetailsOf({ code: 'FTP_AUTH_FAILED', details: untrusted })).toBeUndefined();
    expect(certificateDetailsOf({ code: 'FTP_TLS_UNTRUSTED' })).toBeUndefined();
    expect(tlsReasonText({ host: HOST, reason: 'self-signed' })).toMatch(/self-signed/);
    expect(tlsReasonText({ host: HOST, reason: 'hostname-mismatch' })).toContain(HOST);
    expect(tlsReasonText({ host: HOST, reason: 'expired', validTo: '2025-01-31T12:00:00Z' })).toBe('The certificate expired on Jan 31, 2025.');
    expect(tlsReasonText({ host: HOST, reason: 'not-yet-valid', validFrom: '2030-02-01T00:00:00Z' })).toMatch(/Feb 1, 2030/);
    expect(tlsReasonText({ host: HOST, reason: 'untrusted-ca' })).toMatch(/authority/);
    expect(shortDate('nope')).toBe('nope');
    expect(certName('CN=ftp.lighthouse.example, O=Lighthouse Keepers')).toBe('ftp.lighthouse.example (Lighthouse Keepers)');
    expect(certName('C=CA\nO=Demo Trust\nCN=Demo Trust R3')).toBe('Demo Trust R3 (Demo Trust)');
    expect(certName(undefined)).toBeUndefined();
  });
});

describe('FTP form validation (IPC + main)', () => {
  it('IPC refuses malformed drafts, passwords, references and trust targets before the service', async () => {
    const t = await createTestService({ sites: sites() });
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft({ port: 0 })]));
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft({ root: 'public_html' })]));
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft({ host: 'a b' })]));
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft({ security: 'sftp' as never })]));
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', { ...draft(), security: undefined }]));
    // The renderer never sends a keychain: reference, and never a password inside the draft.
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft({ secret: { kind: 'op', ref: 'keychain:navette.sftp/someone@x:22' } })]));
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', { ...draft(), password: PASSWORD }]));
    invalid(await dispatch(t.service, 'environments.saveFtpPassword', [{ user: 'keeper', host: HOST, password: PASSWORD }])); // the port is required
    invalid(await dispatch(t.service, 'environments.saveFtpPassword', [{ user: 'kee per', host: HOST, port: 21, password: PASSWORD }]));
    // Trust: an id main issued only, with the explicit flag; never a host, port or fingerprint.
    invalid(await dispatch(t.service, 'environments.trustFtpCertificate', ['site_acme', { testId: 'ftptest_x' }]));
    invalid(await dispatch(t.service, 'environments.trustFtpCertificate', ['site_acme', { testId: 'ftptest_x' }, { confirmed: false }]));
    invalid(await dispatch(t.service, 'environments.trustFtpCertificate', ['site_acme', { testId: 'ftptest_x', fingerprint256: 'AB:CD' }, { confirmed: true }]));
    invalid(await dispatch(t.service, 'environments.trustFtpCertificate', ['site_acme', { host: HOST, port: 21 }, { confirmed: true }]));
    invalid(await dispatch(t.service, 'environments.trustFtpCertificate', ['site_acme', { envId: 'env_ftp' }, { confirmed: true }]));
    await rejectsWith(t.service.environments.trustFtpCertificate('site_acme', { testId: 'ftptest_x' }, { confirmed: false } as never), 'CONFIRMATION_REQUIRED');
    const ok = await dispatch(t.service, 'environments.saveFtpPassword', [{ user: 'keeper', host: HOST, port: 990, password: PASSWORD }]);
    expect(ok).toEqual({ ok: true, value: { secretRef: `keychain:navette.ftp/keeper@${HOST}:990` } });
  });

  it('main reports plain FTP, https and root rules with core’s codes', async () => {
    const t = await createTestService({ sites: sites() });
    const test = (d: FtpDraft) => t.service.environments.testFtp('site_acme', d);
    await rejectsWith(test(draft({ security: 'plain' })), 'FTP_INSECURE');
    await rejectsWith(test(draft({ security: 'plain', protected: true })), 'FTP_INSECURE');
    await rejectsWith(test(draft({ publicUrl: 'http://lighthouse.example' })), 'FTP_INSECURE_HTTP');
    await rejectsWith(test(draft({ root: '/public_html/../../etc' })), 'FTP_UNSAFE_ROOT');
    expect((await test(draft({ security: 'plain', allowInsecureFtp: true }))).tls).toEqual({ security: 'plain', trust: 'none' });
    expect(t.ftp.pinned).toEqual({}); // a test never pins
  });

  it('stored FTP environments: plain FTP, https and the password reference are checked before anything is written', () => {
    const check = (env: Environment, before?: Environment, plainFtpConfirmed?: boolean) => {
      try {
        assertFtpEnvironment(env, before, { plainFtpConfirmed });
        return undefined;
      } catch (err) {
        return (err as NavetteError).code;
      }
    };
    expect(check(ftpEnv())).toBeUndefined();
    expect(check(ftpEnv({}, { security: 'plain' }))).toBe('FTP_INSECURE');
    expect(check(ftpEnv({}, { security: 'plain', allowInsecureFtp: true }))).toBeUndefined();
    // T121: protected environments too, once opted in (production is protected by default) and, T127, confirmed for this server.
    expect(check(ftpEnv({ name: 'production' }, { security: 'plain', allowInsecureFtp: true }), undefined, true)).toBeUndefined();
    expect(check(ftpEnv({ protected: true }, { security: 'plain', allowInsecureFtp: true }), undefined, true)).toBeUndefined();
    expect(check(ftpEnv({ protected: true }, { security: 'plain', allowInsecureFtp: true }))).toBe('FTP_INSECURE');
    expect(check(ftpEnv({ protected: true }, { security: 'plain' }))).toBe('FTP_INSECURE');
    expect(check(ftpEnv({}, { publicUrl: 'http://lighthouse.example' }))).toBe('FTP_INSECURE_HTTP');
    expect(check(ftpEnv({}, { root: '/a/../b' }))).toBe('FTP_UNSAFE_ROOT');
    // Navette's Keychain item for exactly this user, host and port (990 by default for implicit FTPS).
    expect(check(ftpEnv({}, { secretRef: `keychain:navette.ftp/keeper@${HOST}:21` }))).toBeUndefined();
    expect(check(ftpEnv({}, { security: 'ftps-implicit', secretRef: `keychain:navette.ftp/keeper@${HOST}:990` }))).toBeUndefined();
    expect(check(ftpEnv({}, { security: 'ftps-implicit', secretRef: `keychain:navette.ftp/keeper@${HOST}:21` }))).toBe('FTP_ENV_INVALID');
    expect(check(ftpEnv({}, { secretRef: `keychain:navette.sftp/keeper@${HOST}:21` }))).toBe('FTP_ENV_INVALID');
    expect(check(ftpEnv({}, { secretRef: 'keychain:navette.wpengine.api/someone' }))).toBe('FTP_ENV_INVALID');
    // A reference set elsewhere (CLI) is kept while the server is unchanged.
    const custom = ftpEnv({}, { secretRef: 'keychain:lighthouse-ftp/keeper' });
    expect(check(custom, custom)).toBeUndefined();
    expect(check(ftpEnv({}, { secretRef: 'keychain:lighthouse-ftp/keeper', host: 'ftp2.lighthouse.example' }), custom)).toBe('FTP_ENV_INVALID');
    // Other host types are not this rule's business.
    expect(check({ id: 'e', name: 'staging', host: { type: 'ssh', host: 'h', user: 'u', root: '/r' } })).toBeUndefined();
  });
});

describe('FTP password: Keychain only, never leaks', () => {
  it('is not in results, jobs, events nor errors; a backend that echoes it is masked', async () => {
    const t = await createTestService({ sites: sites() });
    const saved = await t.service.environments.saveFtpPassword({ user: 'keeper', host: HOST, port: 21, password: PASSWORD });
    expect(saved).toEqual({ secretRef: `keychain:navette.ftp/keeper@${HOST}:21` });
    expect(t.ftp.keychainItems).toEqual([`navette.ftp/keeper@${HOST}:21`]);
    const result = await t.service.environments.testFtp('site_acme', draft({ secret: { kind: 'keychain' } }), { password: PASSWORD });
    expect(result.tls.trust).toBe('ca');
    await rejectsWith(t.service.environments.testFtp('site_acme', draft({ user: 'invalid-keeper', secret: { kind: 'keychain' } }), { password: PASSWORD }), 'FTP_AUTH_FAILED');
    const jobs = t.service.hub.list();
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify([saved, result, jobs, jobs.map((j) => t.service.hub.events(j.id))])).not.toContain(PASSWORD);
    const bad = await dispatch(t.service, 'environments.saveFtpPassword', [{ user: 'keeper', host: HOST, port: 21, password: `${PASSWORD}\n` }]);
    invalid(bad);
    expect(JSON.stringify(bad)).not.toContain(PASSWORD);

    const echo: FtpBackend = {
      test: (_h: FtpTestHost, o: FtpConnectionTestOptions) => Promise.reject(new NavetteError('FTP_AUTH_FAILED', `530 password ${o.password ?? ''} refused`)),
      pinCertificate: () => Promise.resolve(),
      forgetPin: () => Promise.resolve(false),
      keychainSetPassword: (_s, _a, p) => Promise.reject(new NavetteError('SECRET_KEYCHAIN_DENIED', `security: could not add ${p}`)),
      keychainDeletePassword: () => Promise.resolve(false),
    };
    const e = await createTestService({ sites: sites(), ftp: () => echo });
    const err = await rejectsWith(e.service.environments.testFtp('site_acme', draft({ secret: { kind: 'keychain' } }), { password: PASSWORD }), 'FTP_AUTH_FAILED');
    expect(err.message).not.toContain(PASSWORD);
    const job = e.service.hub.list().find((j) => j.kind === 'ftp.test')!;
    expect(JSON.stringify([job, e.service.hub.events(job.id)])).not.toContain(PASSWORD);
    const kc = await rejectsWith(e.service.environments.saveFtpPassword({ user: 'keeper', host: HOST, port: 21, password: PASSWORD }), 'SECRET_KEYCHAIN_DENIED');
    expect(kc.message).not.toContain(PASSWORD);
    expect(kc.message).toContain('***');
  });

  it('Navette’s FTP Keychain accounts are found across all sites, apart from SFTP ones', () => {
    const site = (envs: Environment[]): Site => ({ ...siteInput({ sitesDir: '/s' } as never, 'acme', envs) }) as Site;
    const all = [
      site([ftpEnv({}, { secretRef: `keychain:navette.ftp/keeper@${HOST}:21` }), ftpEnv({ id: 'e2' }, { secretRef: 'op://Private/Lighthouse FTP/password' })]),
      site([
        ftpEnv({ id: 'e3' }, { secretRef: `keychain:navette.ftp/keeper@${HOST}:990` }),
        { id: 'e4', name: 'dev', host: { type: 'sftp', host: HOST, user: 'keeper', root: '/r', publicUrl: 'https://x.example', secretRef: `keychain:navette.sftp/keeper@${HOST}:22` } },
        ftpEnv({ id: 'e5' }, { secretRef: 'keychain:lighthouse-ftp/keeper' }),
      ]),
    ];
    expect([...navetteFtpAccounts(all)].sort()).toEqual([`keeper@${HOST}:21`, `keeper@${HOST}:990`]);
    expect([...navetteSftpAccounts(all)]).toEqual([`keeper@${HOST}:22`]);
  });
});

describe('Test Connection on the demo backend', () => {
  it('TLS state, login and root checks; connection, TLS, auth and secret failures', async () => {
    const t = await createTestService({ sites: sites() });
    const test = (d: Partial<FtpDraft> = {}, o = {}) => t.service.environments.testFtp('site_acme', draft(d), o);
    const ok = await test();
    expect(ok).toMatchObject({ tls: { security: 'ftps-explicit', trust: 'ca', protocol: 'TLSv1.3' }, root: { path: '/public_html', exists: true, looksLikeWordPress: true }, demo: true });
    expect(ok.tls.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect((await test({ security: 'ftps-implicit' })).tls.security).toBe('ftps-implicit');
    expect((await test({ root: '/srv/empty' })).root).toEqual({ path: '/srv/empty', exists: true, looksLikeWordPress: false, found: ['wp-content'] });
    expect((await test({ root: '/srv/missing' })).root).toMatchObject({ exists: false });
    await rejectsWith(test({ user: 'invalid-user' }), 'FTP_AUTH_FAILED');
    await rejectsWith(test({ secret: { kind: 'keychain' } }, { password: 'wrong-password' }), 'FTP_AUTH_FAILED');
    await rejectsWith(test({ host: 'unreachable.lighthouse.example' }), 'FTP_CONNECT_FAILED');
    await rejectsWith(test({ host: 'notls.lighthouse.example' }), 'FTP_TLS_UNSUPPORTED');
    await rejectsWith(test({ secret: { kind: 'op', ref: 'op://Private/Lighthouse FTP/pasword' } }), 'SECRET_NOT_FOUND');
    await rejectsWith(test({ secret: { kind: 'keychain' } }), 'SECRET_NOT_FOUND'); // never saved
    expect(t.service.hub.list().every((j) => j.kind === 'ftp.test')).toBe(true);
  });

  it('suggested WordPress roots below a root that isn’t WordPress (T99), and the data-connection errors (T98, T99)', async () => {
    const t = await createTestService({ sites: sites() });
    const test = (d: Partial<FtpDraft> = {}) => t.service.environments.testFtp('site_acme', draft(d));
    expect((await test({ root: '/' })).root).toEqual({ path: '/', exists: true, looksLikeWordPress: false, found: [], suggestedRoots: ['/public_html'] });
    expect((await test({ root: '/home/account' })).root.suggestedRoots).toEqual(['/home/account/public_html', '/home/account/www']);
    expect((await test()).root).not.toHaveProperty('suggestedRoots');
    const reuse = await rejectsWith(test({ host: 'noreuse.lighthouse.example' }), 'FTP_TLS_SESSION_REUSE');
    expect(reuse.message).toMatch(/requires TLS session reuse/);
    const mismatch = await rejectsWith(test({ host: 'intercepted.lighthouse.example' }), 'FTP_TLS_DATA_MISMATCH');
    // Never offered for trusting: no certificate details, no trust id; only what the test used as the password (T105).
    expect(certificateDetailsOf(mismatch)).toBeUndefined();
    // …and the test's job, whose saved log is its Show Log (T112).
    expect(mismatch.details).toEqual({ secret: { provider: '1password', value: 'ok' }, testJobId: expect.stringMatching(/^job_\w+$/) });
    // Plain FTP has no data-connection TLS to check.
    expect((await test({ host: 'intercepted.lighthouse.example', security: 'plain', allowInsecureFtp: true })).tls.trust).toBe('none');
  });

  it('NAVETTE_DEMO_FTP=session-reuse / data-mismatch fail the listing after the login, previews included', async () => {
    for (const [mode, code] of [
      ['session-reuse', 'FTP_TLS_SESSION_REUSE'],
      ['data-mismatch', 'FTP_TLS_DATA_MISMATCH'],
    ] as const) {
      const t = await createTestService({ sites: sites([ftpEnv()]), ftpEnv: { NAVETTE_DEMO_FTP: mode } });
      await rejectsWith(t.service.environments.testFtp('site_acme', draft()), code);
      await rejectsWith(t.ftp.preflight(ftpEnv()), code);
      // The login comes first: a refused password is still FTP_AUTH_FAILED.
      await rejectsWith(t.service.environments.testFtp('site_acme', draft({ user: 'invalid-keeper' })), 'FTP_AUTH_FAILED');
    }
  });

  it('the Keychain item a test uses: typed password, else Navette’s item for this user, host and port', async () => {
    const seen: Array<[string | undefined, number | undefined]> = [];
    const t = await createTestService({
      sites: sites(),
      ftp: (demo) => ({ ...bind(demo), test: (h) => (seen.push([h.secretRef, h.port]), Promise.resolve({ tls: { security: 'ftps-explicit', trust: 'ca' }, root: { path: h.root, exists: true, looksLikeWordPress: true, found: [] } })) }),
    });
    await t.service.environments.testFtp('site_acme', draft({ secret: { kind: 'keychain' } }));
    await t.service.environments.testFtp('site_acme', draft({ secret: { kind: 'keychain' }, security: 'ftps-implicit' }));
    await t.service.environments.testFtp('site_acme', draft({ secret: { kind: 'keychain' } }), { password: PASSWORD });
    expect(seen).toEqual([
      [`keychain:navette.ftp/keeper@${HOST}:21`, undefined],
      [`keychain:navette.ftp/keeper@${HOST}:990`, undefined],
      [undefined, undefined],
    ]);
  });
});

/** The demo backend's methods bound (spread into a partial fake). */
function bind(demo: DemoFtp): FtpBackend {
  return {
    test: (h, o) => demo.test(h, o),
    pinCertificate: (f, h, p, fp) => demo.pinCertificate(f, h, p, fp),
    forgetPin: (f, h, p) => demo.forgetPin(f, h, p),
    keychainSetPassword: (s, a, p) => demo.keychainSetPassword(s, a, p),
    keychainDeletePassword: (s, a) => demo.keychainDeletePassword(s, a),
  };
}

describe('Trust This Certificate', () => {
  it('an untrusted certificate shows its details; trusting pins the fingerprint main saw, once, for this site only', async () => {
    const t = await createTestService({ sites: sites(), ftpEnv: { NAVETTE_DEMO_FTP: 'self-signed' } });
    const test = (d: Partial<FtpDraft> = {}) => t.service.environments.testFtp('site_acme', draft(d));
    const err = await rejectsWith(test(), 'FTP_TLS_UNTRUSTED');
    const d = certificateDetailsOf(err)!;
    expect(d).toMatchObject({ host: HOST, port: 21, subject: `CN=${HOST}`, issuer: `CN=${HOST}`, reason: 'self-signed', validTo: '2027-09-01T00:00:00.000Z' });
    expect(d.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(d.testId).toMatch(/^ftptest_/);
    expect(t.ftp.pinned).toEqual({}); // no trust on first use
    await rejectsWith(test(), 'FTP_TLS_UNTRUSTED');
    // Another site cannot use this id; an unknown id is refused.
    await rejectsWith(t.service.environments.trustFtpCertificate('site_beta', { testId: d.testId! }, { confirmed: true }), 'FTP_TEST_EXPIRED');
    await rejectsWith(t.service.environments.trustFtpCertificate('site_acme', { testId: 'ftptest_unknown' }, { confirmed: true }), 'FTP_TEST_EXPIRED');
    const trusted = await dispatch(t.service, 'environments.trustFtpCertificate', ['site_acme', { testId: d.testId! }, { confirmed: true }]);
    expect(trusted).toEqual({ ok: true, value: { fingerprint256: d.fingerprint256, replaced: false } });
    expect(t.ftp.pinned).toEqual({ [`${HOST}:21`]: d.fingerprint256 });
    await rejectsWith(t.service.environments.trustFtpCertificate('site_acme', { testId: d.testId! }, { confirmed: true }), 'FTP_TEST_EXPIRED'); // single use
    expect((await test()).tls).toMatchObject({ trust: 'pinned', fingerprint256: d.fingerprint256 });
    // The pin is per host and port: implicit FTPS on 990 is another certificate to trust.
    await rejectsWith(test({ security: 'ftps-implicit' }), 'FTP_TLS_UNTRUSTED');
  });

  it('a changed certificate shows both fingerprints; trusting replaces the pin', async () => {
    const vars: NodeJS.ProcessEnv = {};
    const t = await createTestService({ sites: sites(), ftpEnv: vars });
    const test = () => t.service.environments.testFtp('site_acme', draft());
    vars.NAVETTE_DEMO_FTP = 'cert-changed';
    const err = await rejectsWith(test(), 'FTP_TLS_PIN_MISMATCH');
    const d = certificateDetailsOf(err)!;
    expect(d.expectedFingerprint256).toBe(t.ftp.pinned[`${HOST}:21`]);
    expect(d.fingerprint256).not.toBe(d.expectedFingerprint256);
    expect(d.testId).toMatch(/^ftptest_/);
    expect(await t.service.environments.trustFtpCertificate('site_acme', { testId: d.testId! }, { confirmed: true })).toEqual({ fingerprint256: d.fingerprint256, replaced: true });
    expect((await test()).tls).toMatchObject({ trust: 'pinned', fingerprint256: d.fingerprint256 });
  });

  it('details sent to the renderer use main’s own host and port, not the error’s', async () => {
    const t = await createTestService({
      sites: sites(),
      ftp: (demo) => ({
        ...bind(demo),
        test: () => Promise.reject(new NavetteError('FTP_TLS_UNTRUSTED', 'untrusted', { details: { host: 'elsewhere.example', port: 2121, fingerprint256: 'AA:BB', reason: 'untrusted-ca' } })),
      }),
    });
    const err = await rejectsWith(t.service.environments.testFtp('site_acme', draft({ port: 2100 })), 'FTP_TLS_UNTRUSTED');
    expect(certificateDetailsOf(err)).toMatchObject({ host: HOST, port: 2100, fingerprint256: 'AA:BB' });
    const r = await t.service.environments.trustFtpCertificate('site_acme', { testId: certificateDetailsOf(err)!.testId! }, { confirmed: true });
    expect(r).toEqual({ fingerprint256: 'AA:BB', replaced: false });
    expect(t.ftp.pinned).toEqual({ [`${HOST}:2100`]: 'AA:BB' });
  });
});

describe('stored FTP environments', () => {
  it('saves through sites.update; Keychain items are not orphaned across sites', async () => {
    const t = await createTestService({ sites: sites([]) });
    const save = (port: number) => t.service.environments.saveFtpPassword({ user: 'keeper', host: HOST, port, password: PASSWORD });
    const a = await save(21);
    const env = (extra: Partial<FtpHost>) => ({ name: 'staging', host: ftpHost(extra) });
    await t.service.sites.update('site_acme', { addEnvironments: [env({ secretRef: a.secretRef })] });
    await t.service.sites.update('site_beta', { addEnvironments: [env({ secretRef: a.secretRef })] });
    const [acmeEnv] = (await t.registry.getSite('site_acme'))!.environments;
    const [betaEnv] = (await t.registry.getSite('site_beta'))!.environments;
    expect(t.ftp.keychainItems).toEqual([`navette.ftp/keeper@${HOST}:21`]);
    // acme switches to implicit FTPS (port 990, password typed again): beta still uses the :21 item.
    const b = await save(990);
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: acmeEnv!.id, patch: { host: ftpHost({ security: 'ftps-implicit', secretRef: b.secretRef }) } }] });
    expect(t.ftp.keychainItems.sort()).toEqual([`navette.ftp/keeper@${HOST}:21`, `navette.ftp/keeper@${HOST}:990`]);
    await t.service.sites.update('site_beta', { updateEnvironments: [{ id: betaEnv!.id, patch: { host: ftpHost() } }] });
    expect(t.ftp.keychainItems).toEqual([`navette.ftp/keeper@${HOST}:990`]);
    await t.service.sites.update('site_acme', { removeEnvironments: [acmeEnv!.id] });
    expect(t.ftp.keychainItems).toEqual([]);
    expect(JSON.stringify(await t.registry.listSites())).not.toContain(PASSWORD);
  });

  it('plain FTP on a protected environment once opted in (T121) and confirmed (T127), and Protection turned on over plain FTP', async () => {
    const t = await createTestService({ sites: sites([ftpEnv({}, { security: 'plain', allowInsecureFtp: true })]) });
    await t.service.sites.update('site_acme', { addEnvironments: [{ name: 'production', host: ftpHost({ security: 'plain', allowInsecureFtp: true }) }], plainFtpConfirmed: true });
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_ftp', patch: { protected: true } }], plainFtpConfirmed: true });
    expect((await t.registry.getSite('site_acme'))!.environments).toHaveLength(2);
  });

  it('previews: an untrusted certificate fails with its details and a trust id; after trusting, the bridge note and the plain-FTP line', async () => {
    const t = await createTestService({ sites: sites([ftpEnv()]), running: ['site_acme'], ftpEnv: { NAVETTE_DEMO_FTP: 'self-signed' } });
    const req = { siteId: 'site_acme', envId: 'env_ftp', direction: 'pull' as const, files: { paths: ['wp-content'] }, db: { mode: 'full' as const } };
    const err = await rejectsWith(t.service.sync.plan(req), 'FTP_TLS_UNTRUSTED');
    const d = certificateDetailsOf(err)!;
    expect(d).toMatchObject({ host: HOST, port: 21 });
    await rejectsWith(t.service.sync.tables({ siteId: 'site_acme', envId: 'env_ftp', direction: 'pull' }), 'FTP_TLS_UNTRUSTED');
    await t.service.environments.trustFtpCertificate('site_acme', { testId: d.testId! }, { confirmed: true });
    const plan = await t.service.sync.plan(req);
    expect(plan.transport.kind).toBe('ftp');
    expect(bridgeLine(plan)).toMatch(/temporary PHP file .* always deletes/);
    // The red "FTP (not encrypted)" line (T121): core's securityWarnings where the plan has some, else the environment.
    expect(plainFtpShown(plan, ftpEnv())).toBe(false);
    expect(plainFtpShown(plan, ftpEnv({}, { security: 'plain', allowInsecureFtp: true }))).toBe(true);
  });
});

describe('error mapping', () => {
  const codes = [
    'FTP_CONNECT_FAILED',
    'FTP_AUTH_FAILED',
    'FTP_TLS_UNSUPPORTED',
    'FTP_TLS_UNTRUSTED',
    'FTP_TLS_PIN_MISMATCH',
    'FTP_TLS_PINS_INVALID',
    'FTP_INSECURE',
    'FTP_INSECURE_HTTP',
    'FTP_UNSAFE_ROOT',
    'FTP_DISCONNECTED',
    'FTP_LIST_UNSUPPORTED',
    'FTP_LIST_FAILED',
    'FTP_TLS_SESSION_REUSE',
    'FTP_TLS_DATA_MISMATCH',
  ];

  it('every FTP code has a plain title and fix (never the raw code); bridge and secret codes name FTP', () => {
    const titles = new Set<string>();
    for (const code of codes) {
      const p = ftpProblem(code);
      expect(p, code).toBeDefined();
      expect(p!.title).not.toMatch(/[A-Z]{3,}_/);
      expect(p!.fix).not.toMatch(/[A-Z]{3,}_[A-Z]/);
      expect(p!.fix.endsWith('.'), code).toBe(true);
      titles.add(p!.title);
      expect(syncProblem(code)).toEqual(p);
      expect(syncProblem(code, 'ftp')).toEqual(p);
    }
    expect(titles.size).toBe(codes.length);
    expect(ftpProblem('BRIDGE_NOT_DELETED')!.fix).toMatch(/over FTP\.$/);
    expect(syncProblem('BRIDGE_NOT_DELETED', 'ftp')!.fix).toMatch(/over FTP\.$/);
    expect(syncProblem('BRIDGE_NOT_DELETED', 'sftp')!.fix).toMatch(/over SFTP\.$/);
    expect(ftpProblem('SECRET_NOT_FOUND', 'op')!.title).toMatch(/1Password/);
    expect(ftpProblem('SFTP_AUTH_FAILED')).toBeUndefined();
    expect(ftpProblem(undefined)).toBeUndefined();
  });

  it('the data-connection errors in plain words: session reuse, and a different certificate that is never trusted', () => {
    expect(ftpProblem('FTP_TLS_SESSION_REUSE')).toEqual({
      title: 'The server refused the encrypted transfer connection',
      fix: 'It requires each file transfer to reuse the login connection’s encryption session, and Navette couldn’t. Ask your host whether that requirement can be relaxed for your account, or use SFTP.',
    });
    const mismatch = ftpProblem('FTP_TLS_DATA_MISMATCH')!;
    expect(mismatch.title).toBe('The transfer connection presented a different certificate');
    expect(mismatch.fix).toMatch(/another certificate than the login connection/);
    expect(mismatch.fix).toMatch(/intercepting/);
    expect(mismatch.fix).toMatch(/never trusts it automatically/);
    expect(mismatch.fix).not.toMatch(/trust it in|Trust This/);
    // Its details are never read as a certificate to pin.
    const details = { host: HOST, port: 21, controlFingerprint256: 'AA:BB', dataFingerprint256: 'CC:DD' };
    expect(certificateDetailsOf({ code: 'FTP_TLS_DATA_MISMATCH', details })).toBeUndefined();
    expect(certificateDetailsOf({ code: 'FTP_TLS_DATA_MISMATCH', details: { ...details, fingerprint256: 'CC:DD' } })).toBeUndefined();
  });

  it('a plain-FTP warning core puts in a plan is not shown twice', () => {
    const plan = { direction: 'pull', env: { name: 'staging', protected: false }, warnings: [core.PLAIN_FTP_WARNING, 'Something else'], transport: { kind: 'ssh', label: 'x' } };
    expect(planWarnings(plan as never).map((w) => w.message)).toEqual(['Something else']);
  });

  it('core’s FTP "home host differs" blocker reads as the SFTP one', () => {
    const blocker = core.ftpHomeHostBlocker(ftpHost(), 'https://other.example');
    expect(blocker).toBeDefined();
    expect(blockerText(blocker!)).toMatch(/belongs to other\.example, not to lighthouse\.example/);
  });
});

describe('real adapter (fakes: no connection, no `security`)', () => {
  it('calls core’s test with Navette’s pins file, the Protection flag and the typed password; pins and Keychain through core', async () => {
    const calls: Array<[string, ...unknown[]]> = [];
    const backend = createRealFtpBackend({
      testFtpConnection: (host, o) => {
        calls.push(['test', host, { ...o, signal: !!o.signal }]);
        return Promise.reject(new NavetteError('FTP_TLS_UNTRUSTED', 'untrusted', { details: { host: HOST, port: 990, fingerprint256: 'AA:BB', reason: 'self-signed' } }));
      },
      pinFtpTlsCertificate: (file, host, port, fp) => (calls.push(['pin', file, host, port, fp]), Promise.resolve()),
      forgetFtpTlsPin: (file, host, port) => (calls.push(['forget', file, host, port]), Promise.resolve(true)),
      keychainSetPassword: (s, a) => (calls.push(['set', s, a]), Promise.resolve()),
      keychainDeletePassword: (s, a) => (calls.push(['delete', s, a]), Promise.resolve(true)),
    });
    const t = await createTestService({ sites: sites(), ftp: () => backend });
    const pins = path.join(t.fx.dataDir, 'ftp_tls_pins.json');
    const err = await rejectsWith(
      t.service.environments.testFtp('site_acme', draft({ security: 'ftps-implicit', protected: true, secret: { kind: 'keychain' } }), { password: PASSWORD }),
      'FTP_TLS_UNTRUSTED',
    );
    const [, host, o] = calls[0] as [string, FtpTestHost, Record<string, unknown>];
    expect(host).toEqual({ type: 'ftp', host: HOST, user: 'keeper', root: '/public_html', publicUrl: 'https://lighthouse.example', security: 'ftps-implicit' }); // no secretRef: the typed password
    expect(o).toEqual({ tlsPinsFile: pins, protected: true, password: PASSWORD, signal: true });
    await t.service.environments.trustFtpCertificate('site_acme', { testId: certificateDetailsOf(err)!.testId! }, { confirmed: true });
    expect(calls[1]).toEqual(['pin', pins, HOST, 990, 'AA:BB']);
    await t.service.environments.saveFtpPassword({ user: 'keeper', host: HOST, port: 990, password: PASSWORD });
    expect(calls[2]).toEqual(['set', 'navette.ftp', `keeper@${HOST}:990`]);
  });

  it('syncs check FTPS certificates against the same pins file (core’s TransportOptions.ftp)', () => {
    expect(transportOptions(undefined, undefined, '/d/ftp_tls_pins.json')).toEqual({ transportOptions: { ftp: { tlsPinsFile: '/d/ftp_tls_pins.json' } } });
    expect(transportOptions(undefined, '/d/k.json', '/d/p.json')).toEqual({
      transportOptions: { sftp: { knownHostsFile: '/d/k.json' }, ftp: { tlsPinsFile: '/d/p.json' } },
    });
  });

  it('defaults to core’s testFtpConnection (rules checked before any connection: nothing is contacted here)', async () => {
    const real = createRealFtpBackend();
    const t = await createTestService({ sites: sites() });
    const opts = { tlsPinsFile: path.join(t.fx.dataDir, 'ftp_tls_pins.json'), protected: false };
    const host: FtpTestHost = { type: 'ftp', host: 'ftp.lighthouse.invalid', user: 'keeper', root: '/public_html', publicUrl: 'https://lighthouse.example' };
    await rejectsWith(real.test({ ...host, root: '/a/../etc' }, opts), 'FTP_UNSAFE_ROOT');
    await rejectsWith(real.test({ ...host, publicUrl: 'http://lighthouse.example' }, opts), 'FTP_INSECURE_HTTP');
    // Engine T120: plain FTP needs the host's opt-in, protected or not; with it, a protected environment gets past the
    // rules too (then fails here for want of a password: nothing is contacted).
    await rejectsWith(real.test({ ...host, security: 'plain' }, { ...opts, protected: true }), 'FTP_INSECURE');
    await rejectsWith(real.test({ ...host, security: 'plain', allowInsecureFtp: true }, { ...opts, protected: true }), 'SECRET_REF_INVALID');
    await rejectsWith(real.test(host, opts), 'SECRET_REF_INVALID');
  });
});
