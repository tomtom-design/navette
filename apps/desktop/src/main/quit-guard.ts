/*
 * Quit guard (T67): quitting while a job runs asks first, instead of silently cancelling a push that
 * can leave a server half-updated. No Electron import: unit-tested in test/quit-guard.test.ts; main
 * (index.ts) wires it to `before-quit`, the native message box (a scripted stub in background launches)
 * and the updater's quitAndInstall.
 *
 * Every quit path ends in `before-quit` on macOS: ⌘Q and Navette › Quit Navette (role quit: NSApp
 * terminate:), the menu-bar item's Quit Navette (same role), app.quit() (window-all-closed in a background
 * launch, screenshot mode, Playwright's close), and logout / restart / shut down (macOS sends the app a
 * quit Apple event, which ends in terminate:; Electron documents before-quit as skipped there on Windows
 * only). macOS then waits for Navette: if the user picks Wait (or doesn't answer), macOS gives up after its
 * own timeout, cancels the logout and says Navette did not quit; Cancel Jobs and Quit lets the logout go
 * on once the jobs settled (if macOS is still waiting by then).
 * "Restart to Update" calls the updater's quitAndInstall, which goes through `request('update')` first.
 * An update downloaded earlier installs when the process exits (Squirrel.Mac's ShipIt waits for that exit),
 * so it can only install after the guard let the quit through.
 *
 * - No job running: the quit goes on at once.
 * - Only jobs safe to interrupt (start / stop / restart, previews, connection tests and update checks): no question.
 *   Interrupting them leaves nothing that the next start or preview does not fix. They are cancelled and
 *   get a few seconds to end, then the app quits.
 * - Any other job (push, pull, deploy, setup, new site, runtime change, import, and unknown kinds): a
 *   dialog names them. Wait (default, Esc) keeps everything running. Cancel Jobs and Quit cancels the
 *   jobs listed (the job panel's cancel path), waits until core's cleanup ends (restores, bridge removal),
 *   then quits. Still running after `settleMs`: a second question, Keep Waiting (default) or Quit Now.
 * - One question at a time: another quit while one is open or while jobs settle changes nothing.
 * - The final quit passes the guard because nothing it guards is left: the jobs ended, or the user let
 *   them go with Quit Now. A job started meanwhile would be guarded again.
 */
import { RUNTIME_JOB_KIND, TERMINAL_JOB_STATUSES } from '@navette/core';
import type { JobSnapshot } from '@navette/core';
import { DEPLOY_JOB_KIND, DEPLOY_PLAN_JOB_KIND } from '../shared/deploy.js';
import { FTP_TEST_JOB_KIND } from '../shared/ftp.js';
import { SFTP_TEST_JOB_KIND } from '../shared/sftp.js';
import { SITE_UPDATES_JOB_KIND } from '../shared/site-updates.js';
import type { UpdaterAdapter } from './service/updater.js';

/** What the guard reads of a job (the hub's snapshots). */
export type QuitJob = Pick<JobSnapshot, 'id' | 'kind' | 'title' | 'status' | 'meta'>;

/**
 * Jobs safe to interrupt: runtime start / stop / restart (the next start repairs a half-started site),
 * previews and read-only lookups. Everything else is asked about, unknown kinds included.
 */
const SAFE_KINDS: ReadonlySet<string> = new Set([
  'runtime.start',
  'runtime.stop',
  'runtime.restart',
  'sync.plan',
  'sync.tables',
  DEPLOY_PLAN_JOB_KIND,
  'wpe.test',
  'wpe.installs',
  SFTP_TEST_JOB_KIND,
  FTP_TEST_JOB_KIND,
  // T78: a check for updates only reads (WP-CLI lists, nothing written but WordPress's own update-check transients).
  SITE_UPDATES_JOB_KIND,
]);

export function safeToInterrupt(kind: string): boolean {
  return SAFE_KINDS.has(kind);
}

function isActive(job: QuitJob): boolean {
  return !TERMINAL_JOB_STATUSES.has(job.status);
}

export type QuitDecision = { kind: 'none'; safe: QuitJob[] } | { kind: 'ask'; unsafe: QuitJob[]; safe: QuitJob[] };

/** `none`: quit without asking (after cancelling the `safe` jobs, if any); `ask`: an unsafe job is running or queued. */
export function decideQuit(jobs: readonly QuitJob[]): QuitDecision {
  const active = jobs.filter(isActive);
  const unsafe = active.filter((j) => !safeToInterrupt(j.kind));
  const safe = active.filter((j) => safeToInterrupt(j.kind));
  return unsafe.length ? { kind: 'ask', unsafe, safe } : { kind: 'none', safe };
}

