import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireSiteLock,
  appendSyncHistory,
  BackupInventorySchema,
  backupsDir,
  fileTimestamp,
  PrunePlanSchema,
  PruneResultSchema,
  SiteRegistry,
} from '@navette/core';
import type { RuntimeState, Site, SyncHistoryEntry } from '@navette/core';
import { runCli } from '../src/program.js';
import { backupsCliDeps } from '../src/commands/backups.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal } from '../../core/test/helpers/fake-sync.js';

// Scratch data dir only (NAVETTE_DATA_DIR = a mkdtemp folder) and a fake local target: the real Navette
// data folder and real sites are never touched, no DDEV runs.
let dir: string;
let dataDir: string;
let site: Site;
let local: FakeLocal;
let state: RuntimeState;
let prompts: string[];
let answers: string[];
let acme: Record<'a' | 'b' | 'c', { file: string; snap: string }>;
let stray: string;
let old: Record<'a' | 'b', string>;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

const exists = (p: string): Promise<boolean> =>
  lstat(p).then(
    () => true,
    () => false,
  );

async function put(p: string, bytes: number): Promise<string> {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, Buffer.alloc(bytes, 1));
  return p;
}

function entry(over: Partial<SyncHistoryEntry> & Pick<SyncHistoryEntry, 'id' | 'startedAt' | 'backups'>): SyncHistoryEntry {
  return {
    planId: `plan-${over.id}`,
    siteId: site.id,
    siteSlug: site.slug,
    envId: site.environments[0]!.id,
    envName: 'staging',
    direction: 'pull',
    status: 'succeeded',
    endedAt: over.startedAt,
    durationMs: 1000,
    warnings: [],
    ...over,
  };
}

/** A pull of acme at `at`: files archive + DB snapshot, named by its history entry. */
async function pull(at: Date, bytes: number): Promise<{ file: string; snap: string }> {
  const ts = fileTimestamp(at);
  const file = `${ts}-staging-pre-pull-files.tar.gz`;
  const p = await put(path.join(backupsDir(dataDir, 'acme'), file), bytes);
  const snap = `navette-${ts}-pre-pull`;
  local.snapshots.push({ name: snap, at: at.toISOString(), sizeBytes: bytes * 10 });
  await appendSyncHistory(
    dataDir,
    entry({
      id: `pull-${ts}`,
      startedAt: at.toISOString(),
      backups: [
        { kind: 'local-db-snapshot', name: snap, description: 'Local database before the pull' },
        { kind: 'local-files', path: p, description: 'Local files' },
      ],
    }),
  );
  return { file, snap: `snapshot:${snap}` };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-prune-cli-'));
  dataDir = path.join(dir, 'data');
  const root = path.join(dir, 'acme');
  const docroot = path.join(root, 'public');
  await mkdir(docroot, { recursive: true });
  const registry = new SiteRegistry({ dataDir });
  site = await registry.addSite({
    slug: 'acme',
    name: 'Acme',
    root,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [{ name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }],
  });
  local = new FakeLocal(site, docroot);
  local.snapshots = [{ name: 'before-upgrade', at: '2026-01-01T00:00:00.000Z', sizeBytes: 5 }];
  acme = {
    a: await pull(new Date('2020-01-01T00:00:00.000Z'), 100),
    b: await pull(new Date('2020-02-01T00:00:00.000Z'), 200),
    c: await pull(new Date(Date.now() - 3_600_000), 300),
  };
  stray = '20190101T000000Z-staging-pre-pull-files.tar.gz';
  await put(path.join(backupsDir(dataDir, 'acme'), stray), 7);

  // "oldsite" was removed from the registry: its history file and backups folder remain
  const oldDir = backupsDir(dataDir, 'oldsite');
  old = { a: '20200301T000000Z-staging-pre-pull-files.tar.gz', b: '20200401T000000Z-staging-pre-pull-files.tar.gz' };
  for (const [i, name] of [old.a, old.b].entries()) {
    const p = await put(path.join(oldDir, name), 50);
    await appendSyncHistory(dataDir, {
      ...entry({ id: `old-pull-${i}`, startedAt: `2020-0${3 + i}-01T00:00:00.000Z`, backups: [{ kind: 'local-files', path: p, description: 'Local files' }] }),
      siteId: 'site_old',
      siteSlug: 'oldsite',
      envId: 'env_old',
    });
  }

  state = 'running';
  prompts = [];
  answers = [];
  backupsCliDeps.runtime = () => ({ localTarget: () => local, status: () => Promise.resolve({ state }) });
  backupsCliDeps.prompt = (q) => {
    prompts.push(q);
    return Promise.resolve(answers.shift() ?? '');
  };
});

