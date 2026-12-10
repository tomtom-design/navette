/*
 * Saved job logs (T70): the writer's format, redaction (only core's redacted events reach the file),
 * rotation by count and age, bounded reads, missing files, the IPC surface (zod, no paths) and the
 * background recorder of Reveal in Finder / Copy.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JobManager, NavetteError } from '@navette/core';
import type { JobContext, JobSnapshot } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { LOG_COPY_MAX_CHARS, LOG_READ_MAX_LINES } from '../src/shared/job-logs.js';
import type { JobLogHeader } from '../src/shared/job-logs.js';
import type { ServiceEvent } from '../src/shared/types.js';
import { dispatch } from '../src/main/ipc.js';
import { desktopEffects } from '../src/main/desktop-effects.js';
import { JOB_LOG_GONE, JOB_LOG_NAME_RE, jobLogsService, JobLogStore, parseLine } from '../src/main/service/job-logs.js';
import type { JobLogStoreOptions } from '../src/main/service/job-logs.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const SITE = { name: 'Acme Corp', slug: 'acme', environments: [{ id: 'env_stg', name: 'staging' }] };

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'navette-job-logs-'));
}

/** A JobManager whose events feed a JobLogStore in `<base>/logs/jobs` (like main). */
async function harness(opts: Partial<JobLogStoreOptions> = {}) {
  const base = await tempDir();
  const manager = new JobManager({ retainFinished: 500 });
  const warnings: string[] = [];
  const saved: JobLogHeader[] = [];
  const store = new JobLogStore({
    dir: path.join(base, 'logs', 'jobs'),
    job: (id) => manager.get(id),
    site: (id) => Promise.resolve(id === 'site_acme' ? SITE : undefined),
    log: (l) => warnings.push(l),
    onSaved: (h) => saved.push(h),
    ...opts,
  });
  manager.subscribe((e) => store.onEvent(e));
  const run = async (kind: string, task: (ctx: JobContext) => Promise<unknown>, extra: { secrets?: string[]; meta?: Record<string, unknown>; title?: string } = {}) => {
    const job = manager.enqueue(kind, task, { title: extra.title ?? `Pull staging → Local · Acme Corp`, meta: extra.meta ?? { siteId: 'site_acme', envId: 'env_stg' }, ...(extra.secrets ? { secrets: extra.secrets } : {}) });
    const snap: JobSnapshot = await job.done;
    await store.flush();
    return snap;
  };
  const files = async () => (await readdir(store.dir).catch(() => [] as string[])).filter((f) => f.endsWith('.log')).sort();
  return { base, manager, store, warnings, saved, run, files };
}

