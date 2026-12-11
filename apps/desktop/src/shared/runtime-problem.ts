/*
 * Runtime (Docker / DDEV) errors as plain sentences: a start, stop or restart that failed, wherever it
 * ran (Start button, menu-bar item, a preview that starts the site, setup, new site). Since T148 also the
 * health check's problems (DDEV, Docker, mkcert and its local CA): the main window's banner and the
 * first-run checklist. Pure, renderer-safe (type-only imports).
 */
import type { HealthProblemCode, HealthTool, RuntimeHealth } from '@navette/core';
import type { ToolDownload } from './types.js';

/** Core's codes (CONTRACTS.md#health-problem-codes) and the tool a check that could not finish names. */
export type { HealthProblemCode, HealthTool };

/**
 * One problem of core's health check. Its `code` (CONTRACTS.md#health-problem-codes) is optional: a provider may leave
 * it out, and then the message is all there is (healthProblemCode falls back to it).
 */
export type HealthProblem = RuntimeHealth['problems'][number];

export interface RuntimeProblem {
  title: string;
  fix: string;
}

const TOOL_NAMES: Record<HealthTool, string> = { ddev: 'DDEV', docker: 'Docker', mkcert: 'mkcert' };

/**
 * Title and fix for a runtime error or health problem code (undefined for any other code: callers fall back to core's
 * message). `when`: `error` (default) for a start, stop or restart that failed, `check` for the health check (nothing
 * was tried yet). `tool`: the tool a check that could not finish names (T171).
 */
export function runtimeProblem(code: string | undefined, when: 'error' | 'check' = 'error', tool?: HealthTool): RuntimeProblem | undefined {
  switch (code) {
    // Core (T79): `ddev start`/`stop` failed with Docker down, after one automatic Docker Desktop start and retry.
    // The health check (T148) only found the daemon down: open it.
    case 'DOCKER_NOT_RUNNING':
      return when === 'check'
        ? { title: 'Docker isn’t running', fix: 'Open Docker Desktop and wait until it says it’s running. Starting a site opens it too.' }
        : { title: 'Docker isn’t running', fix: 'Navette tried to start Docker Desktop. Open it, wait until it says it’s running, then try again.' };
    case 'DOCKER_NOT_INSTALLED':
      return { title: 'Docker isn’t installed', fix: 'DDEV runs your sites in Docker. Install Docker Desktop from docker.com, then open it once.' };
    case 'DDEV_NOT_INSTALLED':
      return { title: 'DDEV isn’t installed', fix: 'Navette runs your sites with DDEV. Install it with Homebrew in Terminal.' };
    case 'MKCERT_NOT_INSTALLED':
      return { title: 'mkcert isn’t installed', fix: 'Without it, browsers warn on your local sites’ https:// addresses. Install it with Homebrew in Terminal.' };
    case 'MKCERT_CA_NOT_TRUSTED':
      return {
        title: 'Local HTTPS isn’t trusted yet',
        fix: 'Browsers warn on your local sites’ https:// addresses until mkcert’s certificate authority is installed. Run this once in Terminal: it asks for your Mac password.',
      };
    // T171: not "not installed": the check itself didn't finish. Nothing to install, only to try again.
    case 'CHECK_TIMED_OUT':
      return {
        title: tool ? `Navette couldn’t check ${TOOL_NAMES[tool]}` : 'Navette couldn’t finish its checks',
        fix: `${tool ? TOOL_NAMES[tool] : 'A tool'} didn’t answer in time, even after a second try. Try again in a moment.`,
      };
    case 'CHECK_FAILED':
      return {
        title: tool ? `Navette couldn’t check ${TOOL_NAMES[tool]}` : 'Navette couldn’t finish its checks',
        fix: `${tool ? TOOL_NAMES[tool] : 'A tool'} failed in an unexpected way while Navette checked it. Try again.`,
      };
    default:
      return undefined;
  }
}

/** The same in one line, for the hints above an error message (setup, new site). */
export function runtimeProblemHint(code: string | undefined): string | undefined {
  const p = runtimeProblem(code);
  return p ? `${p.title}. ${p.fix}` : undefined;
}

/**
 * The codes runtimeProblem maps. Not exhaustive over core's type on purpose: a code engine adds later is unknown here
 * (healthProblemCode falls back to the message) and keeps desktop's typecheck green until it is mapped.
 */
const KNOWN_CODES: readonly HealthProblemCode[] = [
  'DDEV_NOT_INSTALLED',
  'DOCKER_NOT_INSTALLED',
  'DOCKER_NOT_RUNNING',
  'MKCERT_NOT_INSTALLED',
  'MKCERT_CA_NOT_TRUSTED',
  'CHECK_TIMED_OUT',
  'CHECK_FAILED',
];