afterEach(async () => {
  delete backupsCliDeps.runtime;
  delete backupsCliDeps.prompt;
  await rm(dir, { recursive: true, force: true });
});

const inAcme = (name: string): string => path.join(backupsDir(dataDir, 'acme'), name);
const removeCalls = (): string[] => local.calls.filter((c) => c.startsWith('removeSnapshot:'));

describe('navette backups prune', () => {
  it('--dry-run lists what would be deleted and the space freed, and deletes nothing', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '1', '--dry-run'], io)).toBe(0);
    const out = io.stdout();
    for (const id of [acme.a.file, acme.b.file, acme.a.snap.slice('snapshot:'.length), acme.b.snap.slice('snapshot:'.length)]) expect(out).toContain(id);
    expect(out).not.toContain(acme.c.file);
    expect(out).toMatch(/Delete 4 backup\(s\)/);
    expect(out).toContain('1 name only');
    expect(out).toContain('Dry run: nothing deleted.');
    expect(prompts).toEqual([]);
    expect(await exists(inAcme(acme.a.file))).toBe(true);
    expect(removeCalls()).toEqual([]);
  });

  it('--dry-run --json prints the plan (PrunePlanSchema)', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--older-than', '30', '--dry-run', '--json'], io)).toBe(0);
    const plan = PrunePlanSchema.parse(JSON.parse(io.stdout()));
    expect(plan.delete.map((i) => i.id).sort()).toEqual([acme.a.file, acme.a.snap, acme.b.file, acme.b.snap].sort());
    expect(plan.freedBytes).toBe(100 + 200 + 1000 + 2000);
    expect(plan.rule).toEqual({ olderThanDays: 30 });
  });

  it('asks first (no: nothing done; yes: deleted)', async () => {
    answers.push('n');
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '1'], io)).toBe(0);
    expect(prompts).toEqual([expect.stringMatching(/Delete these 4 backup\(s\) of acme\? \[y\/N\]/)]);
    expect(io.stdout()).toContain('Nothing done.');
    expect(await exists(inAcme(acme.a.file))).toBe(true);

    answers.push('y');
    const yes = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '1'], yes)).toBe(0);
    expect(yes.stdout()).toMatch(/Deleted 4 backup\(s\), freed /);
    expect(await exists(inAcme(acme.a.file))).toBe(false);
    expect(await exists(inAcme(acme.b.file))).toBe(false);
    expect(await exists(inAcme(acme.c.file))).toBe(true);
    expect(await exists(inAcme(stray))).toBe(true);
    expect(removeCalls().sort()).toEqual([acme.a.snap, acme.b.snap].map((s) => `removeSnapshot:${s.slice('snapshot:'.length)}`).sort());
    expect(local.snapshots.map((s) => s.name)).toContain('before-upgrade');
  });

  it('refuses without --yes when not interactive, and with --json', async () => {
    delete backupsCliDeps.prompt;
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '1'], io)).toBe(1);
    expect(io.stderr()).toMatch(/not interactive: pass --yes/);
    backupsCliDeps.prompt = () => Promise.resolve('y');
    const json = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '1', '--json'], json)).toBe(1);
    expect(json.stderr()).toMatch(/--json: pass --yes/);
    expect(await exists(inAcme(acme.a.file))).toBe(true);
  });

  it('--yes --json: one JSON document { plan, result }', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '1', '--yes', '--json'], io)).toBe(0);
    const out = JSON.parse(io.stdout()) as { plan: unknown; result: unknown };
    const plan = PrunePlanSchema.parse(out.plan);
    const result = PruneResultSchema.parse(out.result);
    expect(result.deleted.sort()).toEqual(plan.delete.map((i) => i.id).sort());
    expect(result.freedBytes).toBe(plan.freedBytes);
  });

  it('without --keep or --older-than: the default retention (keep 5, older than 30 days)', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).toMatch(/newest 5/);
    expect(io.stdout()).toMatch(/older than 30 days/);
    expect(io.stdout()).toContain('Nothing to delete.');
  });

  it('--all: every backups folder, registry site or not', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--dry-run', '--json'], io)).toBe(0);
    const out = JSON.parse(io.stdout()) as { plans: unknown[] };
    const plans = out.plans.map((p) => PrunePlanSchema.parse(p));
    expect(plans.map((p) => p.slug)).toEqual(['acme', 'oldsite']);
    expect(plans[0]!.siteId).toBe(site.id);
    expect(plans[1]!.siteId).toBeUndefined();
    expect(plans[1]!.delete.map((i) => i.id)).toEqual([old.a]);

    answers.push('y');
    const run = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1'], run)).toBe(0);
    expect(prompts).toEqual([expect.stringMatching(/Delete these 5 backup\(s\) across 2 site\(s\)\? \[y\/N\]/)]);
    expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.a))).toBe(false);
    expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.b))).toBe(true);
    expect(await exists(inAcme(acme.a.file))).toBe(false);
  });

  it('a removed site by slug', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'oldsite', '--keep', '1', '--yes', '--json'], io)).toBe(0);
    const out = JSON.parse(io.stdout()) as { plan: unknown; result: unknown };
    expect(PruneResultSchema.parse(out.result).deleted).toEqual([old.a]);
    expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.a))).toBe(false);
  });

  it('rejects bad arguments', async () => {
    for (const args of [
      ['backups', 'prune', 'acme', '--all', '--keep', '1'],
      ['backups', 'prune', '--keep', '1'],
      ['backups', 'prune', 'acme', '--keep', '0'],
      ['backups', 'prune', 'acme', '--keep', 'two'],
      ['backups', 'prune', 'acme', '--older-than', 'soon'],
      ['backups', 'prune', 'nosuch', '--keep', '1', '--yes'],
    ]) {
      const io = memoryIO();
      expect(await runCli(args, io)).toBe(1);
    }
    expect(await exists(inAcme(acme.a.file))).toBe(true);
  });
});