describe('job log writer', () => {
  it('writes a finished job as a header plus one stamped line per event, mode 0600 in a 0700 folder', async () => {
    const h = await harness();
    const snap = await h.run('sync.pull', async (ctx) => {
      ctx.info('Connecting to acmestg@acmestg.ssh.wpengine.net');
      await ctx.step('Download database', () => {
        ctx.log('info', 'first line\nsecond line', { stream: 'stdout' });
        ctx.warn('\u001b[33mslow\u001b[0m transfer');
      });
      ctx.debug('details');
      await ctx.step('Import database', () => {
        throw new NavetteError('DB_IMPORT_FAILED', 'mysql said no');
      });
    });
    expect(snap.status).toBe('failed');
    const [name] = await h.files();
    expect(name).toMatch(/^\d{8}-\d{6}-acme-pull-job_[a-z0-9]{12}\.log$/);
    expect(name).toMatch(JOB_LOG_NAME_RE);
    expect(name!.endsWith(`-${snap.id}.log`)).toBe(true);
    const file = path.join(h.store.dir, name!);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(h.store.dir)).mode & 0o777).toBe(0o700);

    const text = await readFile(file, 'utf8');
    const [head, body] = text.split(/\n-{72}\n/);
    expect(head).toContain('Navette job log');
    expect(head).toMatch(/^Site: {8}Acme Corp \(acme\)$/m);
    expect(head).toMatch(/^Environment: staging$/m);
    expect(head).toMatch(/^Operation: {3}Pull$/m);
    expect(head).toMatch(/^Kind: {8}sync\.pull$/m);
    expect(head).toMatch(new RegExp(`^Job: {9}${snap.id}$`, 'm'));
    expect(head).toMatch(/^Status: {6}failed$/m);
    expect(head).toMatch(/^Started: {5}\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/m);
    expect(head).toMatch(/^Duration: {4}\d+\.\d s$/m);
    expect(head).toMatch(/^Error: {7}DB_IMPORT_FAILED: mysql said no$/m);

    const lines = body!.trimEnd().split('\n');
    for (const l of lines) expect(l).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2} (DEBUG|INFO |WARN |ERROR) /);
    const texts = lines.map((l) => parseLine(l));
    expect(texts.map((l) => `${l.level} ${l.text}`)).toEqual([
      'info Connecting to acmestg@acmestg.ssh.wpengine.net',
      'info ▸ Download database',
      'info first line',
      'info second line',
      'warn slow transfer',
      expect.stringMatching(/^info ✓ Download database \(\d+\.\d s\)$/),
      'debug details',
      'info ▸ Import database',
      'error ✗ Import database failed: DB_IMPORT_FAILED: mysql said no',
      'error Failed: DB_IMPORT_FAILED: mysql said no',
    ]);
    expect(texts.every((l) => typeof l.ts === 'number')).toBe(true);

    // Main tells the renderer (Show Log appears); the header round-trips.
    expect(h.saved).toEqual([expect.objectContaining({ jobId: snap.id, kind: 'sync.pull', operation: 'Pull', status: 'failed', site: 'Acme Corp', environment: 'staging' })]);
    const view = await h.store.read(snap.id);
    expect(view?.header).toEqual(h.saved[0]);
    expect(view?.lines).toHaveLength(10);
    expect(view?.truncated).toBeUndefined();
    expect(h.warnings).toEqual([]);
  });

  it('saves succeeded and cancelled jobs of the logged kinds only', async () => {
    const h = await harness();
    const ok = await h.run('runtime.start', (ctx) => Promise.resolve(ctx.info('started')), { meta: { siteId: 'site_acme' }, title: 'Start Acme Corp' });
    await h.run('sync.tables', (ctx) => Promise.resolve(ctx.info('listing tables')));
    await h.run('wpe.test', (ctx) => Promise.resolve(ctx.info('testing')));
    const cancelled = h.manager.enqueue(
      'sync.push',
      (ctx) =>
        new Promise((_, reject) => {
          ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason as Error));
        }),
      { title: 'Push Local → staging · Acme Corp', meta: { siteId: 'site_acme', envId: 'env_stg' } },
    );
    await new Promise((r) => setTimeout(r, 5));
    h.manager.cancel(cancelled.id, 'Cancelled by user');
    await cancelled.done;
    await h.store.flush();
    const list = await h.store.list();
    expect(list.map((l) => [l.kind, l.status]).sort()).toEqual([
      ['runtime.start', 'succeeded'],
      ['sync.push', 'cancelled'],
    ]);
    expect(list.find((l) => l.jobId === ok.id)).toMatchObject({ operation: 'Start', site: 'Acme Corp' });
    expect(list.find((l) => l.kind === 'sync.push')?.error).toEqual({ code: 'CANCELLED', message: 'Cancelled by user' });
    expect((await h.files()).map((f) => f.replace(/^\d{8}-\d{6}-/, '').replace(/-job_\w+\.log$/, '')).sort()).toEqual(['acme-push', 'acme-start']);
  });

  it('never writes a secret: job secrets and ones registered with addSecret are masked in lines, steps and the error', async () => {
    const h = await harness();
    const early = 'early-Secret-4242';
    const late = 'late-Secret-9898';
    const snap = await h.run(
      'site.create',
      async (ctx) => {
        ctx.info(`admin password ${early}`);
        ctx.addSecret(late);
        ctx.info(`token=${late} and ${early}`);
        ctx.progress(1, 2, { message: `sending ${late}` });
        ctx.log('info', `stderr echo ${late}`, { stream: 'stderr' });
        await ctx.step('Install WordPress', () => {
          throw new NavetteError('WP_INSTALL_FAILED', `wp core install --admin_password=${late} failed`);
        });
      },
      { secrets: [early], meta: { siteId: 'site_new', siteName: 'New Site', siteSlug: 'new-site' }, title: 'Create New Site' },
    );
    expect(snap.status).toBe('failed');
    const [name] = await h.files();
    expect(name).toMatch(/^\d{8}-\d{6}-new-site-create-job_/);
    const text = await readFile(path.join(h.store.dir, name!), 'utf8');
    expect(text).not.toContain(early);
    expect(text).not.toContain(late);
    expect(text).toContain('admin password ***');
    expect(text).toMatch(/^Site: {8}New Site \(new-site\)$/m); // a failed creation removed the site: its name comes from the job
    expect(text).toContain('wp core install --admin_password=*** failed');
    // Every way out of main says the same.
    const all = JSON.stringify([await h.store.list(), await h.store.read(snap.id), await h.store.text(snap.id)]);
    expect(all).not.toContain(early);
    expect(all).not.toContain(late);
  });

  it('keeps the end of a very long job and says how many lines went', async () => {
    const h = await harness({ maxLinesPerJob: 100 });
    const snap = await h.run('sync.pull', (ctx) => {
      for (let i = 1; i <= 350; i++) ctx.info(`line ${i}`);
      return Promise.resolve();
    });
    const view = await h.store.read(snap.id);
    expect(view!.lines).toHaveLength(101);
    expect(view!.lines[0]).toEqual({ level: 'info', text: '[251 earlier lines were not kept]' });
    expect(view!.lines[1]!.text).toBe('line 252');
    expect(view!.lines.at(-1)!.text).toBe('Finished');
  });

  it('logs a write that fails and never fails the job', async () => {
    const base = await tempDir();
    const blocked = path.join(base, 'logs');
    await writeFile(blocked, 'not a folder');
    const h = await harness({ dir: path.join(blocked, 'jobs') });
    const snap = await h.run('sync.pull', (ctx) => Promise.resolve(ctx.info('ok')));
    expect(snap.status).toBe('succeeded');
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(/^\[navette\] job log: could not save the log of “Pull staging → Local · Acme Corp” \(job_\w+\): /);
    expect(h.saved).toEqual([]);
  });
});

