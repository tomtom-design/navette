/*
 * T148: what Navette needs on this Mac (DDEV, Docker, mkcert and its local CA), in plain words. Each health problem
 * maps to a title and a plain-sentence fix by core's `code` (engine T169, CONTRACTS.md#health-problem-codes), else, as
 * `code` stays optional, by core's message as checkHealth words it. The fix command shown is core's own `fix` when it
 * is one; Docker gets a sentence (open or install Docker Desktop), never a command. Core's real checkHealth runs on a
 * fake exec and a temp home: nothing is spawned, and nothing depends on what this Mac has installed.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkHealth, HEALTH_PROBLEM_CODES } from '@navette/core';
import type { ExecFn, RuntimeHealth } from '@navette/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_HEALTH_ENV, DEMO_HEALTH_FLAGS, demoHealth, demoHealthFlags, demoHomebrew, DemoRuntime } from '../src/main/service/demo/runtime.js';
import { needsHomebrew, prerequisitesNeedAttention, runtimePrerequisites } from '../src/shared/prerequisites.js';
import { healthProblemCode, healthProblemView, runtimeProblem, runtimeProblemHint } from '../src/shared/runtime-problem.js';
import type { HealthProblem, HealthTool } from '../src/shared/runtime-problem.js';

const MKCERT = '/opt/homebrew/bin/mkcert';
// Never run (fake exec). Docker's path is one no Mac has: core counts an existing absolute docker binary as installed.
const BINS = { ddev: '/opt/homebrew/bin/ddev', docker: '/nonexistent/navette-t148/docker', mkcert: MKCERT };

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'navette-t148-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

interface Answers {
  /** `ddev --version` */
  ddev?: string;
  /** `docker --version` (installed) */
  dockerVersion?: string;
  /** `docker info` (daemon up) */
  dockerInfo?: string;
  /** `mkcert -CAROOT` */
  mkcert?: string;
}

/** A fake exec for core's checkHealth (nothing runs): an unanswered command throws, as a missing binary or a stopped daemon does. */
function fakeRun(answers: Answers): ExecFn {
  return (cmd, args = []) => {
    const stdout =
      cmd === BINS.ddev ? answers.ddev : cmd === BINS.mkcert ? answers.mkcert : cmd === BINS.docker ? (args[0] === 'info' ? answers.dockerInfo : answers.dockerVersion) : undefined;
    if (stdout === undefined) return Promise.reject(new Error(`${cmd} ${args.join(' ')} failed`));
    return Promise.resolve({ command: cmd, exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });
  };
}

/** Core's checkHealth on the fake exec, a temp home, and a Docker Desktop app path that doesn't exist. */
const coreHealth = (answers: Answers) => checkHealth(BINS, home, fakeRun(answers), { dockerAppPath: path.join(home, 'Docker.app') });
const READY: Answers = { ddev: 'ddev version v1.25.6', dockerVersion: 'Docker version 28.4.0', dockerInfo: '28.4.0' };

const LABEL: Record<HealthTool, string> = { ddev: 'DDEV', docker: 'Docker', mkcert: 'mkcert' };

/** A T171 problem in core's words (runtime/ddev/health.ts): a check that could not finish, the tool it names, no fix. */
const t171 = (code: 'CHECK_TIMED_OUT' | 'CHECK_FAILED', tool?: HealthTool): HealthProblem => ({
  code,
  ...(tool ? { tool } : {}),
  message:
    code === 'CHECK_TIMED_OUT'
      ? `${tool ? LABEL[tool] : 'A tool'} did not answer in time, so Navette could not check it. Try again in a moment.`
      : `Navette could not check ${tool ? LABEL[tool] : 'a tool'}: Command failed (exit code 1): ${tool ?? 'tool'} --version`,
});

/** Core's problems without their code (a provider that leaves it out): only the message and fix are left. */
const withoutCodes = (h: RuntimeHealth): HealthProblem[] => h.problems.map(({ message, fix }) => (fix === undefined ? { message } : { message, fix }));