describe('navette backups delete', () => {
  it('deletes one backup (--yes --json), and the list then reports it removed', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', acme.c.file, '--yes', '--json'], io)).toBe(0);
    expect(PruneResultSchema.parse(JSON.parse(io.stdout()))).toEqual({ deleted: [acme.c.file], freedBytes: 300, failed: [] });
    expect(await exists(inAcme(acme.c.file))).toBe(false);

    const list = memoryIO();
    expect(await runCli(['backups', 'list', 'acme', '--json'], list)).toBe(0);
    const inv = BackupInventorySchema.parse(JSON.parse(list.stdout()));
    expect(inv.items.find((i) => i.id === acme.c.file)).toMatchObject({ state: 'missing', removedAt: expect.any(String) as unknown });

    const table = memoryIO();
    expect(await runCli(['backups', 'list', 'acme'], table)).toBe(0);
    expect(table.stdout()).toMatch(/removed/);
  });

  it('asks first, saying when it is the newest of its kind', async () => {
    answers.push('n');
    const io = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', acme.c.snap], io)).toBe(0);
    expect(prompts).toEqual([expect.stringMatching(/Delete .*from acme\? \[y\/N\]/)]);
    expect(io.stdout()).toMatch(/newest/);
    expect(io.stdout()).toContain('Nothing done.');
    expect(removeCalls()).toEqual([]);

    answers.push('y');
    const yes = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', acme.c.snap], yes)).toBe(0);
    expect(removeCalls()).toEqual([`removeSnapshot:${acme.c.snap.slice('snapshot:'.length)}`]);
    expect(yes.stdout()).toMatch(/Deleted /);
  });

  it('a name-only backup needs --unverified', async () => {
    const io = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', stray, '--yes'], io)).toBe(1);
    expect(io.stderr()).toContain(`${stray} is not named in this site's sync history`);
    expect(io.stderr()).toContain('(--unverified)');
    expect(await exists(inAcme(stray))).toBe(true);
    const ok = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', stray, '--unverified', '--yes'], ok)).toBe(0);
    expect(await exists(inAcme(stray))).toBe(false);
  });

  it('never deletes a snapshot the user made, nor an unknown backup', async () => {
    for (const id of ['snapshot:before-upgrade', 'nope.tar.gz']) {
      const io = memoryIO();
      expect(await runCli(['backups', 'delete', 'acme', id, '--yes', '--unverified'], io)).toBe(1);
    }
    expect(removeCalls()).toEqual([]);
    expect(local.snapshots.map((s) => s.name)).toContain('before-upgrade');
  });

  it('works on a removed site by slug (list and delete); an unknown slug is an error', async () => {
    const list = memoryIO();
    expect(await runCli(['backups', 'list', 'oldsite', '--json'], list)).toBe(0);
    const inv = BackupInventorySchema.parse(JSON.parse(list.stdout()));
    expect(inv.items.map((i) => [i.id, i.verified])).toEqual([
      [old.b, true],
      [old.a, true],
    ]);
    const io = memoryIO();
    expect(await runCli(['backups', 'delete', 'oldsite', old.b, '--yes'], io)).toBe(0);
    expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.b))).toBe(false);

    const none = memoryIO();
    expect(await runCli(['backups', 'delete', 'nosuch', 'x.tar.gz', '--yes'], none)).toBe(1);
    expect(await runCli(['backups', 'list', 'nosuch'], memoryIO())).toBe(1);
  });
});

