/*
 * T122 (contract sync-name-collisions), engine side: `files.collisions: 'keep-newest'` reaches the
 * transport on pulls only; the plan carries the resolved groups, the left-out files (`skipped`, reason
 * name-collision) and one capped warning per left-out file; execute re-checks the groups and the kept files
 * (SYNC_PLAN_STALE) before any backup, passes the groups to the apply, and copies the left-out files onto
 * the result and the history entry. Fictional names only.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeSync, planSync, readSyncHistory, SiteSchema, SyncFilesSchema, SyncRequestSchema } from '../src/index.js';
import type { FileChangeSet, Site, SkippedFileChange, SyncDeps, SyncRequest } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';

const FORMS = 'wp-content/uploads/forms';
const STG = { id: 'env-stg', name: 'staging', host: { type: 'wpengine' as const, install: 'acmestg' } };

let dir: string;
let docroot: string;
let site: Site;
let transport: FakeTransport;
let local: FakeLocal;

const deps = (extra: Partial<SyncDeps> = {}): SyncDeps => ({
  site,
  env: site.environments[0]!,
  local,
  dataDir: path.join(dir, 'data'),
  transport,
  httpStatus: () => Promise.resolve(200),
  ...extra,
});
const request = (direction: 'pull' | 'push', files: SyncRequest['files']): SyncRequest => ({ siteId: site.id, envId: STG.id, direction, ...(files ? { files } : {}) });

const leftOut = (name: string, kept: string, action: 'add' | 'update' = 'add'): SkippedFileChange => ({
  path: `${FORMS}/${name}`,
  action,
  kind: 'file',
  reason: 'name-collision',
  kept: `${FORMS}/${kept}`,
});
/** A transport result with one resolved group (Report.pdf kept over report.pdf). */
const collisions = (kept = 'Report.pdf', other = 'report.pdf'): Partial<FileChangeSet> => ({
  nameCollisions: {
    groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kept: `${FORMS}/${kept}` }],
    folders: [
      { path: 'wp-content/uploads', groups: 1 },
      { path: FORMS, groups: 1 },
    ],
    sameTime: [],
  },
  skipped: [leftOut(other, kept)],
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-collisions-'));
  docroot = path.join(dir, 'public');
  await mkdir(path.join(docroot, FORMS), { recursive: true });
  await writeFile(path.join(docroot, FORMS, 'other.txt'), 'o');
  site = SiteSchema.parse({
    id: 'site-acme',
    slug: 'acme',
    name: 'Acme',
    root: dir,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [STG],
  });
  transport = new FakeTransport();
  transport.changes = [{ path: `${FORMS}/Report.pdf`, action: 'add', kind: 'file', bytes: 12 }];
  local = new FakeLocal(site, docroot);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('SyncFiles.collisions', () => {
  it("is 'refuse' or 'keep-newest', optional (absent = refuse)", () => {
    expect(SyncFilesSchema.parse({ paths: [] })).toEqual({ paths: [] });
    expect(SyncFilesSchema.parse({ paths: [], collisions: 'keep-newest' })).toEqual({ paths: [], collisions: 'keep-newest' });
    expect(SyncFilesSchema.parse({ paths: [], collisions: 'refuse' }).collisions).toBe('refuse');
    expect(SyncFilesSchema.safeParse({ paths: [], collisions: 'keep-oldest' }).success).toBe(false);
    expect(SyncRequestSchema.safeParse(request('pull', { paths: [], collisions: 'keep-newest' })).success).toBe(true);
  });
});