describe('job log rotation', () => {
  const day = 24 * 60 * 60 * 1000;

  it('keeps the newest files only, after each write', async () => {
    const h = await harness({ keep: 3 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await h.run('runtime.stop', (ctx) => Promise.resolve(ctx.info(`stop ${i}`)), { meta: { siteId: 'site_acme' }, title: 'Stop Acme Corp' })).id);
      // Distinct modification times (newest last).
      const name = (await h.files()).find((f) => f.endsWith(`-${ids[i]}.log`))!;
      const t = new Date(Date.now() - (10 - i) * 1000);
      await utimes(path.join(h.store.dir, name), t, t);
    }
    const left = await h.files();
    expect(left).toHaveLength(3);
    expect(ids.slice(2).every((id) => left.some((f) => f.endsWith(`-${id}.log`)))).toBe(true);
    expect((await h.store.list()).map((l) => l.jobId).sort()).toEqual(ids.slice(2).sort());
    expect(await h.store.read(ids[0]!)).toBeNull();
  });

  it('drops logs older than 30 days at launch, and leaves other files alone', async () => {
    const dir = path.join(await tempDir(), 'logs', 'jobs');
    await mkdir(dir, { recursive: true });
    const header = (id: string) => `Navette job log\nKind:        sync.pull\nJob:         ${id}\nStatus:      succeeded\n${'-'.repeat(72)}\n`;
    const old = '20261001-101010-acme-pull-job_old000000000.log';
    const recent = '20261201-101010-acme-pull-job_new000000000.log';
    const foreign = 'notes.txt';
    const staleTmp = `.${recent}.123.abcdef.tmp`;
    for (const [name, content] of [
      [old, header('job_old000000000')],
      [recent, header('job_new000000000')],
      [foreign, 'mine'],
      [staleTmp, 'partial'],
    ] as const) {
      await writeFile(path.join(dir, name), content);
    }
    const now = Date.UTC(2026, 11, 9, 12);
    const at = (ms: number) => new Date(ms);
    await utimes(path.join(dir, old), at(now - 31 * day), at(now - 31 * day));
    await utimes(path.join(dir, recent), at(now - 29 * day), at(now - 29 * day));
    await utimes(path.join(dir, foreign), at(now - 90 * day), at(now - 90 * day));
    await utimes(path.join(dir, staleTmp), at(now - 2 * day), at(now - 2 * day));
    const store = new JobLogStore({ dir, job: () => undefined, site: () => Promise.resolve(undefined), now: () => now, log: () => undefined });
    await store.prune();
    expect((await readdir(dir)).sort()).toEqual([recent, foreign].sort());
    expect((await store.list()).map((l) => l.jobId)).toEqual(['job_new000000000']);
  });
});

