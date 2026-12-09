/*
 * Quit guard (T67) with fake jobs and a fake clock: what is asked, Wait, Cancel Jobs and Quit (cancel,
 * bounded wait, quit), the second question after the wait, a quit requested twice, the final quit passing,
 * the update install path, and the background launch's scripted stub.
 */
import type { JobSnapshot } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import {
  backgroundQuitAnswer,
  decideQuit,
  guardedUpdater,
  jobLabel,
  QuitGuard,
  quitPrompt,
  safeToInterrupt,
  SAFE_SETTLE_MS,
  SETTLE_MS,
  siteLabels,
  stoppingPrompt,
} from '../src/main/quit-guard.js';
import type { QuitDialogScript, QuitGuardDeps, QuitJob, QuitPrompt, QuitReason } from '../src/main/quit-guard.js';
import { UpdateController } from '../src/main/service/updater.js';
import type { UpdaterAdapter, UpdaterEvent } from '../src/main/service/updater.js';

const SITES = siteLabels([
  {
    id: 'site_atelier',
    name: 'Atelier Nord',
    environments: [
      { id: 'env_prod', name: 'production' },
      { id: 'env_stg', name: 'staging' },
    ],
  },
  { id: 'site_harbor', name: 'Harbor Bakery', environments: [{ id: 'env_hprod', name: 'production' }] },
]);

interface FakeJob extends QuitJob {
  /** Fake ms a running job needs to end once cancelled (Infinity: never). */
  settleIn: number;
  cancelledAt?: number;
}

/** The hub as the guard sees it, on a fake clock: a cancelled running job ends `settleIn` ms later. */
class FakeHub {
  t = 0;
  readonly jobs: FakeJob[] = [];
  readonly cancels: string[] = [];
  private n = 0;

  add(kind: string, opts: { siteId?: string; envId?: string; status?: JobSnapshot['status']; title?: string; settleIn?: number; meta?: Record<string, unknown> } = {}): FakeJob {
    const job: FakeJob = {
      id: `job_${++this.n}`,
      kind,
      title: opts.title ?? `${kind} job`,
      status: opts.status ?? 'running',
      meta: { ...(opts.siteId ? { siteId: opts.siteId } : {}), ...(opts.envId ? { envId: opts.envId } : {}), ...opts.meta },
      settleIn: opts.settleIn ?? 0,
    };
    this.jobs.push(job);
    return job;
  }

  list(): QuitJob[] {
    for (const j of this.jobs) {
      if (j.cancelledAt !== undefined && j.status === 'running' && this.t >= j.cancelledAt + j.settleIn) j.status = 'cancelled';
    }
    return this.jobs.map(({ id, kind, title, status, meta }) => ({ id, kind, title, status, meta }));
  }

  cancel(id: string): void {
    this.cancels.push(id);
    const j = this.jobs.find((x) => x.id === id);
    if (!j || ['succeeded', 'failed', 'cancelled'].includes(j.status)) return;
    if (j.status === 'queued') j.status = 'cancelled';
    else j.cancelledAt ??= this.t;
  }

  status(job: FakeJob): string {
    return this.list().find((j) => j.id === job.id)!.status;
  }
}

/** Answers the prompts from `answers` (button indexes); `hold` leaves the next question open until released. */
function setup(opts: { answers?: number[]; deps?: Partial<QuitGuardDeps> } = {}) {
  const hub = new FakeHub();
  const asked: QuitPrompt[] = [];
  const answers = [...(opts.answers ?? [])];
  const quits: Array<{ reason: QuitReason; at: number; passes: boolean }> = [];
  const lines: string[] = [];
  const deps: QuitGuardDeps = {
    jobs: () => hub.list(),
    cancel: (id) => hub.cancel(id),
    sites: () => Promise.resolve(SITES),
    ask: (prompt) => {
      asked.push(prompt);
      return Promise.resolve(answers.shift() ?? 0);
    },
    // The final quit's own before-quit: it must pass the guard.
    quit: (reason) => quits.push({ reason, at: hub.t, passes: guard.request('quit') }),
    log: (line) => lines.push(line),
    sleep: (ms) => {
      hub.t += ms;
      return Promise.resolve();
    },
    now: () => hub.t,
    ...opts.deps,
  };
  const guard = new QuitGuard(deps);
  return { hub, guard, deps, asked, quits, lines, answers };
}

