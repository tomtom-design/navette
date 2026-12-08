/* Helpers for the per-site lock tests: adopt, runtime edits and new site against sync (and each other). */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { planSync, siteLockFile } from '../../src/index.js';
import type { ExecFn, Site, SiteLockOp, SyncDeps, SyncPlan } from '../../src/index.js';
import { createTestContext } from './fake-context.js';
import { FakeLocal, FakeTransport } from './fake-sync.js';

/** A planned database pull of `site` from a fake staging environment: `executeSync(plan, ctx, deps)` takes the site lock first. */
export async function plannedPull(site: Site, dataDir: string): Promise<{ plan: SyncPlan; deps: SyncDeps }> {
  const env = { id: 'env-stg', name: 'staging', host: { type: 'wpengine' as const, install: 'acmestg' } };
  const withEnv: Site = { ...site, environments: [env] };
  const local = new FakeLocal(withEnv, site.docroot);
  local.home = site.localUrl;
  const deps: SyncDeps = { site: withEnv, env, local, dataDir, transport: new FakeTransport(), httpStatus: () => Promise.resolve(200) };
  const plan = await planSync({ siteId: site.id, envId: env.id, direction: 'pull', db: { mode: 'full' } }, deps, createTestContext());
  return { plan, deps };
}

/** Content of the site's lock file, or undefined when nobody holds the lock. */
export async function lockHolder(dataDir: string, siteId: string): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(siteLockFile(dataDir, siteId), 'utf8').catch(() => undefined);
  return text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
}

/** Another live process (our parent) holds the site's lock for `op`, as the CLI or the app would. Returns its pid. */
export async function holdLockElsewhere(dataDir: string, siteId: string, op: SiteLockOp): Promise<number> {
  const file = siteLockFile(dataDir, siteId);
  await mkdir(path.dirname(file), { recursive: true });
  const pid = process.ppid;
  await writeFile(file, JSON.stringify({ pid, at: '2026-12-07T10:00:00.000Z', op, jobId: 'job_elsewhere' }));
  return pid;
}

/** `fn`, except that the first call matching `match` waits until `open()`; `reached` resolves when that call is made. */
export function gated(fn: ExecFn, match: (cmd: string, args: readonly string[]) => boolean): { fn: ExecFn; reached: Promise<void>; open: () => void } {
  let open!: () => void;
  let hit!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (hit = r));
  let used = false;
  const wrapped: ExecFn = async (cmd, args = [], opts = {}) => {
    if (!used && match(cmd, args)) {
      used = true;
      hit();
      await gate;
    }
    return fn(cmd, args, opts);
  };
  return { fn: wrapped, reached, open };
}