describe('runtimeProblem() maps every health problem code (T148)', () => {
  it('a title and a plain-sentence fix for each code (core’s, and T171’s two)', () => {
    for (const code of [...HEALTH_PROBLEM_CODES, 'CHECK_TIMED_OUT', 'CHECK_FAILED']) {
      const p = runtimeProblem(code, 'check');
      expect(p, code).toBeDefined();
      expect(p!.title, code).toMatch(/^\S.*[^.]$/);
      expect(p!.fix, code).toMatch(/^[A-Z].*\.$/);
      // A sentence, not a command: the command is shown apart, copyable.
      expect(p!.fix, code).not.toMatch(/brew install|-install\b|open -a/);
    }
    expect(runtimeProblem('DDEV_NOT_INSTALLED')?.title).toBe('DDEV isn’t installed');
    expect(runtimeProblem('DOCKER_NOT_INSTALLED')?.title).toBe('Docker isn’t installed');
    expect(runtimeProblem('MKCERT_NOT_INSTALLED')?.title).toBe('mkcert isn’t installed');
    expect(runtimeProblem('MKCERT_CA_NOT_TRUSTED')?.title).toBe('Local HTTPS isn’t trusted yet');
  });

  it('Docker not running: a failed start keeps its T79 wording; the health check says to open Docker Desktop', () => {
    expect(runtimeProblem('DOCKER_NOT_RUNNING')).toEqual({
      title: 'Docker isn’t running',
      fix: 'Navette tried to start Docker Desktop. Open it, wait until it says it’s running, then try again.',
    });
    const check = runtimeProblem('DOCKER_NOT_RUNNING', 'check');
    expect(check?.title).toBe('Docker isn’t running');
    expect(check?.fix).toMatch(/^Open Docker Desktop/);
    expect(check?.fix).not.toMatch(/tried/);
    expect(runtimeProblemHint('MKCERT_NOT_INSTALLED')).toMatch(/^mkcert isn’t installed\. /);
    expect(runtimeProblem('ADOPT_START_FAILED')).toBeUndefined();
  });
});

describe('T171: a check that could not finish (CHECK_TIMED_OUT, CHECK_FAILED)', () => {
  it('names the tool, says to try again, never “not installed” and never a command', () => {
    const timedOut = healthProblemView(t171('CHECK_TIMED_OUT', 'docker'));
    expect(timedOut).toMatchObject({ code: 'CHECK_TIMED_OUT', tool: 'docker', title: 'Navette couldn’t check Docker' });
    expect(timedOut.fix).toMatch(/didn’t answer in time.*Try again/);
    expect(timedOut.command).toBeUndefined();

    const failed = healthProblemView(t171('CHECK_FAILED', 'mkcert'));
    expect(failed).toMatchObject({ code: 'CHECK_FAILED', tool: 'mkcert', title: 'Navette couldn’t check mkcert' });
    expect(failed.fix).toMatch(/Try again/);
    expect(failed.command).toBeUndefined();

    for (const v of [timedOut, failed, healthProblemView(t171('CHECK_FAILED'))]) expect(`${v.title} ${v.fix} ${v.detail ?? ''}`).not.toMatch(/install/i);
    // No tool named: still in plain words.
    expect(healthProblemView(t171('CHECK_TIMED_OUT')).title).toBe('Navette couldn’t finish its checks');
  });

  it('on the item of the tool it names; without a tool, listed apart', () => {
    const { items, others, problems } = runtimePrerequisites({
      ok: false,
      dockerRunning: false,
      providerInstalled: true,
      providerVersion: 'v1.25.6',
      problems: [t171('CHECK_TIMED_OUT', 'docker'), t171('CHECK_FAILED', 'mkcert'), t171('CHECK_FAILED')],
    });
    expect(items.map((i) => [i.id, i.status, i.state])).toEqual([
      ['ddev', 'ok', 'v1.25.6'],
      ['docker', 'problem', 'Check timed out'],
      ['https', 'problem', 'Couldn’t check'],
    ]);
    expect(others.map((o) => [o.code, o.title])).toEqual([['CHECK_FAILED', 'Navette couldn’t finish its checks']]);
    expect(problems).toHaveLength(3);
    // Docker's flag is down, but the check says why: not "Docker isn’t running".
    expect(items[1]!.problem?.code).toBe('CHECK_TIMED_OUT');
  });

  it('a code this build doesn’t know yet keeps core’s words, apart from the items', () => {
    const { items, others } = runtimePrerequisites({
      ok: false,
      dockerRunning: true,
      providerInstalled: true,
      problems: [{ code: 'ROUTER_PORT_TAKEN', message: 'The router port 8443 is taken' } as unknown as HealthProblem],
    });
    expect(items.every((i) => i.status === 'ok')).toBe(true);
    expect(others).toEqual([{ title: 'The router port 8443 is taken', fix: '' }]);
  });
});