/** A promise resolved from the outside (a question left open). */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('which jobs are asked about', () => {
  it('starts, stops, restarts, previews and connection tests are safe to interrupt; everything else is not', () => {
    for (const kind of ['runtime.start', 'runtime.stop', 'runtime.restart', 'sync.plan', 'sync.tables', 'deploy.plan', 'wpe.test', 'wpe.installs', 'sftp.test', 'ftp.test']) {
      expect(safeToInterrupt(kind), kind).toBe(true);
    }
    for (const kind of ['sync.push', 'sync.pull', 'site.deploy', 'site.adopt', 'site.create', 'site.runtime', 'import.local', 'something.new']) {
      expect(safeToInterrupt(kind), kind).toBe(false);
    }
  });

  it('decides: nothing active → none; only safe ones → none with them; any unsafe one, even queued → ask', () => {
    const hub = new FakeHub();
    expect(decideQuit(hub.list())).toEqual({ kind: 'none', safe: [] });
    hub.add('sync.push', { status: 'succeeded' });
    hub.add('sync.pull', { status: 'cancelled' });
    expect(decideQuit(hub.list())).toEqual({ kind: 'none', safe: [] });
    const start = hub.add('runtime.start');
    expect(decideQuit(hub.list())).toMatchObject({ kind: 'none', safe: [{ id: start.id }] });
    const push = hub.add('sync.push', { status: 'queued' });
    expect(decideQuit(hub.list())).toMatchObject({ kind: 'ask', unsafe: [{ id: push.id }], safe: [{ id: start.id }] });
  });
});

describe('dialog wording', () => {
  it('names the running jobs by site and environment, says what an interrupted push risks, mentions the safe ones', () => {
    const hub = new FakeHub();
    hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', title: 'Push Local → production · Atelier Nord' });
    hub.add('runtime.start', { siteId: 'site_harbor', title: 'Start Harbor Bakery' });
    const d = decideQuit(hub.list());
    if (d.kind !== 'ask') throw new Error('expected a question');
    const p = quitPrompt(d, SITES);
    expect(p).toEqual({
      kind: 'quit',
      message: 'Quit Navette while a job is still running?',
      detail: [
        '• Pushing Atelier Nord to production',
        'A push stopped midway can leave the server half-updated.',
        'Also running, safe to interrupt: Starting Harbor Bakery.',
        'Cancel Jobs and Quit cancels them and waits for Navette to clean up before quitting.',
      ].join('\n\n'),
      buttons: ['Wait', 'Cancel Jobs and Quit'],
    });
  });

  it('lists several jobs (at most 6, then "and N more"), one risk line per kind', () => {
    const hub = new FakeHub();
    for (let i = 0; i < 7; i++) hub.add('sync.pull', { siteId: 'site_atelier', envId: 'env_stg' });
    hub.add('site.deploy', { siteId: 'site_harbor', envId: 'env_hprod' });
    const d = decideQuit(hub.list());
    if (d.kind !== 'ask') throw new Error('expected a question');
    const p = quitPrompt(d, SITES);
    expect(p.message).toBe('Quit Navette while 8 jobs are still running?');
    const [list, risks, last] = p.detail.split('\n\n');
    expect(list!.split('\n')).toEqual([...Array<string>(6).fill('• Pulling Atelier Nord from staging'), '• and 2 more']);
    expect(risks).toBe('A pull stopped midway can leave the local site half-updated. A deploy stopped midway can leave the server half-updated.');
    expect(last).toBe('Cancel Jobs and Quit cancels them and waits for Navette to clean up before quitting.');
  });

  it('labels each kind; falls back to the job title for an unknown site; marks queued jobs', () => {
    const label = (kind: string, meta: Record<string, unknown> = {}, status: JobSnapshot['status'] = 'running') =>
      jobLabel({ id: 'j', kind, title: `title of ${kind}`, status, meta: { siteId: 'site_atelier', envId: 'env_prod', ...meta } }, SITES);
    expect(label('sync.pull')).toBe('Pulling Atelier Nord from production');
    expect(label('site.deploy')).toBe('Deploying Atelier Nord to production');
    expect(label('site.adopt')).toBe('Setting up Atelier Nord in Navette');
    expect(label('site.adopt', { reimport: true })).toBe('Re-importing the database of Atelier Nord from Local');
    expect(label('site.create')).toBe('Creating Atelier Nord');
    expect(label('site.runtime')).toBe('Changing the runtime of Atelier Nord');
    expect(label('runtime.stop')).toBe('Stopping Atelier Nord');
    expect(label('sync.push', {}, 'queued')).toBe('Pushing Atelier Nord to production (waiting to start)');
    expect(label('sync.push', { envId: 'env_gone' })).toBe('title of sync.push');
    expect(label('site.create', { siteId: 'site_new' })).toBe('title of site.create');
    expect(label('wpe.test')).toBe('title of wpe.test');
  });

  it('second question: the cancelled jobs still cleaning up', () => {
    const hub = new FakeHub();
    hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod' });
    expect(stoppingPrompt(hub.list(), SITES)).toEqual({
      kind: 'stopping',
      message: 'Quit before the cancelled job finishes cleaning up?',
      detail: '• Pushing Atelier Nord to production\n\nQuitting now can leave a site or a server half-updated.\n\nKeep Waiting quits as soon as it ends.',
      buttons: ['Keep Waiting', 'Quit Now'],
    });
    hub.add('sync.pull', { siteId: 'site_atelier', envId: 'env_stg' });
    expect(stoppingPrompt(hub.list(), SITES).message).toBe('Quit before the 2 cancelled jobs finish cleaning up?');
  });
});

