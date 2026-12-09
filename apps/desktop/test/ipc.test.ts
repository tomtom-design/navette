import { NavetteError } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { channelFor, SERVICE_METHODS } from '../src/shared/ipc.js';
import type { IpcResult, NavetteService } from '../src/shared/types.js';
import { ARG_SCHEMAS, dispatch, registerIpc } from '../src/main/ipc.js';
import type { IpcEventLike } from '../src/main/ipc.js';
import { makeSenderCheck } from '../src/main/security.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

/** A service whose every method records its arguments. */
function recordingService(): { service: NavetteService; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const service = {} as Record<string, Record<string, unknown>>;
  for (const m of SERVICE_METHODS) {
    const [ns, name] = m.split('.') as [string, string];
    service[ns] ??= {};
    service[ns][name] = (...args: unknown[]) => {
      calls.push([m, args]);
      return Promise.resolve('ok');
    };
  }
  return { service: service as unknown as NavetteService, calls };
}

const expectInvalid = (r: IpcResult<unknown>) => {
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
};

describe('IPC argument validation', () => {
  it('has a schema for every service method', () => {
    expect(Object.keys(ARG_SCHEMAS).sort()).toEqual([...SERVICE_METHODS].sort());
  });

  it('rejects wrong types, extra arguments and malformed ids before reaching the service', async () => {
    const { service, calls } = recordingService();
    expectInvalid(await dispatch(service, 'sites.get', [42]));
    expectInvalid(await dispatch(service, 'sites.get', ['../etc/passwd']));
    expectInvalid(await dispatch(service, 'sites.list', ['unexpected']));
    expectInvalid(await dispatch(service, 'runtime.start', []));
    expectInvalid(await dispatch(service, 'jobs.events', ['job_1', -1]));
    expect(calls).toHaveLength(0);
  });

  it('validates sync requests with core schemas (scope, relative paths)', async () => {
    const { service, calls } = recordingService();
    const base = { siteId: 'site_a', envId: 'env_a', direction: 'pull' };
    expectInvalid(await dispatch(service, 'sync.plan', [base])); // neither files nor db
    expectInvalid(await dispatch(service, 'sync.plan', [{ ...base, files: { paths: ['../outside'] } }]));
    expectInvalid(await dispatch(service, 'sync.plan', [{ ...base, files: { paths: ['/abs'] } }]));
    expectInvalid(await dispatch(service, 'sync.plan', [{ ...base, direction: 'sideways', db: { mode: 'full' } }]));
    expect(calls).toHaveLength(0);
    const ok = await dispatch(service, 'sync.plan', [{ ...base, files: { paths: ['wp-content/themes'], delete: true }, db: { mode: 'full' } }]);
    expect(ok).toEqual({ ok: true, value: 'ok' });
    expect(calls[0]![0]).toBe('sync.plan');
  });

  it('accepts optional trailing arguments and rejects unknown option keys', async () => {
    const { service, calls } = recordingService();
    expect((await dispatch(service, 'sync.execute', ['plan_abc'])).ok).toBe(true);
    expect((await dispatch(service, 'sync.execute', ['plan_abc', { confirmation: 'acme' }])).ok).toBe(true);
    expectInvalid(await dispatch(service, 'sync.execute', ['plan_abc', { confirmation: 'acme', force: true }]));
    expect((await dispatch(service, 'jobs.events', ['job_1'])).ok).toBe(true);
    expect(calls.map((c) => c[1])).toEqual([['plan_abc', undefined], ['plan_abc', { confirmation: 'acme' }], ['job_1', undefined]]);
  });

  it('refuses urlSource from the renderer (only main and the sync engine write it; T82)', async () => {
    const { service, calls } = recordingService();
    const patch = { url: 'https://acme.example', urlSource: 'sync' };
    expectInvalid(await dispatch(service, 'sites.update', ['site_a', { updateEnvironments: [{ id: 'env_a', patch }] }]));
    expectInvalid(await dispatch(service, 'sites.update', ['site_a', { updateEnvironments: [{ id: 'env_a', patch: { urlSource: undefined } }] }]));
    const env = { name: 'staging', url: 'https://stg.acme.example', urlSource: 'sync', host: { type: 'wpengine', install: 'acmestg' } };
    expectInvalid(await dispatch(service, 'sites.update', ['site_a', { addEnvironments: [env] }]));
    expect(calls).toEqual([]);
    // The same URL without it goes through.
    expect((await dispatch(service, 'sites.update', ['site_a', { updateEnvironments: [{ id: 'env_a', patch: { url: 'https://acme.example' } }] }])).ok).toBe(true);
  });

  it('validates site updates against the environment schema', async () => {
    const { service } = recordingService();
    expectInvalid(await dispatch(service, 'sites.update', ['site_a', { addEnvironments: [{ name: 'x', host: { type: 'ftp' } }] }]));
    expectInvalid(
      await dispatch(service, 'sites.update', ['site_a', { updateEnvironments: [{ id: 'env_a', patch: { host: { type: 'wpengine', install: 'Bad Name' } } }] }]),
    );
    expectInvalid(await dispatch(service, 'sites.update', ['site_a', { rename: 'x' }]));
    expect(
      (await dispatch(service, 'sites.update', ['site_a', { updateEnvironments: [{ id: 'env_a', patch: { host: { type: 'wpengine', install: 'acmecorp' } } }] }])).ok,
    ).toBe(true);
    expect(
      (
        await dispatch(service, 'sites.update', [
          'site_a',
          { addEnvironments: [{ name: 'staging', host: { type: 'ssh', host: 'example.com', user: 'deploy', root: '/var/www/html' } }] },
        ])
      ).ok,
    ).toBe(true);
  });

  it('validates shell targets and settings patches', async () => {
    const { service } = recordingService();
    expectInvalid(await dispatch(service, 'shell.open', [{ kind: 'exec', command: 'rm -rf /' }]));
    expectInvalid(await dispatch(service, 'shell.open', [{ kind: 'folder', siteId: 'site_a', path: 'relative/path' }]));
    expectInvalid(await dispatch(service, 'shell.open', [{ kind: 'editor', siteId: 'site_a', editor: 'vim' }]));
    expectInvalid(await dispatch(service, 'settings.update', [{ theme: 'neon' }]));
    expectInvalid(await dispatch(service, 'settings.update', [{ dataDir: '/tmp/x' }]));
    expectInvalid(await dispatch(service, 'import.applyLocal', [[]]));
    expect((await dispatch(service, 'settings.update', [{ theme: 'dark' }])).ok).toBe(true);
  });

  it('serializes service errors with their code', async () => {
    const { service } = recordingService();
    (service.sites as unknown as Record<string, unknown>).get = () => Promise.reject(new NavetteError('SITE_NOT_FOUND', 'No site "x"'));
    const r = await dispatch(service, 'sites.get', ['x']);
    expect(r).toEqual({ ok: false, error: { name: 'NavetteError', code: 'SITE_NOT_FOUND', message: 'No site "x"' } });
  });
});