describe('health problem codes: core’s code first, its message as the fallback (T148)', () => {
  it('the code wins over the message', () => {
    expect(healthProblemCode({ code: 'DOCKER_NOT_INSTALLED', message: 'Docker is not running' })).toBe('DOCKER_NOT_INSTALLED');
    expect(healthProblemCode({ code: 'MKCERT_CA_NOT_TRUSTED', message: 'Something new' })).toBe('MKCERT_CA_NOT_TRUSTED');
  });

  it('a code this build doesn’t know (a newer core, over IPC) falls back to the message; an unknown message has no code', () => {
    expect(healthProblemCode({ code: 'SOMETHING_ELSE', message: 'DDEV is not installed' } as unknown as HealthProblem)).toBe('DDEV_NOT_INSTALLED');
    expect(healthProblemCode({ message: 'The router port 8443 is taken' })).toBeUndefined();
  });

  it('core’s checkHealth codes each problem; its messages alone map to the same codes', async () => {
    const missing = await coreHealth({});
    expect(missing.problems.map((p) => p.code)).toEqual(['DDEV_NOT_INSTALLED', 'DOCKER_NOT_INSTALLED', 'MKCERT_NOT_INSTALLED']);
    expect(missing.problems.map(healthProblemCode)).toEqual(['DDEV_NOT_INSTALLED', 'DOCKER_NOT_INSTALLED', 'MKCERT_NOT_INSTALLED']);
    expect(withoutCodes(missing).map(healthProblemCode)).toEqual(['DDEV_NOT_INSTALLED', 'DOCKER_NOT_INSTALLED', 'MKCERT_NOT_INSTALLED']);

    // Docker installed, its daemon down; mkcert there, its CA files missing.
    const stopped = await coreHealth({ ...READY, dockerInfo: undefined, mkcert: `${home}/caroot\n` });
    expect(stopped.providerVersion).toBe('v1.25.6');
    expect(stopped.problems.map((p) => p.code)).toEqual(['DOCKER_NOT_RUNNING', 'MKCERT_CA_NOT_TRUSTED']);
    expect(withoutCodes(stopped).map(healthProblemCode)).toEqual(['DOCKER_NOT_RUNNING', 'MKCERT_CA_NOT_TRUSTED']);

    // Everything there (the CA files in the temp caroot): no problem, so nothing for the window to show.
    const caroot = path.join(home, 'caroot');
    await mkdir(caroot, { recursive: true });
    await writeFile(path.join(caroot, 'rootCA.pem'), 'fake');
    await writeFile(path.join(caroot, 'rootCA-key.pem'), 'fake');
    const ready = await coreHealth({ ...READY, mkcert: caroot });
    expect(ready.ok).toBe(true);
    expect(ready.problems).toEqual([]);
    expect(runtimePrerequisites(ready).problems).toEqual([]);
  });
});

