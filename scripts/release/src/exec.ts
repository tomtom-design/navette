/**
 * Child processes: always spawned with an argv array, never through a shell. Output is either
 * captured (and never printed by this module) or relayed line by line through the redactor.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';

export interface Cmd {
  cmd: string;
  args: string[];
  /** Display label (defaults to the command line). */
  label?: string;
}

/** Replaces every registered secret with `***` in text relayed to the terminal. */
export class Redactor {
  private secrets: string[] = [];

  add(...values: Array<string | undefined>): void {
    for (const v of values) {
      if (v === undefined) continue;
      const s = v.trim();
      if (s === '' || this.secrets.includes(s)) continue;
      this.secrets.push(s);
    }
    // Longest first, so a secret that contains another is replaced whole.
    this.secrets.sort((a, b) => b.length - a.length);
  }

  /** Register a multi-line secret (a .p8 key): each non-empty line on its own. */
  addLines(text: string): void {
    this.add(...text.split(/\r?\n/));
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join('***');
    return out;
  }
}

export interface Relay {
  stdout: Writable;
  stderr: Writable;
  redactor: Redactor;
}

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Stream the child's output, redacted, instead of capturing it. */
  relay?: Relay;
  /** Called with the spawned child (signal handling kills it on abort). */
  onSpawn?: (child: ChildProcess | null) => void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Line-buffered writer: a secret is never split across two writes. */
function lineWriter(out: Writable, redactor: Redactor): { push(chunk: Buffer): void; end(): void } {
  let pending = '';
  return {
    push(chunk) {
      pending += chunk.toString('utf8');
      const cut = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r'));
      if (cut < 0) return;
      out.write(redactor.redact(pending.slice(0, cut + 1)));
      pending = pending.slice(cut + 1);
    },
    end() {
      if (pending !== '') out.write(redactor.redact(pending) + '\n');
      pending = '';
    },
  };
}

/** Run `cmd args` (no shell). A spawn error (e.g. ENOENT) resolves with code 127. */
export function run(cmd: string, args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: `${cmd}: ${(err as Error).message}\n` });
      return;
    }
    opts.onSpawn?.(child);
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    const relayOut = opts.relay ? lineWriter(opts.relay.stdout, opts.relay.redactor) : null;
    const relayErr = opts.relay ? lineWriter(opts.relay.stderr, opts.relay.redactor) : null;
    child.stdout?.on('data', (d: Buffer) => (relayOut ? relayOut.push(d) : out.push(d)));
    child.stderr?.on('data', (d: Buffer) => (relayErr ? relayErr.push(d) : errOut.push(d)));
    let spawnError: Error | null = null;
    child.on('error', (err) => {
      spawnError = err;
    });
    child.on('close', (code, signal) => {
      relayOut?.end();
      relayErr?.end();
      opts.onSpawn?.(null);
      const stderr = Buffer.concat(errOut).toString('utf8');
      if (spawnError) {
        resolve({ code: 127, stdout: '', stderr: `${cmd}: ${spawnError.message}\n${stderr}` });
        return;
      }
      resolve({
        code: code ?? (signal ? 128 + signalNumber(signal) : 1),
        stdout: Buffer.concat(out).toString('utf8'),
        stderr,
      });
    });
  });
}

/** Synchronous variant, for cleanup inside signal handlers. Output is discarded. */
export function runSync(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): number {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: 'ignore', timeout: 30_000 });
  return r.status ?? 1;
}

function signalNumber(signal: NodeJS.Signals): number {
  return signal === 'SIGINT' ? 2 : signal === 'SIGKILL' ? 9 : 15;
}

/** Quote an argv for display (copy-paste into zsh/bash). Never used to execute anything. */
export function displayCommand(cmd: string, args: string[]): string {
  return [cmd, ...args].map(quoteArg).join(' ');
}

function quoteArg(a: string): string {
  if (a !== '' && /^[A-Za-z0-9_./:=@%+,-]+$/.test(a)) return a;
  if (!/["$`\\!]/.test(a)) return `"${a}"`;
  return `'${a.replace(/'/g, `'\\''`)}'`;
}