describe('QuitGuard', () => {
  it('no job running: the quit goes on at once, nothing asked', () => {
    const { hub, guard, asked, quits } = setup();
    expect(guard.request('quit')).toBe(true);
    hub.add('sync.push', { status: 'succeeded' });
    expect(guard.request('quit')).toBe(true);
    expect(asked).toEqual([]);
    expect(quits).toEqual([]);
    expect(hub.cancels).toEqual([]);
  });

  it('only jobs safe to interrupt: no question; they are cancelled, settle, then the app quits', async () => {
    const { hub, guard, asked, quits } = setup();
    const start = hub.add('runtime.start', { settleIn: 300 });
    const test = hub.add('wpe.test', { settleIn: 0 });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(asked).toEqual([]);
    expect(hub.cancels).toEqual([start.id, test.id]);
    expect(quits).toEqual([{ reason: 'quit', at: 300, passes: true }]);
  });

  it('safe jobs that do not end within their wait: the app quits anyway, and the final quit passes', async () => {
    const { hub, guard, asked, quits } = setup();
    const stop = hub.add('runtime.stop', { settleIn: Infinity });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(asked).toEqual([]);
    expect(hub.status(stop)).toBe('running');
    expect(quits).toEqual([{ reason: 'quit', at: SAFE_SETTLE_MS, passes: true }]);
  });

  it('an unsafe job: asks; Wait keeps the app and the job running, and the next quit asks again', async () => {
    const { hub, guard, asked, quits, lines } = setup({ answers: [0] });
    const push = hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod' });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.detail).toContain('Pushing Atelier Nord to production');
    expect(hub.cancels).toEqual([]);
    expect(hub.status(push)).toBe('running');
    expect(quits).toEqual([]);
    expect(lines).toContain('quit guard: “Wait” chosen, Navette keeps running');

    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(asked).toHaveLength(2);
    expect(quits).toEqual([]);
  });

  it('Cancel Jobs and Quit: cancels every running job (the safe ones too), waits for them to settle, then quits once', async () => {
    const { hub, guard, quits, lines } = setup({ answers: [1] });
    const push = hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', title: 'Push Local → production · Atelier Nord', settleIn: 2_000 });
    const start = hub.add('runtime.start', { siteId: 'site_harbor', settleIn: 100 });
    const done = hub.add('sync.pull', { status: 'succeeded' });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(hub.cancels).toEqual([push.id, start.id]);
    expect(hub.cancels).not.toContain(done.id);
    expect(hub.status(push)).toBe('cancelled');
    expect(quits).toEqual([{ reason: 'quit', at: 2_000, passes: true }]);
    expect(lines).toContain('quit guard: “Push Local → production · Atelier Nord” ended cancelled');
    expect(lines.at(-1)).toBe('quit guard: quitting');
  });

  it('jobs still running after the bounded wait: asks again; Keep Waiting quits only once they ended', async () => {
    const { hub, guard, asked, quits } = setup({ answers: [1, 0, 0] });
    const push = hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', settleIn: SETTLE_MS * 2 + 500 });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(asked.map((p) => p.kind)).toEqual(['quit', 'stopping', 'stopping']);
    expect(asked[1]!.detail).toContain('Pushing Atelier Nord to production');
    expect(hub.status(push)).toBe('cancelled');
    expect(quits).toHaveLength(1);
    expect(quits[0]!.at).toBe(SETTLE_MS * 2 + 500);
    expect(quits[0]!.passes).toBe(true);
  });

  it('jobs still running after the bounded wait: Quit Now quits with them, and the final quit passes', async () => {
    const { hub, guard, asked, quits, lines } = setup({ answers: [1, 1] });
    const push = hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', settleIn: Infinity });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(asked.map((p) => p.kind)).toEqual(['quit', 'stopping']);
    expect(hub.status(push)).toBe('running');
    expect(quits).toEqual([{ reason: 'quit', at: SETTLE_MS, passes: true }]);
    expect(lines).toContain('quit guard: “Quit Now” chosen with 1 job(s) still stopping');
  });

  it('a second quit while the question is open, or while the jobs settle, asks nothing more', async () => {
    const first = deferred<number>();
    const asked: QuitPrompt[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sleeps: number[] = [];
    const { hub, guard, quits } = setup({
      deps: {
        ask: (p) => {
          asked.push(p);
          return first.promise;
        },
        // The wait for the jobs holds until the test lets it go (it quits again meanwhile).
        sleep: async (ms) => {
          sleeps.push(ms);
          await gate;
          hub.t += ms;
        },
      },
    });
    const push = hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', settleIn: 200 });
    expect(guard.request('quit')).toBe(false);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(guard.request('quit')).toBe(false);
    expect(guard.request('update')).toBe(false);
    expect(asked).toHaveLength(1);

    first.resolve(1);
    await vi.waitFor(() => expect(sleeps.length).toBeGreaterThan(0));
    expect(hub.cancels).toEqual([push.id]);
    expect(guard.request('quit')).toBe(false); // settling: still one flow, no new question
    expect(asked).toHaveLength(1);
    expect(quits).toEqual([]);

    release();
    await guard.idle();
    expect(asked).toHaveLength(1);
    expect(quits).toHaveLength(1);
    expect(quits[0]!.passes).toBe(true);
  });

  it('a job started after the answer is not cancelled by it: the final quit asks about it', async () => {
    let started = false;
    const { hub, guard, quits, asked } = setup({
      answers: [1, 0],
      deps: {
        sleep: (ms) => {
          // Started from the window while the push settles.
          if (!started) hub.add('site.deploy', { siteId: 'site_harbor', envId: 'env_hprod' });
          started = true;
          hub.t += ms;
          return Promise.resolve();
        },
      },
    });
    const push = hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', settleIn: 100 });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    // Cancelled, settled: the final quit came, and its before-quit found the deploy (it was not cancelled).
    expect(hub.cancels).toEqual([push.id]);
    expect(quits).toEqual([{ reason: 'quit', at: 100, passes: false }]);
    await guard.idle();
    expect(asked).toHaveLength(2);
    expect(asked[1]!.detail).toContain('Deploying Harbor Bakery to production');
    expect(quits).toHaveLength(1);
  });

  it('a failing dialog keeps the app running; the next quit asks again', async () => {
    let fail = true;
    const { hub, guard, quits, lines } = setup({
      deps: {
        ask: () => (fail ? Promise.reject(new Error('no window')) : Promise.resolve(0)),
        sites: () => Promise.reject(new Error('registry unreadable')),
      },
    });
    hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod' });
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(quits).toEqual([]);
    expect(lines).toContain('quit guard failed, Navette keeps running: no window');
    fail = false;
    expect(guard.request('quit')).toBe(false);
    await guard.idle();
    expect(quits).toEqual([]);
  });
});

/** Stands in for electron-updater (only quitAndInstall matters here). */
class FakeUpdater implements UpdaterAdapter {
  installs: number[] = [];
  private readonly listeners = new Set<(e: UpdaterEvent) => void>();
  constructor(private readonly clock: () => number) {}
  checkForUpdates(): Promise<unknown> {
    return Promise.resolve(null);
  }
  quitAndInstall(): void {
    this.installs.push(this.clock());
  }
  onEvent(listener: (e: UpdaterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: UpdaterEvent): void {
    for (const l of this.listeners) l(e);
  }
}

describe('update install (Restart to Update, install on quit)', () => {
  function updateSetup(answers: number[]) {
    const s = setup({ answers });
    const real = new FakeUpdater(() => s.hub.t);
    // As in main: the guard's final quit for an update is electron-updater's own quitAndInstall.
    s.deps.quit = (reason) => {
      s.quits.push({ reason, at: s.hub.t, passes: s.guard.request('quit') });
      if (reason === 'update') real.quitAndInstall();
    };
    const adapter = guardedUpdater(real, () => s.guard.request('update'));
    return { ...s, real, adapter };
  }

  it('nothing running: installs at once', () => {
    const { real, adapter, asked } = updateSetup([]);
    adapter.quitAndInstall();
    expect(real.installs).toEqual([0]);
    expect(asked).toEqual([]);
  });

  it('an unsafe job and Wait: no install', async () => {
    const { hub, guard, real, adapter, asked } = updateSetup([0]);
    hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod' });
    adapter.quitAndInstall();
    await guard.idle();
    expect(asked).toHaveLength(1);
    expect(real.installs).toEqual([]);
  });

  it('Cancel Jobs and Quit: installs only once the jobs settled; Keep Waiting holds it longer', async () => {
    const { hub, guard, real, adapter, quits } = updateSetup([1, 0]);
    hub.add('sync.push', { siteId: 'site_atelier', envId: 'env_prod', settleIn: SETTLE_MS + 1_000 });
    adapter.quitAndInstall();
    await guard.idle();
    expect(real.installs).toEqual([SETTLE_MS + 1_000]);
    expect(quits).toEqual([{ reason: 'update', at: SETTLE_MS + 1_000, passes: true }]);
  });

  it('through the update controller: Restart to Update stays refused while a sync runs; a connection test is cancelled first', async () => {
    const { hub, guard, real, adapter, asked } = updateSetup([]);
    const controller = new UpdateController({ currentVersion: '0.1.4', adapter, runningJobs: () => hub.list() as JobSnapshot[] });
    real.emit({ type: 'downloaded', version: '0.1.5' });
    hub.add('sync.pull', { siteId: 'site_atelier', envId: 'env_prod' });
    expect(() => controller.restart()).toThrow(/Wait for/);
    hub.jobs[0]!.status = 'succeeded';
    const test = hub.add('wpe.test', { settleIn: 50 });
    controller.restart();
    expect(real.installs).toEqual([]);
    await guard.idle();
    expect(hub.cancels).toEqual([test.id]);
    expect(real.installs).toEqual([100]); // its next 100 ms check
    expect(asked).toEqual([]);
    controller.dispose();
  });
});

describe('background launch stub', () => {
  const prompt: QuitPrompt = { kind: 'quit', message: 'Quit Navette while a job is still running?', detail: '…', buttons: ['Wait', 'Cancel Jobs and Quit'] };

  it('unscripted: answers Cancel Jobs and Quit (nobody to ask), records the prompt, never shows anything', () => {
    const script: QuitDialogScript = { answers: [], asked: [] };
    const lines: string[] = [];
    expect(backgroundQuitAnswer(script, prompt, (l) => lines.push(l))).toBe(1);
    expect(script.asked).toEqual([{ ...prompt, answer: 'Cancel Jobs and Quit' }]);
    expect(lines).toEqual(['background launch: quit dialog skipped (“Quit Navette while a job is still running?” answered “Cancel Jobs and Quit”)']);
  });

  it('scripted: answers by button label, in order; an unknown label falls back to the second button', () => {
    const script: QuitDialogScript = { answers: ['Wait', 'Keep Waiting', 'Nope'], asked: [] };
    const stopping: QuitPrompt = { kind: 'stopping', message: 'Quit before…', detail: '…', buttons: ['Keep Waiting', 'Quit Now'] };
    expect(backgroundQuitAnswer(script, prompt)).toBe(0);
    expect(backgroundQuitAnswer(script, stopping)).toBe(0);
    expect(backgroundQuitAnswer(script, stopping)).toBe(1);
    expect(script.asked.map((a) => a.answer)).toEqual(['Wait', 'Keep Waiting', 'Quit Now']);
    expect(script.answers).toEqual([]);
  });
});