describe('a health problem as the main window shows it (T148)', () => {
  it('the command is core’s fix without its note; Docker gets a sentence and no command', async () => {
    for (const problems of [(await coreHealth({})).problems, withoutCodes(await coreHealth({}))]) {
      const views = problems.map((p) => healthProblemView(p));
      expect(views.map((v) => [v.code, v.title, v.command])).toEqual([
        ['DDEV_NOT_INSTALLED', 'DDEV isn’t installed', 'brew install ddev/ddev/ddev'],
        ['DOCKER_NOT_INSTALLED', 'Docker isn’t installed', undefined],
        ['MKCERT_NOT_INSTALLED', 'mkcert isn’t installed', 'brew install mkcert'],
      ]);
      expect(views[1]!.fix).toMatch(/Install Docker Desktop/);
      // Where to get it: a link main opens (a fixed page), never a command.
      expect(views[1]!.link).toEqual({ label: 'Get Docker Desktop', target: 'docker-desktop' });
      expect(views[0]!.link).toBeUndefined();
    }

    const stopped = (await coreHealth({ ...READY, dockerInfo: undefined, mkcert: `${home}/caroot` })).problems.map((p) => healthProblemView(p));
    expect(stopped.map((v) => [v.code, v.command])).toEqual([
      ['DOCKER_NOT_RUNNING', undefined],
      ['MKCERT_CA_NOT_TRUSTED', `${MKCERT} -install`],
    ]);
    expect(stopped[0]!.fix).toMatch(/^Open Docker Desktop/);
    expect(stopped[1]!.fix).toMatch(/password/);
  });

  it('by code: the same view, a default command when core gave no fix', () => {
    expect(healthProblemView({ code: 'DDEV_NOT_INSTALLED', message: 'x' }).command).toBe('brew install ddev/ddev/ddev');
    expect(healthProblemView({ code: 'MKCERT_CA_NOT_TRUSTED', message: 'x', fix: '/usr/local/bin/mkcert -install  (asks for your password once)' }).command).toBe(
      '/usr/local/bin/mkcert -install',
    );
    expect(healthProblemView({ code: 'DOCKER_NOT_INSTALLED', message: 'x', fix: 'open -a Docker' }).command).toBeUndefined();
    expect(healthProblemView({ code: 'DOCKER_NOT_RUNNING', message: 'x', fix: 'open -a Docker  (then wait for Docker Desktop to be ready)' }).command).toBeUndefined();
  });

  it('a problem Navette doesn’t know keeps core’s words', () => {
    expect(healthProblemView({ message: 'The router port 8443 is taken', fix: 'Quit the app that holds it' })).toEqual({
      title: 'The router port 8443 is taken',
      fix: 'Quit the app that holds it',
    });
  });
});

describe('the prerequisite checklist (T148)', () => {
  const OK: RuntimeHealth = { ok: true, dockerRunning: true, providerInstalled: true, providerVersion: 'v1.25.6', problems: [] };

  it('all green: each item ok with its state, nothing to fix', () => {
    const { items, problems } = runtimePrerequisites(OK);
    expect(items.map((i) => [i.id, i.status, i.state])).toEqual([
      ['ddev', 'ok', 'v1.25.6'],
      ['docker', 'ok', 'Running'],
      ['https', 'ok', 'Trusted'],
    ]);
    expect(problems).toEqual([]);
  });

  it('no answer yet: every item is being checked', () => {
    expect(runtimePrerequisites(undefined).items.map((i) => i.status)).toEqual(['checking', 'checking', 'checking']);
    expect(runtimePrerequisites(undefined).problems).toEqual([]);
  });

  it('each problem on its own item, by code or by core’s message; unknown ones listed apart', async () => {
    const missing = await coreHealth({});
    for (const health of [missing, { ...missing, problems: withoutCodes(missing) }]) {
      const { items, problems } = runtimePrerequisites(health);
      expect(items.map((i) => [i.id, i.status, i.state])).toEqual([
        ['ddev', 'problem', 'Not installed'],
        ['docker', 'problem', 'Not installed'],
        ['https', 'problem', 'mkcert not installed'],
      ]);
      expect(problems.map((p) => p.code)).toEqual(['DDEV_NOT_INSTALLED', 'DOCKER_NOT_INSTALLED', 'MKCERT_NOT_INSTALLED']);
    }

    const coded = runtimePrerequisites({
      ...OK,
      ok: false,
      dockerRunning: false,
      problems: [
        { code: 'MKCERT_CA_NOT_TRUSTED', message: 'm', fix: `${MKCERT} -install  (asks for your password once)` },
        { code: 'DOCKER_NOT_INSTALLED', message: 'd' },
        { message: 'The router port 8443 is taken' },
      ],
    });
    expect(coded.items.map((i) => [i.id, i.status, i.state])).toEqual([
      ['ddev', 'ok', 'v1.25.6'],
      ['docker', 'problem', 'Not installed'],
      ['https', 'problem', 'Not trusted yet'],
    ]);
    expect(coded.others.map((o) => o.title)).toEqual(['The router port 8443 is taken']);
    // Item order, then the unknown ones: what the main window's banner lists.
    expect(coded.problems.map((p) => p.code ?? p.title)).toEqual(['DOCKER_NOT_INSTALLED', 'MKCERT_CA_NOT_TRUSTED', 'The router port 8443 is taken']);
  });

  it('Docker down or DDEV missing without a problem line still shows on its item', () => {
    const { items } = runtimePrerequisites({ ok: false, dockerRunning: false, providerInstalled: false, problems: [] });
    expect(items.map((i) => [i.id, i.status, i.problem?.code])).toEqual([
      ['ddev', 'problem', 'DDEV_NOT_INSTALLED'],
      ['docker', 'problem', 'DOCKER_NOT_RUNNING'],
      ['https', 'ok', undefined],
    ]);
  });
});

