/*
 * "Active theme" actions: what the terminal button launches in the theme folder, and the Warp tab
 * config that launches it. Pure functions (plus read-only fs probes) so they are unit-testable.
 *
 * Only the main process builds commands: from the fixed `teams up [--resume]` or from the
 * validated `claudeCommand` setting. The renderer never sends a path or a command.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPathInside } from '@navette/core';
import type { ThemeLaunch } from '../../shared/types.js';

export const DEFAULT_CLAUDE_COMMAND = 'claude --dangerously-skip-permissions';

/** Arguments after the program: flags and plain values, no shell syntax (quotes, `;`, `|`, `$`, globs…). */
const ARG_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;
/** The program: `claude`, or an absolute path to a `claude` binary. */
const PROGRAM_RE = /^(?:claude|\/[A-Za-z0-9_@%+=:,./-]*\/claude)$/;

/**
 * Why a Claude command is refused, or undefined when it is fine. The command must start Claude Code
 * (`claude` or `/path/to/claude`) followed by plain arguments: the setting cannot be turned into an
 * arbitrary shell command.
 */
export function claudeCommandProblem(cmd: string): string | undefined {
  const trimmed = cmd.trim();
  if (!trimmed) return 'Enter a command.';
  if (trimmed.length > 300) return 'Keep the command under 300 characters.';
  const [program = '', ...args] = trimmed.split(/[ \t]+/);
  if (!PROGRAM_RE.test(program)) return 'The command must start with claude (or a full path to claude).';
  const bad = args.find((a) => !ARG_RE.test(a));
  if (bad !== undefined) return `“${bad}” is not allowed: use plain flags and values, without quotes or shell operators.`;
  return undefined;
}

/** Normalised command (single spaces), assuming `claudeCommandProblem` passed. */
export function normalizeClaudeCommand(cmd: string): string {
  return cmd.trim().split(/[ \t]+/).join(' ');
}

/**
 * The `.teams` folder (one holding `teams.json`) found walking up from the theme folder to the site
 * root, both included. Undefined when the theme folder is outside the site root.
 */
export function findTeamsDir(themePath: string, siteRoot: string): string | undefined {
  const root = path.resolve(siteRoot);
  let dir = path.resolve(themePath);
  if (!isPathInside(dir, root)) return undefined;
  for (;;) {
    if (isFile(path.join(dir, '.teams', 'teams.json'))) return path.join(dir, '.teams');
    if (dir === root) return undefined;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** A previous `teams up` left state behind: `.state/run.json`, or session files under `.state/sessions/`. */
export function teamsHasPreviousRun(teamsDir: string): boolean {
  if (existsSync(path.join(teamsDir, '.state', 'run.json'))) return true;
  try {
    return readdirSync(path.join(teamsDir, '.state', 'sessions')).some((n) => !n.startsWith('.'));
  } catch {
    return false;
  }
}

/**
 * What the terminal button runs for a theme folder:
 *  - agent teams set up (`.teams/teams.json` in the theme folder or above, up to the site root):
 *    `teams up --resume` after a previous run, else `teams up`. It runs in the folder holding
 *    `.teams` (the theme folder when that is where it lives): `teams` names its tmux session after
 *    that folder, and the zsh `teams` wrapper attaches the session named after `$PWD`.
 *  - otherwise the Claude command from settings, in the theme folder.
 */
export function themeLaunch(themePath: string, siteRoot: string, claudeCommand: string): ThemeLaunch {
  const teams = findTeamsDir(themePath, siteRoot);
  if (teams) {
    const cwd = path.dirname(teams);
    return teamsHasPreviousRun(teams)
      ? { kind: 'teams-resume', label: 'Teams (resume)', command: 'teams up --resume', cwd }
      : { kind: 'teams', label: 'Teams', command: 'teams up', cwd };
  }
  return { kind: 'claude', label: 'Claude', command: normalizeClaudeCommand(claudeCommand), cwd: path.resolve(themePath) };
}

// ---------------------------------------------------------------------------
// Warp
// ---------------------------------------------------------------------------

/** Tab config file stem: `warp://tab_config/<stem>` opens `~/.warp/tab_configs/<stem>.toml`. */
export function warpStem(siteSlug: string): string {
  return `navette-${siteSlug}`;
}

export function warpTabConfigPath(home: string, siteSlug: string): string {
  return path.join(home, '.warp', 'tab_configs', `${warpStem(siteSlug)}.toml`);
}

/** No `?new_window`: Warp opens the tab in its ACTIVE window. */
export function warpTabUri(siteSlug: string): string {
  return `warp://tab_config/${encodeURIComponent(warpStem(siteSlug))}`;
}

/** One TOML basic string (quotes, backslashes and control characters escaped). */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
    else out += ch;
  }
  return out + '"';
}

/** Warp tab config: one focused terminal pane in `directory` running `command`. */
export function warpTabConfig(opts: { name: string; title: string; directory: string; command: string }): string {
  return [
    '# Generated by Navette: rewritten on every launch.',
    `name = ${tomlString(opts.name)}`,
    `title = ${tomlString(opts.title)}`,
    '',
    '[[panes]]',
    'id = "main"',
    'type = "terminal"',
    `directory = ${tomlString(opts.directory)}`,
    'is_focused = true',
    `commands = [${tomlString(opts.command)}]`,
    '',
  ].join('\n');
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