/** Site names and their environment names by id, for the dialog's job lines. */
export type SiteLabels = ReadonlyMap<string, { name: string; envs: ReadonlyMap<string, string> }>;

export function siteLabels(sites: ReadonlyArray<{ id: string; name: string; environments: ReadonlyArray<{ id: string; name: string }> }>): SiteLabels {
  return new Map(sites.map((s) => [s.id, { name: s.name, envs: new Map(s.environments.map((e) => [e.id, e.name])) }]));
}

/** "Pushing Atelier Nord to production"; the job's own title when its site or environment is unknown. */
export function jobLabel(job: QuitJob, sites: SiteLabels): string {
  const meta = job.meta ?? {};
  const site = typeof meta.siteId === 'string' ? sites.get(meta.siteId) : undefined;
  const env = site && typeof meta.envId === 'string' ? site.envs.get(meta.envId) : undefined;
  const label = ((): string | undefined => {
    if (!site) return undefined;
    const name = site.name;
    switch (job.kind) {
      case 'sync.push':
        return env && `Pushing ${name} to ${env}`;
      case 'sync.pull':
        return env && `Pulling ${name} from ${env}`;
      case DEPLOY_JOB_KIND:
        return env && `Deploying ${name} to ${env}`;
      case 'site.adopt':
        return meta.reimport ? `Re-importing the database of ${name} from Local` : `Setting up ${name} in Navette`;
      case 'site.create':
        return `Creating ${name}`;
      case 'site.template': {
        const template = typeof meta.templateName === 'string' ? meta.templateName : undefined;
        return template ? `Applying the ${template} template to ${name}` : `Applying a template to ${name}`;
      }
      case RUNTIME_JOB_KIND:
        return meta.revert ? `Reverting the runtime change of ${name}` : `Changing the runtime of ${name}`;
      case 'runtime.start':
        return `Starting ${name}`;
      case 'runtime.stop':
        return `Stopping ${name}`;
      case 'runtime.restart':
        return `Restarting ${name}`;
      default:
        return undefined;
    }
  })();
  return (label || job.title) + (job.status === 'queued' ? ' (waiting to start)' : '');
}

/** What stopping an unsafe job midway can leave behind (one line per kind, in the dialog). */
export function interruptRisk(kind: string): string {
  if (kind === 'sync.push') return 'A push stopped midway can leave the server half-updated.';
  if (kind === DEPLOY_JOB_KIND) return 'A deploy stopped midway can leave the server half-updated.';
  if (kind === 'sync.pull') return 'A pull stopped midway can leave the local site half-updated.';
  if (kind === 'site.adopt') return 'A setup stopped midway can leave the site half-copied.';
  if (kind === 'site.create') return 'A new site stopped midway can be left half-created.';
  if (kind === 'site.template') return 'A template stopped midway can leave the new theme half-set-up.';
  if (kind === RUNTIME_JOB_KIND) return 'A runtime change stopped midway can leave the site half-configured.';
  if (kind.startsWith('import.')) return 'An import stopped midway can leave the site half-imported.';
  return 'A job stopped midway can leave a site half-updated.';
}

/** A native message box: buttons[0] is the default and the Esc answer (macOS shows it rightmost). */
export interface QuitPrompt {
  kind: 'quit' | 'stopping';
  message: string;
  detail: string;
  buttons: [string, string];
}

export const QUIT_BUTTONS = ['Wait', 'Cancel Jobs and Quit'] as const satisfies readonly [string, string];
export const STOPPING_BUTTONS = ['Keep Waiting', 'Quit Now'] as const satisfies readonly [string, string];
/** Job lines shown before "and N more". */
const MAX_LISTED = 6;