describe('demo health: NAVETTE_DEMO_HEALTH (T148)', () => {
  const saved = process.env[DEMO_HEALTH_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[DEMO_HEALTH_ENV];
    else process.env[DEMO_HEALTH_ENV] = saved;
  });

  it('all green by default; flags read from the comma list, unknown ones ignored', () => {
    expect(demoHealthFlags({})).toEqual([]);
    expect(demoHealthFlags({ [DEMO_HEALTH_ENV]: ' docker-stopped, ca-untrusted ,nope' })).toEqual(['docker-stopped', 'ca-untrusted']);
    const ok = demoHealth([]);
    expect(ok.ok).toBe(true);
    expect(ok.problems).toEqual([]);
  });

  it('each state is one coded problem, as core’s checkHealth reports it', () => {
    const one = (flag: Parameters<typeof demoHealth>[0][number]) => demoHealth([flag]);
    expect(one('ddev-missing').problems.map((p) => [p.code, p.message, p.fix])).toEqual([
      ['DDEV_NOT_INSTALLED', 'DDEV is not installed', 'brew install ddev/ddev/ddev'],
    ]);
    expect(one('ddev-missing').providerInstalled).toBe(false);
    expect(one('docker-missing').problems.map((p) => [p.code, p.message])).toEqual([['DOCKER_NOT_INSTALLED', 'Docker is not installed']]);
    expect(one('docker-missing').dockerRunning).toBe(false);
    expect(one('docker-stopped').problems.map((p) => [p.code, p.message])).toEqual([['DOCKER_NOT_RUNNING', 'Docker is not running']]);
    expect(one('docker-stopped').dockerRunning).toBe(false);
    expect(one('mkcert-missing').problems.map((p) => [p.code, p.fix])).toEqual([['MKCERT_NOT_INSTALLED', 'brew install mkcert']]);
    expect(one('ca-untrusted').problems.map((p) => [p.code, p.fix])).toEqual([
      ['MKCERT_CA_NOT_TRUSTED', `${MKCERT} -install  (asks for your password once)`],
    ]);
    for (const flag of ['ddev-missing', 'docker-missing', 'docker-stopped', 'mkcert-missing', 'ca-untrusted'] as const) {
      expect(DEMO_HEALTH_FLAGS, flag).toContain(flag);
      expect(one(flag).ok, flag).toBe(false);
      // Core's message alone maps to the same code (the fallback the real backend uses today).
      const p = one(flag).problems[0]!;
      expect(healthProblemCode({ message: p.message }), flag).toBe(p.code);
    }
  });

  it('core never reports both: Docker missing wins over stopped, mkcert missing over its CA', () => {
    const h = demoHealth(['docker-stopped', 'docker-missing', 'ca-untrusted', 'mkcert-missing']);
    expect(h.problems.map((p) => p.code)).toEqual(['DOCKER_NOT_INSTALLED', 'MKCERT_NOT_INSTALLED']);
  });

  it('DemoRuntime.health reads the flag on each call', async () => {
    const runtime = new DemoRuntime({ listSites: () => Promise.resolve([]), speed: 0 });
    delete process.env[DEMO_HEALTH_ENV];
    expect((await runtime.health()).ok).toBe(true);
    process.env[DEMO_HEALTH_ENV] = 'docker-stopped';
    const h = await runtime.health();
    expect(h.ok).toBe(false);
    expect(h.providerVersion).toBe('v1.25.6 (demo)');
    expect(h.problems.map((p) => p.code)).toEqual(['DOCKER_NOT_RUNNING']);
  });
});