describe('plan', () => {
  it('passes keep-newest to the transport on pulls only', async () => {
    await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    await planSync(request('push', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    await planSync(request('pull', { paths: [] }), deps(), createTestContext());
    expect(transport.planSpecs.map((s) => s.collisions)).toEqual(['keep-newest', undefined, undefined]);
  });

  it('carries nameCollisions (groups with kept, folders), skipped and one warning per left-out file', async () => {
    transport.planExtra = collisions();
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    expect(plan.files!.nameCollisions).toEqual({
      groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kept: `${FORMS}/Report.pdf` }],
      folders: [
        { path: 'wp-content/uploads', groups: 1 },
        { path: FORMS, groups: 1 },
      ],
    });
    expect(plan.files!.skipped).toEqual([leftOut('report.pdf', 'Report.pdf')]);
    expect(plan.files!.entries.map((e) => `${e.action} ${e.path}`)).toEqual([`add ${FORMS}/Report.pdf`]);
    expect(plan.warnings).toContain(`Left out ${FORMS}/report.pdf: same name as ${FORMS}/Report.pdf on this Mac, which is newer`);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
  });

  it('a tie is worded as such; more than 50 left-out files: 50 warnings then "…and N more"', async () => {
    const skipped = Array.from({ length: 53 }, (_, i) => leftOut(`f${i}.pdf`, `F${i}.pdf`));
    transport.planExtra = {
      nameCollisions: {
        groups: skipped.map((s) => ({ paths: [s.kept!, s.path], kept: s.kept! })),
        folders: [{ path: FORMS, groups: 53 }],
        sameTime: [`${FORMS}/f0.pdf`],
      },
      skipped,
    };
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    const lines = plan.warnings.filter((w) => w.startsWith('Left out ') || w.startsWith('…and '));
    expect(lines).toHaveLength(51);
    expect(lines[0]).toBe(`Left out ${FORMS}/f0.pdf: same name as ${FORMS}/F0.pdf on this Mac, which has the same time and comes first by name`);
    expect(lines[1]).toBe(`Left out ${FORMS}/f1.pdf: same name as ${FORMS}/F1.pdf on this Mac, which is newer`);
    expect(lines[50]).toBe('…and 3 more');
    expect(plan.files!.skipped).toHaveLength(53);
  });

  it('T128: a tie in a group whose left-out file sorts past the 50-warning cap still carries tie: true, the others none', async () => {
    const skipped = Array.from({ length: 60 }, (_, i) => leftOut(`f${i}.pdf`, `F${i}.pdf`));
    const groups = skipped.map((s, i) => ({ paths: [s.kept!, s.path], kept: s.kept!, ...(i === 55 ? { tie: true as const } : {}) }));
    transport.planExtra = { nameCollisions: { groups, folders: [{ path: FORMS, groups: 60 }], sameTime: [] }, skipped };
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    const resultGroups = plan.files!.nameCollisions!.groups;
    const tieGroup = resultGroups.find((g) => g.paths.includes(`${FORMS}/f55.pdf`));
    expect(tieGroup).toMatchObject({ tie: true });
    for (const g of resultGroups) if (g !== tieGroup) expect('tie' in g).toBe(false);
    // the warnings still hold exactly 50 "Left out" lines plus the "…and N more" line, unaffected by tie
    const lines = plan.warnings.filter((w) => w.startsWith('Left out ') || w.startsWith('…and '));
    expect(lines).toHaveLength(51);
    expect(lines[50]).toBe('…and 10 more');
  });

  it('no group: neither nameCollisions nor skipped on the plan', async () => {
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    expect(plan.files).not.toHaveProperty('nameCollisions');
    expect(plan.files).not.toHaveProperty('skipped');
    expect(plan.warnings.some((w) => w.startsWith('Left out'))).toBe(false);
  });
});

describe('execute', () => {
  it('re-checks with keep-newest, gives the groups to the apply, copies the left-out files onto the result and the history', async () => {
    transport.planExtra = collisions();
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    const ctx = createTestContext();
    const result = await executeSync(plan, ctx, deps());
    expect(transport.planSpecs.map((s) => s.collisions)).toEqual(['keep-newest', 'keep-newest']);
    expect(transport.transferOptions?.nameCollisions).toEqual(plan.files!.nameCollisions!.groups);
    expect([...(transport.transferOptions?.allowed?.add ?? [])]).toEqual([`${FORMS}/Report.pdf`]);
    expect(result.skipped).toEqual([leftOut('report.pdf', 'Report.pdf')]);
    expect(result.warnings).toContain(`Left out ${FORMS}/report.pdf: same name as ${FORMS}/Report.pdf on this Mac, which is newer`);
    expect(result.warnings.filter((w) => w.includes('report.pdf'))).toHaveLength(1);
    expect(ctx.lines.join('\n')).toMatch(/Left out wp-content\/uploads\/forms\/report\.pdf/);
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry!.skipped).toEqual([leftOut('report.pdf', 'Report.pdf')]);
  });

  it('a different kept file since the preview: SYNC_PLAN_STALE before any backup or write', async () => {
    transport.planExtra = collisions();
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    transport.planExtra = collisions('report.pdf', 'Report.pdf');
    await expect(executeSync(plan, createTestContext(), deps())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(transport.calls.some((c) => c.startsWith('transferFiles'))).toBe(false);
    expect(local.calls.some((c) => c.startsWith('snapshot'))).toBe(false);
  });

  it('different groups since the preview (one more, or none left): SYNC_PLAN_STALE', async () => {
    transport.planExtra = collisions();
    const plan = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    transport.planExtra = {};
    await expect(executeSync(plan, createTestContext(), deps())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });

    transport.planExtra = {};
    const clean = await planSync(request('pull', { paths: [], collisions: 'keep-newest' }), deps(), createTestContext());
    transport.planExtra = collisions();
    await expect(executeSync(clean, createTestContext(), deps())).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(transport.calls.some((c) => c.startsWith('transferFiles'))).toBe(false);
  });
});
