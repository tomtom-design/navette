/*
 * 1Password references with ?account= (T105, core T97): the form's validator agrees with core's parser,
 * "Use <account>" rewrites the reference (an existing account replaced, other parameters kept), the lines a
 * connection test shows about its password (never the value), SECRET_OP_ACCOUNT_REQUIRED in plain words,
 * and main passing the accounts and the password's status to the renderer (demo backends, NAVETTE_DEMO_OP).
 */
import * as core from '@navette/core';
import type { NavetteError } from '@navette/core';
import type { Environment, FtpHost, SftpHost, SyncRequest } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DEMO_OP_ACCOUNTS } from '../src/main/service/demo/op.js';
import { rendererJobError } from '../src/main/service/sftp.js';
import { ftpProblem } from '../src/shared/ftp.js';
import type { FtpDraft } from '../src/shared/ftp.js';
import {
  connectionSecretOf,
  hostWithOpAccount,
  isOpRef,
  OP_ACCOUNT_PROBLEM,
  OP_ACCOUNT_RE,
  opAccountProblem,
  opAccountsOf,
  opRefAccount,
  opRefCheck,
  opRefProblem,
  secretErrorDetails,
  secretSourceText,
  secretValueWarning,
  withOpAccount,
} from '../src/shared/op-ref.js';
import { isOpRef as sftpIsOpRef, sftpProblem, sftpSecretProblem } from '../src/shared/sftp.js';
import type { SftpDraft } from '../src/shared/sftp.js';
import { syncProblem } from '../src/shared/sync-view.js';
import { isOpRef as wpeIsOpRef, passwordRefProblem, userRefProblem, wpeProblem } from '../src/shared/wpe.js';
import { createTestService, siteInput } from './helpers.js';

const REF = 'op://Private/Harbor SFTP/password';
const FTP_REF = 'op://Private/Lighthouse FTP/password';
const PASSWORD = 'Tr0ub4dor-&-3-harbor';

const sftpHost = (extra: Partial<SftpHost> = {}): SftpHost => ({
  type: 'sftp',
  host: 'files.harbor.example',
  user: 'harbor',
  root: '/var/www/harbor',
  secretRef: REF,
  publicUrl: 'https://harbor.example',
  ...extra,
});
const ftpHost = (extra: Partial<FtpHost> = {}): FtpHost => ({
  type: 'ftp',
  host: 'ftp.lighthouse.example',
  user: 'keeper',
  root: '/public_html',
  secretRef: FTP_REF,
  publicUrl: 'https://lighthouse.example',
  ...extra,
});
const sftpDraft = (ref = REF, extra: Partial<SftpDraft> = {}): SftpDraft => ({
  host: 'files.harbor.example',
  user: 'harbor',
  root: '/var/www/harbor',
  publicUrl: 'https://harbor.example',
  protected: false,
  secret: { kind: 'op', ref },
  ...extra,
});
const ftpDraft = (ref = FTP_REF, extra: Partial<FtpDraft> = {}): FtpDraft => ({
  host: 'ftp.lighthouse.example',
  user: 'keeper',
  root: '/public_html',
  publicUrl: 'https://lighthouse.example',
  security: 'ftps-explicit',
  protected: false,
  secret: { kind: 'op', ref },
  ...extra,
});

const ENVS: Environment[] = [
  { id: 'env_sftp', name: 'staging', url: 'https://harbor.example', host: sftpHost() },
  { id: 'env_ftp', name: 'development', url: 'https://lighthouse.example', host: ftpHost() },
];
const sites = (fx: Parameters<typeof siteInput>[0]) => [siteInput(fx, 'acme', ENVS)];

async function rejectsWith(p: Promise<unknown>, code: string): Promise<NavetteError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, `expected ${code}`).toBeInstanceOf(Error);
  expect((err as NavetteError).code).toBe(code);
  return err as NavetteError;
}