describe('T175: review of T134', () => {
  it('a slug that names a registry site’s backups folder another way is refused, never a removed site outside the site lock', async () => {
    for (const args of [
      ['backups', 'delete', 'Acme', stray, '--unverified', '--yes'],
      ['backups', 'prune', 'ACME', '--keep', '1', '--yes'],
      ['backups', 'list', 'Acme'],
    ]) {
      const io = memoryIO();
      expect(await runCli(args, io)).toBe(1);
      expect(io.stderr()).toMatch(/did you mean acme/);
    }
    expect(await exists(inAcme(stray))).toBe(true);
    expect(await exists(inAcme(acme.a.file))).toBe(true);
    // a removed site is taken only under the folder's own name
    const io = memoryIO();
    expect(await runCli(['backups', 'list', 'OldSite'], io)).toBe(1);
  });

  it('prune --all continues past a site that fails, prints every site (--json: an error per site) and exits non-zero', async () => {
    const held = await acquireSiteLock(dataDir, site.id, { op: 'sync' });
    try {
      const io = memoryIO();
      expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--yes', '--json'], io)).toBe(1);
      const out = JSON.parse(io.stdout()) as { sites: Array<{ plan: unknown; result: unknown; error?: { code?: string; message: string } }> };
      expect(out.sites.map((s) => PrunePlanSchema.parse(s.plan).slug)).toEqual(['acme', 'oldsite']);
      expect(out.sites[0]!.error).toMatchObject({ code: 'SYNC_SITE_BUSY', message: expect.any(String) as unknown });
      expect(PruneResultSchema.parse(out.sites[0]!.result)).toEqual({ deleted: [], freedBytes: 0, failed: [] });
      expect(out.sites[1]!.error).toBeUndefined();
      expect(PruneResultSchema.parse(out.sites[1]!.result).deleted).toEqual([old.a]);
      expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.a))).toBe(false);
      expect(await exists(inAcme(acme.a.file))).toBe(true);

      // without --json: the failing site on stderr, the exit code non-zero
      await put(path.join(backupsDir(dataDir, 'oldsite'), '20190101T000000Z-staging-pre-pull-files.tar.gz'), 3);
      const text = memoryIO();
      expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--yes'], text)).toBe(1);
      expect(text.stderr()).toMatch(/! acme: /);
    } finally {
      await held.release();
    }
  });

  it('prune --all stops at an interrupt: the running site and the ones after it carry CANCELLED, the JSON is still printed', async () => {
    const remove = local.removeSnapshot.bind(local);
    local.removeSnapshot = async (name, ctx) => {
      process.emit('SIGINT'); // Ctrl-C while acme is pruned (runJob cancels its job)
      return remove(name, ctx);
    };
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--yes', '--json'], io)).toBe(1);
    const out = JSON.parse(io.stdout()) as { sites: Array<{ plan: unknown; result: unknown; error?: { code?: string; message: string } }> };
    expect(out.sites[0]!.error).toMatchObject({ code: 'CANCELLED' });
    expect(out.sites[1]!.error).toMatchObject({ code: 'CANCELLED', message: expect.stringMatching(/Not pruned/) as unknown });
    expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.a))).toBe(true);
    expect(io.stderr()).toMatch(/interrupted: 2 site\(s\) not pruned/);
  });

  it('a snapshot the user took with `navette db snapshot` is listed as the user’s own, never pruned nor deleted', async () => {
    // `backups list` reads the snapshots from the site's .ddev/db_snapshots on disk; prune and delete through the fake runtime
    await put(path.join(site.root, '.ddev', 'db_snapshots', 'navette-20200101000000-mysql_8.0.gz'), 9);
    local.snapshots.push({ name: 'navette-20200101000000', at: '2020-01-01T00:00:00.000Z', sizeBytes: 9 });
    const io = memoryIO();
    expect(await runCli(['backups', 'list', 'acme'], io)).toBe(0);
    expect(io.stdout()).toMatch(/\s+local-db-snapshot\s+-\s+9 B\s+yours\s+navette-20200101000000$/m);
    expect(io.stdout()).toMatch(/yours: a snapshot you took/);
    const del = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', 'snapshot:navette-20200101000000', '--unverified', '--yes'], del)).toBe(1);
    expect(del.stderr()).toMatch(/snapshot you took/);
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--yes'], memoryIO())).toBe(0);
    expect(local.snapshots.map((s) => s.name)).toContain('navette-20200101000000');
  });

  it('backups list --all includes removed sites’ folders, marked as removed sites', async () => {
    const json = memoryIO();
    expect(await runCli(['backups', 'list', '--all', '--json'], json)).toBe(0);
    const out = JSON.parse(json.stdout()) as { totalBytes: number; sites: Array<{ slug: string; removed?: boolean; inventory: unknown }> };
    expect(out.sites.map((s) => [s.slug, s.removed ?? false])).toEqual([
      ['acme', false],
      ['oldsite', true],
    ]);
    const acmeInv = BackupInventorySchema.parse(out.sites[0]!.inventory);
    expect(BackupInventorySchema.parse(out.sites[1]!.inventory).totalBytes).toBe(100);
    expect(out.totalBytes).toBe(acmeInv.totalBytes + 100);

    const table = memoryIO();
    expect(await runCli(['backups', 'list', '--all'], table)).toBe(0);
    expect(table.stdout()).toMatch(/^oldsite \(removed\)\s+2\s+0\s+100 B$/m);
    expect(table.stdout()).toMatch(/across 2 site\(s\)/);
  });
});