describe('T148 review: a check that failed shows core’s reason (CHECK_FAILED)', () => {
  it('the reason core gave, under the sentence, without repeating the title; none for a timeout', () => {
    const failed = healthProblemView(t171('CHECK_FAILED', 'mkcert'));
    expect(failed.detail).toBe('Command failed (exit code 1): mkcert --version');
    // Not a bare "Try again" that loops: it points at the reason.
    expect(failed.fix).toMatch(/keeps failing/);
    expect(healthProblemView(t171('CHECK_TIMED_OUT', 'docker')).detail).toBeUndefined();
    // A message in other words: shown as it is. Only the code (no message of its own): no detail.
    expect(healthProblemView({ code: 'CHECK_FAILED', tool: 'ddev', message: 'ddev answered something odd' }).detail).toBe('ddev answered something odd');
    expect(healthProblemView({ code: 'CHECK_FAILED', message: 'CHECK_FAILED' }).detail).toBeUndefined();
  });

  it('the demo answers as core does: CHECK_TIMED_OUT for Docker, CHECK_FAILED for mkcert, no fix', () => {
    const timedOut = demoHealth(['docker-check-timeout']);
    expect(timedOut.problems).toEqual([{ code: 'CHECK_TIMED_OUT', tool: 'docker', message: 'Docker did not answer in time, so Navette could not check it. Try again in a moment.' }]);
    expect(timedOut.dockerRunning).toBe(false);
    const failed = demoHealth(['mkcert-check-failed']);
    expect(failed.problems).toEqual([{ code: 'CHECK_FAILED', tool: 'mkcert', message: 'Navette could not check mkcert: Command failed (exit code 1): /opt/homebrew/bin/mkcert -CAROOT' }]);
    expect(failed.dockerRunning).toBe(true);
    expect(healthProblemView(failed.problems[0]!).detail).toBe('Command failed (exit code 1): /opt/homebrew/bin/mkcert -CAROOT');
    // One problem per tool, as core: missing or stopped wins over a check that didn't finish.
    expect(demoHealth(['docker-check-timeout', 'docker-stopped', 'mkcert-check-failed', 'ca-untrusted']).problems.map((p) => p.code)).toEqual([
      'DOCKER_NOT_RUNNING',
      'MKCERT_CA_NOT_TRUSTED',
    ]);
  });
});