describe('the reference field accepts ?account= (core’s rule)', () => {
  const refs = [
    REF,
    'op://Private/Harbor SFTP/section/password',
    `${REF}?account=my`,
    `${REF}?account=studio`,
    `${REF}?account=example.1password.com`,
    `${REF}?account=AB12CD34EF`,
    `${REF}?attribute=otp`,
    `${REF}?attribute=otp&account=my`,
    `${REF}?account=my&attribute=otp`,
    `${REF}?account=`,
    `${REF}?account`,
    `${REF}?account=-my`,
    `${REF}?account=.my`,
    `${REF}?account=my team`,
    `${REF}?account=my_team`,
    `${REF}?account=my/team`,
    `${REF}?account=my&account=studio`,
    `${REF}?account=my&account=my`,
    `${REF}?account=${'a'.repeat(256)}`,
    'op://Private/Harbor SFTP',
    'op://a//c?account=my',
    'keychain:navette.sftp/harbor@files.harbor.example:22',
    'hunter2',
  ];

  it('accepts and refuses exactly what core’s parser does; the account rule is core’s', () => {
    expect(OP_ACCOUNT_RE.source).toBe(core.OP_ACCOUNT_RE.source);
    for (const r of refs) {
      const coreOk = r.startsWith('op://') && core.isSecretRef(r);
      expect(isOpRef(r), r).toBe(coreOk);
      // The SFTP / FTP form and Settings › Hosting share it.
      expect(sftpIsOpRef(r), r).toBe(coreOk);
      expect(wpeIsOpRef(r), r).toBe(coreOk);
      if (coreOk) {
        const parsed = core.parseSecretRef(r);
        expect(opRefAccount(r), r).toBe(parsed.kind === 'op' ? parsed.account : undefined);
      }
    }
  });

  it('a malformed account gets its own hint in every reference field; a good one none', () => {
    for (const r of [`${REF}?account=`, `${REF}?account=my team`, `${REF}?account=my&account=studio`]) {
      expect(opRefCheck(r), r).toBe('invalid-account');
      expect(opRefProblem(r), r).toBe(OP_ACCOUNT_PROBLEM);
      expect(sftpSecretProblem('op', { opRef: r, password: '', saved: false, user: 'harbor', host: 'files.harbor.example' }), r).toBe(OP_ACCOUNT_PROBLEM);
      expect(passwordRefProblem(r), r).toBe(OP_ACCOUNT_PROBLEM);
      expect(userRefProblem(r.replace('/password', '/username')), r).toBe(OP_ACCOUNT_PROBLEM);
    }
    for (const r of [`${REF}?account=studio`, `${REF}?attribute=otp&account=my.1password.com`]) {
      expect(opRefProblem(r), r).toBeUndefined();
      expect(sftpSecretProblem('op', { opRef: ` ${r} `, password: '', saved: false, user: 'harbor', host: 'files.harbor.example' }), r).toBeUndefined();
      expect(passwordRefProblem(r), r).toBeUndefined();
      expect(userRefProblem(r), r).toBeUndefined();
    }
    expect(opRefProblem('hunter2')).toMatch(/not the password/);
    expect(userRefProblem('op://only/two')).toBe('Expected op://vault/item/field.');
    expect(OP_ACCOUNT_PROBLEM).toMatch(/\?account=my\)\.$/);
  });
});

describe('“Use <account>” rewrites the reference', () => {
  it('appends ?account=, or replaces an existing one in place; other parameters are kept, in order', () => {
    expect(withOpAccount(REF, 'studio')).toBe(`${REF}?account=studio`);
    expect(withOpAccount(` ${REF} `, 'studio')).toBe(`${REF}?account=studio`);
    expect(withOpAccount(`${REF}?`, 'studio')).toBe(`${REF}?account=studio`);
    expect(withOpAccount(`${REF}?attribute=otp`, 'my.1password.com')).toBe(`${REF}?attribute=otp&account=my.1password.com`);
    expect(withOpAccount(`${REF}?account=old&attribute=otp`, 'studio')).toBe(`${REF}?account=studio&attribute=otp`);
    expect(withOpAccount(`${REF}?attribute=otp&account=old`, 'studio')).toBe(`${REF}?attribute=otp&account=studio`);
    // A repeated or malformed account (refused by the form) is replaced too.
    expect(withOpAccount(`${REF}?account=a&attribute=otp&account=b`, 'studio')).toBe(`${REF}?account=studio&attribute=otp`);
    expect(withOpAccount(`${REF}?account=`, 'studio')).toBe(`${REF}?account=studio`);
    expect(withOpAccount('op://Private/Harbor SFTP/section/password?attribute=otp', 'my')).toBe('op://Private/Harbor SFTP/section/password?attribute=otp&account=my');
    // What op reads is unchanged: core strips the account and keeps the rest.
    const rewritten = withOpAccount(`${REF}?account=old&attribute=otp`, 'studio')!;
    expect(core.parseSecretRef(rewritten)).toEqual({ kind: 'op', ref: `${REF}?attribute=otp`, account: 'studio' });
  });

  it('refuses an account or a reference core would refuse', () => {
    expect(withOpAccount(REF, 'my team')).toBeUndefined();
    expect(withOpAccount(REF, '')).toBeUndefined();
    expect(withOpAccount(REF, '-my')).toBeUndefined();
    expect(withOpAccount('op://Private/Harbor SFTP', 'studio')).toBeUndefined();
    expect(withOpAccount('keychain:navette.sftp/harbor@files.harbor.example:22', 'studio')).toBeUndefined();
  });

  it('a saved SFTP or FTP host gets the account in its reference; Keychain and WP Engine hosts are left alone', () => {
    expect(hostWithOpAccount(sftpHost(), 'studio')).toEqual(sftpHost({ secretRef: `${REF}?account=studio` }));
    expect(hostWithOpAccount(ftpHost({ secretRef: `${FTP_REF}?account=old` }), 'my.1password.com')).toEqual(ftpHost({ secretRef: `${FTP_REF}?account=my.1password.com` }));
    expect(hostWithOpAccount(sftpHost({ secretRef: 'keychain:navette.sftp/harbor@files.harbor.example:22' }), 'studio')).toBeUndefined();
    expect(hostWithOpAccount({ type: 'wpengine', install: 'harbor' }, 'studio')).toBeUndefined();
  });
});