/** Checked at run time: the answer crosses IPC, and a newer core may send a code this build doesn't know. */
const isKnownCode = (code: unknown): code is HealthProblemCode => typeof code === 'string' && (KNOWN_CODES as readonly string[]).includes(code);

/** Core's checkHealth messages (runtime/ddev/health.ts), for a problem without a code. */
const MESSAGE_CODES: Array<[RegExp, HealthProblemCode]> = [
  [/^DDEV is not installed/i, 'DDEV_NOT_INSTALLED'],
  [/^Docker(?: Desktop)? is not installed/i, 'DOCKER_NOT_INSTALLED'],
  [/^Docker is not running/i, 'DOCKER_NOT_RUNNING'],
  [/^mkcert is not installed/i, 'MKCERT_NOT_INSTALLED'],
  [/\bmkcert local CA is not installed/i, 'MKCERT_CA_NOT_TRUSTED'],
];

/** A health problem's code: core's `code` when this build knows it, else recognised from core's message. */
export function healthProblemCode(p: HealthProblem): HealthProblemCode | undefined {
  const code: unknown = p.code;
  if (isKnownCode(code)) return code;
  return MESSAGE_CODES.find(([re]) => re.test(p.message))?.[1];
}

/** Codes fixed by a Terminal command, with the command used when core gave none. Docker's fix is a sentence. */
const DEFAULT_COMMANDS: Partial<Record<HealthProblemCode, string>> = {
  DDEV_NOT_INSTALLED: 'brew install ddev/ddev/ddev',
  MKCERT_NOT_INSTALLED: 'brew install mkcert',
  MKCERT_CA_NOT_TRUSTED: 'mkcert -install',
};

/** Core's `fix` as a command: without its trailing note (`/opt/homebrew/bin/mkcert -install  (asks for your password once)`). */
function commandFromFix(fix: string | undefined): string | undefined {
  const command = fix?.replace(/\s+\([^()]*\)\s*$/, '').trim();
  return command || undefined;
}

/** A health problem as the main window shows it: a title, a plain sentence, and the command that fixes it if any. */
export interface HealthProblemView extends RuntimeProblem {
  /** Absent for a problem Navette doesn't know (core's own words are shown). */
  code?: HealthProblemCode;
  /** The tool a check that could not finish names (T171). */
  tool?: HealthTool;
  /** Run in Terminal (copyable): core's `fix` when it is a command. Never for Docker nor a check that didn't finish. */
  command?: string;
  /** CHECK_FAILED: core's reason (what the tool answered), shown under the sentence, selectable. */
  detail?: string;
  /** Said before the command: it needs Homebrew, which this Mac lacks (health's `homebrew` is false). */
  note?: string;
  /** Where to get what's missing: a fixed page main opens (Docker Desktop's download page; brew.sh with `note`). */
  link?: { label: string; target: ToolDownload };
}

/** What main says about this Mac beyond core's problems (AppHealth): whether Homebrew is there, when it was asked. */
export interface HealthContext {
  homebrew?: boolean;
}

/** Core's CHECK_FAILED message names the tool, then its reason (runtime/ddev/health.ts): the reason alone. */
function checkFailedReason(p: HealthProblem): string | undefined {
  if (p.message === p.code) return undefined;
  const reason = p.message.replace(/^Navette could not check [^:]+:\s*/, '').trim();
  return reason || undefined;
}

export function healthProblemView(p: HealthProblem, ctx: HealthContext = {}): HealthProblemView {
  const code = healthProblemCode(p);
  const tool = p.tool;
  const known = code && runtimeProblem(code, 'check', tool);
  if (!code || !known) return { title: p.message, fix: p.fix ?? '' };
  const fallback = DEFAULT_COMMANDS[code];
  const command = fallback === undefined ? undefined : (commandFromFix(p.fix) ?? fallback);
  const view: HealthProblemView = { code, ...(tool ? { tool } : {}), ...known, ...(command ? { command } : {}) };
  if (code === 'CHECK_FAILED') {
    const detail = checkFailedReason(p);
    if (detail) Object.assign(view, { fix: `${known.fix} If it keeps failing, the reason below says what went wrong.`, detail });
  }
  // Docker Desktop is a download, not a command: where to get it.
  if (code === 'DOCKER_NOT_INSTALLED') view.link = { label: 'Get Docker Desktop', target: 'docker-desktop' };
  if (command?.startsWith('brew ') && ctx.homebrew === false) {
    view.note = 'This needs Homebrew, which isn’t on this Mac yet: install it from brew.sh first, then run this in Terminal.';
    view.link = { label: 'brew.sh', target: 'homebrew' };
  }
  return view;
}

/** The view of one of core's codes (a problem the health flags imply without a problem line). */
export function healthProblemViewOf(code: HealthProblemCode, ctx: HealthContext = {}): HealthProblemView {
  return healthProblemView({ code, message: code }, ctx);
}
