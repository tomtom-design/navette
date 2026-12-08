/*
 * WP Engine SSH gateway emulation for unit tests (same behaviour as test/remotes/image/wpe-gateway.sh).
 *
 * The gateway parses the client's command line once more than sshd + the login shell: it splits it
 * shell-style (quote removal, no expansion), re-joins the words with single spaces and runs `bash -c`.
 * gatewaySplit is Python's `shlex.split(s)` (POSIX mode, no comments), which the docker emulation uses.
 *
 * This file is also an executable fake `ssh` (node runs it directly: self-contained, erasable types only):
 *   node wpe-gateway.ts [ssh options] user@host <command words...>
 * It logs `{ command, joined }` as a JSON line to $NAVETTE_FAKE_GATEWAY_LOG, then runs
 * `bash -c <joined>` locally (stdin/stdout passed through) with HOME=$NAVETTE_FAKE_REMOTE_HOME and
 * PATH=$NAVETTE_FAKE_REMOTE_PATH. `-O <ctl>` (control master commands) exits 0.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const WHITESPACE = ' \t\r\n';

/** Python `shlex.split(s)` (posix=True, comments=False): quote removal and backslash escapes, no expansion. */
export function gatewaySplit(s: string): string[] {
  const out: string[] = [];
  let state = ' ';
  let escapedState = 'a';
  let token = '';
  let quoted = false;
  const emit = (): void => {
    out.push(token);
    token = '';
    quoted = false;
  };
  for (const c of s) {
    if (state === ' ' || state === 'a') {
      if (WHITESPACE.includes(c)) {
        if (state === 'a' || quoted) emit();
        state = ' ';
      } else if (c === '\\') {
        escapedState = 'a';
        state = '\\';
      } else if (c === "'" || c === '"') {
        state = c;
      } else {
        token += c;
        state = 'a';
      }
    } else if (state === "'" || state === '"') {
      quoted = true;
      if (c === state) state = 'a';
      else if (state === '"' && c === '\\') {
        escapedState = '"';
        state = '\\';
      } else token += c;
    } else {
      // escape: inside double quotes only `\"` and `\\` are escapes (POSIX)
      if (escapedState === '"' && c !== '\\' && c !== '"') token += '\\';
      token += c;
      state = escapedState;
    }
  }
  if (state === "'" || state === '"') throw new Error('No closing quotation');
  if (state === '\\') throw new Error('No escaped character');
  if (state === 'a' || quoted) emit();
  return out;
}

/** What `bash -c` receives from the gateway for a client command line. */
export function gatewayRejoin(command: string): string {
  return gatewaySplit(command).join(' ');
}

export interface GatewayLogEntry {
  command: string;
  joined: string;
}

/** ssh options that take a value (the fake skips them to find the destination). */
const SSH_OPTS_WITH_VALUE = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);

function fakeSshMain(argv: string[]): number {
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-O') return 0;
    if (SSH_OPTS_WITH_VALUE.has(a)) i++;
    else if (!a.startsWith('-')) break;
  }
  const command = argv.slice(i + 1).join(' ');
  let joined: string;
  try {
    joined = gatewayRejoin(command);
  } catch (err) {
    process.stderr.write(`gateway: cannot parse the command line (${(err as Error).message})\n`);
    return 2;
  }
  const log = process.env.NAVETTE_FAKE_GATEWAY_LOG;
  if (log) appendFileSync(log, JSON.stringify({ command, joined } satisfies GatewayLogEntry) + '\n');
  const env: Record<string, string | undefined> = { ...process.env };
  if (process.env.NAVETTE_FAKE_REMOTE_HOME) env.HOME = process.env.NAVETTE_FAKE_REMOTE_HOME;
  if (process.env.NAVETTE_FAKE_REMOTE_PATH) env.PATH = process.env.NAVETTE_FAKE_REMOTE_PATH;
  const r = spawnSync('/bin/bash', ['-c', joined], { stdio: 'inherit', env });
  return r.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(fakeSshMain(process.argv.slice(2)));
}