describe('what a connection test used as the password', () => {
  it('one line for its source, the 1Password account when the reference names one', () => {
    expect(secretSourceText({ provider: '1password', account: 'studio', value: 'ok' })).toBe('Password from 1Password (account studio)');
    expect(secretSourceText({ provider: '1password', value: 'ok' })).toBe('Password from 1Password');
    expect(secretSourceText({ provider: 'keychain', value: 'ok' })).toBe('Password from the Keychain');
    expect(secretSourceText({ provider: 'typed', value: 'ok' })).toBe('Password typed in');
  });

  it('a warning when the value is empty or has spaces around it; none when it looks fine', () => {
    expect(secretValueWarning({ provider: '1password', value: 'ok' })).toBeUndefined();
    expect(secretValueWarning({ provider: '1password', value: 'empty' })).toBe('The password is empty');
    expect(secretValueWarning({ provider: 'keychain', value: 'empty' })).toBe('The password is empty');
    expect(secretValueWarning({ provider: '1password', account: 'studio', value: 'surrounding-whitespace' })).toBe(
      'The password starts or ends with a space: check the 1Password field',
    );
    expect(secretValueWarning({ provider: 'keychain', value: 'surrounding-whitespace' })).toMatch(/^The password starts or ends with a space: type it again/);
    expect(secretValueWarning({ provider: 'typed', value: 'surrounding-whitespace' })).toMatch(/^The password starts or ends with a space: check what you typed/);
  });

  it('only a well-formed status reaches the lines (unknown keys dropped, never a value)', () => {
    expect(connectionSecretOf({ provider: '1password', account: 'studio', value: 'ok', password: PASSWORD })).toEqual({ provider: '1password', account: 'studio', value: 'ok' });
    expect(connectionSecretOf({ provider: 'keychain', account: 'studio', value: 'empty' })).toEqual({ provider: 'keychain', value: 'empty' });
    expect(connectionSecretOf({ provider: '1password', account: 'my team', value: 'ok' })).toEqual({ provider: '1password', value: 'ok' });
    expect(connectionSecretOf({ provider: 'vault', value: 'ok' })).toBeUndefined();
    expect(connectionSecretOf({ provider: 'typed', value: PASSWORD })).toBeUndefined();
    expect(connectionSecretOf('ok')).toBeUndefined();
    expect(connectionSecretOf(undefined)).toBeUndefined();
  });
});