describe('registerIpc', () => {
  const trusted = 'file:///app/dist/renderer/index.html';

  function setup() {
    const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
    const ipc = {
      handle: vi.fn((ch: string, fn: (event: IpcEventLike, ...args: unknown[]) => unknown) => handlers.set(ch, fn)),
      removeHandler: vi.fn((ch: string) => handlers.delete(ch)),
    };
    const { service, calls } = recordingService();
    const onSubscribe = vi.fn();
    const dispose = registerIpc(ipc, service, { isTrustedSender: (u) => u === trusted, onSubscribe });
    return { handlers, ipc, calls, dispose, onSubscribe };
  }

  it('registers one handler per method and removes them on dispose', () => {
    const { handlers, dispose } = setup();
    expect([...handlers.keys()].sort()).toEqual(SERVICE_METHODS.map(channelFor).sort());
    dispose();
    expect(handlers.size).toBe(0);
  });

  it('refuses calls from untrusted frames', async () => {
    const { handlers, calls } = setup();
    const h = handlers.get(channelFor('sites.list'))!;
    expect(await h({ senderFrame: { url: 'https://evil.example/' } })).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_SENDER' } });
    expect(await h({ senderFrame: null })).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_SENDER' } });
    expect(calls).toHaveLength(0);
    expect(await h({ senderFrame: { url: trusted } })).toEqual({ ok: true, value: 'ok' });
  });

  it('notifies jobs.subscribe callers (per-window bookkeeping)', async () => {
    const { handlers, onSubscribe } = setup();
    await handlers.get(channelFor('jobs.subscribe'))!({ senderFrame: { url: trusted } });
    expect(onSubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('makeSenderCheck', () => {
  it('trusts only the packaged renderer file or the dev server origin', () => {
    const prod = makeSenderCheck({ preload: '/a/p.cjs', rendererIndex: '/a/dist/renderer/index.html', devServerUrl: undefined });
    expect(prod('file:///a/dist/renderer/index.html')).toBe(true);
    expect(prod('file:///a/dist/renderer/index.html#/x')).toBe(true);
    expect(prod('file:///a/dist/renderer/other.html')).toBe(false);
    expect(prod('http://localhost:5173/')).toBe(false);
    expect(prod(undefined)).toBe(false);
    const dev = makeSenderCheck({ preload: '/a/p.cjs', rendererIndex: '/a/dist/renderer/index.html', devServerUrl: 'http://localhost:5173' });
    expect(dev('http://localhost:5173/src/main.tsx')).toBe(true);
    expect(dev('http://localhost:5174/')).toBe(false);
    expect(dev('https://example.com/')).toBe(false);
  });
});

describe('IPC end to end over the real service', () => {
  it('validates, runs and reports domain errors', async () => {
    const { service } = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_prod', 'production')])] });
    const listed = await dispatch(service, 'sites.list', []);
    expect(listed.ok && (listed.value as unknown[]).length).toBe(1);
    const blocked = await dispatch(service, 'sync.plan', [{ siteId: 'site_acme', envId: 'env_prod', direction: 'pull', db: { mode: 'full' } }]);
    expect(blocked).toMatchObject({ ok: false, error: { code: 'ENV_NEEDS_INSTALL' } });
    const missing = await dispatch(service, 'runtime.start', ['site_nope']);
    expect(missing).toMatchObject({ ok: false, error: { code: 'SITE_NOT_FOUND' } });
  });
});