describe('bounded reads and missing logs', () => {
  it('answers the last 5,000 lines, from at most 2 MB', async () => {
    const h = await harness();
    const many = await h.run('sync.pull', (ctx) => {
      for (let i = 1; i <= LOG_READ_MAX_LINES + 700; i++) ctx.info(`line ${i}`);
      return Promise.resolve();
    });
    const view = await h.store.read(many.id);
    expect(view!.truncated).toBe(true);
    expect(view!.lines).toHaveLength(LOG_READ_MAX_LINES);
    expect(view!.lines.at(-1)!.text).toBe('Finished');
    expect(view!.lines[0]!.text).toBe(`line ${700 + 2}`);

    const wide = await h.run('sync.push', (ctx) => {
      for (let i = 1; i <= 3000; i++) ctx.info(`${String(i).padStart(5, '0')} ${'x'.repeat(1000)}`);
      return Promise.resolve();
    });
    const v2 = await h.store.read(wide.id);
    expect(v2!.truncated).toBe(true);
    expect(JSON.stringify(v2!.lines).length).toBeLessThan(2.2 * 1024 * 1024);
    expect(v2!.lines.length).toBeLessThan(3000);
    // Starts on a whole line, and the header is still read from the top of the file.
    expect(v2!.lines[0]).toMatchObject({ level: 'info', ts: expect.any(Number) });
    expect(v2!.header).toMatchObject({ jobId: wide.id, kind: 'sync.push' });
    // Copy takes the whole file (up to 16 MB).
    expect((await h.store.text(wide.id))!.split('\n').filter((l) => l.includes('x'.repeat(1000)))).toHaveLength(3000);
  });

  it('a log that is gone reads as null; Reveal and Copy say it is no longer available', async () => {
    const h = await harness();
    const snap = await h.run('sync.pull', (ctx) => Promise.resolve(ctx.info('ok')));
    const revealed: string[] = [];
    const copied: string[] = [];
    const logs = jobLogsService({ store: h.store, revealInFinder: (f) => revealed.push(f), writeClipboard: (t) => void copied.push(t) });

    expect(await logs.read('job_unknown00000')).toBeNull();
    await logs.reveal(snap.id);
    expect(revealed).toEqual([path.join(h.store.dir, (await h.files())[0]!)]);
    expect(await logs.copy(snap.id)).toEqual({ lines: expect.any(Number) });
    expect(copied[0]).toContain('Navette job log');
    expect(await logs.copy(snap.id, { selection: 'one\ntwo' })).toEqual({ lines: 2 });
    expect(copied[1]).toBe('one\ntwo');

    await rm(revealed[0]!);
    expect(await logs.read(snap.id)).toBeNull();
    await expect(logs.reveal(snap.id)).rejects.toMatchObject({ code: 'JOB_LOG_NOT_FOUND', message: JOB_LOG_GONE });
    await expect(logs.copy(snap.id)).rejects.toMatchObject({ code: 'JOB_LOG_NOT_FOUND' });
    expect(revealed).toHaveLength(1);
  });
});