describe('SECRET_OP_ACCOUNT_REQUIRED in plain words', () => {
  const title = 'Several 1Password accounts are signed in';

  it('mapped like the other secret codes (SFTP, FTP, previews and syncs, Settings › Hosting)', () => {
    for (const p of [sftpProblem('SECRET_OP_ACCOUNT_REQUIRED'), ftpProblem('SECRET_OP_ACCOUNT_REQUIRED'), syncProblem('SECRET_OP_ACCOUNT_REQUIRED', 'sftp'), syncProblem('SECRET_OP_ACCOUNT_REQUIRED', 'ftp')]) {
      expect(p).toEqual(opAccountProblem());
      expect(p!.title).toBe(title);
      expect(p!.fix).toMatch(/Add \?account=<shorthand> to the password reference/);
      expect(p!.fix.endsWith('.')).toBe(true);
    }
    const w = wpeProblem('SECRET_OP_ACCOUNT_REQUIRED', 'op');
    expect(w).toMatchObject({ title, settings: true });
    expect(w.fix).toMatch(/\?account=<shorthand>.*Settings › Hosting/);
    // With the accounts core listed, the box offers them.
    expect(opAccountProblem(['studio', 'my.1password.com'])).toEqual({ title, fix: 'Choose the account that holds this password: Navette adds ?account=<account> to the reference.' });
    expect(opAccountProblem([])).toEqual(opAccountProblem());
  });

  it('the accounts of the error: valid names only, each once; none for any other code', () => {
    const err = (details: Record<string, unknown> | undefined, code = 'SECRET_OP_ACCOUNT_REQUIRED') => ({ code, details });
    expect(opAccountsOf(err({ accounts: ['studio', 'my.1password.com'] }))).toEqual(['studio', 'my.1password.com']);
    expect(opAccountsOf(err({ accounts: ['studio', 'studio', 42, 'bad name', '', 'my.1password.com'] }))).toEqual(['studio', 'my.1password.com']);
    expect(opAccountsOf(err({ accounts: [] }))).toBeUndefined();
    expect(opAccountsOf(err({ accounts: 'studio' }))).toBeUndefined();
    expect(opAccountsOf(err(undefined))).toBeUndefined();
    expect(opAccountsOf(err({ accounts: ['studio'] }, 'SECRET_NOT_FOUND'))).toBeUndefined();
    expect(opAccountsOf(undefined)).toBeUndefined();
  });

  it('main sends the renderer the accounts and the password’s status of a job error, checked; nothing else', () => {
    const job = (code: string, details: Record<string, unknown>) => ({ name: 'SecretError', message: 'm', code, details });
    expect(rendererJobError(job('SECRET_OP_ACCOUNT_REQUIRED', { accounts: ['studio', 'bad name'], other: 1 }), 'X', 'x').details).toEqual({ accounts: ['studio'] });
    expect(rendererJobError(job('SFTP_AUTH_FAILED', { secret: { provider: '1password', value: 'surrounding-whitespace', extra: PASSWORD } }), 'X', 'x').details).toEqual({
      secret: { provider: '1password', value: 'surrounding-whitespace' },
    });
    expect(rendererJobError(job('SFTP_AUTH_FAILED', { other: 1 }), 'X', 'x').details).toBeUndefined();
    expect(secretErrorDetails({ code: 'SECRET_NOT_FOUND', details: { secret: { provider: 'keychain', value: 'empty' } } })).toEqual({ secret: { provider: 'keychain', value: 'empty' } });
  });
});

