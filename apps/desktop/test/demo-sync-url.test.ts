/*
 * T82: the demo sync stores its fictional remote home as the URL of an environment without one (core's
 * T56 rule), but only in a scratch registry: never in the user's real Navette data dir.
 */
import path from 'node:path';
import { defaultDataDir, JobManager, SiteRegistry } from '@navette/core';
import type { Environment, JobTask, Site, SyncResult } from '@navette/core';
import { describe, expect, it } from 'vitest';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { createFixture, siteInput, wpeEnv } from './helpers.js';

const STG = wpeEnv('env_stg', 'staging', 'acmestg');

/** Preview and run a files pull of staging through the demo engine, as the service does (registry handed in). */
async function demoPull(dataDir: string, home: string): Promise<{ result: SyncResult; env: Environment; registry: SiteRegistry }> {
  const fx = await createFixture();
  const registry = new SiteRegistry({ dataDir });
  await registry.addSites([siteInput(fx, 'acme', [STG])]);
  const site = (await registry.getSite('acme')) as Site;
  const sync = new DemoSync({ speed: 0, home });
  const jobs = new JobManager();
  const run = async <R>(task: JobTask<R>): Promise<R> => {
    const job = jobs.enqueue('test', task, { title: 'test' });
    expect((await job.done).status).toBe('succeeded');
    return job.result as R;
  };
  const request = { siteId: site.id, envId: 'env_stg', direction: 'pull' as const, files: { paths: ['wp-content'] } };
  const plan = await run((ctx) => sync.plan({ request, site, env: site.environments[0]!, registry }, ctx));
  const result = await run((ctx) => sync.execute(plan, ctx));
  const env = (await registry.getSite('acme'))!.environments[0]!;
  return { result, env, registry };
}

describe('demo sync: the remote home stored as the environment URL (T82)', () => {
  it('stores it in a scratch registry, with urlSource sync', async () => {
    const fx = await createFixture();
    const { result, env } = await demoPull(fx.dataDir, path.join(fx.base, 'home'));
    expect(result.storedEnvUrl).toBe('https://acmestg.wpenginepowered.com');
    expect(env).toMatchObject({ url: 'https://acmestg.wpenginepowered.com', urlSource: 'sync' });
  });

  it("never writes the user's real data dir: no URL, no storedEnvUrl, no warning", async () => {
    const fx = await createFixture();
    const home = path.join(fx.base, 'home');
    // core's default location for this (temp) home, as screenshot mode's assertScreenshotDataDir checks it.
    const { result, env } = await demoPull(defaultDataDir({}, home), home);
    expect(result).not.toHaveProperty('storedEnvUrl');
    expect(result.warnings).toEqual([]);
    expect(env.url).toBeUndefined();
    expect(env.urlSource).toBeUndefined();
  });
});