describe('T178: last review round of T175', () => {
  const LEFT_ID = '20261101T000000Z-staging-pre-push-files';
  const leftPath = (): string => inAcme(`.navette-removing-0a1b2c3d-${LEFT_ID}`);

  it('a prune whose only work is a leftover runs and frees it; the preview, the question and the result say so', async () => {
    const left = leftPath();
    await put(path.join(left, 'x.txt'), 33);
    const dry = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '5', '--dry-run'], dry)).toBe(0);
    expect(dry.stdout()).toContain('No backup to delete.');
    expect(dry.stdout()).not.toContain('Nothing to delete.');
    expect(dry.stdout()).toMatch(/Remove 1 folder\(s\) left by an earlier removal \(no longer backups\), freeing 33 B/);
    expect(dry.stdout()).not.toMatch(/next prune/);
    expect(await exists(left)).toBe(true);

    answers.push('y');
    const io = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '5'], io)).toBe(0);
    expect(prompts).toEqual([expect.stringMatching(/Remove 1 folder\(s\) left by an earlier removal in acme's backups\? \[y\/N\]/)]);
    expect(io.stdout()).toMatch(/acme: Removed 1 folder\(s\) left by an earlier removal, freed 33 B/);
    expect(await exists(left)).toBe(false);

    // --json: the plan's leftovers, the result's swept
    await put(path.join(left, 'x.txt'), 33);
    const json = memoryIO();
    expect(await runCli(['backups', 'prune', 'acme', '--keep', '5', '--yes', '--json'], json)).toBe(0);
    const out = JSON.parse(json.stdout()) as { plan: unknown; result: unknown };
    expect(PrunePlanSchema.parse(out.plan).leftovers).toEqual({ count: 1, bytes: 33 });
    expect(PruneResultSchema.parse(out.result).swept).toEqual([{ id: LEFT_ID, path: left, bytes: 33 }]);
    expect(await exists(left)).toBe(false);

    // --all with only a leftover: asked and run too
    await put(path.join(left, 'x.txt'), 33);
    answers.push('y');
    const all = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '5'], all)).toBe(0);
    expect(prompts.at(-1)).toMatch(/Remove 1 folder\(s\) left by an earlier removal across 1 site\(s\)\? \[y\/N\]/);
    expect(await exists(left)).toBe(false);
  });

  it('backups delete states what the sweep removed; anything else with the prefix is left alone', async () => {
    const left = leftPath();
    await put(path.join(left, 'x.txt'), 33);
    const other = inAcme('.navette-removing-keep-20261101T000000Z-staging-pre-push-files');
    await put(path.join(other, 'x.txt'), 5);
    // T180: a regular file of the exact shape is not Navette's (it only renames folders)
    const file = inAcme('.navette-removing-0a1b2c3e-20261101T000000Z-staging-pre-push.sql.gz');
    await put(file, 4);
    const io = memoryIO();
    expect(await runCli(['backups', 'delete', 'acme', acme.a.file, '--yes'], io)).toBe(0);
    expect(io.stdout()).toMatch(/Also removed 1 folder\(s\) left by an earlier removal, freed 33 B/);
    expect(io.stdout()).toContain(left);
    expect(io.stdout()).not.toContain(other);
    expect(io.stdout()).not.toContain(file);
    expect(await exists(left)).toBe(false);
    expect(await exists(other)).toBe(true);
    expect(await exists(file)).toBe(true);
    expect(io.stderr()).toContain(`${other} starts with .navette-removing-`);
    expect(io.stderr()).toContain(`${file} starts with .navette-removing-`);
  });

  it('prune --all: a site whose plan fails is reported (--json: plan null and its error), the others are pruned, the exit code is non-zero', async () => {
    const registry = new SiteRegistry({ dataDir });
    const root = path.join(dir, 'beta');
    await mkdir(path.join(root, 'public'), { recursive: true });
    const beta = await registry.addSite({
      slug: 'beta',
      name: 'Beta',
      root,
      docroot: path.join(root, 'public'),
      localUrl: 'https://beta.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [{ name: 'staging', host: { type: 'wpengine', install: 'betastg' } }],
    });
    // its history cannot be read: the plan fails
    await mkdir(path.join(dataDir, 'history', `${beta.id}.jsonl`), { recursive: true });

    const dry = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--dry-run', '--json'], dry)).toBe(1);
    const d = JSON.parse(dry.stdout()) as { plans: unknown[]; errors: Array<{ slug: string; code?: string; message: string }> };
    expect(d.plans.map((p) => PrunePlanSchema.parse(p).slug)).toEqual(['acme', 'oldsite']);
    expect(d.errors).toHaveLength(1);
    expect(d.errors[0]).toMatchObject({ slug: 'beta', message: expect.any(String) as unknown });
    expect(await exists(inAcme(acme.a.file))).toBe(true);

    const io = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--yes', '--json'], io)).toBe(1);
    const out = JSON.parse(io.stdout()) as { sites: Array<{ slug: string; plan: unknown; result: unknown; error?: { code?: string; message: string } }> };
    expect(out.sites.map((s) => s.slug)).toEqual(['acme', 'beta', 'oldsite']);
    expect(out.sites[1]).toMatchObject({ slug: 'beta', plan: null, result: { deleted: [], freedBytes: 0, failed: [] }, error: { message: expect.any(String) as unknown } });
    expect(out.sites[0]!.error).toBeUndefined();
    expect(PruneResultSchema.parse(out.sites[0]!.result).deleted).toHaveLength(4);
    expect(PruneResultSchema.parse(out.sites[2]!.result).deleted).toEqual([old.a]);
    expect(await exists(inAcme(acme.a.file))).toBe(false);
    expect(await exists(path.join(backupsDir(dataDir, 'oldsite'), old.a))).toBe(false);
    expect(io.stderr()).toMatch(/1 site\(s\) not pruned/);

    // text: the failing site on stderr, the others' previews printed; nothing left to delete still exits non-zero
    const text = memoryIO();
    expect(await runCli(['backups', 'prune', '--all', '--keep', '1', '--yes'], text)).toBe(1);
    expect(text.stderr()).toMatch(/! beta: /);
    expect(text.stdout()).toContain('Prune acme');
    expect(text.stdout()).toContain('Prune oldsite');
    // one site: its own error, as before
    expect(await runCli(['backups', 'prune', 'beta', '--keep', '1', '--yes'], memoryIO())).toBe(1);
  });

  it.runIf(process.platform === 'darwin')('a folder whose deletion failed after the rename: a line says what is not freed yet, the exit code stays 0', async () => {
    const run = promisify(execFile);
    const folders: string[] = [];
    for (const [i, at] of [new Date('2020-01-01T00:00:00.000Z'), new Date('2020-02-01T00:00:00.000Z')].entries()) {
      const id = `${fileTimestamp(at)}-staging-pre-push-files`;
      await put(inAcme(path.join(id, 'sub', 'b.txt')), 20);
      await appendSyncHistory(
        dataDir,
        entry({ id: `push-files-${i}`, direction: 'push', startedAt: at.toISOString(), backups: [{ kind: 'remote-files', path: inAcme(id), description: 'Remote files' }] }),
      );
      await run('chflags', ['uchg', inAcme(path.join(id, 'sub', 'b.txt'))]);
      folders.push(id);
    }
    try {
      const io = memoryIO();
      expect(await runCli(['backups', 'prune', 'acme', '--keep', '1', '--yes'], io)).toBe(0);
      expect(io.stderr()).toMatch(new RegExp(`! ${folders[0]} removed as a backup, 20 B not freed yet \\(.+\\.navette-removing-[0-9a-f]{8}-${folders[0]}\\)`));
      const json = memoryIO();
      expect(await runCli(['backups', 'delete', 'acme', folders[1]!, '--yes', '--json'], json)).toBe(0);
      const result = PruneResultSchema.parse(JSON.parse(json.stdout()));
      expect(result.deleted).toEqual([folders[1]]);
      expect(result.leftovers?.map((l) => l.id).sort()).toEqual([...folders].sort());
    } finally {
      await run('chflags', ['-R', 'nouchg', backupsDir(dataDir, 'acme')]).catch(() => undefined);
    }
  });

  it('undoing a history entry whose backups Navette removed says so, and when', async () => {
    expect(await runCli(['backups', 'delete', 'acme', acme.a.file, '--yes'], memoryIO())).toBe(0);
    expect(await runCli(['backups', 'delete', 'acme', acme.a.snap, '--yes'], memoryIO())).toBe(0);
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', `pull-${fileTimestamp(new Date('2020-01-01T00:00:00.000Z'))}`, '--dry-run'], io)).toBe(1);
    expect(io.stderr()).toMatch(/its backup\(s\) were removed by Navette on \d{4}-\d{2}-\d{2}/);
    expect(io.stderr()).not.toMatch(/cleanup/);
  });
});