describe('main and the demo backends (NAVETTE_DEMO_OP)', () => {
  it('Test Connection: the accounts to choose from, then the account that answered; IPC sends the details', async () => {
    const t = await createTestService({ sites, sftpEnv: { NAVETTE_DEMO_OP: 'accounts' }, ftpEnv: { NAVETTE_DEMO_OP: 'accounts' } });
    const err = await rejectsWith(t.service.environments.testSftp('site_acme', sftpDraft()), 'SECRET_OP_ACCOUNT_REQUIRED');
    expect(err.details).toEqual({ accounts: [...DEMO_OP_ACCOUNTS], testJobId: expect.stringMatching(/^job_\w+$/) }); // T112: the test's job
    expect(opAccountProblem(opAccountsOf(err)).fix).toMatch(/^Choose the account/);
    const viaIpc = await dispatch(t.service, 'environments.testSftp', ['site_acme', sftpDraft(), {}]);
    expect(viaIpc).toMatchObject({ ok: false, error: { code: 'SECRET_OP_ACCOUNT_REQUIRED', details: { accounts: ['studio', 'my.1password.com'] } } });
    // "Use studio": the rewritten reference passes IPC and answers.
    const ok = await dispatch(t.service, 'environments.testSftp', ['site_acme', sftpDraft(withOpAccount(REF, 'studio')), {}]);
    expect(ok).toMatchObject({ ok: true, value: { secret: { provider: '1password', account: 'studio', value: 'ok' } } });
    expect((await t.service.environments.testFtp('site_acme', ftpDraft(`${FTP_REF}?account=my.1password.com`))).secret).toEqual({ provider: '1password', account: 'my.1password.com', value: 'ok' });
    await rejectsWith(t.service.environments.testFtp('site_acme', ftpDraft()), 'SECRET_OP_ACCOUNT_REQUIRED');
    // A malformed account never reaches the service.
    const bad = await dispatch(t.service, 'environments.testSftp', ['site_acme', sftpDraft(`${REF}?account=my team`), {}]);
    expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('without the list of accounts: the error has no details (the box says to add ?account= by hand)', async () => {
    const t = await createTestService({ sites, sftpEnv: { NAVETTE_DEMO_OP: 'accounts-unlisted' } });
    const err = await rejectsWith(t.service.environments.testSftp('site_acme', sftpDraft()), 'SECRET_OP_ACCOUNT_REQUIRED');
    expect(opAccountsOf(err)).toBeUndefined();
  });

  it('the password’s source on every result; an empty or padded value on the error, never the value', async () => {
    const t = await createTestService({ sites });
    expect((await t.service.environments.testSftp('site_acme', sftpDraft())).secret).toEqual({ provider: '1password', value: 'ok' });
    const typed = await t.service.environments.testSftp('site_acme', sftpDraft(REF, { secret: { kind: 'keychain' } }), { password: ` ${PASSWORD} ` });
    expect(typed.secret).toEqual({ provider: 'typed', value: 'surrounding-whitespace' });
    expect(JSON.stringify(typed)).not.toContain(PASSWORD);
    await t.service.environments.saveSftpPassword({ user: 'harbor', host: 'files.harbor.example', password: PASSWORD });
    expect((await t.service.environments.testSftp('site_acme', sftpDraft(REF, { secret: { kind: 'keychain' } }))).secret).toEqual({ provider: 'keychain', value: 'ok' });
    expect((await t.service.environments.testFtp('site_acme', ftpDraft())).secret).toEqual({ provider: '1password', value: 'ok' });

    const padded = await createTestService({ sites, sftpEnv: { NAVETTE_DEMO_OP: 'padded' }, ftpEnv: { NAVETTE_DEMO_OP: 'padded' } });
    const auth = await rejectsWith(padded.service.environments.testSftp('site_acme', sftpDraft(`${REF}?account=studio`)), 'SFTP_AUTH_FAILED');
    expect(auth.details).toEqual({ secret: { provider: '1password', account: 'studio', value: 'surrounding-whitespace' }, testJobId: expect.stringMatching(/^job_\w+$/) });
    const ftpAuth = await rejectsWith(padded.service.environments.testFtp('site_acme', ftpDraft()), 'FTP_AUTH_FAILED');
    expect(ftpAuth.details).toEqual({ secret: { provider: '1password', value: 'surrounding-whitespace' }, testJobId: expect.stringMatching(/^job_\w+$/) }); // T112: the test's job

    const empty = await createTestService({ sites, sftpEnv: { NAVETTE_DEMO_OP: 'empty' } });
    const notFound = await rejectsWith(empty.service.environments.testSftp('site_acme', sftpDraft()), 'SECRET_NOT_FOUND');
    expect(notFound.details).toEqual({ secret: { provider: '1password', value: 'empty' }, testJobId: expect.stringMatching(/^job_\w+$/) });
    expect(notFound.message).toMatch(/is empty: nothing was sent to the server/);
  });

  it('a preview fails with the accounts; "Use <account>" saved through sites.update lets the next preview run', async () => {
    const t = await createTestService({ sites, running: ['site_acme'], sftpEnv: { NAVETTE_DEMO_OP: 'accounts' } });
    const req: SyncRequest = { siteId: 'site_acme', envId: 'env_sftp', direction: 'pull', files: { paths: ['wp-content'] } };
    const err = await rejectsWith(t.service.sync.plan(req), 'SECRET_OP_ACCOUNT_REQUIRED');
    expect(opAccountsOf(err)).toEqual(['studio', 'my.1password.com']);
    const env = (await t.service.sites.list()).find((s) => s.id === 'site_acme')!.environments.find((e) => e.id === 'env_sftp')!;
    const host = hostWithOpAccount(env.host, 'studio')!;
    const viaIpc = await dispatch(t.service, 'sites.update', ['site_acme', { updateEnvironments: [{ id: env.id, patch: { host } }] }]);
    expect(viaIpc).toMatchObject({ ok: true });
    const saved = (await t.service.sites.list()).find((s) => s.id === 'site_acme')!.environments.find((e) => e.id === 'env_sftp')!;
    expect(saved.host).toEqual(sftpHost({ secretRef: `${REF}?account=studio` }));
    const plan = await t.service.sync.plan(req);
    expect(plan.transport.kind).toBe('sftp');
    // A malformed account is refused on save, as by core.
    const bad = await dispatch(t.service, 'sites.update', ['site_acme', { updateEnvironments: [{ id: env.id, patch: { host: { ...host, secretRef: `${REF}?account=my team` } } }] }]);
    expect(bad.ok).toBe(false);
  });
});
