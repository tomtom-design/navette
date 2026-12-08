import type { Site } from '../../types/index.js';
import { exec } from '../../util/exec.js';
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { findBinaries } from './binaries.js';
import type { BinaryPaths } from './binaries.js';
import { ddevEnv } from './health.js';

export type ExecFn = (cmd: string, args?: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface DdevRuntimeOptions {
  /** Override binary locations (default: Homebrew paths, then PATH). */
  binaries?: Partial<BinaryPaths>;
  /** Used by `statusAll()` to map DDEV projects back to site ids. */
  listSites?: () => Promise<Site[]>;
  /** Home dir (for `~/.ddev/global_config.yaml`); tests only. */
  home?: string;
  /** Replace the process runner (tests). */
  exec?: ExecFn;
}

/** Thin wrapper that resolves binaries lazily and always runs `ddev` with a GUI-safe environment. */
export class DdevCli {
  private binsPromise: Promise<BinaryPaths> | undefined;

  constructor(
    private readonly overrides: Partial<BinaryPaths> = {},
    readonly run: ExecFn = exec,
  ) {}

  bins(): Promise<BinaryPaths> {
    this.binsPromise ??= findBinaries(this.overrides);
    return this.binsPromise;
  }

  async ddev(args: readonly string[], opts: ExecOptions & { cwd: string }): Promise<ExecResult> {
    const { ddev } = await this.bins();
    return this.run(ddev, args, { ...opts, env: { ...ddevEnv(), ...opts.env } });
  }
}