describe('T148 review: Homebrew, which the DDEV and mkcert commands need', () => {
  const DDEV_MISSING: RuntimeHealth = { ok: false, dockerRunning: true, providerInstalled: false, problems: [{ code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' }] };

  it('main asks only when a fix is a brew command', () => {
    expect(needsHomebrew(DDEV_MISSING)).toBe(true);
    expect(needsHomebrew({ ...DDEV_MISSING, providerInstalled: true, problems: [{ code: 'MKCERT_NOT_INSTALLED', message: 'm', fix: 'brew install mkcert' }] })).toBe(true);
    // Only the flag, no problem line: the default command is brew's too.
    expect(needsHomebrew({ ...DDEV_MISSING, problems: [] })).toBe(true);
    for (const code of ['DOCKER_NOT_INSTALLED', 'DOCKER_NOT_RUNNING', 'MKCERT_CA_NOT_TRUSTED', 'CHECK_FAILED'] as const) {
      expect(needsHomebrew({ ...DDEV_MISSING, providerInstalled: true, problems: [{ code, message: 'x' }] }), code).toBe(false);
    }
    expect(needsHomebrew({ ...DDEV_MISSING, ok: true, providerInstalled: true, problems: [] })).toBe(false);
  });

  it('without Homebrew, a brew command says so first and links brew.sh; with it (or not asked), nothing more', () => {
    const [ddev] = runtimePrerequisites({ ...DDEV_MISSING, homebrew: false }).problems;
    expect(ddev).toMatchObject({ code: 'DDEV_NOT_INSTALLED', command: 'brew install ddev/ddev/ddev', link: { label: 'brew.sh', target: 'homebrew' } });
    expect(ddev!.note).toMatch(/Homebrew/);
    expect(ddev!.note).toMatch(/brew\.sh/);
    const mkcert = healthProblemView({ code: 'MKCERT_NOT_INSTALLED', message: 'm', fix: 'brew install mkcert' }, { homebrew: false });
    expect(mkcert.link?.target).toBe('homebrew');
    // The CA's command is mkcert's own: no Homebrew needed.
    expect(healthProblemView({ code: 'MKCERT_CA_NOT_TRUSTED', message: 'x', fix: `${MKCERT} -install` }, { homebrew: false }).note).toBeUndefined();
    for (const homebrew of [true, undefined]) {
      const [view] = runtimePrerequisites({ ...DDEV_MISSING, ...(homebrew === undefined ? {} : { homebrew }) }).problems;
      expect(view!.note, String(homebrew)).toBeUndefined();
      expect(view!.link, String(homebrew)).toBeUndefined();
    }
    // The checklist item carries the same view.
    expect(runtimePrerequisites({ ...DDEV_MISSING, homebrew: false }).items[0]!.problem?.link?.target).toBe('homebrew');
  });

  it('the demo: homebrew-missing makes main answer that Homebrew isn’t there', () => {
    expect(demoHomebrew({})).toBe(true);
    expect(demoHomebrew({ [DEMO_HEALTH_ENV]: 'ddev-missing,homebrew-missing' })).toBe(false);
    // Not a health problem of its own: core's answer is unchanged.
    expect(demoHealth(demoHealthFlags({ [DEMO_HEALTH_ENV]: 'homebrew-missing' })).problems).toEqual([]);
  });
});

describe('T148 review: the first-run checklist shows only while something needs attention', () => {
  it('not while checking, not when all is green; any problem shows it', () => {
    expect(prerequisitesNeedAttention(undefined)).toBe(false);
    expect(prerequisitesNeedAttention({ ok: true, dockerRunning: true, providerInstalled: true, problems: [] })).toBe(false);
    expect(prerequisitesNeedAttention({ ok: false, dockerRunning: false, providerInstalled: true, problems: [] })).toBe(true);
    expect(prerequisitesNeedAttention({ ok: false, dockerRunning: true, providerInstalled: true, problems: [{ message: 'The router port 8443 is taken' }] })).toBe(true);
    expect(prerequisitesNeedAttention(demoHealth(['ca-untrusted']))).toBe(true);
  });
});

describe('T148 review: the demo list fails like `ddev list` without DDEV or Docker', () => {
  const saved = process.env[DEMO_HEALTH_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[DEMO_HEALTH_ENV];
    else process.env[DEMO_HEALTH_ENV] = saved;
  });

  it('statusAll rejects with DDEV or Docker missing or stopped; status of one site and the rest still answer', async () => {
    const site = {
      id: 'site_acme',
      slug: 'acme',
      name: 'Acme',
      root: '/tmp/acme',
      docroot: '/tmp/acme/app/public',
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { php: '8.2', database: { type: 'mysql', version: '8.0' } },
      environments: [],
    } as unknown as Parameters<DemoRuntime['status']>[0];
    const runtime = new DemoRuntime({ listSites: () => Promise.resolve([site]), speed: 0, initiallyRunning: [] });
    delete process.env[DEMO_HEALTH_ENV];
    expect((await runtime.statusAll()).get('site_acme')?.state).toBe('stopped');
    for (const flag of ['ddev-missing', 'docker-missing', 'docker-stopped'] as const) {
      process.env[DEMO_HEALTH_ENV] = flag;
      await expect(runtime.statusAll(), flag).rejects.toThrow(flag === 'ddev-missing' ? /Failed to start: ddev/ : /docker/i);
      expect((await runtime.status(site)).state, flag).toBe('stopped');
    }
    for (const flag of ['mkcert-missing', 'ca-untrusted', 'docker-check-timeout', 'mkcert-check-failed', 'homebrew-missing'] as const) {
      process.env[DEMO_HEALTH_ENV] = flag;
      expect((await runtime.statusAll()).get('site_acme')?.state, flag).toBe('stopped');
    }
  });
});
