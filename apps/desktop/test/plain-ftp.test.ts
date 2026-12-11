/*
 * T121 (engine T120, CONTRACTS.md#ftp-transport "ftp-transport changes (T120…)"): plain FTP on a protected
 * environment, opted in after a confirmation.
 *  - The form: choosing Plain FTP on a protected environment, ticking its opt-in there, or turning Protection on
 *    with Plain FTP selected asks first (Use Plain FTP / Cancel; Cancel restores the fields as they were);
 *    switching away from plain FTP (another security or host type) clears the opt-in.
 *  - The rules (form, main, demo): plain FTP needs `allowInsecureFtp`, protected or not.
 *  - "FTP (not encrypted)": from core's `securityWarnings` (plan, result, history entry, connection test) where
 *    there are some, else from the environment's settings.
 *  - FTP_DATA_UNREACHABLE under FTPS with `details.hint: 'plain-ftp-possible'`: the fix suggests Plain FTP.
 *  - Demo parity: the demo backends give the same warnings, WARN lines and hint as core.
 *  - T127: a protected environment's opt-in holds for the server (host, user, port) it was confirmed for: the form asks
 *    again before Save and Test Connection for another one, and main refuses it without `plainFtpConfirmed`.
 */
import { rm } from 'node:fs/promises';
import { ftpDataUnreachable, PLAIN_FTP_WARNING as CORE_PLAIN_FTP_WARNING, serializeError } from '@navette/core';
import type { Environment, FtpHost, JobContext, SyncResult } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoFtp } from '../src/main/service/demo/ftp.js';
import { assertFtpEnvironment, securityWarningsOf } from '../src/main/service/ftp.js';
import { rendererJobError } from '../src/main/service/sftp.js';
import { ftpPlaceKey, PLAIN_FTP_ANY_PLACE, plainFtpChange, plainFtpConfirmation, savedPlainFtpPlace } from '../src/shared/env-form.js';
import type { PlainFtpFields } from '../src/shared/env-form.js';
import { ftpHostProblem, ftpProblem, hasPlainFtpWarning, PLAIN_FTP_CONFIRM, PLAIN_FTP_LABEL, plainFtpShown } from '../src/shared/ftp.js';
import type { FtpDraft } from '../src/shared/ftp.js';
import { syncProblem } from '../src/shared/sync-view.js';
import { FTP_PLAIN_POSSIBLE_HINT, ftpDataUnreachableDetailsOf, ftpDataUnreachableProblem, transportErrorDetails } from '../src/shared/transport-errors.js';
import { createTestService, siteInput } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const HOST = 'ftp.lighthouse.example';

function ftpHost(extra: Partial<FtpHost> = {}): FtpHost {
  return { type: 'ftp', host: HOST, user: 'keeper', root: '/public_html', secretRef: 'op://Private/Lighthouse FTP/password', publicUrl: 'https://lighthouse.example', ...extra };
}

const PLAIN = { security: 'plain', allowInsecureFtp: true } as const;
const PROD: Environment = { id: 'env_prod', name: 'production', url: 'https://lighthouse.example', host: ftpHost(PLAIN) };
const STAGING: Environment = { id: 'env_stg', name: 'staging', url: 'https://staging.lighthouse.example', host: ftpHost({ root: '/staging', publicUrl: 'https://staging.lighthouse.example' }) };