describe('logs over IPC and the service', () => {
  it('validates job ids and copy options (zod), and never takes a path', async () => {
    const t = await createTestService({ jobLogs: {} });
    const svc = t.service;
    for (const bad of [['../etc/passwd'], ['/tmp/x.log'], [''], [42], ['job_a', 'extra']]) {
      const r = await dispatch(svc, 'logs.read', bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    }
    expect((await dispatch(svc, 'logs.list', ['x'])).ok).toBe(false);
    expect((await dispatch(svc, 'logs.reveal', ['a/b'])).ok).toBe(false);
    expect((await dispatch(svc, 'logs.copy', ['job_a', { path: '/tmp/x' }])).ok).toBe(false);
    expect((await dispatch(svc, 'logs.copy', ['job_a', { selection: '' }])).ok).toBe(false);
    expect((await dispatch(svc, 'logs.copy', ['job_a', { selection: 'x'.repeat(LOG_COPY_MAX_CHARS + 1) }])).ok).toBe(false);
    expect(await dispatch(svc, 'logs.list', [])).toEqual({ ok: true, value: [] });
    expect(await dispatch(svc, 'logs.read', ['job_none'])).toEqual({ ok: true, value: null });
    const gone = await dispatch(svc, 'logs.reveal', ['job_none']);
    expect(gone).toMatchObject({ ok: false, error: { code: 'JOB_LOG_NOT_FOUND', message: JOB_LOG_GONE } });
  });

  it('a demo pull is saved under <dataDir>/logs/jobs, announced, read, revealed and copied by job id', async () => {
    const copied: string[] = [];
    const t = await createTestService({
      running: ['site_acme'],
      sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])],
      clipboard: { writeText: (s) => void copied.push(s) },
      jobLogs: {},
    });
    const events: ServiceEvent[] = [];
    t.service.onEvent((e) => events.push(e));
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', files: { paths: ['wp-content'] } });
    const job = await t.service.sync.execute(plan.id);
    await t.service.hub.manager.get(job.id)!.done;
    await t.service.dispose(); // waits for the log to be written

    const saved = events.find((e): e is Extract<ServiceEvent, { type: 'job-log-saved' }> => e.type === 'job-log-saved' && e.log.jobId === job.id);
    expect(saved?.log).toMatchObject({ jobId: job.id, kind: 'sync.pull', site: 'Acme', environment: 'staging', status: 'succeeded', title: 'Pull staging → Local · Acme' });
    // T109: its preview's log is saved too.
    const preview = events.find((e): e is Extract<ServiceEvent, { type: 'job-log-saved' }> => e.type === 'job-log-saved' && e.log.kind === 'sync.plan');
    expect(preview?.log).toMatchObject({ kind: 'sync.plan', operation: 'Preview', site: 'Acme', environment: 'staging', status: 'succeeded', title: 'Preview pull from staging' });
    const dir = path.join(t.fx.dataDir, 'logs', 'jobs');
    const files = (await readdir(dir)).sort();
    expect(files).toEqual([
      expect.stringMatching(new RegExp(`^\\d{8}-\\d{6}-acme-preview-${preview!.log.jobId}\\.log$`)),
      expect.stringMatching(new RegExp(`^\\d{8}-\\d{6}-acme-pull-${job.id}\\.log$`)),
    ]);

    const history = await t.service.sync.history('site_acme');
    expect(history[0]?.jobId).toBe(job.id); // Recent Syncs' row names its log by job id

    const view = await t.service.logs.read(job.id);
    expect(view!.lines.some((l) => l.text.includes('acmestg@acmestg.ssh.wpengine.net'))).toBe(true);
    expect(view!.lines.some((l) => l.text.startsWith('>f'))).toBe(true);
    expect(await t.service.logs.list()).toEqual([saved!.log, preview!.log]);
    // Nothing the renderer gets names a path.
    expect(JSON.stringify([view, await t.service.logs.list(), saved])).not.toContain(t.fx.dataDir);

    await t.service.logs.reveal(job.id);
    expect(t.shell.calls).toContainEqual(['reveal', path.join(dir, files[1]!)]);
    expect(await t.service.logs.copy(job.id)).toEqual({ lines: expect.any(Number) });
    expect(copied[0]).toContain(`Job:         ${job.id}`);
  });

  it('without a clipboard, Copy fails plainly', async () => {
    const t = await createTestService({ running: ['site_acme'], sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])], jobLogs: {} });
    const job = await t.service.runtime.stop('site_acme');
    await t.service.hub.manager.get(job.id)!.done;
    await t.service.dispose();
    await expect(t.service.logs.copy(job.id)).rejects.toMatchObject({ code: 'CLIPBOARD_UNAVAILABLE' });
  });
});

describe('background launches record Reveal in Finder and Copy', () => {
  it('never calls the real effects in the background, and passes through otherwise', async () => {
    const real = { revealInFinder: vi.fn(), writeClipboard: vi.fn() };
    const log = vi.fn();
    const bg = desktopEffects({ background: true, real, log });
    bg.revealInFinder('/scratch/logs/jobs/x.log');
    await bg.writeClipboard('a'.repeat(5000));
    expect(real.revealInFinder).not.toHaveBeenCalled();
    expect(real.writeClipboard).not.toHaveBeenCalled();
    expect(bg.recorded).toEqual([
      { via: 'reveal', path: '/scratch/logs/jobs/x.log' },
      { via: 'clipboard', chars: 5000, text: 'a'.repeat(4000) },
    ]);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual([
      'background launch: not revealing x.log in Finder (recorded)',
      'background launch: not writing 5000 characters to the clipboard (recorded)',
    ]);
    const fg = desktopEffects({ background: false, real });
    fg.revealInFinder('/a');
    await fg.writeClipboard('b');
    expect(real.revealInFinder).toHaveBeenCalledWith('/a');
    expect(real.writeClipboard).toHaveBeenCalledWith('b');
    expect(fg.recorded).toEqual([]);
  });
});