function listed(jobs: readonly QuitJob[], sites: SiteLabels): string {
  const lines = jobs.slice(0, MAX_LISTED).map((j) => `• ${jobLabel(j, sites)}`);
  const more = jobs.length - MAX_LISTED;
  if (more > 0) lines.push(`• and ${more} more`);
  return lines.join('\n');
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** The first question: the unsafe jobs, what stopping them risks, the safe ones in passing. */
export function quitPrompt(decision: { unsafe: readonly QuitJob[]; safe: readonly QuitJob[] }, sites: SiteLabels): QuitPrompt {
  const { unsafe, safe } = decision;
  const n = unsafe.length;
  const risks = [...new Set(unsafe.map((j) => interruptRisk(j.kind)))];
  const parts = [listed(unsafe, sites), risks.join(' ')];
  if (safe.length) parts.push(`Also running, safe to interrupt: ${safe.map((j) => jobLabel(j, sites)).join(', ')}.`);
  parts.push(`Cancel Jobs and Quit cancels ${plural(n + safe.length, 'it', 'them')} and waits for Navette to clean up before quitting.`);
  return {
    kind: 'quit',
    message: `Quit Navette while ${plural(n, 'a job is', `${n} jobs are`)} still running?`,
    detail: parts.join('\n\n'),
    buttons: [...QUIT_BUTTONS],
  };
}

/** The second question: cancelled jobs still cleaning up after the bounded wait. */
export function stoppingPrompt(jobs: readonly QuitJob[], sites: SiteLabels): QuitPrompt {
  const n = jobs.length;
  return {
    kind: 'stopping',
    message: `Quit before ${plural(n, 'the cancelled job finishes', `the ${n} cancelled jobs finish`)} cleaning up?`,
    detail: [
      listed(jobs, sites),
      'Quitting now can leave a site or a server half-updated.',
      `Keep Waiting quits as soon as ${plural(n, 'it ends', 'they end')}.`,
    ].join('\n\n'),
    buttons: [...STOPPING_BUTTONS],
  };
}

export type QuitReason = 'quit' | 'update';

export interface QuitGuardDeps {
  /** Every job the hub knows (finished ones are ignored). */
  jobs(): QuitJob[];
  /** The job panel's cancel path (JobHub.cancel). */
  cancel(jobId: string): void;
  /** Site and environment names for the dialog (the job's title stands in for a missing one). */
  sites(): Promise<SiteLabels>;
  /** Show the prompt; resolves with the index of the chosen button (Esc = 0). */
  ask(prompt: QuitPrompt): Promise<number>;
  /** The real quit once allowed: app.quit(), or the updater's own quitAndInstall() for `update`. */
  quit(reason: QuitReason): void;
  log?: (line: string) => void;
  /** How long cancelled jobs get to settle before the second question (default 15 s). */
  settleMs?: number;
  /** How long jobs safe to interrupt get before the app quits anyway (default 5 s). */
  safeSettleMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const SETTLE_MS = 15_000;
export const SAFE_SETTLE_MS = 5_000;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class QuitGuard {
  /** Jobs the user let go with Quit Now (or safe ones that outlived their wait): they no longer hold a quit. */
  private readonly abandoned = new Set<string>();
  private busy = false;
  private flow: Promise<void> = Promise.resolve();

  constructor(private readonly deps: QuitGuardDeps) {}

  /**
   * A quit (`before-quit`) or an update install asks to go ahead. True: go ahead now (nothing guarded is
   * running). False: the guard took over (prevent the quit); it calls `deps.quit(reason)` itself once
   * the user chose to quit and the jobs settled.
   */
  request(reason: QuitReason): boolean {
    const decision = decideQuit(this.deps.jobs().filter((j) => !this.abandoned.has(j.id)));
    if (decision.kind === 'none' && decision.safe.length === 0) return true;
    if (this.busy) {
      this.log(`quit guard: ${reason === 'update' ? 'update install' : 'quit'} requested again while jobs run: already handled`);
      return false;
    }
    this.busy = true;
    this.flow = this.run(reason, decision);
    return false;
  }

  /** Resolves once the current question / wait is over (tests). */
  idle(): Promise<void> {
    return this.flow;
  }

  private async run(reason: QuitReason, decision: QuitDecision): Promise<void> {
    let go = false;
    try {
      go = await this.decide(decision);
    } catch (err) {
      this.log(`quit guard failed, Navette keeps running: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // Cleared before the final quit, so its own before-quit (and any later one) is judged afresh.
      this.busy = false;
    }
    if (!go) return;
    this.log(reason === 'update' ? 'quit guard: installing the update' : 'quit guard: quitting');
    this.deps.quit(reason);
  }

  /** True: quit now. */
  private async decide(decision: QuitDecision): Promise<boolean> {
    if (decision.kind === 'none') {
      const ids = decision.safe.map((j) => j.id);
      this.log(`quit guard: cancelling ${ids.length} job(s) safe to interrupt before quitting`);
      const left = await this.settle(ids, this.deps.safeSettleMs ?? SAFE_SETTLE_MS);
      for (const j of left) this.abandoned.add(j.id);
      if (left.length) this.log(`quit guard: quitting with ${left.length} job(s) safe to interrupt still stopping`);
      return true;
    }
    const sites = await this.labels();
    this.log(`quit guard: asking (${decision.unsafe.map((j) => j.title).join('; ')})`);
    const answer = await this.deps.ask(quitPrompt(decision, sites));
    if (answer !== 1) {
      this.log(`quit guard: “${QUIT_BUTTONS[0]}” chosen, Navette keeps running`);
      return false;
    }
    // The jobs running when the user answered (a job started after this is asked about by the next quit).
    const ids = this.deps
      .jobs()
      .filter((j) => isActive(j) && !this.abandoned.has(j.id))
      .map((j) => j.id);
    this.log(`quit guard: “${QUIT_BUTTONS[1]}” chosen, cancelling ${ids.length} job(s)`);
    let pending = ids;
    for (;;) {
      const left = await this.settle(pending, this.deps.settleMs ?? SETTLE_MS);
      if (!left.length) return true;
      const again = await this.deps.ask(stoppingPrompt(left, await this.labels()));
      if (again === 1) {
        this.log(`quit guard: “${STOPPING_BUTTONS[1]}” chosen with ${left.length} job(s) still stopping`);
        for (const j of left) this.abandoned.add(j.id);
        return true;
      }
      this.log(`quit guard: “${STOPPING_BUTTONS[0]}” chosen`);
      pending = left.map((j) => j.id);
    }
  }

  /**
   * Cancel `ids` (each once) and wait until they are all finished or `ms` passed. Returns the ones still
   * active; logs how each finished one ended.
   */
  private async settle(ids: readonly string[], ms: number): Promise<QuitJob[]> {
    const now = this.deps.now ?? (() => Date.now());
    const sleep = this.deps.sleep ?? realSleep;
    const end = now() + ms;
    const want = new Set(ids);
    for (const id of ids) this.deps.cancel(id);
    for (;;) {
      const jobs = this.deps.jobs().filter((j) => want.has(j.id));
      for (const j of jobs) {
        if (isActive(j)) continue;
        want.delete(j.id);
        this.log(`quit guard: “${j.title}” ended ${j.status}`);
      }
      // A job the hub no longer lists is over too.
      const left = jobs.filter((j) => want.has(j.id));
      if (!left.length) return [];
      if (now() >= end) return left;
      await sleep(this.deps.pollMs ?? 100);
    }
  }

  private async labels(): Promise<SiteLabels> {
    try {
      return await this.deps.sites();
    } catch {
      return new Map();
    }
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }
}

/**
 * The updater as the service sees it: "Restart to Update" (quitAndInstall) asks the guard first; the real
 * quitAndInstall runs now (nothing guarded is running) or once the guard let the quit through.
 */
export function guardedUpdater(adapter: UpdaterAdapter, request: () => boolean): UpdaterAdapter {
  return {
    checkForUpdates: () => adapter.checkForUpdates(),
    quitAndInstall: () => {
      if (request()) adapter.quitAndInstall();
    },
    onEvent: (listener) => adapter.onEvent(listener),
  };
}

/** Main's name for the background launch's quit-dialog stub (e2e: `app.evaluate(() => globalThis.__navetteQuitDialog)`). */
export const QUIT_DIALOG_GLOBAL = '__navetteQuitDialog';

/** Answers to give (button labels, oldest first) and the prompts the stub answered. */
export interface QuitDialogScript {
  answers: string[];
  asked: Array<QuitPrompt & { answer: string }>;
}

/**
 * A background launch never shows a dialog and has nobody to ask: the next scripted answer, else the
 * second button (Cancel Jobs and Quit / Quit Now), so test and agent launches still quit as before.
 */
export function backgroundQuitAnswer(script: QuitDialogScript, prompt: QuitPrompt, log?: (line: string) => void): number {
  const wanted = script.answers.shift();
  let index = wanted === undefined ? 1 : prompt.buttons.indexOf(wanted);
  if (index < 0) {
    log?.(`background launch: scripted quit answer “${wanted}” is not one of ${prompt.buttons.join(' / ')}: using “${prompt.buttons[1]}”`);
    index = 1;
  }
  const answer = prompt.buttons[index]!;
  script.asked.push({ ...prompt, answer });
  if (script.asked.length > 50) script.asked.splice(0, script.asked.length - 50);
  log?.(`background launch: quit dialog skipped (“${prompt.message}” answered “${answer}”)`);
  return index;
}
