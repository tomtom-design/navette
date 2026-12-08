/**
 * Injected dependencies (real commands in cli.ts, fakes in tests) and the per-run context.
 */
import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { Redactor, run } from './exec.ts';
import type { Cmd, RunResult } from './exec.ts';
import { FileJournal } from './journal.ts';

export type BuildMode = 'signed' | 'unsigned';
export type SignalName = 'SIGINT' | 'SIGTERM';

export interface SignalSource {
  on(signal: SignalName, listener: () => void): unknown;
  off(signal: SignalName, listener: () => void): unknown;
}

export interface Deps {
  repoRoot: string;
  /** Base environment for every child (PATH decides which gh/op/git/... run). */
  env: NodeJS.ProcessEnv;
  stdout: Writable;
  stderr: Writable;
  stdin: Readable;
  stdinIsTTY: boolean;
  /** Quality gates, run in order from the repo root. */
  gates: Cmd[];
  /** Desktop build commands (contract: .teams/shared/CONTRACTS.md#release). */
  desktop: {
    build(mode: BuildMode): Cmd;
    fusesCheck(appPath: string): Cmd;
  };
  now(): Date;
  signals: SignalSource;
  /** True when `dir` is a mount point: the key is only written once the RAM disk is really mounted. */
  isMountPoint(dir: string): boolean;
  /** Where mount points and the notes file are created. */
  tmpDir: string;
}

export interface Args {
  version: string;
  dryRun: boolean;
  yes: boolean;
  skipGates: boolean;
}

export class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

export class Ctx {
  readonly deps: Deps;
  readonly args: Args;
  readonly redactor = new Redactor();
  readonly journal: FileJournal;
  /** The running child, killed on SIGINT/SIGTERM. */
  child: ChildProcess | null = null;
  aborted = false;
  /** The release commit exists: from here on nothing is restored or reset. */
  committed = false;
  /** Paths `git add`ed for the release commit (unstaged again if it never happens). */
  staged: string[] = [];
  /** Attached RAM disk, detached on every exit path. */
  ramdisk: { device: string; mountPoint: string | null } | null = null;

  constructor(deps: Deps, args: Args) {
    this.deps = deps;
    this.args = args;
    this.journal = new FileJournal(deps.repoRoot);
  }

  get dryRun(): boolean {
    return this.args.dryRun;
  }

  out(line = ''): void {
    this.deps.stdout.write(this.redactor.redact(line) + '\n');
  }

  err(line = ''): void {
    this.deps.stderr.write(this.redactor.redact(line) + '\n');
  }

  ok(msg: string): void {
    this.out(`  ✓ ${msg}`);
  }

  bad(msg: string): void {
    this.out(`  ✗ ${msg}`);
  }

  checkAborted(): void {
    if (this.aborted) throw new AbortedError();
  }

  /**
   * Run a command from the repo root. Captured by default (output never printed); with
   * `relay`, streamed to the terminal through the redactor.
   */
  async run(cmd: string, args: string[], opts: { relay?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
    this.checkAborted();
    const result = await run(cmd, args, {
      cwd: this.deps.repoRoot,
      env: opts.env ?? this.deps.env,
      relay: opts.relay ? { stdout: this.deps.stdout, stderr: this.deps.stderr, redactor: this.redactor } : undefined,
      onSpawn: (child) => {
        this.child = child;
      },
    });
    this.checkAborted();
    return result;
  }

  git(args: string[], opts: { relay?: boolean } = {}): Promise<RunResult> {
    return this.run('git', args, opts);
  }
}