async function service(envs: Environment[] = [PROD, STAGING], ftpEnv: NodeJS.ProcessEnv = {}, syncEnv: NodeJS.ProcessEnv = {}) {
  const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', envs)], running: ['site_acme'], ftpEnv, syncEnv });
  cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
  return t;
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

const WARNING = [{ code: 'PLAIN_FTP', message: CORE_PLAIN_FTP_WARNING }];

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

describe('Edit Environment: plain FTP on a protected environment asks first', () => {
  const fields = (extra: Partial<PlainFtpFields> = {}): PlainFtpFields => ({ type: 'ftp', security: 'ftps-explicit', port: '', allowPlain: false, protected: true, ...extra });

  it('the confirmation’s words', () => {
    expect(PLAIN_FTP_CONFIRM).toEqual({
      title: 'Use plain FTP for this protected environment?',
      message: 'The password and every file travel unencrypted. Anyone on the network path can read them.',
      confirm: 'Use Plain FTP',
      cancel: 'Cancel',
    });
    expect(PLAIN_FTP_LABEL).toBe('FTP (not encrypted)');
  });

  it('choosing Plain FTP on a protected environment: selected, opt-in off until confirmed; Cancel restores the choice before', () => {
    const before = fields({ security: 'ftps-implicit', port: '990' });
    const { next, ask } = plainFtpChange(before, { security: 'plain' });
    expect(next).toEqual({ ...before, security: 'plain', port: '21', allowPlain: false });
    expect(ask).toEqual(before);
    // Unprotected: no question, the opt-in box is enough.
    expect(plainFtpChange(fields({ protected: false }), { security: 'plain' })).toEqual({ next: fields({ protected: false, security: 'plain' }) });
  });

  it('turning Protection on with Plain FTP selected asks (the opt-in waits for the answer); off never asks', () => {
    const before = fields({ protected: false, security: 'plain', allowPlain: true });
    const { next, ask } = plainFtpChange(before, { protected: true });
    expect(next).toEqual({ ...before, protected: true, allowPlain: false });
    expect(ask).toEqual(before);
    expect(plainFtpChange(fields({ protected: false, security: 'plain' }), { protected: true }).ask).toEqual(fields({ protected: false, security: 'plain' }));
    expect(plainFtpChange(fields({ security: 'plain', allowPlain: true }), { protected: false })).toEqual({ next: fields({ security: 'plain', allowPlain: true, protected: false }) });
    // FTPS, or another host type: Protection is just Protection.
    expect(plainFtpChange(fields({ protected: false }), { protected: true }).ask).toBeUndefined();
    expect(plainFtpChange(fields({ type: 'sftp', protected: false, security: 'plain' }), { protected: true }).ask).toBeUndefined();
  });

  it('ticking the opt-in on a protected environment asks; unticking, or ticking it unprotected, does not', () => {
    const plain = fields({ security: 'plain' });
    expect(plainFtpChange(plain, { allowPlain: true })).toEqual({ next: plain, ask: plain });
    expect(plainFtpChange({ ...plain, allowPlain: true }, { allowPlain: false })).toEqual({ next: plain });
    expect(plainFtpChange({ ...plain, protected: false }, { allowPlain: true })).toEqual({ next: { ...plain, protected: false, allowPlain: true } });
  });

  it('switching away from plain FTP clears the opt-in (another security, another host type)', () => {
    const opted = fields({ protected: false, security: 'plain', allowPlain: true });
    expect(plainFtpChange(opted, { security: 'ftps-explicit' }).next).toMatchObject({ security: 'ftps-explicit', allowPlain: false });
    expect(plainFtpChange(opted, { security: 'ftps-implicit' }).next).toMatchObject({ security: 'ftps-implicit', allowPlain: false, port: '' });
    expect(plainFtpChange({ ...opted, port: '21' }, { type: 'sftp' }).next).toEqual({ ...opted, type: 'sftp', port: '22', allowPlain: false });
    // So coming back to FTP on a protected environment never skips the question: the opt-in is off, ticking it asks.
    const back = plainFtpChange({ ...opted, type: 'sftp', allowPlain: false, protected: true }, { type: 'ftp' }).next;
    expect(back).toMatchObject({ type: 'ftp', security: 'plain', allowPlain: false, protected: true });
    expect(plainFtpChange(back, { allowPlain: true }).ask).toEqual(back);
    // Re-choosing the security already selected changes nothing.
    expect(plainFtpChange(fields({ security: 'plain', allowPlain: true }), { security: 'plain' })).toEqual({ next: fields({ security: 'plain', allowPlain: true }) });
  });
});

// ---------------------------------------------------------------------------
// The rules: the opt-in, protected or not
// ---------------------------------------------------------------------------

describe('plain FTP needs its opt-in, protected or not', () => {
  const base = { host: HOST, user: 'keeper', root: '/public_html', publicUrl: 'https://lighthouse.example' };

  it('form and main: allowed once opted in on a protected environment; still refused without the opt-in', () => {
    expect(ftpHostProblem({ ...base, ...PLAIN }, true)).toBeUndefined();
    expect(ftpHostProblem({ ...base, security: 'plain' }, true)).toMatch(/unencrypted: confirm it below, or choose FTPS/);
    // Protection is unchanged otherwise: never insecure HTTP.
    expect(ftpHostProblem({ ...base, ...PLAIN, publicUrl: 'http://lighthouse.example', allowInsecureHttp: true }, true)).toMatch(/never allowed for a protected/);
    expect(() => assertFtpEnvironment(PROD, undefined, { plainFtpConfirmed: true })).not.toThrow(); // T127: confirmed for this server
    expect(() => assertFtpEnvironment(PROD, PROD)).not.toThrow(); // T127: the stored server, unchanged
    expect(() => assertFtpEnvironment({ ...PROD, host: ftpHost({ security: 'plain' }) })).toThrow(expect.objectContaining({ code: 'FTP_INSECURE' }) as Error);
  });

  it('sites.update stores it, and Protection may be turned on over plain FTP (T127: confirmed for the server)', async () => {
    const t = await service([{ ...STAGING, host: ftpHost(PLAIN) }]);
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { protected: true } }], plainFtpConfirmed: true });
    await t.service.sites.update('site_acme', { addEnvironments: [{ name: 'production', host: ftpHost({ ...PLAIN, root: '/prod' }) }], plainFtpConfirmed: true });
    const envs = (await t.registry.getSite('site_acme'))!.environments;
    expect(envs.map((e) => [e.name, e.protected ?? null, e.host.type === 'ftp' && e.host.security])).toEqual([
      ['staging', true, 'plain'],
      ['production', null, 'plain'],
    ]);
    await expect(t.service.sites.update('site_acme', { addEnvironments: [{ name: 'preprod', protected: true, host: { ...ftpHost({ root: '/pre' }), security: 'plain' } }] })).rejects.toMatchObject({
      code: 'FTP_INSECURE',
    });
  });

  it('Test Connection of a protected plain-FTP draft: connected, with core’s warning (demo); never without the opt-in', async () => {
    const t = await service();
    const r = await t.service.environments.testFtp('site_acme', draft({ ...PLAIN, protected: true }), { plainFtpConfirmed: true });
    expect(r.tls).toEqual({ security: 'plain', trust: 'none' });
    expect(r.securityWarnings).toEqual(WARNING);
    expect(hasPlainFtpWarning(r)).toBe(true);
    await expect(t.service.environments.testFtp('site_acme', draft({ security: 'plain', protected: true }))).rejects.toMatchObject({ code: 'FTP_INSECURE' });
    expect((await t.service.environments.testFtp('site_acme', draft({ protected: true }))).securityWarnings).toBeUndefined();
  });

  it('main passes on only well-formed warnings', () => {
    expect(securityWarningsOf(WARNING)).toEqual(WARNING);
    expect(securityWarningsOf(undefined)).toBeUndefined();
    expect(securityWarningsOf([])).toBeUndefined();
    expect(securityWarningsOf([{ code: 'OTHER', message: 'x' }])).toBeUndefined();
    expect(securityWarningsOf([{ code: 'PLAIN_FTP' }])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// "FTP (not encrypted)": securityWarnings where there are some, else the environment
// ---------------------------------------------------------------------------

describe('the FTP (not encrypted) line', () => {
  it('from securityWarnings, else from the environment’s settings', () => {
    expect(hasPlainFtpWarning({ securityWarnings: WARNING })).toBe(true);
    expect(hasPlainFtpWarning({ securityWarnings: [] })).toBe(false);
    expect(hasPlainFtpWarning({ securityWarnings: 'PLAIN_FTP' })).toBe(false);
    expect(hasPlainFtpWarning(undefined)).toBe(false);
    expect(plainFtpShown({ securityWarnings: WARNING }, STAGING)).toBe(true);
    expect(plainFtpShown({ warnings: [] }, PROD)).toBe(true);
    expect(plainFtpShown(undefined, PROD)).toBe(true);
    expect(plainFtpShown({ warnings: [] }, STAGING)).toBe(false);
    expect(plainFtpShown(undefined, undefined)).toBe(false);
  });

  it('demo: the preview of a protected plain-FTP push asks for the typed confirmation and carries the warning; so do the result and Recent Syncs', async () => {
    const t = await service();
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_prod', direction: 'push', files: { paths: ['wp-content'] } });
    expect(plan.securityWarnings).toEqual(WARNING);
    expect(plan.warnings.join('\n')).not.toMatch(/^Plain FTP/m); // not duplicated (contract)
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.blockers).toEqual([]);
    const job = await t.service.sync.execute(plan.id, { confirmation: plan.confirmationPhrase! });
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('succeeded');
    expect((snap.result as SyncResult).securityWarnings).toEqual(WARNING);
    // One WARN line per job, as core logs it (the saved logs carry it).
    const warns = t.service.hub.events(job.id).filter((e) => e.type === 'log' && e.level === 'warn' && e.message === CORE_PLAIN_FTP_WARNING);
    expect(warns).toHaveLength(1);
    const [row] = await t.service.sync.history('site_acme');
    expect(row).toMatchObject({ envName: 'production', status: 'succeeded', securityWarnings: WARNING });
  });

  it('demo: FTPS plans, results and rows carry none; a failed plain-FTP sync’s row keeps it', async () => {
    const t = await service();
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', files: { paths: ['wp-content'] } });
    expect(plan.securityWarnings).toBeUndefined();
    const job = await t.service.sync.execute(plan.id);
    expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
    expect((await t.service.sync.history('site_acme'))[0]?.securityWarnings).toBeUndefined();

    const fails = await service([PROD], {}, { NAVETTE_DEMO_SYNC: 'backup-failed' });
    const pull = await fails.service.sync.plan({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull', files: { paths: ['wp-content'] } });
    const failed = await fails.service.sync.execute(pull.id);
    expect((await fails.service.hub.manager.get(failed.id)!.done).status).toBe('failed');
    expect((await fails.service.sync.history('site_acme'))[0]).toMatchObject({ status: 'failed', securityWarnings: WARNING });
  });
});

// ---------------------------------------------------------------------------
// FTP_DATA_UNREACHABLE: Plain FTP suggested under FTPS
// ---------------------------------------------------------------------------

describe('FTP_DATA_UNREACHABLE suggests Plain FTP under FTPS (details.hint)', () => {
  it('the sentence, appended to the fix under FTPS only', () => {
    expect(FTP_PLAIN_POSSIBLE_HINT).toBe('If another FTP client only connects without encryption, choose Plain FTP.');
    const hinted = ftpDataUnreachableProblem('ftps-explicit', 'plain-ftp-possible');
    expect(hinted.fix).toBe(
      'This is usually the host’s firewall: ask them to open the passive port range for encrypted FTP, or to give you SFTP. If another FTP client only connects without encryption, choose Plain FTP.',
    );
    expect(ftpDataUnreachableProblem('ftps-implicit', 'plain-ftp-possible').fix).toMatch(/ choose Plain FTP\.$/);
    expect(ftpDataUnreachableProblem('ftps-explicit').fix).not.toContain('Plain FTP');
    expect(ftpDataUnreachableProblem('plain', 'plain-ftp-possible').fix).not.toContain('Plain FTP');
  });

  it('from core’s error: preview, sync, Activity, Test Connection and the details main passes on', () => {
    const err = serializeError(ftpDataUnreachable(HOST, 50_123, 'ftps-explicit'));
    expect(ftpDataUnreachableDetailsOf(err)).toEqual({ host: HOST, port: 50_123, security: 'ftps-explicit', hint: 'plain-ftp-possible' });
    expect(transportErrorDetails(err)).toEqual({ host: HOST, port: 50_123, security: 'ftps-explicit', hint: 'plain-ftp-possible' });
    expect(rendererJobError(err as never, 'SYNC_PLAN_FAILED', 'x').details).toMatchObject({ hint: 'plain-ftp-possible' });
    for (const problem of [syncProblem(err.code, 'ftp', { details: err.details }), ftpProblem(err.code, 'op', { details: err.details })]) {
      expect(problem?.fix).toMatch(/ If another FTP client only connects without encryption, choose Plain FTP\.$/);
    }
    // Plain FTP: no hint from core; one sent anyway is dropped, so is an unknown one.
    const plain = serializeError(ftpDataUnreachable(HOST, 50_123, 'plain'));
    expect(ftpDataUnreachableDetailsOf(plain)).toEqual({ host: HOST, port: 50_123, security: 'plain' });
    expect(ftpDataUnreachableDetailsOf({ code: 'FTP_DATA_UNREACHABLE', details: { host: HOST, port: 21, security: 'plain', hint: 'plain-ftp-possible' } })).toEqual({ host: HOST, port: 21, security: 'plain' });
    expect(ftpDataUnreachableDetailsOf({ code: 'FTP_DATA_UNREACHABLE', details: { host: HOST, port: 21, security: 'ftps-explicit', hint: 'downgrade' } })).toEqual({
      host: HOST,
      port: 21,
      security: 'ftps-explicit',
    });
    expect(syncProblem(plain.code, 'ftp', { details: plain.details })?.fix).not.toContain('Plain FTP');
  });

  it('demo: the FTPS test and preview carry the hint; plain FTP does not', async () => {
    const demo = new DemoFtp({ speed: 0, env: { NAVETTE_DEMO_FTP: 'data-unreachable' } });
    const host = { ...ftpHost(), secretRef: undefined };
    await expect(demo.test(host, { tlsPinsFile: '/x', protected: true, password: 'pw' })).rejects.toMatchObject({ details: { security: 'ftps-explicit', hint: 'plain-ftp-possible' } });
    const plainErr = await demo.test({ ...host, ...PLAIN }, { tlsPinsFile: '/x', protected: true, password: 'pw' }).catch((e: { details?: object }) => e);
    expect(plainErr).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { security: 'plain' } });
    expect((plainErr as { details: object }).details).not.toHaveProperty('hint');
    const t = await service([STAGING], { NAVETTE_DEMO_FTP: 'data-unreachable' });
    const err = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', files: { paths: ['wp-content'] } }).catch((e: { details?: object }) => e);
    expect(err).toMatchObject({ code: 'FTP_DATA_UNREACHABLE', details: { hint: 'plain-ftp-possible' } });
  });
});

// ---------------------------------------------------------------------------
// Demo parity: Test Connection and previews
// ---------------------------------------------------------------------------

describe('demo FTP: plain FTP protected once opted in, as core', () => {
  it('Test Connection: the result’s warning and one WARN line; refused without the opt-in, protected or not', async () => {
    const demo = new DemoFtp({ speed: 0, env: {} });
    const lines: Array<[string, string]> = [];
    const ctx = fakeCtx(lines);
    const host = { ...ftpHost(PLAIN), secretRef: undefined };
    const r = await demo.test(host, { tlsPinsFile: '/x', protected: true, password: 'pw' }, ctx);
    expect(r.securityWarnings).toEqual(WARNING);
    expect(lines.filter(([level, m]) => level === 'warn' && m === CORE_PLAIN_FTP_WARNING)).toHaveLength(1);
    for (const prot of [true, false]) {
      await expect(demo.test({ ...host, allowInsecureFtp: undefined }, { tlsPinsFile: '/x', protected: prot, password: 'pw' })).rejects.toMatchObject({
        code: 'FTP_INSECURE',
        message: 'Plain FTP sends the password and files unencrypted: use FTPS, or allow insecure FTP for this host explicitly',
      });
    }
    expect((await demo.test({ ...ftpHost(), secretRef: undefined }, { tlsPinsFile: '/x', protected: true, password: 'pw' })).securityWarnings).toBeUndefined();
  });

  it('previews: a protected plain-FTP environment connects; one without the opt-in is refused', async () => {
    const demo = new DemoFtp({ speed: 0, env: {} });
    await expect(demo.preflight(PROD)).resolves.toBeUndefined();
    await expect(demo.preflight({ ...PROD, host: ftpHost({ security: 'plain' }) })).rejects.toMatchObject({ code: 'FTP_INSECURE' });
  });
});

// ---------------------------------------------------------------------------
// T127: the protected opt-in holds for the server it was confirmed for
// ---------------------------------------------------------------------------

describe('T127: a protected plain-FTP opt-in holds for the server it was confirmed for (host, user, port)', () => {
  const fields = (extra: Partial<PlainFtpFields> = {}): PlainFtpFields => ({ type: 'ftp', security: 'plain', port: '', allowPlain: true, protected: true, ...extra });
  const A = ftpPlaceKey({ user: 'keeper', host: HOST, port: 21 });
  const B = ftpPlaceKey({ user: 'keeper', host: 'ftp.new-lighthouse.example', port: 21 });

  it('the form: the saved server needs nothing; another host, user or port asks first; a confirmation here holds for its server', () => {
    expect(A).toBe(`keeper@${HOST}:21`);
    expect(ftpPlaceKey({ user: 'other', host: HOST, port: 21 })).not.toBe(A);
    expect(ftpPlaceKey({ user: 'keeper', host: HOST, port: 2121 })).not.toBe(A);
    // Saved protected plain FTP, opted in, for A: unchanged → nothing to confirm; another server → asks.
    expect(plainFtpConfirmation(fields(), A, { saved: A })).toBe('none');
    expect(plainFtpConfirmation(fields(), B, { saved: A })).toBe('ask');
    // "Use Plain FTP" in this sheet for B: main gets the flag; back on the saved server, nothing to confirm either way.
    expect(plainFtpConfirmation(fields(), B, { saved: A, confirmed: B })).toBe('confirmed');
    expect(plainFtpConfirmation(fields(), A, { saved: A, confirmed: B })).toBe('none');
    // A new environment: only a confirmation for this server, never a saved one.
    expect(plainFtpConfirmation(fields(), A, {})).toBe('ask');
    expect(plainFtpConfirmation(fields(), A, { confirmed: A })).toBe('confirmed');
    // Confirmed before host and user were filled in: holds for the server they then name (the form's order).
    expect(plainFtpConfirmation(fields(), A, { confirmed: PLAIN_FTP_ANY_PLACE })).toBe('confirmed');
    // T129: ...only without a saved opted-in server. On one saved for A, a confirmation given while host or user was
    // empty never carries to another server (Save and Test ask again); back on A, nothing to confirm.
    expect(plainFtpConfirmation(fields(), B, { saved: A, confirmed: PLAIN_FTP_ANY_PLACE })).toBe('ask');
    expect(plainFtpConfirmation(fields(), A, { saved: A, confirmed: PLAIN_FTP_ANY_PLACE })).toBe('none');
    // Not plain FTP on a protected environment, or not opted in (the form's problem blocks Save and Test then): nothing.
    expect(plainFtpConfirmation(fields({ protected: false }), B, { saved: A })).toBe('none');
    expect(plainFtpConfirmation(fields({ security: 'ftps-explicit', allowPlain: false }), B, { saved: A })).toBe('none');
    expect(plainFtpConfirmation(fields({ allowPlain: false }), B, { saved: A })).toBe('none');
    expect(plainFtpConfirmation(fields({ type: 'sftp' }), B, { saved: A })).toBe('none');
  });

  it('the saved server: only a protected plain-FTP environment, opted in (production is protected by default)', () => {
    expect(savedPlainFtpPlace(PROD)).toBe(A);
    expect(savedPlainFtpPlace({ ...PROD, host: ftpHost({ ...PLAIN, port: 2121 }) })).toBe(`keeper@${HOST}:2121`);
    expect(savedPlainFtpPlace({ ...PROD, protected: false })).toBeUndefined();
    expect(savedPlainFtpPlace({ ...STAGING, host: ftpHost(PLAIN) })).toBeUndefined();
    expect(savedPlainFtpPlace({ ...STAGING, protected: true, host: ftpHost(PLAIN) })).toBe(A);
    expect(savedPlainFtpPlace({ ...PROD, host: ftpHost({ security: 'plain' }) })).toBeUndefined();
    expect(savedPlainFtpPlace({ ...PROD, host: ftpHost() })).toBeUndefined();
    expect(savedPlainFtpPlace(undefined)).toBeUndefined();
  });

  it('main, sites.update: another host, user or port, a new environment or Protection turned on need plainFtpConfirmed', async () => {
    const t = await service([PROD, STAGING]);
    const update = (patch: Partial<Environment>, plainFtpConfirmed?: true) =>
      t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_prod', patch }], ...(plainFtpConfirmed ? { plainFtpConfirmed } : {}) });
    // The reviewer's scenario: the same opt-in, another server, no confirmation: refused, in plain words, nothing written.
    for (const host of [ftpHost({ ...PLAIN, host: 'ftp.new-lighthouse.example' }), ftpHost({ ...PLAIN, user: 'other' }), ftpHost({ ...PLAIN, port: 2121 })]) {
      await expect(update({ host })).rejects.toMatchObject({
        code: 'FTP_INSECURE',
        message: 'The host, user or port changed: confirm plain FTP again for this server (Use Plain FTP).',
      });
    }
    expect((await t.registry.getSite('site_acme'))!.environments.find((e) => e.id === 'env_prod')!.host).toEqual(PROD.host);
    // The same server (the effective port: 21 written out is still 21) needs nothing; another one with the flag is saved.
    await update({ host: ftpHost({ ...PLAIN, root: '/www', port: 21 }) });
    await update({ host: ftpHost({ ...PLAIN, host: 'ftp.new-lighthouse.example' }) }, true);
    expect((await t.registry.getSite('site_acme'))!.environments.find((e) => e.id === 'env_prod')!.host).toMatchObject({ host: 'ftp.new-lighthouse.example' });
    // A new protected plain-FTP environment, or Protection turned on over plain FTP: never confirmed for it yet.
    const added = { name: 'preprod', protected: true, host: ftpHost({ ...PLAIN, root: '/pre' }) };
    await expect(t.service.sites.update('site_acme', { addEnvironments: [added] })).rejects.toMatchObject({
      code: 'FTP_INSECURE',
      message: 'Confirm plain FTP for this protected environment first (Use Plain FTP).',
    });
    await t.service.sites.update('site_acme', { addEnvironments: [added], plainFtpConfirmed: true });
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { host: ftpHost({ ...PLAIN, root: '/staging' }) } }] }); // unprotected: the box is enough
    await expect(t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { protected: true } }] })).rejects.toMatchObject({ code: 'FTP_INSECURE' });
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { protected: true } }], plainFtpConfirmed: true });
    // FTPS, or edits that leave the server as it is (the public URL, the Site URL): nothing to confirm.
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { url: 'https://stg.lighthouse.example' } }] });
    await t.service.sites.update('site_acme', { addEnvironments: [{ name: 'other', protected: true, host: ftpHost({ root: '/other', port: 2121 }) }] });
  });

  it('main, Test Connection: the same rule (the saved environment by envId, else plainFtpConfirmed)', async () => {
    const t = await service([PROD]);
    const plainDraft = draft({ ...PLAIN, protected: true });
    // The saved server, by envId: nothing to confirm. Another one, or a new environment: the flag first.
    expect((await t.service.environments.testFtp('site_acme', plainDraft, { envId: 'env_prod' })).securityWarnings).toEqual(WARNING);
    await expect(t.service.environments.testFtp('site_acme', { ...plainDraft, host: 'ftp.new-lighthouse.example' }, { envId: 'env_prod' })).rejects.toMatchObject({
      code: 'FTP_INSECURE',
      message: 'The host, user or port changed: confirm plain FTP again for this server (Use Plain FTP).',
    });
    await expect(t.service.environments.testFtp('site_acme', plainDraft)).rejects.toMatchObject({ code: 'FTP_INSECURE' });
    expect((await t.service.environments.testFtp('site_acme', { ...plainDraft, host: 'ftp.new-lighthouse.example' }, { envId: 'env_prod', plainFtpConfirmed: true })).tls.trust).toBe('none');
    expect((await t.service.environments.testFtp('site_acme', plainDraft, { plainFtpConfirmed: true })).tls.trust).toBe('none');
    // Unprotected: the opt-in box is enough.
    expect((await t.service.environments.testFtp('site_acme', draft(PLAIN))).tls.trust).toBe('none');
  });

  it('IPC: the flag is `true` or absent, nothing else', async () => {
    const t = await service([PROD]);
    const invalid = (r: { ok: boolean; error?: { code?: string } }) => expect(r).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    invalid(await dispatch(t.service, 'sites.update', ['site_acme', { plainFtpConfirmed: false }]));
    invalid(await dispatch(t.service, 'sites.update', ['site_acme', { plainFtpConfirmed: 'yes' }]));
    invalid(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft(), { plainFtpConfirmed: false }]));
    expect(await dispatch(t.service, 'sites.update', ['site_acme', { name: 'Acme', plainFtpConfirmed: true }])).toMatchObject({ ok: true });
    expect(await dispatch(t.service, 'environments.testFtp', ['site_acme', draft({ ...PLAIN, protected: true }), { plainFtpConfirmed: true }])).toMatchObject({ ok: true });
  });
});

function fakeCtx(lines: Array<[string, string]>): JobContext {
  const ac = new AbortController();
  const ctx = {
    jobId: 'job_test',
    signal: ac.signal,
    log: (level: string, m: string) => lines.push([level, m]),
    info: (m: string) => lines.push(['info', m]),
    warn: (m: string) => lines.push(['warn', m]),
    error: (m: string) => lines.push(['error', m]),
    debug: () => undefined,
    progress: () => undefined,
    addSecret: () => undefined,
    step: <T>(_title: string, fn: () => Promise<T> | T) => Promise.resolve(fn()),
  };
  return ctx as unknown as JobContext;
}
